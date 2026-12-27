import { Prisma, type DepositActionType } from "@prisma/client";

import { assertMayDecide, canApprove, canReject, findParty, PARTY_SELECT } from "../../admin/services/approval-authority";
import { writeAuditLog } from "../../audit/audit.service";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { reverseDepositInTx } from "./deposit.request.service";
import { getDepositReview, resolveDepositReviewInTx } from "./deposit.review.service";

/*
 * Reversing a settled deposit and deciding a deposit under review both move (or
 * refuse) customer money, so one admin asks and another decides. The same rule
 * as exchange rates applies: see admin/services/approval-authority.ts.
 */

const conflict = (message: string) => new AppError(message, 409, ErrorCode.CONFLICT);

const lockDeposit = async (tx: Prisma.TransactionClient, depositId: string) => {
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM deposit_requests WHERE id = ${depositId}::uuid FOR UPDATE
  `;
  if (!locked[0]) throw new AppError("Deposit not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  return tx.depositRequest.findUniqueOrThrow({ where: { id: depositId } });
};

export const requestDepositAction = async (
  adminUserId: string,
  depositId: string,
  action: DepositActionType,
  reason: string,
) => {
  if (reason.trim().length < 5) throw new AppError("A reason of at least 5 characters is required", 400, ErrorCode.BAD_REQUEST);
  return prisma.$transaction(async (tx) => {
    const deposit = await lockDeposit(tx, depositId);
    if (deposit.userId === adminUserId) {
      throw new AppError("You cannot act on your own deposit", 403, ErrorCode.FORBIDDEN);
    }

    // Fail early. The same rules are checked again when the request is approved.
    if (action === "REVERSE") {
      if (deposit.status !== "SETTLED") throw conflict("Only a settled deposit can be reversed");
    } else {
      const review = await getDepositReview(tx, depositId);
      if (!review.required) throw conflict("This deposit is not waiting for review");
      if (action === "REVIEW_CREDIT" && !review.canCredit) {
        throw conflict(review.blockedReason ?? "This deposit cannot be credited");
      }
    }

    if (await tx.depositActionRequest.findFirst({ where: { depositRequestId: depositId, status: "PENDING" }, select: { id: true } })) {
      throw conflict("A request for this deposit is already waiting for approval");
    }

    const request = await tx.depositActionRequest.create({
      data: { depositRequestId: depositId, action, reason: reason.trim(), requestedById: adminUserId },
    });
    await writeAuditLog({
      userId: adminUserId, action: "DEPOSIT_ACTION_REQUESTED", resource: "DEPOSIT_REQUEST",
      resourceId: depositId, description: `Deposit ${action.replaceAll("_", " ").toLowerCase()} requested`,
      metadata: { requestId: request.id, depositAction: action, reason: reason.trim() },
    }, tx);
    return { requestId: request.id, depositId, action, status: request.status };
  });
};

export const decideDepositAction = async (
  adminUserId: string,
  depositId: string,
  requestId: string,
  decision: "APPROVED" | "REJECTED",
  comment: string,
) =>
  prisma.$transaction(async (tx) => {
    // Deposit first, then the request: the same order for every decision.
    await lockDeposit(tx, depositId);
    const request = await tx.depositActionRequest.findFirst({ where: { id: requestId, depositRequestId: depositId } });
    if (!request) throw new AppError("Request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    if (request.status !== "PENDING") throw conflict("This request has already been decided");
    await assertMayDecide(tx, { reviewerId: adminUserId, requesterId: request.requestedById, decision });

    let result: Record<string, unknown> = {};
    if (decision === "APPROVED") {
      const requester = await tx.user.findUnique({ where: { id: request.requestedById }, select: { role: true, status: true } });
      if (requester?.role !== "ADMIN" || requester.status !== "ACTIVE") {
        throw conflict("The admin who asked is no longer active. Reject this request");
      }
      const reviewer = await tx.user.findUniqueOrThrow({ where: { id: adminUserId } });
      result = request.action === "REVERSE"
        ? await reverseDepositInTx(tx, { id: reviewer.id, email: reviewer.email, role: reviewer.role, status: reviewer.status }, depositId, request.reason)
        : await resolveDepositReviewInTx(tx, adminUserId, depositId, request.action === "REVIEW_CREDIT" ? "CREDIT" : "REJECT", request.reason);
    }

    await tx.depositActionRequest.update({
      where: { id: request.id },
      data: { status: decision, reviewedById: adminUserId, reviewedAt: new Date(), reviewComment: comment.trim() || null },
    });
    await writeAuditLog({
      userId: adminUserId,
      action: decision === "APPROVED" ? "DEPOSIT_ACTION_APPROVED" : "DEPOSIT_ACTION_REJECTED",
      resource: "DEPOSIT_REQUEST", resourceId: depositId,
      description: `Deposit ${request.action.replaceAll("_", " ").toLowerCase()} request ${decision.toLowerCase()}`,
      metadata: { requestId: request.id, depositAction: request.action, requestedById: request.requestedById, comment: comment.trim() || null },
    }, tx);
    return { ...result, requestId: request.id, decision, action: request.action };
  });

/** The requests on one deposit, with what the signed-in admin may do. */
export const listDepositActions = async (depositId: string, adminUserId: string) => {
  const person = { select: { ...PARTY_SELECT, name: true, email: true } } as const;
  const [viewer, requests] = await Promise.all([
    findParty(prisma, adminUserId),
    prisma.depositActionRequest.findMany({
      where: { depositRequestId: depositId },
      orderBy: { createdAt: "desc" },
      include: { requestedBy: person, reviewedBy: { select: { name: true, email: true } } },
    }),
  ]);
  return requests.map((request) => ({
    id: request.id,
    action: request.action,
    status: request.status,
    reason: request.reason,
    createdAt: request.createdAt,
    reviewedAt: request.reviewedAt,
    reviewComment: request.reviewComment,
    requestedBy: { name: request.requestedBy.name, email: request.requestedBy.email },
    reviewedBy: request.reviewedBy,
    ownRequest: request.requestedById === adminUserId,
    canApprove: request.status === "PENDING" && canApprove(viewer, request.requestedBy),
    canReject: request.status === "PENDING" && canReject(viewer, request.requestedBy),
  }));
};
