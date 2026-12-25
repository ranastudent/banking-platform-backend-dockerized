import { prisma } from "../../config/prisma";
import { isMoneyOtpRequired, requestActionOtp, verifyActionOtp } from "../services/action-otp.service";
import { clearIdempotencyRecord } from "../../middleware/idempotency.middleware";
import { retrySerializable } from "../../utils/retrySerializable";
import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { customerFxSchema } from "../schemas/customer-fx.schema";
import { exchangeCustomerCurrency } from "../services/customer-fx.service";

export const createCustomerFxExchange = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError("Authentication required",401,ErrorCode.UNAUTHORIZED);
  const parsed = customerFxSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? "Invalid FX request",400,ErrorCode.VALIDATION_ERROR);
  const user = req.user;
  const { otp, ...exchange } = parsed.data;
  if (isMoneyOtpRequired()) {
    await verifyActionOtp(user.id, "FX_EXCHANGE", exchange, otp)
      .catch(async (error) => { await clearIdempotencyRecord(res); throw error; });
  }
  const result = await retrySerializable(() => exchangeCustomerCurrency(user,exchange,req.ip,req.get("user-agent"),res.locals.idempotencyRecordId))
    .catch(async (error) => { await clearIdempotencyRecord(res); throw error; });
  res.status(201).json({success:true,data:result,requestId:req.requestId});
};

export const requestCustomerFxOtp = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError("Authentication required",401,ErrorCode.UNAUTHORIZED);
  const parsed = customerFxSchema.safeParse(req.body);
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? "Invalid FX request",400,ErrorCode.VALIDATION_ERROR);
  const { otp: _unused, ...exchange } = parsed.data;
  if (exchange.sourceCurrency === exchange.targetCurrency) throw new AppError("Source and target currencies must be different",400,ErrorCode.VALIDATION_ERROR);
  const owned = await prisma.account.count({ where: { id: exchange.accountId, userId: req.user.id, status: "ACTIVE" } });
  if (owned !== 1) throw new AppError("Active account not found",404,ErrorCode.RESOURCE_NOT_FOUND);
  const data = await requestActionOtp(req.user.id, "FX_EXCHANGE", exchange);
  res.status(200).json({success:true,data,requestId:req.requestId});
};
