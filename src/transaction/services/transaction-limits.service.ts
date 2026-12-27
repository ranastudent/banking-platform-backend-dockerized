import { Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { getDailyWindow } from "../policies/transaction-limits.policy";

/**
 * Limits are configured in BDT. Converts an amount with the active backend rate
 * and fails closed when there is no trustworthy rate.
 */
export const toBdt = async (
  tx: Prisma.TransactionClient,
  currencyCode: string,
  amount: Prisma.Decimal,
  now: Date = new Date(),
): Promise<Prisma.Decimal> => {
  if (currencyCode === "BDT") return amount;

  const findRate = (baseCurrency: string, quoteCurrency: string) =>
    tx.exchangeRate.findFirst({
      where: {
        baseCurrency,
        quoteCurrency,
        status: "ACTIVE",
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
      },
      orderBy: { version: "desc" },
      select: { rate: true },
    });

  const direct = await findRate(currencyCode, "BDT");
  if (direct) return amount.mul(direct.rate);

  const reverse = await findRate("BDT", currencyCode);
  if (reverse && !reverse.rate.isZero()) return amount.div(reverse.rate);

  throw new AppError(
    `No active exchange rate available to convert ${currencyCode} to BDT`,
    409,
    ErrorCode.CONFLICT,
  );
};

/**
 * Express a BDT limit in another currency, for display. Ceilings round down and
 * floors round up, so a shown value is never outside the real limit.
 */
export const fromBdt = async (
  tx: Prisma.TransactionClient,
  currencyCode: string,
  amountBdt: Prisma.Decimal,
  decimalPlaces: number,
  rounding: "up" | "down" = "down",
): Promise<Prisma.Decimal> => {
  if (currencyCode === "BDT") return amountBdt;
  const bdtPerUnit = await toBdt(tx, currencyCode, new Prisma.Decimal(1));
  return amountBdt
    .div(bdtPerUnit)
    .toDecimalPlaces(
      decimalPlaces,
      rounding === "up" ? Prisma.Decimal.ROUND_UP : Prisma.Decimal.ROUND_DOWN,
    );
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

  let currentUsageBdt = new Prisma.Decimal(0);
  for (const row of grouped) {
    const total = row._sum.amount ?? new Prisma.Decimal(0);
    currentUsageBdt = currentUsageBdt.add(await toBdt(tx, row.currencyCode, total, now));
  }

  const requestedAmountBdt = await toBdt(tx, args.currencyCode, args.amount, now);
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
  // The limit belongs to the customer, not to one account. Locking the customer
  // row serializes withdrawals made from different accounts at the same time.
  const owner = await tx.account.findUnique({
    where: { id: args.accountId },
    select: { userId: true },
  });
  if (!owner) throw new AppError("Account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${owner.userId}::uuid FOR NO KEY UPDATE`;
  const accounts = await tx.account.findMany({
    where: { userId: owner.userId },
    select: { id: true },
  });

  const now = args.now ?? new Date();
  const window = getDailyWindow(now, env.transactionLimits.timeZone);
  // Withdrawals debit the balance when created, so pending and processing
  // withdrawals reserve daily capacity as well as completed withdrawals.
  const grouped = await tx.transaction.groupBy({
    by: ["currencyCode"],
    where: {
      sourceAccountId: { in: accounts.map((account) => account.id) },
      type: "WITHDRAWAL",
      status: { in: ["PENDING", "PROCESSING", "COMPLETED"] },
      createdAt: { gte: window.start, lt: window.end },
    },
    _sum: { amount: true },
  });

  let currentTotal = new Prisma.Decimal(0);
  for (const row of grouped) {
    currentTotal = currentTotal.add(
      await toBdt(tx, row.currencyCode, row._sum.amount ?? new Prisma.Decimal(0), now),
    );
  }

  ensureDailyLimitNotExceeded(
    currentTotal,
    await toBdt(tx, args.currencyCode, args.amount, now),
    env.transactionLimits.dailyWithdrawalLimit,
    "Daily withdrawal limit (BDT equivalent)",
  );
};

/**
 * Per-exchange and per-day limits for customer currency exchange (BDT
 * equivalent). The caller must already hold the customer row lock.
 */
export const assertCustomerFxLimits = async (
  tx: Prisma.TransactionClient,
  args: { userId: string; currencyCode: string; amount: Prisma.Decimal; now?: Date },
): Promise<void> => {
  const now = args.now ?? new Date();
  const window = getDailyWindow(now, env.transactionLimits.timeZone);
  const requested = await toBdt(tx, args.currencyCode, args.amount, now);
  const maxAmount = new Prisma.Decimal(env.fx.maxAmountBdt);
  if (requested.gt(maxAmount)) {
    throw new AppError(
      `One exchange cannot exceed ${maxAmount.toString()} BDT equivalent without an FX approval`,
      409,
      ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
    );
  }

  const accounts = await tx.account.findMany({
    where: { userId: args.userId },
    select: { id: true },
  });
  // Exchanges covered by an FX approval do not use up the everyday allowance.
  const approved = await tx.foreignCurrencyRequest.findMany({
    where: { userId: args.userId, usedAt: { gte: window.start, lt: window.end } },
    select: { usedTransactionId: true },
  });
  const grouped = await tx.transaction.groupBy({
    by: ["currencyCode"],
    where: {
      id: { notIn: approved.flatMap((row) => row.usedTransactionId ?? []) },
      sourceAccountId: { in: accounts.map((account) => account.id) },
      type: "FX_CONVERSION",
      status: "COMPLETED",
      createdAt: { gte: window.start, lt: window.end },
    },
    _sum: { amount: true },
  });
  let used = new Prisma.Decimal(0);
  for (const row of grouped) {
    used = used.add(await toBdt(tx, row.currencyCode, row._sum.amount ?? new Prisma.Decimal(0), now));
  }
  ensureDailyLimitNotExceeded(
    used,
    requested,
    env.fx.dailyLimitBdt,
    "Daily currency exchange limit (BDT equivalent)",
  );
};
