import { Prisma } from "@prisma/client";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { toBdt } from "../../transaction/services/transaction-limits.service";
import { depositConfig, getDepositPeriodStart } from "./deposit.config";

// Every deposit limit is a BDT value. Other currencies are converted with the
// active exchange rate before comparing.

export const assertDepositAmountWithinLimits = async (
  client: Prisma.TransactionClient,
  amount: Prisma.Decimal,
  currencyCode: string,
  maximumBdt: Prisma.Decimal,
  message: string,
): Promise<void> => {
  const amountBdt = await toBdt(client, currencyCode, amount);
  if (amountBdt.lt(depositConfig.minimum) || amountBdt.gt(maximumBdt)) {
    throw new AppError(message, 400, ErrorCode.TRANSACTION_LIMIT_EXCEEDED);
  }
};

export const assertDepositPeriodLimits = async (
  client: Prisma.TransactionClient,
  args: { userId: string; amount: Prisma.Decimal; currencyCode: string; demoOnly?: boolean },
): Promise<void> => {
  const now = new Date();
  const requestedBdt = await toBdt(client, args.currencyCode, args.amount);
  const periods = [
    { period: "day", limit: depositConfig.dailyLimit, label: "Daily" },
    { period: "month", limit: depositConfig.monthlyLimit, label: "Monthly" },
  ] as const;

  for (const { period, limit, label } of periods) {
    // The limit is per customer across all currencies, not one per currency.
    const rows = await client.depositRequest.groupBy({
      by: ["currencyCode"],
      where: {
        userId: args.userId,
        status: { notIn: ["FAILED", "EXPIRED", "CANCELLED", "REVERSED"] },
        createdAt: { gte: getDepositPeriodStart(now, period) },
        ...(args.demoOnly ? { kind: "DEMO" } : {}),
      },
      _sum: { amount: true },
    });
    let usedBdt = new Prisma.Decimal(0);
    for (const row of rows) {
      usedBdt = usedBdt.add(await toBdt(client, row.currencyCode, row._sum.amount ?? new Prisma.Decimal(0)));
    }
    if (usedBdt.add(requestedBdt).gt(limit)) {
      throw new AppError(
        `${label} deposit limit exceeded (limit ${limit.toString()} BDT equivalent)`,
        409,
        ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
      );
    }
  }
};
