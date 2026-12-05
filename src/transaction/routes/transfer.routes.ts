import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { transferRateLimiter } from "../../middleware/rateLimiter";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import {
  requestTransferOtpController,
  verifyTransferOtpController,
} from "../controllers/transfer-otp.controller";
import { cancelPendingTransferController } from "../controllers/transfer-cancel.controller";

const router = Router();

router.post(
  "/",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER"),
  requestTransferOtpController,
);

router.post(
  "/otp/request",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER"),
  requestTransferOtpController,
);

router.post(
  "/:transactionId/cancel",
  authenticate,
  authorize("CUSTOMER"),
  cancelPendingTransferController,
);

router.post(
  "/otp/verify",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER"),
  requireIdempotencyKey,
  verifyTransferOtpController,
);

export default router;
