import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import {
  getExchangeRate,
  getExchangeRates,
} from "../controllers/exchange-rate.controller";
import {
  createExchangeRate,
  decideExchangeRateChangeRequest,
  getExchangeRateChanges,
} from "../controllers/exchange-rate.controller";

const router = Router();

router.get(
  "/",
  authenticate,
  authorize("CUSTOMER", "ADMIN", "SUPPORT", "AUDITOR"),
  getExchangeRates,
);

// Keep the "/changes" routes before "/:exchangeRateId".
router.get(
  "/changes",
  authenticate,
  authorize("ADMIN", "AUDITOR"),
  getExchangeRateChanges,
);

router.post(
  "/changes/:changeId/decision",
  authenticate,
  authorize("ADMIN"),
  decideExchangeRateChangeRequest,
);

router.get(
  "/:exchangeRateId",
  authenticate,
  authorize("CUSTOMER", "ADMIN", "SUPPORT", "AUDITOR"),
  getExchangeRate,
);

router.post(
  "/",
  authenticate,
  authorize("ADMIN"),
  requireIdempotencyKey,
  createExchangeRate,
);

export default router;