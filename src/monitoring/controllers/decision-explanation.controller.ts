import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  getCustomerDecisionDetails, getCustomerDecisionImpact, getCustomerDecisionSummary,
  getCustomerDecisionTimeline, listCustomerDecisionAppeals, listCustomerDecisionExplanations,
  submitCustomerDecisionConfirmation, submitDecisionAppeal,
} from "../services/decision-explanation.service";

const parseDate = (value: unknown, field: string): Date | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new AppError(`Invalid ${field} date`, 400, ErrorCode.BAD_REQUEST);
  return date;
};
const reference = (req: Request): string => {
  const value = req.params.reference;
  if (typeof value !== "string" || !/^DEC-[A-Z0-9]{16}$/.test(value)) {
    throw new AppError("Valid decision reference is required", 400, ErrorCode.BAD_REQUEST);
  }
  return value;
};

export const myDecisionExplanations = async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20)));
  if (!Number.isInteger(page) || !Number.isInteger(limit)) throw new AppError("Invalid pagination parameters", 400, ErrorCode.BAD_REQUEST);
  const allowedDecisions = ["APPROVED", "ON_HOLD", "REJECTED", "CANCELLED", "NEEDS_VERIFICATION", "PROCESSING"];
  const allowedStatuses = ["APPROVED", "UNDER_REVIEW", "STEP_UP_REQUIRED", "BLOCKED", "REJECTED", "INFORMATIONAL"];
  const allowedTransactionTypes = ["INTERNAL_TRANSFER", "EXTERNAL_TRANSFER"];
  if (typeof req.query.decision === "string" && !allowedDecisions.includes(req.query.decision)) {
    throw new AppError("Invalid decision filter", 400, ErrorCode.BAD_REQUEST);
  }
  if (typeof req.query.status === "string" && !allowedStatuses.includes(req.query.status)) {
    throw new AppError("Invalid security status filter", 400, ErrorCode.BAD_REQUEST);
  }
  if (typeof req.query.transactionType === "string" && !allowedTransactionTypes.includes(req.query.transactionType)) {
    throw new AppError("Invalid transaction type filter", 400, ErrorCode.BAD_REQUEST);
  }
  const from = parseDate(req.query.from, "from");
  const to = parseDate(req.query.to, "to");
  if (from && to && from > to) throw new AppError("from date must be before to date", 400, ErrorCode.BAD_REQUEST);
  const data = await listCustomerDecisionExplanations(req.user!.id, {
    page, limit,
    ...(typeof req.query.search === "string" ? { search: req.query.search.slice(0, 80) } : {}),
    from,
    to,
    ...(typeof req.query.decision === "string" ? { decision: req.query.decision } : {}),
    ...(typeof req.query.status === "string" ? { status: req.query.status } : {}),
    ...(typeof req.query.transactionType === "string" ? { transactionType: req.query.transactionType } : {}),
    sort: req.query.sort === "asc" ? "asc" : "desc",
    locale: req.query.locale === "bn" ? "bn" : "en",
  });
  res.json({ success: true, data: data.items, pagination: data.pagination, requestId: req.requestId });
};

export const decisionSummary = async (req: Request, res: Response) => {
  res.json({ success: true, data: await getCustomerDecisionSummary(req.user!.id), requestId: req.requestId });
};
export const decisionDetails = async (req: Request, res: Response) => {
  res.json({ success: true, data: await getCustomerDecisionDetails(req.user!.id, reference(req), req.query.locale === "bn" ? "bn" : "en"), requestId: req.requestId });
};
export const decisionTimeline = async (req: Request, res: Response) => {
  res.json({ success: true, data: await getCustomerDecisionTimeline(req.user!.id, reference(req), req.query.locale === "bn" ? "bn" : "en"), requestId: req.requestId });
};
export const decisionImpact = async (req: Request, res: Response) => {
  res.json({ success: true, data: await getCustomerDecisionImpact(req.user!.id, reference(req)), requestId: req.requestId });
};
export const confirmDecision = async (req: Request, res: Response) => {
  const confirmation = req.body?.confirmation;
  if (confirmation !== "INITIATED" && confirmation !== "NOT_INITIATED") {
    throw new AppError("confirmation must be INITIATED or NOT_INITIATED", 400, ErrorCode.VALIDATION_ERROR);
  }
  if (req.body?.assertionNote !== undefined && (typeof req.body.assertionNote !== "string" || req.body.assertionNote.length > 500)) {
    throw new AppError("assertionNote must be a string up to 500 characters", 400, ErrorCode.VALIDATION_ERROR);
  }
  const data = await submitCustomerDecisionConfirmation(req.user!.id, reference(req), confirmation, req.body.assertionNote);
  res.status(201).json({ success: true, data, requestId: req.requestId });
};
export const createDecisionAppeal = async (req: Request, res: Response) => {
  const { reason, description } = req.body ?? {};
  if (typeof reason !== "string" || reason.trim().length < 3 || reason.length > 120) {
    throw new AppError("reason must contain 3 to 120 characters", 400, ErrorCode.VALIDATION_ERROR);
  }
  if (description !== undefined && (typeof description !== "string" || description.length > 2000)) {
    throw new AppError("description must be a string up to 2000 characters", 400, ErrorCode.VALIDATION_ERROR);
  }
  const data = await submitDecisionAppeal(req.user!.id, reference(req), reason.trim(), description);
  res.status(201).json({ success: true, data, requestId: req.requestId });
};
export const getDecisionAppeals = async (req: Request, res: Response) => {
  res.json({ success: true, data: await listCustomerDecisionAppeals(req.user!.id, reference(req)), requestId: req.requestId });
};
