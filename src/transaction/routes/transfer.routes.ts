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
import {
  getExternalBeneficiaryTransferStatusController,
  requestExternalBeneficiaryTransferOtpController,
  verifyExternalBeneficiaryTransferOtpController,
} from "../controllers/external-beneficiary-transfer.controller";
import {
  externalBeneficiaryTransferSchema,
  externalTransferTransactionParamsSchema,
  verifyExternalBeneficiaryTransferSchema,
} from "../schemas/beneficiary.schema";
import { validate } from "../../middleware/validate";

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

// External payouts have a separate OTP contract; the internal transfer route
// continues to accept only platform account numbers.
router.post(
  "/external/otp/request",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER"),
  validate({ body: externalBeneficiaryTransferSchema }),
  requestExternalBeneficiaryTransferOtpController,
);

router.post(
  "/external/otp/verify",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER"),
  validate({ body: verifyExternalBeneficiaryTransferSchema }),
  requireIdempotencyKey,
  verifyExternalBeneficiaryTransferOtpController,
);

router.get(
  "/external/:transactionId/status",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER"),
  validate({ params: externalTransferTransactionParamsSchema }),
  getExternalBeneficiaryTransferStatusController,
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
