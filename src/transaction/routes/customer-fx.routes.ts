import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { createCustomerFxExchange } from "../controllers/customer-fx.controller";

const router = Router();
router.post("/exchange",authenticate,authorize("CUSTOMER"),requireIdempotencyKey,createCustomerFxExchange);
export default router;
