import type { Request, Response } from "express";
import { z } from "zod";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  decideAdminWithdrawal,
  settleAdminWithdrawalPayout,
  getAdminPendingWithdrawals,
  getAdminWithdrawalById,
} from "../services/withdrawal.service";

const decisionSchema = z.object({
  reason: z.string().trim().min(3).max(500).optional(),
}).strict();

const parsePagination = (req: Request) => {
  const page = typeof req.query.page === "string" && req.query.page.trim() !== ""
    ? Number(req.query.page) : 1;
  const limit = typeof req.query.limit === "string" && req.query.limit.trim() !== ""
    ? Number(req.query.limit) : 20;
  if (!Number.isInteger(page) || page < 1) {
    throw new AppError("Page must be a positive integer", 400, ErrorCode.BAD_REQUEST);
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError("Limit must be between 1 and 100", 400, ErrorCode.BAD_REQUEST);
  }
  return { page, limit };
};

export const getPendingWithdrawals = async (req: Request, res: Response): Promise<void> => {
  const { page, limit } = parsePagination(req);
  const status = z.enum(["PENDING", "PROCESSING"]).default("PENDING").safeParse(req.query.status);
  if (!status.success) {
    throw new AppError("Status must be PENDING or PROCESSING", 400, ErrorCode.BAD_REQUEST);
  }
  const data = await getAdminPendingWithdrawals(page, limit, status.data, req.user?.id);
  res.status(200).json({ success: true, data, requestId: req.requestId });
};

export const getWithdrawal = async (req: Request, res: Response): Promise<void> => {
  const id = req.params.transactionId;
  if (typeof id !== "string" || !id.trim()) {
    throw new AppError("Withdrawal transaction ID is required", 400, ErrorCode.BAD_REQUEST);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError("Invalid withdrawal transaction ID", 400, ErrorCode.BAD_REQUEST);
  }
  const transaction = await getAdminWithdrawalById(id);
  res.status(200).json({ success: true, data: { transaction }, requestId: req.requestId });
};

const decide = async (
  req: Request,
  res: Response,
  decision: "APPROVED" | "REJECTED",
): Promise<void> => {
  if (!req.user) {
    throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  }
  const id = req.params.transactionId;
  if (typeof id !== "string" || !id.trim()) {
    throw new AppError("Withdrawal transaction ID is required", 400, ErrorCode.BAD_REQUEST);
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError("Invalid withdrawal transaction ID", 400, ErrorCode.BAD_REQUEST);
  }
  const parsed = decisionSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw new AppError(parsed.error.issues[0]?.message ?? "Invalid decision data", 400, ErrorCode.VALIDATION_ERROR);
  }
  const result = await decideAdminWithdrawal(
    id,
    decision,
    req.user.id,
    parsed.data.reason,
    req.ip,
    req.get("user-agent"),
  );
  if (result.expiredOnDecision) {
    res.status(409).json({
      success: false,
      message: "Withdrawal had expired. Funds were released to the available balance.",
      data: result,
      requestId: req.requestId,
    });
    return;
  }
  res.status(200).json({
    success: true,
    message: decision === "APPROVED"
      ? "Withdrawal approved and moved to payout processing"
      : "Withdrawal rejected and funds released",
    data: result,
    requestId: req.requestId,
  });
};

export const approveWithdrawal = (req: Request, res: Response): Promise<void> =>
  decide(req, res, "APPROVED");

export const rejectWithdrawal = (req: Request, res: Response): Promise<void> =>
  decide(req, res, "REJECTED");

const payoutSchema = z.object({
  payoutReference: z.string().trim().min(3).max(200).optional(),
  reason: z.string().trim().min(3).max(500).optional(),
});

const settlePayout = async (req: Request, res: Response, outcome: "PAID" | "FAILED"): Promise<void> => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  const id = z.uuid().safeParse(req.params.transactionId);
  if (!id.success) throw new AppError("Invalid withdrawal transaction ID", 400, ErrorCode.BAD_REQUEST);
  const body = payoutSchema.safeParse(req.body ?? {});
  if (!body.success) throw new AppError(body.error.issues[0]?.message ?? "Invalid payout data", 400, ErrorCode.VALIDATION_ERROR);
  // Proof is required for either outcome: a bank/provider reference for a paid
  // payout, or the reason it failed.
  if (outcome === "PAID" && !body.data.payoutReference) throw new AppError("payoutReference is required", 400, ErrorCode.VALIDATION_ERROR);
  if (outcome === "FAILED" && !body.data.reason) throw new AppError("reason is required", 400, ErrorCode.VALIDATION_ERROR);
  const data = await settleAdminWithdrawalPayout(id.data, outcome, req.user.id, body.data, req.ip, req.get("user-agent"));
  res.status(200).json({ success: true, data, requestId: req.requestId });
};

export const completeWithdrawalPayout = (req: Request, res: Response): Promise<void> => settlePayout(req, res, "PAID");
export const failWithdrawalPayout = (req: Request, res: Response): Promise<void> => settlePayout(req, res, "FAILED");
