import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { TransactionProvider } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { AuthUser } from "../../types/auth";
import { getExternalTransferProviderAdapter } from "../providers/external-transfer.registry";
import type { ExternalBeneficiaryTransferInput } from "../schemas/beneficiary.schema";
import { normalizeExternalBeneficiaryReference, isExternalBeneficiaryVerificationAllowedInCurrentMode } from "./beneficiary-provider.validation";
import { assertTransferAmountWithinLimits } from "../policies/transaction-limits.policy";
import { assertDailyTransferLimit } from "./transaction-limits.service";
import { assessTransferRisk } from "../../risk/services/risk-assessment.service";
import { recordRiskAssessment } from "../../observability/metrics";

type LockedExternalBalance = {
  id: string;
  availableBalance: Prisma.Decimal;
  lockedBalance: Prisma.Decimal;
};

const maskRecipient = (reference: string): string =>
  reference.length <= 4 ? "****" : `${"*".repeat(Math.max(4, reference.length - 4))}${reference.slice(-4)}`;

const toSafeTransaction = (transaction: {
  id: string; reference: string; type: string; status: string; amount: Prisma.Decimal;
  currencyCode: string; sourceAccountId: string | null; destinationAccountId: string | null;
  provider: string; providerTransactionId: string | null; createdAt: Date;
}) => ({ ...transaction, amount: transaction.amount.toString() });

