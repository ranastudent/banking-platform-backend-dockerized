import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { cancelPendingDailyLimitTransfer } from "../../admin/services/transfer-approval.service";

export const cancelPendingTransferController = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  if (req.user.role !== "CUSTOMER") throw new AppError("Only customers can cancel their pending transfer", 403, ErrorCode.FORBIDDEN);
  const transactionId = req.params.transactionId;
  if (typeof transactionId !== "string" || transactionId.trim() === "") throw new AppError("Transaction ID is required", 400, ErrorCode.BAD_REQUEST);
  const transaction = await cancelPendingDailyLimitTransfer(transactionId, req.user.id, {
    requestId: req.requestId, ipAddress: req.ip, userAgent: req.get("user-agent") ?? undefined,
  });
  res.status(200).json({ success: true, data: { transaction, message: "Transfer cancelled; reserved funds released." }, requestId: req.requestId });
};
