import { assertAmountAuthority, withAmountAuthority } from "./amount-authority";
import { env } from "../../config/env";
import { Prisma } from "@prisma/client";
import { assertCustomerActive } from "../../utils/assertCustomerActive";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";

type Decision = "APPROVED" | "REJECTED";

type WithdrawalRow = {
  id: string;
  reference: string;
  type: string;
  status: string;
  amount: Prisma.Decimal;
  currency_code: string;
  source_account_id: string | null;
  expires_at: Date | null;
  metadata: unknown;
};

type BalanceRow = {
  id: string;
  available_balance: Prisma.Decimal;
  locked_balance: Prisma.Decimal;
};

const asMetadata = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};

const lockWithdrawal = async (
  tx: Prisma.TransactionClient,
  transactionId: string,
): Promise<WithdrawalRow> => {
  const rows = await tx.$queryRaw<WithdrawalRow[]>`
    SELECT
      id,
      reference,
      type,
      status,
      amount,
      currency_code,
      source_account_id,
      expires_at,
      metadata
    FROM transactions
    WHERE id = CAST(${transactionId} AS uuid)
    FOR UPDATE
  `;
  const row = rows[0];
  if (!row) {
    throw new AppError("Withdrawal not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  if (row.type !== "WITHDRAWAL" || !row.source_account_id) {
    throw new AppError("Transaction is not a withdrawal", 409, ErrorCode.CONFLICT);
  }
  return row;
};

const lockBalance = async (
  tx: Prisma.TransactionClient,
  accountId: string,
  currencyCode: string,
): Promise<BalanceRow> => {
  const rows = await tx.$queryRaw<BalanceRow[]>`
    SELECT id, available_balance, locked_balance
    FROM account_balances
    WHERE account_id = CAST(${accountId} AS uuid)
      AND currency_code = ${currencyCode}
    FOR UPDATE
  `;
  if (!rows[0]) {
    throw new AppError("Withdrawal account balance not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  return rows[0];
};

/**
 * Release a pending withdrawal. New requests use the LOCKED hold mode.
 * Older pending withdrawals were already debited by the previous release,
 * so those legacy requests are refunded directly to available balance.
 */
const releaseWithdrawalFunds = async (
  tx: Prisma.TransactionClient,
  row: WithdrawalRow,
  balance: BalanceRow,
): Promise<{ availableBefore: Prisma.Decimal; availableAfter: Prisma.Decimal; releasedFromLock: boolean }> => {
  const metadata = asMetadata(row.metadata);
  const lockedMode = metadata.withdrawalHoldMode === "LOCKED";

  if (lockedMode) {
    const update = await tx.accountBalance.updateMany({
      where: {
        id: balance.id,
        lockedBalance: { gte: row.amount },
      },
      data: {
        lockedBalance: { decrement: row.amount },
        availableBalance: { increment: row.amount },
      },
    });
    if (update.count !== 1) {
      throw new AppError("Locked balance is insufficient to release this withdrawal", 409, ErrorCode.CONFLICT);
    }
  } else {
    // Compatibility: legacy PENDING withdrawals have already reduced availableBalance.
    await tx.accountBalance.update({
      where: { id: balance.id },
      data: { availableBalance: { increment: row.amount } },
    });
  }

  const after = await tx.accountBalance.findUnique({
    where: { id: balance.id },
    select: { availableBalance: true },
  });
  if (!after) {
    throw new AppError("Account balance not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }

  await tx.ledgerEntry.create({
    data: {
      transactionId: row.id,
      accountId: row.source_account_id!,
      currencyCode: row.currency_code,
      entryType: "CREDIT",
      amount: row.amount,
      balanceBefore: balance.available_balance,
      balanceAfter: after.availableBalance,
    },
  });

  return {
    availableBefore: balance.available_balance,
    availableAfter: after.availableBalance,
    releasedFromLock: lockedMode,
  };
};

const recordDecision = async (
  tx: Prisma.TransactionClient,
  row: WithdrawalRow,
  adminUserId: string,
  decision: Decision | "EXPIRED",
  reason?: string,
  ipAddress?: string,
  userAgent?: string,
) => {
  await tx.auditLog.create({
    data: {
      userId: decision === "EXPIRED" ? null : adminUserId,
      action: decision === "APPROVED"
        ? "WITHDRAWAL_APPROVED"
        : decision === "REJECTED"
          ? "WITHDRAWAL_REJECTED"
          : "WITHDRAWAL_EXPIRED",
      entityType: "TRANSACTION",
      entityId: row.id,
      description: `Withdrawal ${row.reference} was ${decision.toLowerCase()}.`,
      ipAddress: ipAddress ?? null,
      userAgent: userAgent ?? null,
      metadata: {
        transactionId: row.id,
        reference: row.reference,
        amount: row.amount.toString(),
        currencyCode: row.currency_code,
        previousStatus: row.status,
        decision,
        reason: reason ?? null,
      },
    },
  });
};

/** PENDING = waiting for approval, PROCESSING = approved and waiting for payout. */
export const getAdminPendingWithdrawals = async (
  page: number,
  limit: number,
  status: "PENDING" | "PROCESSING" = "PENDING",
  adminUserId?: string,
) => {
  const skip = (page - 1) * limit;
  const where = { type: "WITHDRAWAL" as const, status };
  const [withdrawals, total] = await prisma.$transaction([
    prisma.transaction.findMany({
      where,
      skip,
      take: limit,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        reference: true,
        type: true,
        status: true,
        amount: true,
        currencyCode: true,
        sourceAccountId: true,
        expiresAt: true,
        createdAt: true,
        metadata: true,
        sourceAccount: {
          select: {
            id: true,
            accountNumber: true,
            accountType: true,
            user: { select: { id: true, name: true, email: true } },
          },
        },
      },
    }),
    prisma.transaction.count({ where }),
  ]);
  return {
    withdrawals: adminUserId
      ? await withAmountAuthority(prisma, adminUserId, withdrawals, env.withdrawal.superAdminMinBdt)
      : withdrawals,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const getAdminWithdrawalById = async (transactionId: string) => {
  const transaction = await prisma.transaction.findFirst({
    where: { id: transactionId, type: "WITHDRAWAL" },
    select: {
      id: true,
      reference: true,
      type: true,
      status: true,
      amount: true,
      currencyCode: true,
      sourceAccountId: true,
      expiresAt: true,
      reviewedBy: true,
      reviewedAt: true,
      withdrawalDecision: true,
      failureReason: true,
      createdAt: true,
      updatedAt: true,
      sourceAccount: {
        select: {
          id: true,
          accountNumber: true,
          accountType: true,
          user: { select: { id: true, name: true, email: true } },
        },
      },
    },
  });
  if (!transaction) {
    throw new AppError("Withdrawal not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  return transaction;
};

export const decideAdminWithdrawal = async (
  transactionId: string,
  decision: Decision,
  adminUserId: string,
  reason?: string,
  ipAddress?: string,
  userAgent?: string,
) => {
  const result = await prisma.$transaction(async (tx) => {
    const row = await lockWithdrawal(tx, transactionId);
    if (row.status !== "PENDING") {
      throw new AppError(`Withdrawal is no longer pending (status: ${row.status})`, 409, ErrorCode.CONFLICT);
    }

    // Maker-checker: whoever created a withdrawal cannot approve it.
    if (decision === "APPROVED") {
      // Rows created before requestedByUserId was stored are matched through
      // the creator's audit entry.
      const createdByApprover = asMetadata(row.metadata).requestedByUserId === adminUserId ||
        (await tx.auditLog.count({ where: { entityId: row.id, userId: adminUserId } })) > 0;
      if (createdByApprover) {
        throw new AppError("You cannot approve a withdrawal that you created", 403, ErrorCode.FORBIDDEN);
      }
    }

    const now = new Date();
    const isExpired = row.expires_at !== null && row.expires_at <= now;
    const actualDecision = isExpired ? "EXPIRED" : decision;
    if (actualDecision !== "EXPIRED") {
      await assertAmountAuthority(tx, adminUserId, { amount: row.amount, currencyCode: row.currency_code }, env.withdrawal.superAdminMinBdt);
    }
    const balance = await lockBalance(tx, row.source_account_id!, row.currency_code);

    if (actualDecision === "APPROVED") {
      // Rejecting stays possible, so a blocked customer's hold can be released.
      const owner = await tx.account.findUniqueOrThrow({
        where: { id: row.source_account_id! },
        select: { userId: true },
      });
      await assertCustomerActive(tx, owner.userId);
      const metadata: Record<string, unknown> = {
        ...asMetadata(row.metadata),
        withdrawalHoldMode: asMetadata(row.metadata).withdrawalHoldMode ?? "LEGACY_DEBITED",
        payoutStatus: "AWAITING_PAYOUT",
      };
      // The money stays locked until the payout is confirmed or fails.
      if (metadata.withdrawalHoldMode === "LOCKED") {
        if (balance.locked_balance.lt(row.amount)) {
          throw new AppError("Locked balance is insufficient to approve this withdrawal", 409, ErrorCode.CONFLICT);
        }
        metadata.fundsStillLocked = true;
      }

      await tx.transaction.update({
        where: { id: row.id },
        data: {
          status: "PROCESSING",
          reviewedBy: adminUserId,
          reviewedAt: now,
          withdrawalDecision: "APPROVED",
          failureReason: null,
          metadata: metadata as Prisma.InputJsonObject,
        },
      });
      await recordDecision(tx, row, adminUserId, "APPROVED", reason, ipAddress, userAgent);
      const approvedAccount = await tx.account.findUnique({
        where: { id: row.source_account_id! },
        select: { userId: true },
      });
      if (!approvedAccount) {
        throw new AppError("Withdrawal account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
      }
      await tx.outboxEvent.create({
        data: {
          eventType: "NOTIFICATION_REQUESTED",
          payload: {
            userId: approvedAccount.userId,
            notificationType: "WITHDRAWAL_SUCCESS",
            title: "Withdrawal approved",
            message: `Your withdrawal request ${row.reference} has been approved and is awaiting payout.`,
            metadata: { transactionId: row.id, reference: row.reference },
          },
        },
      });
      return { transactionId: row.id, status: "PROCESSING", expiredOnDecision: false };
    }

    const released = await releaseWithdrawalFunds(tx, row, balance);
    const nextStatus = actualDecision === "EXPIRED" ? "EXPIRED" : "REJECTED";
    await tx.transaction.update({
      where: { id: row.id },
      data: {
        status: nextStatus,
        reviewedBy: actualDecision === "EXPIRED" ? null : adminUserId,
        reviewedAt: actualDecision === "EXPIRED" ? null : now,
        withdrawalDecision: actualDecision === "REJECTED" ? "REJECTED" : null,
        failureReason: actualDecision === "REJECTED" ? (reason ?? "Rejected by administrator") : "Withdrawal request expired before review",
        metadata: {
          ...asMetadata(row.metadata),
          withdrawalRelease: actualDecision,
          releasedAt: now.toISOString(),
        } as Prisma.InputJsonObject,
      },
    });
    await recordDecision(tx, row, adminUserId, actualDecision, reason, ipAddress, userAgent);
    const account = await tx.account.findUnique({
      where: { id: row.source_account_id! },
      select: { userId: true },
    });
    if (!account) {
      throw new AppError("Withdrawal account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    await tx.outboxEvent.create({
      data: {
        eventType: "NOTIFICATION_REQUESTED",
        payload: {
          userId: account.userId,
          notificationType: "WITHDRAWAL_SUCCESS",
          title: actualDecision === "EXPIRED" ? "Withdrawal request expired" : "Withdrawal rejected",
          message: actualDecision === "EXPIRED"
            ? `Your withdrawal request ${row.reference} expired. The held funds have been returned to your available balance.`
            : `Your withdrawal request ${row.reference} was rejected. The held funds have been returned to your available balance.`,
          metadata: { transactionId: row.id, reference: row.reference, releasedAmount: row.amount.toString() },
        },
      },
    });
    return {
      transactionId: row.id,
      status: nextStatus,
      expiredOnDecision: isExpired,
      released,
    };
  });

  return {
    ...result,
    transaction: await getAdminWithdrawalById(result.transactionId),
  };
};

/**
 * Reconcile expired withdrawal holds. The transaction row is locked with
 * SKIP LOCKED so multiple worker instances can safely run this sweep.
 */
export const expirePendingWithdrawals = async (batchSize = 100): Promise<number> => {
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id
    FROM transactions
    WHERE type = 'WITHDRAWAL'
      AND status = 'PENDING'
      AND expires_at IS NOT NULL
      AND expires_at <= NOW()
    ORDER BY expires_at ASC
    LIMIT ${batchSize}
  `;
  let expiredCount = 0;
  for (const candidate of candidates) {
    const didExpire = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<WithdrawalRow[]>`
        SELECT id, reference, type, status, amount, currency_code,
               source_account_id, expires_at, metadata
        FROM transactions
        WHERE id = CAST(${candidate.id} AS uuid)
        FOR UPDATE SKIP LOCKED
      `;
      const row = rows[0];
      if (!row || row.status !== "PENDING" || !row.expires_at || row.expires_at > new Date()) {
        return false;
      }
      const balance = await lockBalance(tx, row.source_account_id!, row.currency_code);
      await releaseWithdrawalFunds(tx, row, balance);
      const now = new Date();
      await tx.transaction.update({
        where: { id: row.id },
        data: {
          status: "EXPIRED",
          failureReason: "Withdrawal request expired before review",
          metadata: {
            ...asMetadata(row.metadata),
            withdrawalRelease: "EXPIRED",
            releasedAt: now.toISOString(),
          } as Prisma.InputJsonObject,
        },
      });
      await recordDecision(tx, row, "", "EXPIRED");
      const account = await tx.account.findUnique({
        where: { id: row.source_account_id! },
        select: { userId: true },
      });
      if (!account) {
        throw new AppError("Withdrawal account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
      }
      await tx.outboxEvent.create({
        data: {
          eventType: "NOTIFICATION_REQUESTED",
          payload: {
            userId: account.userId,
            notificationType: "WITHDRAWAL_SUCCESS",
            title: "Withdrawal request expired",
            message: `Your withdrawal request ${row.reference} expired. The funds have been returned to your available balance.`,
            metadata: { transactionId: row.id, reference: row.reference },
          },
        },
      });
      return true;
    });
    if (didExpire) expiredCount += 1;
  }
  return expiredCount;
};

/**
 * Final step of an approved withdrawal. PAID removes the money for good;
 * FAILED returns it to the customer's available balance.
 */
export const settleAdminWithdrawalPayout = async (
  transactionId: string,
  outcome: "PAID" | "FAILED",
  adminUserId: string,
  details: { payoutReference?: string | undefined; reason?: string | undefined },
  ipAddress?: string,
  userAgent?: string,
) => {
  await prisma.$transaction(async (tx) => {
    const row = await lockWithdrawal(tx, transactionId);
    const metadata = asMetadata(row.metadata);
    if (row.status !== "PROCESSING" || metadata.payoutStatus !== "AWAITING_PAYOUT") {
      throw new AppError(`Withdrawal is not awaiting payout (status: ${row.status})`, 409, ErrorCode.CONFLICT);
    }
    if (outcome === "PAID" && metadata.requestedByUserId === adminUserId) {
      throw new AppError("You cannot complete a withdrawal that you created", 403, ErrorCode.FORBIDDEN);
    }
    const balance = await lockBalance(tx, row.source_account_id!, row.currency_code);
    // Withdrawals approved before this change already had the hold removed.
    const stillLocked = metadata.fundsStillLocked === true;

    if (stillLocked) {
      const updated = await tx.accountBalance.updateMany({
        where: { id: balance.id, lockedBalance: { gte: row.amount } },
        data: {
          lockedBalance: { decrement: row.amount },
          ...(outcome === "FAILED" ? { availableBalance: { increment: row.amount } } : {}),
        },
      });
      if (updated.count !== 1) throw new AppError("Locked balance is insufficient", 409, ErrorCode.CONFLICT);
    } else if (outcome === "FAILED") {
      await tx.accountBalance.update({ where: { id: balance.id }, data: { availableBalance: { increment: row.amount } } });
    }

    if (outcome === "FAILED") {
      await tx.ledgerEntry.create({
        data: {
          transactionId: row.id,
          accountId: row.source_account_id!,
          currencyCode: row.currency_code,
          entryType: "CREDIT",
          amount: row.amount,
          balanceBefore: balance.available_balance,
          balanceAfter: balance.available_balance.add(row.amount),
        },
      });
    }

    await tx.transaction.update({
      where: { id: row.id },
      data: {
        status: outcome === "PAID" ? "COMPLETED" : "FAILED",
        failureReason: outcome === "FAILED" ? (details.reason ?? "Payout failed") : null,
        metadata: {
          ...metadata,
          fundsStillLocked: false,
          payoutStatus: outcome,
          payoutReference: details.payoutReference ?? null,
          payoutSettledBy: adminUserId,
          payoutSettledAt: new Date().toISOString(),
        } as Prisma.InputJsonObject,
      },
    });

    await tx.auditLog.create({
      data: {
        userId: adminUserId,
        action: outcome === "PAID" ? "WITHDRAWAL_PAYOUT_COMPLETED" : "WITHDRAWAL_PAYOUT_FAILED",
        entityType: "TRANSACTION",
        entityId: row.id,
        description: `Withdrawal ${row.reference} payout ${outcome.toLowerCase()}.`,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        metadata: {
          amount: row.amount.toString(),
          currencyCode: row.currency_code,
          payoutReference: details.payoutReference ?? null,
          reason: details.reason ?? null,
        },
      },
    });

    const account = await tx.account.findUnique({ where: { id: row.source_account_id! }, select: { userId: true } });
    if (!account) throw new AppError("Withdrawal account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    await tx.outboxEvent.create({
      data: {
        eventType: "NOTIFICATION_REQUESTED",
        payload: {
          userId: account.userId,
          notificationType: "TRANSACTION",
          title: outcome === "PAID" ? "Withdrawal completed" : "Withdrawal failed",
          message: outcome === "PAID"
            ? `Your withdrawal ${row.reference} has been paid out.`
            : `Your withdrawal ${row.reference} could not be paid out. The funds are back in your available balance.`,
          metadata: { transactionId: row.id, reference: row.reference },
        },
      },
    });
  });
  return { transaction: await getAdminWithdrawalById(transactionId) };
};
