import type { Prisma } from "@prisma/client";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";

/*
 * Who may decide a maker-checker request (exchange rates, reserve adjustments):
 *   - nobody approves their own request (they may cancel it);
 *   - an ordinary admin's request is decided by a super admin;
 *   - a super admin's request is decided by any other admin.
 */
export type Party = { id: string; role: string; isSuperAdmin: boolean };

export const canApprove = (viewer: Party, requester: Party): boolean =>
  viewer.role === "ADMIN" &&
  viewer.id !== requester.id &&
  (viewer.isSuperAdmin || requester.isSuperAdmin);

export const canReject = (viewer: Party, requester: Party): boolean =>
  viewer.role === "ADMIN" && (viewer.id === requester.id || canApprove(viewer, requester));

export const PARTY_SELECT = { id: true, role: true, isSuperAdmin: true } as const;

/** Read from the database, never from the token, so a removed flag applies at once. */
export const findParty = async (
  client: Pick<Prisma.TransactionClient, "user">,
  userId: string,
): Promise<Party> => {
  const user = await client.user.findUnique({ where: { id: userId }, select: PARTY_SELECT });
  if (!user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  return user;
};

export const assertMayDecide = async (
  client: Pick<Prisma.TransactionClient, "user">,
  args: { reviewerId: string; requesterId: string; decision: "APPROVED" | "REJECTED" },
): Promise<void> => {
  const reviewer = await findParty(client, args.reviewerId);
  const requester = await findParty(client, args.requesterId);
  if (args.decision === "REJECTED" ? canReject(reviewer, requester) : canApprove(reviewer, requester)) return;

  throw new AppError(
    reviewer.id === requester.id
      ? "A different admin must approve your own request"
      : "Only a super admin can decide another admin's request",
    403,
    ErrorCode.FORBIDDEN,
  );
};
