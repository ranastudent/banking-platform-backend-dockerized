import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import {
  adjustCurrencyReserve,
  decideReserveAdjustmentRequest,
  getReserveAdjustments,
  getCurrencyReserve,
  getCurrencyReserves,
} from "../controllers/currency-reserve.controller";


const router = Router();

router.get(
  "/",
  authenticate,
  authorize("ADMIN", "AUDITOR"),
  getCurrencyReserves,
);

router.get(
  "/adjustments",
  authenticate,
  authorize("ADMIN", "AUDITOR"),
  getReserveAdjustments,
);

router.post(
  "/adjustments/:adjustmentId/decision",
  authenticate,
  authorize("ADMIN"),
  decideReserveAdjustmentRequest,
);

router.get(
  "/:currencyCode",
  authenticate,
  authorize("ADMIN", "AUDITOR"),
  getCurrencyReserve,
);

router.post(
  "/:currencyCode/adjust",
  authenticate,
  authorize("ADMIN"),
  requireIdempotencyKey,
  adjustCurrencyReserve,
);

export default router;