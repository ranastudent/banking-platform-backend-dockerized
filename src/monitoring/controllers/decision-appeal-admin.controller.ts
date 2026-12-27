import type { Request, Response } from "express";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { writeAuditLog } from "../../audit/audit.service";

import { assertMayReviewAppeal } from "../services/appeal-authority";

const db = prisma as any;
export const listDecisionAppeals = async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const where: any = {};
  if (typeof req.query.status === "string") where.status = req.query.status;
  const [items, total] = await Promise.all([
    db.decisionAppeal.findMany({
      where, orderBy: { createdAt: "asc" }, skip: (page - 1) * limit, take: limit,
      include: {
        customer: { select: { id: true, name: true, email: true } },
        decisionExplanation: { select: { publicReference: true, decision: true, securityStatus: true, customerTitle: true, transactionId: true } },
        reviewer: { select: { id: true, name: true, role: true } },
      },
    }),
    db.decisionAppeal.count({ where }),
  ]);
  // Tells the page whether to offer the buttons to this viewer.
  const data = await Promise.all(items.map(async (item: any) => ({
    ...item,
    viewerCanReview: !["APPROVED", "REJECTED", "CLOSED"].includes(item.status)
      && await assertMayReviewAppeal(db, req.user!.id, item.decisionExplanationId).then(() => true, () => false),
  })));
  res.json({ success: true, data, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, requestId: req.requestId });
};
export const getDecisionAppeal = async (req: Request, res: Response) => {
  const id = req.params.appealId;
  if (typeof id !== "string") throw new AppError("Appeal ID is required", 400, ErrorCode.BAD_REQUEST);
  const item = await db.decisionAppeal.findUnique({
    where: { id },
    include: {
      customer: { select: { id: true, name: true, email: true, phone: true } },
      decisionExplanation: { include: { transaction: { select: { id: true, reference: true, type: true, status: true, amount: true, currencyCode: true } }, riskAnalysis: true } },
      reviewer: { select: { id: true, name: true, role: true } },
    },
  });
  if (!item) throw new AppError("Decision appeal not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  res.json({ success: true, data: item, requestId: req.requestId });
};
export const reviewDecisionAppeal = async (req: Request, res: Response) => {
  const id = req.params.appealId;
  const status = req.body?.status;
  const comment = req.body?.comment;
  if (typeof id !== "string" || !["UNDER_REVIEW", "APPROVED", "REJECTED", "CLOSED"].includes(status)) {
    throw new AppError("Invalid appeal review status", 400, ErrorCode.VALIDATION_ERROR);
  }
  if (comment !== undefined && (typeof comment !== "string" || comment.length > 2000)) {
    throw new AppError("comment must be a string up to 2000 characters", 400, ErrorCode.VALIDATION_ERROR);
  }
  const existing = await db.decisionAppeal.findUnique({ where: { id } });
  if (!existing) throw new AppError("Decision appeal not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  await assertMayReviewAppeal(db, req.user!.id, existing.decisionExplanationId);
  if (existing.status === status) {
    throw new AppError("Appeal is already in the requested status", 409, ErrorCode.CONFLICT);
  }
  if (["APPROVED", "REJECTED", "CLOSED"].includes(existing.status)) {
    throw new AppError("This appeal is already finalized", 409, ErrorCode.CONFLICT);
  }
  const updated = await db.$transaction(async (tx: any) => {
    const result = await tx.decisionAppeal.update({
      where: { id },
      data: {
        status, reviewerComment: comment?.trim() || null,
        reviewedById: req.user!.id,
        reviewedAt: status === "UNDER_REVIEW" ? null : new Date(),
      },
    });
    await writeAuditLog({
      userId: req.user!.id, action: "DECISION_APPEAL_REVIEWED", resource: "DECISION_APPEAL",
      resourceId: id, description: `Decision appeal ${result.caseReference} moved to ${status}.`,
      metadata: { status, comment: comment ?? null, caseReference: result.caseReference },
    }, tx);
    await tx.notification.create({
      data: {
        userId: result.customerId, type: "SECURITY", title: "Decision appeal updated",
        message: `Your appeal ${result.caseReference} status is now ${status.replaceAll("_", " ").toLowerCase()}.`,
        channel: "IN_APP", status: "SENT", dedupeKey: `decision-appeal-${id}-${status}`,
        metadata: { caseReference: result.caseReference, status },
      },
    });
    return result;
  });
  res.json({ success: true, data: updated, requestId: req.requestId });
};
