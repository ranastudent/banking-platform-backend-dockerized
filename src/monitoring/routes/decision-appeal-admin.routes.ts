import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { listDecisionAppeals, getDecisionAppeal, reviewDecisionAppeal } from "../controllers/decision-appeal-admin.controller";
const router = Router();
// Analysts decide appeals; admins and auditors read.
router.use(authenticate, authorize("ADMIN", "RISK_ANALYST", "AUDITOR"));
router.get("/", listDecisionAppeals);
router.get("/:appealId", getDecisionAppeal);
// An admin gets through only as the fallback checked in the controller.
router.post("/:appealId/review", authorize("RISK_ANALYST", "ADMIN"), reviewDecisionAppeal);
export default router;
