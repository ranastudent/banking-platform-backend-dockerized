import { Prisma } from "@prisma/client";
import { env } from "../../config/env";

/** An approval (or an unanswered request) past its expiry date counts as EXPIRED. */
export const effectiveFxStatus = <S extends string>(
  request: { status: S; expiresAt: Date | null },
  now: Date = new Date(),
): S | "EXPIRED" =>
  (request.status === "APPROVED" || request.status === "PENDING") &&
  request.expiresAt !== null && request.expiresAt <= now
    ? "EXPIRED"
    : request.status;

export const needsSuperAdmin = (bdtEquivalent: Prisma.Decimal | null): boolean =>
  bdtEquivalent !== null && bdtEquivalent.gte(env.fx.superApprovalBdt);
