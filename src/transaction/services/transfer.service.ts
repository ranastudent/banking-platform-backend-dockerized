import { assertCurrencyPrecision } from "../../utils/currencyPrecision";
import { assertCustomerActive } from "../../utils/assertCustomerActive";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { Prisma } from "@prisma/client";

import { prisma } from "../../config/prisma";
import { env } from "../../config/env";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { AuthUser } from "../../types/auth";
import type { TransferInput } from "../schemas/transfer.schema";
import { assessTransferRisk } from "../../risk/services/risk-assessment.service";
import { createDecisionExplanationWithClient } from "../../monitoring/services/decision-explanation.service";
import { recordRiskAssessment } from "../../observability/metrics";
import type { RiskAssessment } from "../../risk/risk.types";
import { getTransferAuthorizedAccounts } from "../policies/transfer.policy";
import { getCustomerOwnedActiveInternalBeneficiary } from "../policies/beneficiary.policy";
import { assertTransferAmountWithinLimits } from "../policies/transaction-limits.policy";
import { assertDailyTransferLimit, toBdt } from "./transaction-limits.service";

type LockedAccount = {
  id: string;
  user_id: string;
  account_number: string;
  account_type: string;
  status: string;
};

type LockedBalance = {
  id: string;
  accountId: string;
  availableBalance: Prisma.Decimal;
  lockedBalance: Prisma.Decimal;
};

/* Performance logging */

const perfLog = (
  message: string,
  metadata?: Record<string, unknown>,
): void => {
  if (process.env.TRANSFER_PERF_DEBUG !== "true") {
    return;
  }

  console.log(
    `[TRANSFER-PERF] ${message}`,
    metadata ? JSON.stringify(metadata) : "",
  );
};

/* Test failure injection */

type TransferFailureStage =
  | "AFTER_SENDER_DEBIT"
  | "AFTER_RECEIVER_CREDIT"
  | "AFTER_TRANSACTION_CREATION"
  | "AFTER_FIRST_LEDGER_ENTRY"
  | "AFTER_SECOND_LEDGER_ENTRY"
  | "AFTER_AUDIT_CREATION"
  | "BEFORE_IDEMPOTENCY_COMPLETION"
  | "AFTER_IDEMPOTENCY_COMPLETION";

const throwIfTransferTestFailure = (
  stage: TransferFailureStage,
): void => {
  const isTest =
    process.env.NODE_ENV === "test" ||
    process.env.VITEST === "true";

  if (
    isTest &&
    process.env.TRANSFER_TEST_FAILURE_STAGE === stage
  ) {
    throw new AppError(
      `Test failure at transfer stage: ${stage}`,
      500,
      ErrorCode.INTERNAL_SERVER_ERROR,
    );
  }
};

/* Non-transactional account pre-resolution */

/*
 * Stage 2H-C1:
 * Resolve accounts before opening the interactive transaction.
 *
 * This is only a pre-flight read.
 * The authoritative account state is still obtained
 * inside the transaction with FOR SHARE.
 */

const resolveAccountsByNumber = async (
  accountNumbers: string[],
): Promise<Map<string, LockedAccount>> => {
  const rows = await prisma.$queryRaw<LockedAccount[]>`
    SELECT
      id,
      user_id,
      account_number,
      account_type,
      status
    FROM accounts
    WHERE account_number IN (
      ${Prisma.join(accountNumbers)}
    )
  `;

  return new Map(
    rows.map((account) => [
      account.account_number,
      account,
    ]),
  );
};

/* Account lock */

const lockAccountsByNumber = async (
  tx: Prisma.TransactionClient,
  accountNumbers: string[],
): Promise<LockedAccount[]> => {
  const start = performance.now();

  // One round trip for both accounts, locked in a fixed order.
  const rows = await tx.$queryRaw<LockedAccount[]>`
    SELECT
      id,
      user_id,
      account_number,
      account_type,
      status
    FROM accounts
    WHERE account_number IN (${Prisma.join(accountNumbers)})
    ORDER BY account_number
    FOR SHARE
  `;

  perfLog("account share locks completed", {
    accountNumbers,
    durationMs: Number(
      (performance.now() - start).toFixed(2),
    ),
  });

  return rows;
};

/* Stage 2H-B: single-query balance locking */

const lockBalances = async (
  tx: Prisma.TransactionClient,
  accountIds: string[],
  currencyCode: string,
): Promise<Map<string, LockedBalance>> => {
  const orderedIds = [...accountIds].sort();

  const rows = await tx.$queryRaw<LockedBalance[]>`
    SELECT
      id,
      account_id AS "accountId",
      available_balance AS "availableBalance",
      locked_balance AS "lockedBalance"
    FROM account_balances
    WHERE account_id IN (
      ${Prisma.join(
        orderedIds.map(
          (id) => Prisma.sql`CAST(${id} AS uuid)`,
        ),
      )}
    )
      AND currency_code = ${currencyCode}
    ORDER BY account_id ASC
    FOR UPDATE
  `;

  return new Map(
    rows.map((balance) => [
      balance.accountId,
      balance,
    ]),
  );
};

