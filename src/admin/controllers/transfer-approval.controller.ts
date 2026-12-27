import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { approvalDecisionSchema } from "../schemas/approval.schema";
import { listDailyLimitTransferApprovals, decideDailyLimitTransfer } from "../services/transfer-approval.service";

export const getDailyLimitTransferApprovalQueue = async (req: Request, res: Response): Promise<void> => {
  const page = typeof req.query.page === "string" ? Number(req.query.page) : 1;
  const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 20;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError("Invalid pagination values", 400, ErrorCode.BAD_REQUEST);
  }
  const data = await listDailyLimitTransferApprovals(page, limit, req.user?.id);
  res.status(200).json({ success: true, data, requestId: req.requestId });
};

export const decideDailyLimitTransferApproval = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  const transactionId = req.params.transactionId;
  if (typeof transactionId !== "string" || transactionId.trim() === "") throw new AppError("Transaction ID is required", 400, ErrorCode.BAD_REQUEST);
  const parsed = approvalDecisionSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? "Invalid approval decision", 400, ErrorCode.VALIDATION_ERROR);
  if (parsed.data.decision === "NEEDS_MORE_INFORMATION") throw new AppError("Daily-limit transfers can only be approved or rejected", 400, ErrorCode.VALIDATION_ERROR);
  const result = await decideDailyLimitTransfer(
    transactionId, req.user.id, parsed.data.decision, parsed.data.comment,
    { requestId: req.requestId, ipAddress: req.ip, userAgent: req.get("user-agent") ?? undefined },
  );
  res.status(200).json({ success: true, data: { transaction: result }, requestId: req.requestId });
};
