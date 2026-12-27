import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { writeAuditLog } from "../../audit/audit.service";
import { assertCustomerActive } from "../../utils/assertCustomerActive";
import { env } from "../../config/env";
import { assertAmountAuthority, withAmountAuthority } from "./amount-authority";

export const listDailyLimitTransferApprovals = async (page = 1, limit = 20, adminUserId?: string) => {
  const ids = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM transactions
    WHERE type = 'INTERNAL_TRANSFER' AND status = 'PENDING'
      AND metadata->>'dailyLimitApprovalRequired' = 'true'
    ORDER BY created_at ASC
    LIMIT ${limit} OFFSET ${(page - 1) * limit}
  `;
  const totalRows = await prisma.$queryRaw<Array<{ count: bigint }>>`
    SELECT count(*)::bigint AS count FROM transactions
    WHERE type = 'INTERNAL_TRANSFER' AND status = 'PENDING'
      AND metadata->>'dailyLimitApprovalRequired' = 'true'
  `;
  const transactions = await prisma.transaction.findMany({
    where: { id: { in: ids.map((r) => r.id) } },
    include: {
      sourceAccount: { select: { accountNumber: true, userId: true, user: { select: { name: true, email: true } } } },
      destinationAccount: { select: { accountNumber: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const total = Number(totalRows[0]?.count ?? 0n);
  return {
    transactions: adminUserId
      ? await withAmountAuthority(prisma, adminUserId, transactions, env.riskReview.superAdminMinBdt)
      : transactions,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

export const decideDailyLimitTransfer = async (
  transactionId: string,
  adminId: string,
  decision: "APPROVED" | "REJECTED",
  comment: string,
  auditContext: { requestId?: string; ipAddress?: string; userAgent?: string } = {},
) => prisma.$transaction(async (tx) => {
  const locked = await tx.$queryRaw<Array<{ id: string; status: string; metadata: unknown }>>`
    SELECT id, status, metadata FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE
  `;
  const row = locked[0];
  if (!row) throw new AppError("Transfer approval request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (row.status !== "PENDING" || (row.metadata as Record<string, unknown>)?.dailyLimitApprovalRequired !== true) {
    throw new AppError("Transfer is not pending daily-limit approval", 409, ErrorCode.CONFLICT);
  }

  const transaction = await tx.transaction.findUnique({
    where: { id: transactionId },
    select: {
      id: true, reference: true, amount: true, currencyCode: true, sourceAccountId: true,
      destinationAccountId: true, metadata: true,
      sourceAccount: { select: { userId: true, status: true } },
      destinationAccount: { select: { status: true } },
    },
  });
  if (
    !transaction?.sourceAccountId ||
    !transaction.destinationAccountId ||
    !transaction.sourceAccount ||
    !transaction.destinationAccount
  ) {
    throw new AppError("Transfer account details are missing", 409, ErrorCode.CONFLICT);
  }
  if (transaction.sourceAccount.userId === adminId) {
    throw new AppError("An admin cannot approve or reject their own transfer", 403, ErrorCode.FORBIDDEN);
  }

  await assertAmountAuthority(tx, adminId, transaction, env.riskReview.superAdminMinBdt);

  // Lock both rows BEFORE reading them, so the ledger records the real
  // before/after amounts. Same lock order as a normal transfer (account_id).
  const lockedBalances = await tx.$queryRaw<Array<{
    id: string; accountId: string; availableBalance: Prisma.Decimal; lockedBalance: Prisma.Decimal;
  }>>`
    SELECT id, account_id AS "accountId",
           available_balance AS "availableBalance", locked_balance AS "lockedBalance"
    FROM account_balances
    WHERE account_id IN (${transaction.sourceAccountId}::uuid, ${transaction.destinationAccountId}::uuid)
      AND currency_code = ${transaction.currencyCode}
    ORDER BY account_id
    FOR UPDATE
  `;
  const sourceBalance = lockedBalances.find((row) => row.accountId === transaction.sourceAccountId);
  const destinationBalance = lockedBalances.find((row) => row.accountId === transaction.destinationAccountId);
  if (!sourceBalance || !destinationBalance) throw new AppError("Transfer balance record is missing", 409, ErrorCode.CONFLICT);

  if (decision === "APPROVED") {
    await assertCustomerActive(tx, transaction.sourceAccount.userId);
    if (transaction.sourceAccount.status !== "ACTIVE" || transaction.destinationAccount.status !== "ACTIVE") {
      throw new AppError("Source or destination account is not active", 409, ErrorCode.CONFLICT);
    }
    const sourceUpdate = await tx.accountBalance.updateMany({
      where: { id: sourceBalance.id, lockedBalance: { gte: transaction.amount } },
      data: { lockedBalance: { decrement: transaction.amount } },
    });
    if (sourceUpdate.count !== 1) throw new AppError("Reserved funds are no longer available", 409, ErrorCode.CONFLICT);

    await tx.accountBalance.update({
      where: { id: destinationBalance.id },
      data: { availableBalance: { increment: transaction.amount } },
    });

    const sourceBefore = sourceBalance.availableBalance.add(sourceBalance.lockedBalance);
    const sourceAfter = sourceBefore.sub(transaction.amount);
    const destinationAfter = destinationBalance.availableBalance.add(transaction.amount);
    await tx.ledgerEntry.createMany({
      data: [
        { transactionId, accountId: transaction.sourceAccountId, currencyCode: transaction.currencyCode, entryType: "DEBIT", amount: transaction.amount, balanceBefore: sourceBefore, balanceAfter: sourceAfter },
        { transactionId, accountId: transaction.destinationAccountId, currencyCode: transaction.currencyCode, entryType: "CREDIT", amount: transaction.amount, balanceBefore: destinationBalance.availableBalance, balanceAfter: destinationAfter },
      ],
    });
    await tx.transactionLeg.createMany({
      data: [
        { transactionId, accountId: transaction.sourceAccountId, currencyCode: transaction.currencyCode, entryType: "DEBIT", amount: transaction.amount },
        { transactionId, accountId: transaction.destinationAccountId, currencyCode: transaction.currencyCode, entryType: "CREDIT", amount: transaction.amount },
      ],
    });
  } else {
    const release = await tx.accountBalance.updateMany({
      where: { id: sourceBalance.id, lockedBalance: { gte: transaction.amount } },
      data: {
        lockedBalance: { decrement: transaction.amount },
        availableBalance: { increment: transaction.amount },
      },
    });
    if (release.count !== 1) throw new AppError("Reserved funds could not be released", 409, ErrorCode.CONFLICT);
  }

  const updated = await tx.transaction.update({
    where: { id: transactionId },
    data: {
      status: decision === "APPROVED" ? "COMPLETED" : "REJECTED",
      reviewedBy: adminId,
      reviewedAt: new Date(),
      metadata: {
        ...(transaction.metadata as Record<string, Prisma.JsonValue>),
        approvalDecision: decision,
        approvalComment: comment,
        approvalReviewedBy: adminId,
        fundsReleased: decision === "REJECTED",
        fundsExecuted: decision === "APPROVED",
      },
    },
    select: { id: true, reference: true, status: true, amount: true, currencyCode: true, reviewedBy: true, reviewedAt: true },
  });

  await writeAuditLog({
    userId: adminId,
    action: decision === "APPROVED" ? "DAILY_LIMIT_TRANSFER_APPROVED" : "DAILY_LIMIT_TRANSFER_REJECTED",
    resource: "TRANSACTION",
    resourceId: transactionId,
    description: `Daily-limit transfer ${transaction.reference} was ${decision.toLowerCase()} by an administrator.`,
    ...auditContext,
    metadata: { decision, comment, amount: transaction.amount.toString(), currencyCode: transaction.currencyCode, reservedFunds: true },
  }, tx);
  return { ...updated, amount: updated.amount.toString() };
});


export const cancelPendingDailyLimitTransfer = async (
  transactionId: string,
  customerId: string,
  auditContext: { requestId?: string; ipAddress?: string; userAgent?: string } = {},
) => prisma.$transaction(async (tx) => {
  const locked = await tx.$queryRaw<Array<{ id: string; status: string; metadata: unknown }>>`
    SELECT id, status, metadata FROM transactions WHERE id = ${transactionId}::uuid FOR UPDATE
  `;
  const row = locked[0];
  if (!row) throw new AppError("Transfer not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (row.status !== "PENDING" || (row.metadata as Record<string, unknown>)?.dailyLimitApprovalRequired !== true) {
    throw new AppError("Only pending daily-limit approval transfers can be cancelled", 409, ErrorCode.CONFLICT);
  }
  const transaction = await tx.transaction.findUnique({
    where: { id: transactionId },
    select: { id: true, reference: true, amount: true, currencyCode: true, sourceAccountId: true, metadata: true, sourceAccount: { select: { userId: true } } },
  });
  if (!transaction?.sourceAccountId || transaction.sourceAccount?.userId !== customerId) {
    throw new AppError("Transfer not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  const balance = await tx.accountBalance.findUnique({
    where: { accountId_currencyCode: { accountId: transaction.sourceAccountId, currencyCode: transaction.currencyCode } },
    select: { id: true },
  });
  if (!balance) throw new AppError("Reserved balance record is missing", 409, ErrorCode.CONFLICT);
  const released = await tx.accountBalance.updateMany({
    where: { id: balance.id, lockedBalance: { gte: transaction.amount } },
    data: { lockedBalance: { decrement: transaction.amount }, availableBalance: { increment: transaction.amount } },
  });
  if (released.count !== 1) throw new AppError("Reserved funds could not be released", 409, ErrorCode.CONFLICT);
  const updated = await tx.transaction.update({
    where: { id: transactionId },
    data: { status: "CANCELLED", metadata: { ...(transaction.metadata as Record<string, Prisma.JsonValue>), cancelledByCustomerId: customerId, fundsReleased: true } },
    select: { id: true, reference: true, status: true, amount: true, currencyCode: true },
  });
  await writeAuditLog({
    userId: customerId,
    action: "DAILY_LIMIT_TRANSFER_CANCELLED",
    resource: "TRANSACTION",
    resourceId: transactionId,
    description: `Pending transfer ${transaction.reference} was cancelled by the customer and reserved funds were released.`,
    ...auditContext,
    metadata: { amount: transaction.amount.toString(), currencyCode: transaction.currencyCode, fundsReleased: true },
  }, tx);
  return { ...updated, amount: updated.amount.toString() };
});
