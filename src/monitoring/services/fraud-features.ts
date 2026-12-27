import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { env } from "../../config/env";
import { toBdt } from "../../transaction/services/transaction-limits.service";

const OUTGOING = ["INTERNAL_TRANSFER", "EXTERNAL_TRANSFER", "WITHDRAWAL"] as const;
const DAY_MS = 86_400_000;

/** The nine inputs of the pre-trained model (schema "v1"). */
export interface FraudFeatures {
  amount: number;
  txn_count_1h: number;
  amount_sum_1h: number;
  txn_count_24h: number;
  amount_ratio_24h: number;
  foreign: number;
  night: number;
  risky_mcc: number;
  seconds_since_last: number;
}

/** BDT per unit of the model's amount scale: the model never saw BDT sized numbers. */
const bdtPerUnit = () => {
  const value = Number(process.env.FRAUD_MODEL_BDT_PER_UNIT ?? 120);
  return Number.isFinite(value) && value > 0 ? value : 120;
};

const toModelAmount = async (currencyCode: string, amount: Prisma.Decimal) =>
  Number(await toBdt(prisma, currencyCode, amount)) / bdtPerUnit();

/**
 * Features of one outgoing transaction as they were when it was made: only
 * earlier transactions count, so scoring it later gives the same answer.
 * Returns null for money coming in, which this model does not judge.
 */
export const buildFraudFeatures = async (transactionId: string): Promise<FraudFeatures | null> => {
  const current = await prisma.transaction.findUnique({
    where: { id: transactionId },
    select: { type: true, amount: true, currencyCode: true, sourceAccountId: true, createdAt: true },
  });
  if (!current?.sourceAccountId || !(OUTGOING as readonly string[]).includes(current.type)) return null;

  const at = current.createdAt.getTime();
  const earlier = { sourceAccountId: current.sourceAccountId, type: { in: [...OUTGOING] }, id: { not: transactionId } };
  const [lastDay, previous] = await Promise.all([
    prisma.transaction.findMany({
      where: { ...earlier, createdAt: { gte: new Date(at - DAY_MS), lt: current.createdAt } },
      select: { amount: true, currencyCode: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 500,
    }),
    prisma.transaction.findFirst({
      where: { ...earlier, createdAt: { lt: current.createdAt } },
      select: { createdAt: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const history = await Promise.all(
    lastDay.map(async (row) => ({ at: row.createdAt.getTime(), amount: await toModelAmount(row.currencyCode, row.amount) })),
  );
  const lastHour = history.filter((row) => row.at >= at - 3_600_000);
  const sum = (rows: typeof history) => rows.reduce((total, row) => total + row.amount, 0);
  const amount = await toModelAmount(current.currencyCode, current.amount);
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: env.transactionLimits.timeZone, hour: "2-digit", hourCycle: "h23" })
      .format(current.createdAt),
  );

  return {
    amount,
    txn_count_1h: lastHour.length,
    amount_sum_1h: sum(lastHour),
    txn_count_24h: history.length,
    amount_ratio_24h: history.length && sum(history) > 0 ? amount / (sum(history) / history.length) : 1,
    foreign: 0, // no location data in this application
    night: hour < 6 ? 1 : 0,
    risky_mcc: 0, // no merchant categories in this application
    seconds_since_last: previous ? Math.min((at - previous.createdAt.getTime()) / 1000, 86_400) : 86_400,
  };
};
