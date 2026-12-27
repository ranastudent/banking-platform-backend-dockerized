import type { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { findParty, type Party } from "../../admin/services/approval-authority";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { toBdt } from "../../transaction/services/transaction-limits.service";

/*
 * Who may decide a held transfer, by its value in BDT:
 *   below the analyst limit    analyst, admin, super admin
 *   up to the super admin floor admin, super admin (the analyst recommends)
 *   at or above it              super admin only
 */
export type ReviewTier = "ANALYST" | "ADMIN" | "SUPER_ADMIN";

export const reviewTierFor = async (
  client: Prisma.TransactionClient,
  transaction: { amount: Prisma.Decimal; currencyCode: string },
): Promise<{ tier: ReviewTier; amountBdt: Prisma.Decimal | null }> => {
  let amountBdt: Prisma.Decimal;
  try {
    amountBdt = await toBdt(client, transaction.currencyCode, transaction.amount);
  } catch (error) {
    // Without a rate the value is unknown, so only the highest authority may act.
    if (error instanceof AppError) return { tier: "SUPER_ADMIN", amountBdt: null };
    throw error;
  }
  const tier: ReviewTier = amountBdt.gte(env.riskReview.superAdminMinBdt)
    ? "SUPER_ADMIN"
    : amountBdt.gte(env.riskAnalyst.maxDecisionBdt) ? "ADMIN" : "ANALYST";
  return { tier, amountBdt };
};

export const mayDecideTier = (party: Party, tier: ReviewTier): boolean => {
  if (party.role === "ADMIN") return tier !== "SUPER_ADMIN" || party.isSuperAdmin;
  return party.role === "RISK_ANALYST" && tier === "ANALYST";
};

export const assertMayDecideReview = async (
  client: Prisma.TransactionClient,
  reviewerId: string,
  transaction: { amount: Prisma.Decimal; currencyCode: string },
): Promise<void> => {
  // Read from the database, never from the token, so a role change applies at once.
  const reviewer = await findParty(client, reviewerId);
  const { tier } = await reviewTierFor(client, transaction);
  if (mayDecideTier(reviewer, tier)) return;
  const amount = (value: string) => Number(value).toLocaleString("en-US");
  throw new AppError(
    tier === "SUPER_ADMIN"
      ? `Only a super admin can decide transfers of ${amount(env.riskReview.superAdminMinBdt)} BDT or more`
      : `A risk analyst can decide transfers below ${amount(env.riskAnalyst.maxDecisionBdt)} BDT. Send a recommendation to an admin instead`,
    403,
    ErrorCode.FORBIDDEN,
  );
};
