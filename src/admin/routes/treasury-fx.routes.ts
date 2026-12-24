import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import {Router} from "express";
import {authenticate} from "../../middleware/authenticate";
import {authorize} from "../../middleware/authorize";
import {createTreasuryFx} from "../controllers/treasury-fx.controller";
const router=Router();
router.post("/convert",authenticate,authorize("ADMIN"),requireIdempotencyKey,createTreasuryFx);
export default router;