/* Stage 2H-A: update already-locked balance */

const updateBalance = async (
  tx: Prisma.TransactionClient,
  balance: LockedBalance,
  amount: Prisma.Decimal,
  operation: "debit" | "credit",
): Promise<LockedBalance> => {
  const start = performance.now();

  const updated = await tx.accountBalance.updateMany({
    where: {
      id: balance.id,
      ...(operation === "debit"
        ? {
            availableBalance: {
              gte: amount,
            },
          }
        : {}),
    },
    data: {
      availableBalance:
        operation === "debit"
          ? { decrement: amount }
          : { increment: amount },
    },
  });

  if (updated.count !== 1) {
    throw new AppError(
      operation === "debit"
        ? "Insufficient balance"
        : "Receiver balance could not be updated",
      409,
      operation === "debit"
        ? ErrorCode.INSUFFICIENT_BALANCE
        : ErrorCode.CONFLICT,
    );
  }

  const result: LockedBalance = {
    id: balance.id,
    accountId: balance.accountId,
    availableBalance:
      operation === "debit"
        ? balance.availableBalance.sub(amount)
        : balance.availableBalance.add(amount),
    lockedBalance: balance.lockedBalance,
  };

  perfLog(`balance ${operation} completed`, {
    balanceId: balance.id,
    amount: amount.toString(),
    durationMs: Number(
      (performance.now() - start).toFixed(2),
    ),
  });

  return result;
};

/* Main transfer */

export interface TransferRiskApproval {
  heldTransactionId: string;
  reviewerId: string;
  comment?: string;
}

