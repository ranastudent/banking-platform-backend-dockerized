import { otpRateLimiter } from "../../middleware/rateLimiter";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { createCustomerFxExchange, requestCustomerFxOtp } from "../controllers/customer-fx.controller";

const router = Router();
router.post("/exchange/otp/request",authenticate,authorize("CUSTOMER"),otpRateLimiter,requestCustomerFxOtp);
router.post("/exchange",authenticate,authorize("CUSTOMER"),requireIdempotencyKey,createCustomerFxExchange);
export default router;
