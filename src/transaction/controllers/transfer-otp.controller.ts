import type { Request, Response } from "express";
import { z } from "zod";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { transferSchema } from "../schemas/transfer.schema";
import { requestTransferOtp, verifyTransferOtp } from "../services/transfer-otp.service";
import { prepareTransfer } from "../services/transfer.service";
import { clearIdempotencyRecord } from "../../middleware/idempotency.middleware";

const verifySchema = transferSchema.extend({
  otp: z.string().regex(/^\d{6}$/, "OTP must be exactly 6 digits"),
});

const requireCustomer = (req: Request) => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  if (req.user.role !== "CUSTOMER") throw new AppError("Only customers can initiate transfers", 403, ErrorCode.FORBIDDEN);
  return req.user;
};

export const requestTransferOtpController = async (req: Request, res: Response): Promise<void> => {
  const user = requireCustomer(req);
  const parsed = transferSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? "Invalid transfer details", 400, ErrorCode.VALIDATION_ERROR);
  const result = await requestTransferOtp(user.id, parsed.data);
  res.status(202).json({ success: true, data: result, requestId: req.requestId });
};

export const verifyTransferOtpController = async (req: Request, res: Response): Promise<void> => {
  const user = requireCustomer(req);
  const parsed = verifySchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? "Invalid OTP verification data", 400, ErrorCode.VALIDATION_ERROR);
  const { otp, ...transferInput } = parsed.data;
  const idempotencyRecordId = res.locals.idempotencyRecordId;
  if (typeof idempotencyRecordId !== "string" || !idempotencyRecordId.trim()) {
    throw new AppError("Transfer idempotency reservation is missing", 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }

  try {
    await verifyTransferOtp(user.id, transferInput, otp);
    const result = await prepareTransfer(user, transferInput, idempotencyRecordId, {
      requestId: req.requestId,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });
  let responseStatus = 200;
  let responseData: Record<string, unknown>;
  if ("approvalRequired" in result && result.approvalRequired) {
    responseStatus = 202;
    responseData = { message: "Transfer submitted for admin approval; funds reserved.", transaction: result.transaction };
  } else if ("held" in result && result.held) {
    responseStatus = 202;
    responseData = { message: "Transfer is on hold pending risk review", transaction: result.transaction, risk: result.risk };
  } else {
    responseData = { message: "Fund transfer completed successfully", transaction: result.transaction };
  }
    res.status(responseStatus).json({ success: true, data: responseData, requestId: req.requestId });
  } catch (error) {
    // The financial service commits the transfer and the idempotency response
    // in one DB transaction. If it fails before commit, release the reservation
    // so a corrected/retried request is not permanently stuck in PROCESSING.
    await clearIdempotencyRecord(res);
    throw error;
  }
};
