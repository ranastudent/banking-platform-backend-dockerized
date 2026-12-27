import { assertCurrencyPrecision } from "../../utils/currencyPrecision";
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
import { assertDailyTransferLimit, toBdt } from "./transaction-limits.service";
import { assessTransferRisk } from "../../risk/services/risk-assessment.service";
import { recordRiskAssessment } from "../../observability/metrics";
import { createDecisionExplanationWithClient } from "../../monitoring/services/decision-explanation.service";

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

  const riskRecord = await tx.riskAnalysis.findUnique({ where: { transactionId: transaction.id }, select: { id: true, reasons: true } });
  if (riskRecord) {
    await createDecisionExplanationWithClient(tx, {
      transactionId: transaction.id,
      customerId: String((transaction.metadata as Record<string, unknown> | null)?.requestedByUserId ?? ""),
      phase: "SHARED",
      source: "TRANSACTION_VALIDATION",
      decision: input.status === "SUCCESS" ? "APPROVED" : "REJECTED",
      riskAnalysisId: riskRecord.id,
      reasons: riskRecord.reasons,
    });
  }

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
  assertTransferAmountWithinLimits(await toBdt(prisma, input.currency, amount));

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
    prisma.currency.findFirst({ where: { code: input.currency, isActive: true }, select: { code: true, decimalPlaces: true } }),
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
  assertCurrencyPrecision(amount, currency);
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
    const held = await prisma.$transaction(async (tx) => {
      const created = await tx.transaction.create({
        data: {
          reference: `EXT-HOLD-${randomUUID()}`,
          type: "EXTERNAL_TRANSFER",
          status: "ON_HOLD",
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
            riskHold: true,
            fundsReserved: false,
            idempotencyRecordId,
          },
        },
      });
      const riskRecord = await tx.riskAnalysis.create({
        data: {
          transactionId: created.id,
          riskScore: risk.score,
          riskLevel: risk.level,
          decision: risk.decision,
          reviewStatus: "PENDING",
          reasons: risk.reasons as unknown as Prisma.InputJsonValue,
          engineVersion: risk.engineVersion,
        },
      });
      const alert = await tx.fraudAlert.create({
        data: {
          dedupeKey: `phase32-external-risk:${created.id}`,
          transactionId: created.id,
          accountId: source.id,
          userId: user.id,
          source: "PHASE32_RULE",
          severity: "HIGH",
          status: "OPEN",
          riskScore: risk.score,
          title: "External transfer held for security review",
          description: "An external transfer was placed on hold before funds were reserved.",
          evidence: {
            riskAnalysisId: riskRecord.id,
            engineVersion: risk.engineVersion,
            internalReasons: risk.reasons as unknown as Prisma.InputJsonValue,
          },
        },
      });
      await tx.fraudAlertAudit.create({
        data: { fraudAlertId: alert.id, action: "ALERT_CREATED", toStatus: "OPEN", comment: "Created from an external transfer preventive risk hold." },
      });
      await createDecisionExplanationWithClient(tx, {
        transactionId: created.id,
        customerId: user.id,
        phase: "PHASE32",
        source: "PHASE32_RISK_ENGINE",
        decision: "ON_HOLD",
        riskAnalysisId: riskRecord.id,
        fraudAlertId: alert.id,
        reasons: risk.reasons,
      });
      await writeAuditLog({
        userId: user.id,
        action: "EXTERNAL_TRANSFER_HELD_FOR_RISK_REVIEW",
        resource: "TRANSACTION",
        resourceId: created.id,
        description: "External transfer was persisted for manual review before funds were reserved.",
        ...auditContext,
        metadata: { beneficiaryId: beneficiary.id, provider: beneficiary.provider, riskScore: risk.score, amount: amount.toString(), currencyCode: currency.code },
      }, tx);
      const completion = await tx.idempotencyRecord.updateMany({
        where: { id: idempotencyRecordId, userId: user.id, responseStatus: null },
        data: {
          responseStatus: 202,
          responseBody: {
            message: "External transfer is on hold pending security review. No funds were reserved or moved.",
            transaction: toSafeTransaction(created),
          },
        },
      });
      if (completion.count !== 1) throw new AppError("Unable to complete external transfer idempotency record", 409, ErrorCode.CONFLICT);
      await tx.outboxEvent.create({
        data: {
          eventType: "NOTIFICATION_REQUESTED",
          payload: {
            userId: user.id, notificationType: "SECURITY_ALERT",
            title: "External transfer under review",
            message: "Your external transfer is under security review. No funds were reserved or moved.",
            metadata: { transactionId: created.id, reference: created.reference },
          },
        },
      });
      return created;
    });
    return { transaction: toSafeTransaction(held), status: "ON_HOLD" as const, simulated: false };
  }

  // Resolve the payout adapter only after a preventive HOLD has been
  // persisted. Missing production integrations still fail closed before any
  // funds are reserved.
  const adapter = getExternalTransferProviderAdapter(beneficiary.provider);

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

    const riskAnalysisRecord = await tx.riskAnalysis.create({
      data: {
        transactionId: created.id,
        riskScore: risk.score,
        riskLevel: risk.level,
        decision: risk.decision,
        reviewStatus: "NOT_REQUIRED",
        reasons: risk.reasons as unknown as Prisma.InputJsonValue,
        engineVersion: risk.engineVersion,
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

    await createDecisionExplanationWithClient(tx, {
      transactionId: created.id,
      customerId: user.id,
      phase: "PHASE32",
      source: "PHASE32_RISK_ENGINE",
      decision: "APPROVED",
      riskAnalysisId: riskAnalysisRecord.id,
      reasons: risk.reasons,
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
  if (!transaction) {
    throw new AppError("External transfer not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  // Preventive risk holds intentionally have no provider payout record and no
  // funds reservation. Return their persisted state without provider lookup.
  if (!transaction.externalProviderTransaction) {
    if (transaction.status === "ON_HOLD" || transaction.status === "CANCELLED") return toSafeTransaction(transaction);
    throw new AppError("External transfer provider record not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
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

const EXTERNAL_STUCK_AFTER_MS = 5 * 60 * 1000;

/**
 * Background sweep for payouts left in PROCESSING. Only a provider answer moves
 * money; when the provider cannot say, the reservation stays locked.
 */
export const reconcileStuckExternalTransfers = async (batchSize = 50): Promise<number> => {
  const stuck = await prisma.transaction.findMany({
    where: {
      type: "EXTERNAL_TRANSFER",
      status: "PROCESSING",
      updatedAt: { lte: new Date(Date.now() - EXTERNAL_STUCK_AFTER_MS) },
    },
    orderBy: { updatedAt: "asc" },
    take: batchSize,
    include: { externalProviderTransaction: true },
  });

  let settled = 0;
  for (const transaction of stuck) {
    const record = transaction.externalProviderTransaction;
    if (!record) continue;
    try {
      const result = await getExternalTransferProviderAdapter(transaction.provider as never).lookupPayout({
        transactionReference: transaction.reference,
        providerTransactionId: record.providerTransactionId,
      });
      if (result && result.status !== "PROCESSING") {
        await finalizeExternalPayout({
          transactionId: transaction.id,
          providerTransactionId: result.providerTransactionId,
          status: result.status,
          ...(result.providerReference !== undefined ? { providerReference: result.providerReference } : {}),
          ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
        });
        settled += 1;
        continue;
      }
    } catch (error) {
      console.error("[external-transfer] reconciliation failed", {
        transactionId: transaction.id,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
    // Move to the back of the queue so unresolved rows do not starve others.
    await prisma.transaction.updateMany({
      where: { id: transaction.id, status: "PROCESSING" },
      data: { updatedAt: new Date() },
    });
  }
  return settled;
};
