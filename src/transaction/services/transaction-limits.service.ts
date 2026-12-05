import { Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { getDailyWindow } from "../policies/transaction-limits.policy";

/**
 * Daily limits are scoped to a source account, currency, and local business
 * day. Call these functions only after locking the account's balance row;
 * transfers and withdrawals already do so, serializing same-account writes.
 */
const getDailyOutgoingTotal = async (
  tx: Prisma.TransactionClient,
  args: {
    accountId: string;
    currencyCode: string;
    transactionTypes: Prisma.TransactionWhereInput["type"];
    statuses: Prisma.TransactionWhereInput["status"];
    now?: Date;
  },
): Promise<Prisma.Decimal> => {
  const window = getDailyWindow(
    args.now ?? new Date(),
    env.transactionLimits.timeZone,
  );

  const result = await tx.transaction.aggregate({
    where: {
      sourceAccountId: args.accountId,
      currencyCode: args.currencyCode,
      ...(args.transactionTypes !== undefined
        ? { type: args.transactionTypes }
        : {}),
      ...(args.statuses !== undefined ? { status: args.statuses } : {}),
      createdAt: {
        gte: window.start,
        lt: window.end,
      },
    },
    _sum: {
      amount: true,
    },
  });

  return result._sum?.amount ?? new Prisma.Decimal(0);
};

const ensureDailyLimitNotExceeded = (
  currentTotal: Prisma.Decimal,
  requestedAmount: Prisma.Decimal,
  configuredLimit: string,
  label: string,
): void => {
  const limit = new Prisma.Decimal(configuredLimit);
  const projectedTotal = currentTotal.add(requestedAmount);

  if (projectedTotal.gt(limit)) {
    throw new AppError(
      `${label} exceeded. Daily limit is ${limit.toString()} and current usage is ${currentTotal.toString()}.`,
      409,
      ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
    );
  }
};

/**
 * Customer-level cumulative daily transfer limit.
 * All of the customer's accounts and currencies are aggregated into BDT.
 * The customer row is locked to serialize transfers across different accounts
 * owned by the same customer (account-balance locks alone are insufficient).
 *
 * Active pending/held/processing transfer records consume daily capacity so
 * concurrent or approval-pending requests cannot bypass the limit.
 */
export const assertDailyTransferLimit = async (
  tx: Prisma.TransactionClient,
  args: {
    accountId: string;
    currencyCode: string;
    amount: Prisma.Decimal;
    now?: Date;
    onExceeded?: "REJECT" | "REQUIRE_APPROVAL";
    /**
     * When a previously held transfer is being approved, exclude that held
     * row from prior daily usage because the requested amount is being
     * evaluated for execution now. Otherwise its amount is counted twice.
     */
    excludeTransactionId?: string;
  },
): Promise<boolean> => {
  const now = args.now ?? new Date();
  const window = getDailyWindow(now, env.transactionLimits.timeZone);

  const sourceAccount = await tx.account.findUnique({
    where: { id: args.accountId },
    select: { userId: true },
  });

  if (!sourceAccount) {
    throw new AppError("Source account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }

  // A customer-level lock prevents simultaneous transfers from two different
  // accounts of the same customer from both consuming the same remaining limit.
  const lockedCustomer = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM users WHERE id = ${sourceAccount.userId}::uuid FOR UPDATE
  `;
  if (!lockedCustomer[0]) {
    throw new AppError("Customer not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }

  const customerAccounts = await tx.account.findMany({
    where: { userId: sourceAccount.userId },
    select: { id: true },
  });
  const accountIds = customerAccounts.map((account) => account.id);

  const grouped = await tx.transaction.groupBy({
    by: ["currencyCode"],
    where: {
      sourceAccountId: { in: accountIds },
      type: { in: ["INTERNAL_TRANSFER", "EXTERNAL_TRANSFER"] },
      // Include active statuses that reserve/consume capacity. Failed,
      // cancelled, rejected and expired transactions do not count.
      status: { in: ["PENDING", "ON_HOLD", "PROCESSING", "COMPLETED"] },
      ...(args.excludeTransactionId
        ? { id: { not: args.excludeTransactionId } }
        : {}),
      createdAt: { gte: window.start, lt: window.end },
    },
    _sum: { amount: true },
  });

  const toBdt = async (currencyCode: string, amount: Prisma.Decimal): Promise<Prisma.Decimal> => {
    if (currencyCode === "BDT") return amount;

    const direct = await tx.exchangeRate.findFirst({
      where: {
        baseCurrency: currencyCode,
        quoteCurrency: "BDT",
        status: "ACTIVE",
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      orderBy: { version: "desc" },
      select: { rate: true },
    });
    if (direct) return amount.mul(direct.rate);

    const reverse = await tx.exchangeRate.findFirst({
      where: {
        baseCurrency: "BDT",
        quoteCurrency: currencyCode,
        status: "ACTIVE",
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      orderBy: { version: "desc" },
      select: { rate: true },
    });
    if (reverse && !reverse.rate.isZero()) return amount.div(reverse.rate);

    // Fail closed: never allow a non-BDT transfer without a trustworthy
    // backend exchange rate for daily-limit conversion.
    throw new AppError(
      `No active exchange rate available to convert ${currencyCode} to BDT`,
      409,
      ErrorCode.CONFLICT,
    );
  };

  let currentUsageBdt = new Prisma.Decimal(0);
  for (const row of grouped) {
    const total = row._sum.amount ?? new Prisma.Decimal(0);
    currentUsageBdt = currentUsageBdt.add(await toBdt(row.currencyCode, total));
  }

  const requestedAmountBdt = await toBdt(args.currencyCode, args.amount);
  const limit = new Prisma.Decimal(env.transactionLimits.dailyTransferLimit);
  const exceeds = currentUsageBdt.add(requestedAmountBdt).gt(limit);
  if (exceeds && args.onExceeded !== "REQUIRE_APPROVAL") {
    ensureDailyLimitNotExceeded(
      currentUsageBdt,
      requestedAmountBdt,
      env.transactionLimits.dailyTransferLimit,
      "Customer daily transfer limit (BDT equivalent)",
    );
  }
  return exceeds;
};

export const assertDailyWithdrawalLimit = async (
  tx: Prisma.TransactionClient,
  args: {
    accountId: string;
    currencyCode: string;
    amount: Prisma.Decimal;
    now?: Date;
  },
): Promise<void> => {
  const currentTotal = await getDailyOutgoingTotal(tx, {
    accountId: args.accountId,
    currencyCode: args.currencyCode,
    transactionTypes: {
      in: ["WITHDRAWAL"],
    },
    // Withdrawals debit the balance when created, so pending and processing
    // withdrawals reserve daily capacity as well as completed withdrawals.
    statuses: {
      in: ["PENDING", "PROCESSING", "COMPLETED"],
    },
    ...(args.now !== undefined ? { now: args.now } : {}),
  });

  ensureDailyLimitNotExceeded(
    currentTotal,
    args.amount,
    env.transactionLimits.dailyWithdrawalLimit,
    "Daily withdrawal limit",
  );
};
