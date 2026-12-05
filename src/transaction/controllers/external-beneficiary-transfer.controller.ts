import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { clearIdempotencyRecord } from "../../middleware/idempotency.middleware";
import {
  requestExternalBeneficiaryTransferOtp,
  verifyExternalBeneficiaryTransferOtp,
} from "../services/transfer-otp.service";
import {
  getExternalBeneficiaryTransferStatus,
  prepareExternalBeneficiaryTransfer,
} from "../services/external-beneficiary-transfer.service";
import {
  externalBeneficiaryTransferSchema,
  externalTransferTransactionParamsSchema,
  verifyExternalBeneficiaryTransferSchema,
} from "../schemas/beneficiary.schema";

const requireCustomer = (req: Request) => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  if (req.user.role !== "CUSTOMER") throw new AppError("Only customers can initiate external transfers", 403, ErrorCode.FORBIDDEN);
  return req.user;
};

export const requestExternalBeneficiaryTransferOtpController = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireCustomer(req);
  const parsed = externalBeneficiaryTransferSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError(parsed.error.issues[0]?.message ?? "Invalid external transfer details", 400, ErrorCode.VALIDATION_ERROR);
  }
  const result = await requestExternalBeneficiaryTransferOtp(user.id, parsed.data);
  res.status(202).json({ success: true, data: result, requestId: req.requestId });
};

export const verifyExternalBeneficiaryTransferOtpController = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireCustomer(req);
  const parsed = verifyExternalBeneficiaryTransferSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError(parsed.error.issues[0]?.message ?? "Invalid external transfer OTP data", 400, ErrorCode.VALIDATION_ERROR);
  }
  const { otp, ...input } = parsed.data;
  const idempotencyRecordId = res.locals.idempotencyRecordId;
  if (typeof idempotencyRecordId !== "string" || !idempotencyRecordId.trim()) {
    throw new AppError("External transfer idempotency reservation is missing", 500, ErrorCode.INTERNAL_SERVER_ERROR);
  }

  try {
    await verifyExternalBeneficiaryTransferOtp(user.id, input, otp);
    const result = await prepareExternalBeneficiaryTransfer(user, input, idempotencyRecordId, {
      requestId: req.requestId,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });
    const processing = result.status === "PROCESSING";
    const onHold = result.status === "ON_HOLD";
    const failed = result.status === "FAILED";
    res.status(processing || onHold ? 202 : 200).json({
      success: !failed,
      data: {
        message: onHold
          ? "External transfer is on hold pending security review. No funds were reserved or moved."
          : processing
            ? "External transfer is processing; reserved funds remain locked pending provider confirmation."
            : failed
            ? "External transfer failed; reserved funds were released."
            : "External transfer completed successfully.",
        transaction: result.transaction,
        simulated: result.simulated,
      },
      requestId: req.requestId,
    });
  } catch (error) {
    await clearIdempotencyRecord(res);
    throw error;
  }
};

export const getExternalBeneficiaryTransferStatusController = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireCustomer(req);
  const parsed = externalTransferTransactionParamsSchema.safeParse(req.params);
  if (!parsed.success) {
    throw new AppError(parsed.error.issues[0]?.message ?? "Invalid transaction ID", 400, ErrorCode.VALIDATION_ERROR);
  }
  const transaction = await getExternalBeneficiaryTransferStatus(user.id, parsed.data.transactionId);
  res.status(200).json({
    success: true,
    data: { transaction },
    requestId: req.requestId,
  });
};
