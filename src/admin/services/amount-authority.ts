import { Prisma } from "@prisma/client";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { toBdt } from "../../transaction/services/transaction-limits.service";
import { findParty } from "./approval-authority";

type Client = Prisma.TransactionClient;
type Money = { amount: Prisma.Decimal; currencyCode: string };

/** True when only a super admin may decide this amount. */
export const needsSuperAdmin = async (client: Client, money: Money, minimumBdt: string): Promise<boolean> => {
  try {
    return (await toBdt(client, money.currencyCode, money.amount)).gte(minimumBdt);
  } catch (error) {
    // Without a rate the value is unknown, so only the highest authority may act.
    if (error instanceof AppError) return true;
    throw error;
  }
};

export const assertAmountAuthority = async (
  client: Client,
  adminUserId: string,
  money: Money,
  minimumBdt: string,
): Promise<void> => {
  if (!(await needsSuperAdmin(client, money, minimumBdt))) return;
  // Read from the database, never from the token, so a removed flag applies at once.
  if ((await findParty(client, adminUserId)).isSuperAdmin) return;
  throw new AppError(
    `Only a super admin can decide amounts of ${Number(minimumBdt).toLocaleString("en-US")} BDT or more`,
    403,
    ErrorCode.FORBIDDEN,
  );
};

/** Adds what the signed-in admin may do to each row of an approval queue. */
export const withAmountAuthority = async <T extends Money>(
  client: Client,
  adminUserId: string,
  rows: T[],
  minimumBdt: string,
): Promise<Array<T & { requiresSuperAdmin: boolean; canDecide: boolean }>> => {
  const viewer = await findParty(client, adminUserId);
  return Promise.all(rows.map(async (row) => {
    const requiresSuperAdmin = await needsSuperAdmin(client, row, minimumBdt);
    return { ...row, requiresSuperAdmin, canDecide: viewer.role === "ADMIN" && (viewer.isSuperAdmin || !requiresSuperAdmin) };
  }));
};