export const prepareTransfer = async (
  user: AuthUser,
  input: TransferInput,
  idempotencyRecordId?: string,
  auditContext: AuditContext = {},
  riskApproval?: TransferRiskApproval,
) => {
  const amount = new Prisma.Decimal(input.amount);
  const perfTransferId = randomUUID();

  /* Currency validation outside transaction */

  const currencyStart = performance.now();

  const currency = await prisma.currency.findUnique({
    where: { code: input.currency },
    select: {
      code: true,
      name: true,
      symbol: true,
      decimalPlaces: true,
      isActive: true,
    },
  });

  perfLog("currency validation completed", {
    perfTransferId,
    currencyCode: input.currency,
    found: Boolean(currency),
    outsideTransaction: true,
    durationMs: Number(
      (performance.now() - currencyStart).toFixed(2),
    ),
  });

  if (!currency) {
    throw new AppError(
      "Currency not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  if (!currency.isActive) {
    throw new AppError(
      "Currency is inactive",
      409,
      ErrorCode.CONFLICT,
    );
  }

  assertCurrencyPrecision(amount, currency);

  /*
   * Stage 2H-C1
   * Pre-transaction account resolution.
   *
   * This query does not lock anything.
   * It only allows cheap validation to happen
   * before opening the interactive transaction.
   */

  const preflightStart = performance.now();

  const preflightAccounts =
    await resolveAccountsByNumber([
      input.senderAccount,
      input.receiverAccount,
    ]);

  const preflightSender =
    preflightAccounts.get(input.senderAccount);

  const preflightReceiver =
    preflightAccounts.get(input.receiverAccount);

  perfLog("account preflight completed", {
    perfTransferId,
    senderFound: Boolean(preflightSender),
    receiverFound: Boolean(preflightReceiver),
    outsideTransaction: true,
    durationMs: Number(
      (performance.now() - preflightStart).toFixed(2),
    ),
  });

  /* Pre-transaction sender validation */

  if (!preflightSender) {
    throw new AppError(
      "Account not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  /* Pre-transaction receiver validation */

  if (!preflightReceiver) {
    throw new AppError(
      "Account not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  // If a saved beneficiary was selected, it must belong to this customer
  // and resolve to the same active internal destination account.
  if (input.beneficiaryId) {
    if (user.role !== "CUSTOMER") {
      throw new AppError("Beneficiary transfers are customer-only", 403, ErrorCode.FORBIDDEN);
    }
    await getCustomerOwnedActiveInternalBeneficiary({
      beneficiaryId: input.beneficiaryId,
      userId: user.id,
      destinationAccountId: preflightReceiver.id,
      currencyCode: input.currency,
    });
  }

  /* Pre-transaction same-account validation */

  if (preflightSender.id === preflightReceiver.id) {
    throw new AppError(
      "Sender and receiver accounts must be different",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  /*
   * Pre-transaction authorization.
   *
   * The authoritative sender account is still re-read
   * and locked inside the transaction.
   */

  const authorizationStart = performance.now();

  if (
    user.role === "CUSTOMER" &&
    preflightSender.user_id !== user.id
  ) {
    throw new AppError(
      "You do not have permission to transfer from this account",
      403,
      ErrorCode.FORBIDDEN,
    );
  }

  if (
    user.role !== "CUSTOMER" &&
    user.role !== "ADMIN"
  ) {
    throw new AppError(
      "You do not have permission to perform a fund transfer",
      403,
      ErrorCode.FORBIDDEN,
    );
  }

  perfLog("pre-transaction authorization completed", {
    perfTransferId,
    outsideTransaction: true,
    durationMs: Number(
      (
        performance.now() -
        authorizationStart
      ).toFixed(2),
    ),
  });

  /* Pre-transaction status validation */

  if (preflightSender.status !== "ACTIVE") {
    throw new AppError(
      "Sender account is not active",
      409,
      ErrorCode.CONFLICT,
    );
  }

  if (preflightReceiver.status !== "ACTIVE") {
    throw new AppError(
      "Receiver account is not active",
      409,
      ErrorCode.CONFLICT,
    );
  }

  // Single-transfer limits are BDT values. A held transfer that an admin is
  // approving was checked when submitted; a later rate change must not strand it.
  if (!riskApproval) {
    assertTransferAmountWithinLimits(await toBdt(prisma, currency.code, amount));
  }

  let riskAssessment: RiskAssessment | null = null;

  if (!riskApproval) {
    riskAssessment = await assessTransferRisk({
      userId: user.id,
      senderAccountId: preflightSender.id,
      receiverAccountId: preflightReceiver.id,
      receiverAccountNumber: preflightReceiver.account_number,
      transfer: input,
    });
    recordRiskAssessment(riskAssessment.decision);

    if (riskAssessment.decision === "HOLD") {
      const held = await prisma.$transaction(async (tx) => {
        const transaction = await tx.transaction.create({
          data: {
            reference: `TRF-HOLD-${randomUUID()}`,
            type: "INTERNAL_TRANSFER",
            status: "ON_HOLD",
            amount,
            currencyCode: currency.code,
            sourceAccountId: preflightSender.id,
            destinationAccountId: preflightReceiver.id,
            provider: "INTERNAL",
            metadata: {
              operation: "INTERNAL_FUND_TRANSFER",
              riskHold: true,
              requestedByUserId: user.id,
            },
          },
          select: {
            id: true, reference: true, type: true, status: true, amount: true,
            currencyCode: true, sourceAccountId: true, destinationAccountId: true,
            provider: true, createdAt: true,
          },
        });

        const riskAnalysisRecord = await tx.riskAnalysis.create({
          data: {
            transactionId: transaction.id,
            riskScore: riskAssessment!.score,
            riskLevel: riskAssessment!.level,
            decision: riskAssessment!.decision,
            reviewStatus: "PENDING",
            reasons: riskAssessment!.reasons as unknown as Prisma.InputJsonValue,
            engineVersion: riskAssessment!.engineVersion,
          },
        });

        // Surface the preventive Phase 32 hold in the shared fraud work queue.
        // The alert is operational evidence only; the risk engine already made
        // the pre-ledger hold decision above.
        const phase32Alert = await tx.fraudAlert.create({
          data: {
            dedupeKey: `phase32-risk:${transaction.id}`,
            transactionId: transaction.id,
            accountId: preflightSender.id,
            userId: preflightSender.user_id,
            source: "PHASE32_RULE",
            severity: "HIGH",
            status: "OPEN",
            riskScore: riskAssessment!.score,
            title: "Transfer held for security review",
            description: "A preventive risk assessment placed this transfer on hold before ledger posting.",
            evidence: {
              riskAnalysisId: riskAnalysisRecord.id,
              engineVersion: riskAssessment!.engineVersion,
              internalReasons: riskAssessment!.reasons as unknown as Prisma.InputJsonValue,
            },
          },
        });
        await tx.fraudAlertAudit.create({
          data: {
            fraudAlertId: phase32Alert.id,
            action: "ALERT_CREATED",
            toStatus: "OPEN",
            comment: "Created from a preventive Phase 32 risk hold.",
          },
        });

        // Customer-safe explanation is written in the same DB transaction as
        // the hold, risk record and operational alert.
        await createDecisionExplanationWithClient(tx, {
          transactionId: transaction.id,
          customerId: preflightSender.user_id,
          phase: "PHASE32",
          source: "PHASE32_RISK_ENGINE",
          decision: "ON_HOLD",
          riskAnalysisId: riskAnalysisRecord.id,
          fraudAlertId: phase32Alert.id,
        });

        await writeAuditLog({
          userId: user.id,
          action: "TRANSFER_HELD_FOR_RISK_REVIEW",
          resource: "TRANSACTION",
          resourceId: transaction.id,
          description: `Transfer ${transaction.reference} was held for manual risk review.`,
          ...auditContext,
          metadata: {
            riskScore: riskAssessment!.score,
            riskLevel: riskAssessment!.level,
            reasons: riskAssessment!.reasons,
            senderAccount: input.senderAccount,
            receiverAccount: input.receiverAccount,
            amount: amount.toString(),
            currencyCode: currency.code,
          },
        }, tx);

        if (idempotencyRecordId) {
          const completion = await tx.idempotencyRecord.updateMany({
            where: { id: idempotencyRecordId, userId: user.id, responseStatus: null },
            data: {
              responseStatus: 202,
              responseBody: {
                message: "Transfer is on hold pending risk review",
                transaction: { ...transaction, amount: transaction.amount.toString() },
              },
            },
          });
          if (completion.count !== 1) {
            throw new AppError("Unable to complete idempotency record", 409, ErrorCode.CONFLICT);
          }
        }

        await tx.outboxEvent.create({
          data: {
            eventType: "NOTIFICATION_REQUESTED",
            payload: {
              userId: user.id,
              notificationType: "SECURITY_ALERT",
              title: "Transfer under review",
              message: "Your transfer is temporarily on hold for a security review. No money has been moved.",
              metadata: { transactionId: transaction.id, reference: transaction.reference },
            },
          },
        });

        return transaction;
      });

      return {
        held: true as const,
        transaction: { ...held, amount: held.amount.toString() },
        risk: riskAssessment,
        senderAccount: input.senderAccount,
        receiverAccount: input.receiverAccount,
        amount: amount.toString(),
        currency: currency.code,
      };
    }
  }

  const transactionCallStart = performance.now();

  perfLog("transaction requested", {
    perfTransferId,
    senderAccount: input.senderAccount,
    receiverAccount: input.receiverAccount,
    amount: amount.toString(),
    currency: currency.code,
  });

  try {
    const result = await prisma.$transaction(
      async (tx) => {
        const callbackStart = performance.now();

        perfLog("transaction callback started", {
          perfTransferId,
          waitBeforeCallbackMs: Number(
            (
              callbackStart -
              transactionCallStart
            ).toFixed(2),
          ),
        });

        /*
         * 1. Authoritative account locks
         *
         * Lock order remains deterministic.
         * Account -> AccountBalance protocol is preserved.
         */

        const accountLockStart = performance.now();

        const orderedAccounts = [
          input.senderAccount,
          input.receiverAccount,
        ].sort();

        const lockedAccounts = await lockAccountsByNumber(
          tx,
          orderedAccounts,
        );

        perfLog(
          "both account share locks completed",
          {
            perfTransferId,
            durationMs: Number(
              (
                performance.now() -
                accountLockStart
              ).toFixed(2),
            ),
          },
        );

        const sender = lockedAccounts.find(
          (account) =>
            account.account_number ===
            input.senderAccount,
        );

        const receiver = lockedAccounts.find(
          (account) =>
            account.account_number ===
            input.receiverAccount,
        );

        /*
         * These checks remain inside because the
         * transactional account state is authoritative.
         */

        if (!sender) {
          throw new AppError(
            "Account not found",
            404,
            ErrorCode.RESOURCE_NOT_FOUND,
          );
        }

        if (!receiver) {
          throw new AppError(
            "Account not found",
            404,
            ErrorCode.RESOURCE_NOT_FOUND,
          );
        }

        if (sender.id === receiver.id) {
          throw new AppError(
            "Sender and receiver accounts must be different",
            400,
            ErrorCode.BAD_REQUEST,
          );
        }

        /*
         * 2. Transactional authorization re-check
         */

        if (
          user.role === "CUSTOMER" &&
          sender.user_id !== user.id
        ) {
          throw new AppError(
            "You do not have permission to transfer from this account",
            403,
            ErrorCode.FORBIDDEN,
          );
        }

        if (
          user.role !== "CUSTOMER" &&
          user.role !== "ADMIN"
        ) {
          throw new AppError(
            "You do not have permission to perform a fund transfer",
            403,
            ErrorCode.FORBIDDEN,
          );
        }

        /*
         * 3. Transactional account status re-check
         */

        if (sender.status !== "ACTIVE") {
          throw new AppError(
            "Sender account is not active",
            409,
            ErrorCode.CONFLICT,
          );
        }

        if (receiver.status !== "ACTIVE") {
          throw new AppError(
            "Receiver account is not active",
            409,
            ErrorCode.CONFLICT,
          );
        }

        /*
         * 4. Lock both balances in one SQL query
         */

        const balanceReadStart = performance.now();

        const lockedBalances = await lockBalances(
          tx,
          [sender.id, receiver.id],
          currency.code,
        );

        const senderBalance =
          lockedBalances.get(sender.id) ?? null;

        const receiverBalance =
          lockedBalances.get(receiver.id) ?? null;

        perfLog("both balances locked", {
          perfTransferId,
          durationMs: Number(
            (
              performance.now() -
              balanceReadStart
            ).toFixed(2),
          ),
        });

        if (!senderBalance) {
          throw new AppError(
            `Sender does not have a ${currency.code} balance`,
            409,
            ErrorCode.CONFLICT,
          );
        }

        if (!receiverBalance) {
          throw new AppError(
            `Receiver does not have a ${currency.code} balance`,
            409,
            ErrorCode.CONFLICT,
          );
        }

        /*
         * Admin approval is bound to the original held transaction. Lock and
         * verify it in this same financial transaction so duplicate reviews
         * cannot execute the transfer twice.
         */
        if (riskApproval) {
          const heldRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
            SELECT id, status FROM transactions WHERE id = ${riskApproval.heldTransactionId} FOR UPDATE
          `;
          if (!heldRows[0] || heldRows[0].status !== "ON_HOLD") {
            throw new AppError("Held transfer is no longer pending review", 409, ErrorCode.CONFLICT);
          }
          const heldDetails = await tx.transaction.findUnique({
            where: { id: riskApproval.heldTransactionId },
            select: { sourceAccountId: true, destinationAccountId: true, amount: true, currencyCode: true, riskAnalysis: { select: { reviewStatus: true } } },
          });
          if (
            !heldDetails ||
            heldDetails.sourceAccountId !== sender.id ||
            heldDetails.destinationAccountId !== receiver.id ||
            !heldDetails.amount.equals(amount) ||
            heldDetails.currencyCode !== currency.code ||
            heldDetails.riskAnalysis?.reviewStatus !== "PENDING"
          ) {
            throw new AppError("Approved transfer details do not match the held transfer", 409, ErrorCode.CONFLICT);
          }
        }

        const closeHeldReview = async (
          executed: { id: string; reference: string },
          executedDecision: "APPROVED" | "PROCESSING",
        ): Promise<void> => {
          if (!riskApproval) return;
          await tx.transaction.update({
            where: { id: riskApproval.heldTransactionId },
            data: { status: "CANCELLED" },
          });
          const heldRisk = await tx.riskAnalysis.update({
            where: { transactionId: riskApproval.heldTransactionId },
            data: { reviewStatus: "APPROVED" },
          });
          const executedRisk = await tx.riskAnalysis.create({
            data: {
              transactionId: executed.id,
              riskScore: heldRisk.riskScore,
              riskLevel: heldRisk.riskLevel,
              decision: "HOLD",
              reviewStatus: "APPROVED",
              reasons: heldRisk.reasons as Prisma.InputJsonValue,
              engineVersion: heldRisk.engineVersion,
            },
          });
          await createDecisionExplanationWithClient(tx, {
            transactionId: executed.id,
            customerId: sender.user_id,
            phase: "PHASE32",
            source: "MANUAL_REVIEW",
            decision: executedDecision,
            riskAnalysisId: executedRisk.id,
            reasons: heldRisk.reasons,
            actorType: "ADMIN",
            actorId: riskApproval.reviewerId,
          });
          const phase32Alert = await tx.fraudAlert.findFirst({
            where: { transactionId: riskApproval.heldTransactionId, source: "PHASE32_RULE" },
          });
          if (phase32Alert && phase32Alert.status !== "FALSE_POSITIVE") {
            await tx.fraudAlert.update({ where: { id: phase32Alert.id }, data: { status: "FALSE_POSITIVE", resolvedAt: new Date() } });
            await tx.fraudAlertAudit.create({
              data: { fraudAlertId: phase32Alert.id, actorId: riskApproval.reviewerId, action: "STATUS_CHANGED", fromStatus: phase32Alert.status, toStatus: "FALSE_POSITIVE", comment: riskApproval.comment ?? "Transfer approved after manual review." },
            });
          }
          await createDecisionExplanationWithClient(tx, {
            transactionId: riskApproval.heldTransactionId,
            customerId: sender.user_id,
            phase: "PHASE32",
            source: "MANUAL_REVIEW",
            decision: "CANCELLED",
            riskAnalysisId: heldRisk.id,
            ...(phase32Alert ? { fraudAlertId: phase32Alert.id } : {}),
          });
          await tx.riskReview.create({
            data: {
              riskAnalysisId: heldRisk.id,
              reviewerId: riskApproval.reviewerId,
              decision: "APPROVED",
              ...(riskApproval.comment !== undefined ? { comment: riskApproval.comment } : {}),
              ...(auditContext.requestId !== undefined ? { requestId: auditContext.requestId } : {}),
            },
          });
          await writeAuditLog({
            userId: riskApproval.reviewerId,
            action: "RISK_TRANSFER_APPROVED",
            resource: "TRANSACTION",
            resourceId: riskApproval.heldTransactionId,
            description: executedDecision === "APPROVED"
              ? `Held transfer approved and executed as ${executed.reference}.`
              : `Held transfer approved; ${executed.reference} awaits daily-limit approval.`,
            ...auditContext,
            metadata: { executedTransactionId: executed.id, comment: riskApproval.comment ?? null },
          }, tx);
        };

        /*
         * 5. Enforce the daily outgoing transfer limit.
         * The sender's balance row is already locked FOR UPDATE, so another
         * transfer/withdrawal from this account must wait until this
         * transaction commits or rolls back before calculating its total.
         */
        const requiresDailyLimitApproval = await assertDailyTransferLimit(tx, {
          accountId: sender.id,
          currencyCode: currency.code,
          amount,
          onExceeded: "REQUIRE_APPROVAL",
          ...(riskApproval
            ? { excludeTransactionId: riskApproval.heldTransactionId }
            : {}),
        });

        // An admin can approve a held transfer long after the customer was
        // blocked. The daily-limit check has already locked this user row.
        await assertCustomerActive(tx, sender.user_id);

        if (requiresDailyLimitApproval) {
          // Reserve funds immediately: available -> locked. This transaction
          // remains in PENDING and consumes daily customer capacity.
          const reserve = await tx.accountBalance.updateMany({
            where: {
              id: senderBalance.id,
              availableBalance: { gte: amount },
            },
            data: {
              availableBalance: { decrement: amount },
              lockedBalance: { increment: amount },
            },
          });
          if (reserve.count !== 1) {
            throw new AppError("Insufficient available balance to reserve transfer", 409, ErrorCode.INSUFFICIENT_BALANCE);
          }

          const pending = await tx.transaction.create({
            data: {
              reference: `TRF-APR-${randomUUID()}`,
              type: "INTERNAL_TRANSFER",
              status: "PENDING",
              amount,
              currencyCode: currency.code,
              sourceAccountId: sender.id,
              destinationAccountId: receiver.id,
              provider: "INTERNAL",
              metadata: {
                operation: "INTERNAL_FUND_TRANSFER",
                dailyLimitApprovalRequired: true,
                reservedAmount: amount.toString(),
                requestedByUserId: user.id,
                dailyLimitBdt: env.transactionLimits.dailyTransferLimit,
              },
            },
            select: {
              id: true, reference: true, type: true, status: true, amount: true,
              currencyCode: true, sourceAccountId: true, destinationAccountId: true,
              provider: true, createdAt: true,
            },
          });

          await writeAuditLog({
            userId: user.id,
            action: "TRANSFER_SUBMITTED_FOR_DAILY_LIMIT_APPROVAL",
            resource: "TRANSACTION",
            resourceId: pending.id,
            description: `Transfer ${pending.reference} reserved and submitted for admin approval because the customer daily limit was exceeded.`,
            ...auditContext,
            metadata: {
              amount: amount.toString(),
              currencyCode: currency.code,
              senderAccount: sender.account_number,
              receiverAccount: receiver.account_number,
              fundsReserved: true,
            },
          }, tx);

          if (idempotencyRecordId) {
            const completion = await tx.idempotencyRecord.updateMany({
              where: { id: idempotencyRecordId, userId: user.id, responseStatus: null },
              data: {
                responseStatus: 202,
                responseBody: {
                  message: "Transfer submitted for admin approval; funds reserved.",
                  transaction: { ...pending, amount: pending.amount.toString() },
                },
              },
            });
            if (completion.count !== 1) {
              throw new AppError("Unable to complete idempotency record", 409, ErrorCode.CONFLICT);
            }
          }

          await tx.outboxEvent.create({
            data: {
              eventType: "NOTIFICATION_REQUESTED",
              payload: {
                userId: user.id,
                notificationType: "TRANSACTION",
                title: "Transfer pending approval",
                message: "Your transfer exceeds the daily limit and is awaiting admin approval. Funds have been reserved.",
                metadata: { transactionId: pending.id, reference: pending.reference },
              },
            },
          });

          // The held original must be closed in this same DB transaction,
          // otherwise it could be approved (and reserved) a second time.
          await closeHeldReview(pending, "PROCESSING");

          return {
            approvalRequired: true as const,
            transaction: { ...pending, amount: pending.amount.toString() },
            senderAccount: sender.account_number,
            receiverAccount: receiver.account_number,
            amount: amount.toString(),
            currency: currency.code,
          };
        }

        /*
         * 6. Authoritative balance check
         */

        if (
          senderBalance.availableBalance.lt(amount)
        ) {
          throw new AppError(
            "Insufficient balance",
            409,
            ErrorCode.INSUFFICIENT_BALANCE,
          );
        }

        /* 6. Debit */

        const debitStart = performance.now();

        const senderAfter = await updateBalance(
          tx,
          senderBalance,
          amount,
          "debit",
        );

        perfLog("sender debit completed", {
          perfTransferId,
          durationMs: Number(
            (
              performance.now() -
              debitStart
            ).toFixed(2),
          ),
        });

        throwIfTransferTestFailure(
          "AFTER_SENDER_DEBIT",
        );

        /* 7. Credit */

        const creditStart = performance.now();

        const receiverAfter = await updateBalance(
          tx,
          receiverBalance,
          amount,
          "credit",
        );

        perfLog("receiver credit completed", {
          perfTransferId,
          durationMs: Number(
            (
              performance.now() -
              creditStart
            ).toFixed(2),
          ),
        });

        throwIfTransferTestFailure(
          "AFTER_RECEIVER_CREDIT",
        );

        /* 8. Transaction record */

        const transactionCreateStart =
          performance.now();

        const transaction =
          await tx.transaction.create({
            data: {
              reference: `TRF-${randomUUID()}`,
              type: "INTERNAL_TRANSFER",
              status: "COMPLETED",
              amount,
              currencyCode: currency.code,
              sourceAccountId: sender.id,
              destinationAccountId: receiver.id,
              provider: "INTERNAL",
              metadata: {
                operation:
                  "INTERNAL_FUND_TRANSFER",
              },
            },
            select: {
              id: true,
              reference: true,
              type: true,
              status: true,
              amount: true,
              currencyCode: true,
              sourceAccountId: true,
              destinationAccountId: true,
              provider: true,
              createdAt: true,
            },
          });

        perfLog(
          "transaction record created",
          {
            perfTransferId,
            transactionId: transaction.id,
            durationMs: Number(
              (
                performance.now() -
                transactionCreateStart
              ).toFixed(2),
            ),
          },
        );

        throwIfTransferTestFailure(
          "AFTER_TRANSACTION_CREATION",
        );

        const riskAnalysisRecord = riskAssessment
          ? await tx.riskAnalysis.create({
              data: {
                transactionId: transaction.id,
                riskScore: riskAssessment.score,
                riskLevel: riskAssessment.level,
                decision: riskAssessment.decision,
                reviewStatus: "NOT_REQUIRED",
                reasons: riskAssessment.reasons as unknown as Prisma.InputJsonValue,
                engineVersion: riskAssessment.engineVersion,
              },
            })
          : null;

        /* 9. Ledger entries */

        const senderLedgerStart =
          performance.now();

        const senderLedgerEntry =
          await tx.ledgerEntry.create({
            data: {
              transactionId: transaction.id,
              accountId: sender.id,
              currencyCode: currency.code,
              entryType: "DEBIT",
              amount,
              balanceBefore:
                senderBalance.availableBalance,
              balanceAfter:
                senderAfter.availableBalance,
            },
            select: {
              id: true,
              accountId: true,
              entryType: true,
              amount: true,
              balanceBefore: true,
              balanceAfter: true,
              createdAt: true,
            },
          });

        perfLog(
          "sender ledger entry created",
          {
            perfTransferId,
            durationMs: Number(
              (
                performance.now() -
                senderLedgerStart
              ).toFixed(2),
            ),
          },
        );

        throwIfTransferTestFailure(
          "AFTER_FIRST_LEDGER_ENTRY",
        );

        const receiverLedgerStart =
          performance.now();

        const receiverLedgerEntry =
          await tx.ledgerEntry.create({
            data: {
              transactionId: transaction.id,
              accountId: receiver.id,
              currencyCode: currency.code,
              entryType: "CREDIT",
              amount,
              balanceBefore:
                receiverBalance.availableBalance,
              balanceAfter:
                receiverAfter.availableBalance,
            },
            select: {
              id: true,
              accountId: true,
              entryType: true,
              amount: true,
              balanceBefore: true,
              balanceAfter: true,
              createdAt: true,
            },
          });

        perfLog(
          "receiver ledger entry created",
          {
            perfTransferId,
            durationMs: Number(
              (
                performance.now() -
                receiverLedgerStart
              ).toFixed(2),
            ),
          },
        );

        throwIfTransferTestFailure(
          "AFTER_SECOND_LEDGER_ENTRY",
        );

        // Persist the non-HOLD Risk Engine decision atomically with the
        // completed transfer, risk analysis and ledger postings.
        if (riskAssessment && riskAnalysisRecord) {
          await createDecisionExplanationWithClient(tx, {
            transactionId: transaction.id,
            customerId: sender.user_id,
            phase: "PHASE32",
            source: "PHASE32_RISK_ENGINE",
            decision: "APPROVED",
            riskAnalysisId: riskAnalysisRecord.id,
            reasons: riskAssessment.reasons,
          });
        }

        /* 10. Transaction legs */

        const transactionLegStart =
          performance.now();

        await tx.transactionLeg.createMany({
          data: [
            {
              transactionId: transaction.id,
              accountId: sender.id,
              currencyCode: currency.code,
              entryType: "DEBIT",
              amount,
            },
            {
              transactionId: transaction.id,
              accountId: receiver.id,
              currencyCode: currency.code,
              entryType: "CREDIT",
              amount,
            },
          ],
        });

        perfLog(
          "transaction legs created",
          {
            perfTransferId,
            durationMs: Number(
              (
                performance.now() -
                transactionLegStart
              ).toFixed(2),
            ),
          },
        );

        /* 11. Audit */

        const auditStart = performance.now();

        await writeAuditLog(
          {
            userId: user.id,
            action: "TRANSFER_CREATED",
            resource: "TRANSACTION",
            resourceId: transaction.id,
            description:
              `Fund transfer ${transaction.reference} created from ` +
              `${sender.account_number} to ${receiver.account_number}`,
            ...auditContext,
            metadata: {
              operation: "INTERNAL_FUND_TRANSFER",
              senderAccount: sender.account_number,
              receiverAccount: receiver.account_number,
              amount: amount.toString(),
              currencyCode: currency.code,
              userRole: user.role,
            },
          },
          tx,
        );

        perfLog("audit log created", {
          perfTransferId,
          durationMs: Number(
            (
              performance.now() -
              auditStart
            ).toFixed(2),
          ),
        });

        throwIfTransferTestFailure(
          "AFTER_AUDIT_CREATION",
        );

        /*
         * 12. Prepare the existing service result.
         *
         * Keep this structure compatible with the
         * current controller and any existing callers.
         */

        const transferResult = {
          transaction: {
            ...transaction,
            amount: transaction.amount.toString(),
          },

          senderAccount: sender.account_number,

          receiverAccount: receiver.account_number,

          amount: amount.toString(),

          currency: currency.code,

          balance: {
            senderBefore:
              senderBalance.availableBalance.toString(),

            senderAfter:
              senderAfter.availableBalance.toString(),

            receiverBefore:
              receiverBalance.availableBalance.toString(),

            receiverAfter:
              receiverAfter.availableBalance.toString(),
          },

          ledgerEntries: [
            {
              ...senderLedgerEntry,
              amount:
                senderLedgerEntry.amount.toString(),
              balanceBefore:
                senderLedgerEntry.balanceBefore.toString(),
              balanceAfter:
                senderLedgerEntry.balanceAfter.toString(),
            },
            {
              ...receiverLedgerEntry,
              amount:
                receiverLedgerEntry.amount.toString(),
              balanceBefore:
                receiverLedgerEntry.balanceBefore.toString(),
              balanceAfter:
                receiverLedgerEntry.balanceAfter.toString(),
            },
          ],
        };

        /*
         * 13. Complete idempotency inside this transaction.
         *
         * If this update fails, throwing an error aborts
         * the transaction, rolling back the financial writes.
         */

        if (idempotencyRecordId) {
          throwIfTransferTestFailure(
            "BEFORE_IDEMPOTENCY_COMPLETION",
          );

          const responseData = {
            message:
              "Fund transfer completed successfully",
            transaction: transferResult.transaction,
          };

          const completion =
            await tx.idempotencyRecord.updateMany({
              where: {
                id: idempotencyRecordId,
                userId: user.id,
                responseStatus: null,
              },

              data: {
                responseStatus: 200,
                responseBody:
                  JSON.parse(
                    JSON.stringify(responseData),
                  ) as Prisma.InputJsonValue,
              },
            });

          if (completion.count !== 1) {
            throw new AppError(
              "Unable to complete idempotency record",
              409,
              ErrorCode.CONFLICT,
            );
          }
          throwIfTransferTestFailure(
               "AFTER_IDEMPOTENCY_COMPLETION",
          );
        }

        await closeHeldReview(transaction, "APPROVED");

        /*
         * Phase 23: transactional outbox.
         *
         * This event is committed atomically with the transfer, ledger,
         * idempotency record and audit log. Redis/queue availability does
         * not affect the financial transaction's commit path.
         */
        await tx.outboxEvent.create({
          data: {
            eventType: "TRANSFER_COMMITTED",
            payload: {
              transactionId: transferResult.transaction.id,
              actorUserId: user.id,
            },
          },
        });

        perfLog(
          "transaction callback completed",
          {
            perfTransferId,
            callbackDurationMs: Number(
              (
                performance.now() -
                callbackStart
              ).toFixed(2),
            ),
          },
        );

        return transferResult;
      },
    );

    perfLog(
      "transaction completed successfully",
      {
        perfTransferId,
        totalTransactionCallDurationMs:
          Number(
            (
              performance.now() -
              transactionCallStart
            ).toFixed(2),
          ),
      },
    );

    return result;
  } catch (error) {
    // Notify only actionable business failures; validation/authentication and
    // unexpected infrastructure errors should not generate noisy user alerts.
    if (
      error instanceof AppError &&
      (error.code === ErrorCode.INSUFFICIENT_BALANCE ||
        error.code === ErrorCode.TRANSACTION_LIMIT_EXCEEDED)
    ) {
      if (prisma.outboxEvent?.create) {
        try {
          await prisma.outboxEvent.create({
            data: {
              eventType: "NOTIFICATION_REQUESTED",
              payload: {
                userId: user.id,
                notificationType: "TRANSFER_FAILED",
                title: "Transfer unsuccessful",
                message: "Your transfer could not be completed. Review your available balance and transaction limits, then try again if appropriate.",
                metadata: {
                  failureCode: error.code,
                },
              },
            },
          });
        } catch (notificationError) {
          // Preserve the original financial-operation error if notification
          // persistence is temporarily unavailable.
          console.error("[transfer] unable to record failure notification", {
            userId: user.id,
            error: notificationError instanceof Error
              ? notificationError.message
              : String(notificationError),
          });
        }
      }
    }

    perfLog("transaction failed", {
      perfTransferId,
      totalTransactionCallDurationMs:
        Number(
          (
            performance.now() -
            transactionCallStart
          ).toFixed(2),
        ),
      errorName:
        error instanceof Error
          ? error.name
          : "UnknownError",
      errorMessage:
        error instanceof Error
          ? error.message
          : String(error),
    });

    throw error;
  }
};

/* Legacy authorization-only operation */

export const authorizeTransfer = async (
  sourceAccountId: string,
  destinationAccountId: string,
  userId: string,
  userRole: string,
) => {
  return getTransferAuthorizedAccounts(
    sourceAccountId,
    destinationAccountId,
    userId,
    userRole,
  );
};