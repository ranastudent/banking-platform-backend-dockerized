import { Router } from "express";

import { register } from "../controllers/auth.controller";
import { login, verifyLoginOtp } from "../controllers/login.controller";
import { resendVerificationOtpController, verifyEmailController } from "../controllers/verify-email.controller";
import { refreshToken } from "../controllers/refresh-token.controller";
import { logout } from "../controllers/logout.controller";

import {
  loginSchema,
  verifyLoginOtpSchema,
  registerSchema,
} from "../schemas/auth.schema";

import { resendVerificationOtpSchema, verifyEmailSchema } from "../schemas/verifyEmail.schema";
import { refreshTokenSchema } from "../schemas/refresh-token.schema";

import { validate } from "../../middleware/validate";
import {
  loginRateLimiters,
  loginOtpRateLimiter,
  otpRateLimiter,
  passwordResetRateLimiter,
  registerRateLimiter,
  sessionRateLimiter,
} from "../../middleware/rateLimiter";
import { authenticate } from "../../middleware/authenticate";
import { getMe } from "../controllers/me.controller";
import { finishPasskeySignIn, startPasskeySignIn } from "../services/passkey.service";
import { passkeySignInSchema } from "../../user/schemas/devices.schema";
import { isDemoEmail } from "../../demo/demo.config";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  requestPasswordResetOtpController,
  verifyPasswordResetOtpController,
  resetPasswordController,
} from "../controllers/password-reset.controller";
import {
  requestPasswordResetOtpSchema,
  verifyPasswordResetOtpSchema,
  resetPasswordSchema,
} from "../schemas/password-reset.schema";

const router = Router();

// Demo passwords are published; a visitor must not be able to change them.
router.use("/reset-password", (req, _res, next) => {
  next(isDemoEmail((req.body as { email?: unknown } | undefined)?.email)
    ? new AppError("Password reset is turned off for demo accounts", 403, ErrorCode.FORBIDDEN)
    : undefined);
});

router.post(
  "/register",
  registerRateLimiter,
  otpRateLimiter,
  validate({ body: registerSchema }),
  register,
);

router.post(
  "/login",
  ...loginRateLimiters,
  validate({ body: loginSchema }),
  login,
);

router.post(
  "/login/verify-otp",
  loginOtpRateLimiter,
  validate({ body: verifyLoginOtpSchema }),
  verifyLoginOtp,
);

router.post(
  "/reset-password/request",
  passwordResetRateLimiter,
  otpRateLimiter,
  validate({ body: requestPasswordResetOtpSchema }),
  requestPasswordResetOtpController,
);

router.post(
  "/reset-password/verify-otp",
  passwordResetRateLimiter,
  otpRateLimiter,
  validate({ body: verifyPasswordResetOtpSchema }),
  verifyPasswordResetOtpController,
);

router.post(
  "/reset-password",
  passwordResetRateLimiter,
  validate({ body: resetPasswordSchema }),
  resetPasswordController,
);

router.post(
  "/verify-email",
  otpRateLimiter,
  validate({ body: verifyEmailSchema }),
  verifyEmailController,
);

router.post(
  "/verify-email/resend",
  otpRateLimiter,
  validate({ body: resendVerificationOtpSchema }),
  resendVerificationOtpController,
);

router.post(
  "/refresh",
  sessionRateLimiter,
  validate({ body: refreshTokenSchema }),
  refreshToken,
);

router.post(
  "/logout",
  sessionRateLimiter,
  validate({ body: refreshTokenSchema }),
  logout,
);

// Passkey sign-in: no password or emailed code (the device checks the person).
router.post("/passkey/options", sessionRateLimiter, async (req, res) => {
  res.status(200).json({ success: true, data: await startPasskeySignIn(req.get("origin")), requestId: req.requestId });
});
router.post("/passkey/verify", loginRateLimiters[0]!, validate({ body: passkeySignInSchema }), async (req, res) => {
  const data = await finishPasskeySignIn(req.body, req.get("origin"), {
    requestId: req.requestId, ipAddress: req.ip,
    userAgent: req.get("user-agent") ?? undefined, deviceId: req.get("x-device-id") ?? undefined,
  });
  res.status(200).json({ success: true, data, requestId: req.requestId });
});

router.get("/me", authenticate, getMe);

export default router;