import { Request, Response, NextFunction } from "express";
import type { VerifyEmailInput } from "../schemas/verifyEmail.schema";
import { verifyEmail } from "../services/verify-email.service";
import { resendRegistrationOtp } from "../services/resend-registration-otp.service";
import { sendSuccess } from "../../utils/apiResponse";

export const verifyEmailController = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> => {
  try {
    const input = req.body as VerifyEmailInput;

    const user = await verifyEmail(input, {
      requestId: req.requestId,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    });

    sendSuccess(
      res,
      req.requestId,
      user,
      200,
    );
  } catch (error) {
    next(error);
  }
};
export const resendVerificationOtpController = async (req: Request, res: Response): Promise<void> => {
  const data = await resendRegistrationOtp(req.body as { email: string; password: string });
  sendSuccess(res, req.requestId, data, 200);
};
