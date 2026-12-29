import { Request, Response, NextFunction } from "express";

import type { LoginInput, VerifyLoginOtpInput } from "../schemas/auth.schema";
import { loginUser, verifyStaffLogin } from "../services/login.service";
import { sendSuccess } from "../../utils/apiResponse";

export const login = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const input = req.body as LoginInput;

    const result = await loginUser(input, {
      requestId: req.requestId,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
      deviceId: req.get("x-device-id") ?? undefined,
    });

    sendSuccess(
      res,
      req.requestId,
      result,
      200,
    );
  } catch (error) {
    next(error);
  }
};

export const verifyLoginOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const result = await verifyStaffLogin(req.body as VerifyLoginOtpInput, {
      requestId: req.requestId,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
      deviceId: req.get("x-device-id") ?? undefined,
    });
    sendSuccess(res, req.requestId, result, 200);
  } catch (error) {
    next(error);
  }
};