const finalizeExternalPayout = async (input: {
  transactionId: string;
  providerTransactionId: string;
  status: "SUCCESS" | "PROCESSING" | "FAILED";
  providerReference?: string;
  metadata?: Record<string, unknown>;
  idempotencyRecordId?: string;
}) => prisma.$transaction(async (tx) => {
  await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM transactions WHERE id = ${input.transactionId}::uuid FOR UPDATE
  `;
  const transaction = await tx.transaction.findUnique({
    where: { id: input.transactionId },
    include: { externalProviderTransaction: true },
  });
  if (!transaction) throw new AppError("External transfer transaction not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  const transactionMetadata = transaction.metadata && typeof transaction.metadata === "object"
    ? transaction.metadata as Record<string, unknown>
    : {};
  const idempotencyRecordId = input.idempotencyRecordId ??
    (typeof transactionMetadata.idempotencyRecordId === "string" ? transactionMetadata.idempotencyRecordId : undefined);

  // A repeated webhook/poll must not debit or release the reservation twice.
  if (transaction.status === "COMPLETED" || transaction.status === "FAILED") {
    return toSafeTransaction(transaction);
  }

  if (!transaction.sourceAccountId || !transaction.externalProviderTransaction) {
    throw new AppError("External transfer is missing its reservation or provider record", 409, ErrorCode.CONFLICT);
  }

  if (input.status === "PROCESSING") {
    await tx.externalProviderTransaction.update({
      where: { transactionId: transaction.id },
      data: {
        providerTransactionId: input.providerTransactionId,
        externalReference: input.providerReference,
        status: "PROCESSING",
        responseMetadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
    const updated = await tx.transaction.update({
      where: { id: transaction.id },
      data: { status: "PROCESSING", providerTransactionId: input.providerTransactionId },
    });
    if (idempotencyRecordId) {
      await tx.idempotencyRecord.updateMany({
        where: { id: idempotencyRecordId },
        data: {
          responseStatus: 202,
          responseBody: {
            message: "External transfer is processing; funds remain reserved pending provider confirmation.",
            transaction: { ...toSafeTransaction(updated), providerTransactionId: input.providerTransactionId },
          },
        },
      });
    }
    return toSafeTransaction(updated);
  }

  const balanceRows = await tx.$queryRaw<LockedExternalBalance[]>`
    SELECT id,
           available_balance AS "availableBalance",
           locked_balance AS "lockedBalance"
    FROM account_balances
    WHERE account_id = ${transaction.sourceAccountId}::uuid
      AND currency_code = ${transaction.currencyCode}
    FOR UPDATE
  `;
  const balance = balanceRows[0];
  if (!balance || balance.lockedBalance.lt(transaction.amount)) {
    throw new AppError("Reserved external transfer funds could not be reconciled", 409, ErrorCode.CONFLICT);
  }

  if (input.status === "SUCCESS") {
    const released = await tx.accountBalance.updateMany({
      where: { id: balance.id, lockedBalance: { gte: transaction.amount } },
      data: { lockedBalance: { decrement: transaction.amount } },
    });
    if (released.count !== 1) throw new AppError("Unable to settle reserved external transfer funds", 409, ErrorCode.CONFLICT);
  } else {
    const restored = await tx.accountBalance.updateMany({
      where: { id: balance.id, lockedBalance: { gte: transaction.amount } },
      data: {
        lockedBalance: { decrement: transaction.amount },
        availableBalance: { increment: transaction.amount },
      },
    });
    if (restored.count !== 1) throw new AppError("Unable to release failed external transfer reservation", 409, ErrorCode.CONFLICT);

    const balanceAfter = balance.availableBalance.add(transaction.amount);
    await tx.ledgerEntry.create({
      data: {
        transactionId: transaction.id,
        accountId: transaction.sourceAccountId,
        currencyCode: transaction.currencyCode,
        entryType: "CREDIT",
        amount: transaction.amount,
        balanceBefore: balance.availableBalance,
        balanceAfter,
      },
    });
    await tx.transactionLeg.create({
      data: {
        transactionId: transaction.id,
        accountId: transaction.sourceAccountId,
        currencyCode: transaction.currencyCode,
        entryType: "CREDIT",
        amount: transaction.amount,
      },
    });
  }

  await tx.externalProviderTransaction.update({
    where: { transactionId: transaction.id },
    data: {
      providerTransactionId: input.providerTransactionId,
      externalReference: input.providerReference,
      status: input.status,
      responseMetadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
    },
  });

  const updated = await tx.transaction.update({
    where: { id: transaction.id },
    data: {
      status: input.status === "SUCCESS" ? "COMPLETED" : "FAILED",
      providerTransactionId: input.providerTransactionId,
      ...(input.status === "FAILED" ? {
        failureCode: "EXTERNAL_PROVIDER_FAILED",
        failureReason: "External provider rejected or failed the payout. Reserved funds were released.",
      } : {}),
    },
  });

  await writeAuditLog({
    userId: transaction.metadata && typeof transaction.metadata === "object" &&
      typeof (transaction.metadata as Record<string, unknown>).requestedByUserId === "string"
        ? String((transaction.metadata as Record<string, unknown>).requestedByUserId)
        : null,
    action: input.status === "SUCCESS" ? "EXTERNAL_TRANSFER_SETTLED" : "EXTERNAL_TRANSFER_FAILED",
    resource: "TRANSACTION",
    resourceId: transaction.id,
    description: input.status === "SUCCESS"
      ? `External transfer ${transaction.reference} was confirmed by its provider.`
      : `External transfer ${transaction.reference} failed and its reserved funds were released.`,
    metadata: {
      provider: transaction.provider,
      providerTransactionId: input.providerTransactionId,
      providerReference: input.providerReference ?? null,
      status: input.status,
    },
  }, tx);

  if (idempotencyRecordId) {
    await tx.idempotencyRecord.updateMany({
      where: { id: idempotencyRecordId },
      data: {
        responseStatus: 200,
        responseBody: {
          message: input.status === "SUCCESS" ? "External transfer completed successfully." : "External transfer failed; funds were returned.",
          transaction: toSafeTransaction(updated),
        },
      },
    });
  }

  return toSafeTransaction(updated);
});

export const prepareExternalBeneficiaryTransfer = async (
  user: AuthUser,
  input: ExternalBeneficiaryTransferInput,
  idempotencyRecordId: string,
  auditContext: AuditContext = {},
) => {
  if (user.role !== "CUSTOMER") {
    throw new AppError("Only customers can initiate external beneficiary transfers", 403, ErrorCode.FORBIDDEN);
  }

  const amount = new Prisma.Decimal(input.amount);
  assertTransferAmountWithinLimits(amount);

  const [source, beneficiary, currency] = await Promise.all([
    prisma.account.findFirst({
      where: { accountNumber: input.senderAccount, userId: user.id, status: "ACTIVE", user: { is: { status: "ACTIVE" } } },
      select: { id: true, accountNumber: true, status: true, userId: true },
    }),
    prisma.beneficiary.findFirst({
      where: { id: input.beneficiaryId, userId: user.id, beneficiaryType: "EXTERNAL", status: "ACTIVE" },
      select: {
        id: true, provider: true, accountReference: true, currencyCode: true,
        verificationStatus: true, verificationMetadata: true,
      },
    }),
    prisma.currency.findFirst({ where: { code: input.currency, isActive: true }, select: { code: true } }),
  ]);

  if (!source) throw new AppError("Active source account not found or not owned by you", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (!beneficiary || !beneficiary.provider || beneficiary.provider === "INTERNAL") {
    throw new AppError("Active external beneficiary not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }

  // PaymentProvider and TransactionProvider are separate Prisma enums,
  // but both currently expose the same external-provider values.
  // The null/INTERNAL guard above ensures this is an external provider.
  const provider = beneficiary.provider;
  const transactionProvider = provider as unknown as TransactionProvider;

  if (!currency) throw new AppError("Currency not found or inactive", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (beneficiary.currencyCode !== input.currency) {
    throw new AppError("Transfer currency does not match the saved beneficiary currency", 409, ErrorCode.CONFLICT);
  }
  if (!isExternalBeneficiaryVerificationAllowedInCurrentMode(beneficiary.verificationStatus, beneficiary.verificationMetadata)) {
    throw new AppError("Recipient verification is required before transfer", 409, ErrorCode.CONFLICT);
  }

  const accountReference = normalizeExternalBeneficiaryReference(
    beneficiary.provider,
    beneficiary.accountReference,
    input.currency,
  );
  // Resolve the adapter before reserving money. Missing production integrations
  // fail closed without changing balances.
  const adapter = getExternalTransferProviderAdapter(beneficiary.provider);

  const riskTransferInput = {
    senderAccount: source.accountNumber,
    receiverAccount: `EXTERNAL:${beneficiary.id}`,
    beneficiaryId: beneficiary.id,
    amount: input.amount,
    currency: input.currency,
  };
  const risk = await assessTransferRisk({
    userId: user.id,
    senderAccountId: source.id,
    receiverAccountId: beneficiary.id,
    receiverAccountNumber: accountReference,
    transfer: riskTransferInput,
  });
  recordRiskAssessment(risk.decision);
  if (risk.decision === "HOLD") {
    await writeAuditLog({
      userId: user.id,
      action: "EXTERNAL_TRANSFER_BLOCKED_BY_RISK",
      resource: "BENEFICIARY",
      resourceId: beneficiary.id,
      description: "External transfer was blocked before funds were reserved because the risk engine requested manual review.",
      ...auditContext,
      metadata: { provider: beneficiary.provider, riskScore: risk.score, reasons: risk.reasons, amount: amount.toString(), currencyCode: currency.code },
    });
    throw new AppError("External transfer requires manual security review. No funds were moved.", 409, ErrorCode.CONFLICT);
  }

  const transaction = await prisma.$transaction(async (tx) => {
    const beneficiaryRows = await tx.$queryRaw<Array<{
      id: string; user_id: string; beneficiary_type: string; status: string;
      provider: string | null; currency_code: string; account_reference: string;
      verification_status: string; verification_metadata: unknown;
    }>>`
      SELECT id, user_id, beneficiary_type, status, provider, currency_code,
             account_reference, verification_status, verification_metadata
      FROM beneficiaries
      WHERE id = ${beneficiary.id}::uuid
      FOR SHARE
    `;
    const lockedBeneficiary = beneficiaryRows[0];
    if (
      !lockedBeneficiary ||
      lockedBeneficiary.user_id !== user.id ||
      lockedBeneficiary.beneficiary_type !== "EXTERNAL" ||
      lockedBeneficiary.status !== "ACTIVE" ||
      lockedBeneficiary.provider !== beneficiary.provider ||
      lockedBeneficiary.account_reference !== beneficiary.accountReference ||
      lockedBeneficiary.currency_code !== currency.code ||
      !isExternalBeneficiaryVerificationAllowedInCurrentMode(
        lockedBeneficiary.verification_status,
        lockedBeneficiary.verification_metadata,
      )
    ) {
      throw new AppError("External beneficiary changed or is no longer verified", 409, ErrorCode.CONFLICT);
    }

    const accountRows = await tx.$queryRaw<Array<{ id: string; user_id: string; account_number: string; status: string }>>`
      SELECT id, user_id, account_number, status
      FROM accounts
      WHERE id = ${source.id}::uuid
      FOR UPDATE
    `;
    const lockedAccount = accountRows[0];
    if (!lockedAccount || lockedAccount.user_id !== user.id || lockedAccount.status !== "ACTIVE") {
      throw new AppError("Source account is unavailable", 409, ErrorCode.CONFLICT);
    }

    const balanceRows = await tx.$queryRaw<LockedExternalBalance[]>`
      SELECT id,
             available_balance AS "availableBalance",
             locked_balance AS "lockedBalance"
      FROM account_balances
      WHERE account_id = ${source.id}::uuid
        AND currency_code = ${currency.code}
      FOR UPDATE
    `;
    const balance = balanceRows[0];
    if (!balance) throw new AppError(`Source account does not have a ${currency.code} balance`, 409, ErrorCode.CONFLICT);
    if (balance.availableBalance.lt(amount)) throw new AppError("Insufficient balance", 409, ErrorCode.INSUFFICIENT_BALANCE);

    await assertDailyTransferLimit(tx, {
      accountId: source.id,
      currencyCode: currency.code,
      amount,
      onExceeded: "REJECT",
    });
    const activeCustomer = await tx.user.findUnique({
      where: { id: user.id },
      select: { status: true },
    });
    if (!activeCustomer || activeCustomer.status !== "ACTIVE") {
      throw new AppError("Customer is not active", 409, ErrorCode.CONFLICT);
    }

    const reserved = await tx.accountBalance.updateMany({
      where: { id: balance.id, availableBalance: { gte: amount } },
      data: {
        availableBalance: { decrement: amount },
        lockedBalance: { increment: amount },
      },
    });
    if (reserved.count !== 1) throw new AppError("Insufficient available balance", 409, ErrorCode.INSUFFICIENT_BALANCE);

    const created = await tx.transaction.create({
      data: {
        reference: `EXT-TRF-${randomUUID()}`,
        type: "EXTERNAL_TRANSFER",
        status: "PROCESSING",
        amount,
        currencyCode: currency.code,
        sourceAccountId: source.id,
        provider: transactionProvider,
        metadata: {
          operation: "EXTERNAL_BENEFICIARY_TRANSFER",
          requestedByUserId: user.id,
          beneficiaryId: beneficiary.id,
          provider: beneficiary.provider,
          recipientMasked: maskRecipient(accountReference),
          reservedAmount: amount.toString(),
          providerState: "RESERVED",
          idempotencyRecordId,
        },
      },
    });

    await tx.externalProviderTransaction.create({
      data: {
        transactionId: created.id,
        provider,
        providerTransactionId: `PENDING-${created.id}`,
        externalReference: created.reference,
        currencyCode: currency.code,
        amount,
        status: "PROCESSING",
        requestPayloadHash: null,
        responseMetadata: { state: "RESERVED", recipientMasked: maskRecipient(accountReference) },
      },
    });

    await tx.ledgerEntry.create({
      data: {
        transactionId: created.id,
        accountId: source.id,
        currencyCode: currency.code,
        entryType: "DEBIT",
        amount,
        balanceBefore: balance.availableBalance,
        balanceAfter: balance.availableBalance.sub(amount),
      },
    });
    await tx.transactionLeg.create({
      data: {
        transactionId: created.id,
        accountId: source.id,
        currencyCode: currency.code,
        entryType: "DEBIT",
        amount,
      },
    });

    await writeAuditLog({
      userId: user.id,
      action: "EXTERNAL_TRANSFER_RESERVED",
      resource: "TRANSACTION",
      resourceId: created.id,
      description: `Funds reserved for external transfer ${created.reference}.`,
      ...auditContext,
      metadata: {
        provider: beneficiary.provider,
        beneficiaryId: beneficiary.id,
        recipientMasked: maskRecipient(accountReference),
        amount: amount.toString(),
        currencyCode: currency.code,
      },
    }, tx);

    const idempotencyCompletion = await tx.idempotencyRecord.updateMany({
      where: { id: idempotencyRecordId, userId: user.id, responseStatus: null },
      data: {
        responseStatus: 202,
        responseBody: {
          message: "External transfer accepted; funds reserved pending provider confirmation.",
          transaction: toSafeTransaction(created),
        },
      },
    });
    if (idempotencyCompletion.count !== 1) {
      throw new AppError("External transfer idempotency reservation could not be completed", 409, ErrorCode.CONFLICT);
    }

    return created;
  });

  try {
    const payout = await adapter.initiatePayout({
      transactionReference: transaction.reference,
      beneficiaryId: beneficiary.id,
      accountReference,
      amount: amount.toString(),
      currencyCode: currency.code,
    });
    const settled = await finalizeExternalPayout({
      transactionId: transaction.id,
      providerTransactionId: payout.providerTransactionId,
      status: payout.status,
      providerReference: payout.providerReference,
      metadata: payout.metadata,
      idempotencyRecordId,
    });
    return { transaction: settled, status: payout.status, simulated: payout.metadata?.mode === "SIMULATOR" };
  } catch (error) {
    // Once the provider call may have started, do not release funds on a timeout
    // or transport error: the payout outcome is ambiguous. Keep it PROCESSING
    // and require provider reconciliation before releasing the reservation.
    await writeAuditLog({
      userId: user.id,
      action: "EXTERNAL_TRANSFER_PROVIDER_OUTCOME_UNKNOWN",
      resource: "TRANSACTION",
      resourceId: transaction.id,
      description: "Provider outcome could not be confirmed; reserved funds remain locked pending reconciliation.",
      ...auditContext,
      metadata: { provider: beneficiary.provider, errorName: error instanceof Error ? error.name : "UnknownError" },
    }).catch(() => undefined);
    const current = await prisma.transaction.findUnique({ where: { id: transaction.id } });
    return {
      transaction: current ? toSafeTransaction(current) : toSafeTransaction(transaction),
      status: "PROCESSING" as const,
      simulated: false,
    };
  }
};

export const getExternalBeneficiaryTransferStatus = async (
  userId: string,
  transactionId: string,
) => {
  const transaction = await prisma.transaction.findFirst({
    where: {
      id: transactionId,
      type: "EXTERNAL_TRANSFER",
      sourceAccount: { is: { userId } },
    },
    include: { externalProviderTransaction: true },
  });
  if (!transaction || !transaction.externalProviderTransaction) {
    throw new AppError("External transfer not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  if (transaction.status === "COMPLETED" || transaction.status === "FAILED") {
    return toSafeTransaction(transaction);
  }

  const provider = transaction.provider;
  const adapter = getExternalTransferProviderAdapter(provider);
  const result = await adapter.lookupPayout({
    transactionReference: transaction.reference,
    providerTransactionId: transaction.externalProviderTransaction.providerTransactionId,
  });
  if (!result) return toSafeTransaction(transaction);

  return finalizeExternalPayout({
    transactionId: transaction.id,
    providerTransactionId: result.providerTransactionId,
    status: result.status,
    providerReference: result.providerReference,
    metadata: result.metadata,
  });
};
