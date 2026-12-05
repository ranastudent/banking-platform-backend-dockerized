import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { transferRateLimiter, transactionHistoryRateLimiter } from "../../middleware/rateLimiter";
import {
  confirmDecision, createDecisionAppeal, decisionDetails, decisionImpact, decisionSummary,
  decisionTimeline, getDecisionAppeals, myDecisionExplanations,
} from "../controllers/decision-explanation.controller";

const router = Router();
router.use(authenticate, authorize("CUSTOMER"));
router.get("/me", transactionHistoryRateLimiter, myDecisionExplanations);
router.get("/summary", transactionHistoryRateLimiter, decisionSummary);
router.get("/:reference/timeline", transactionHistoryRateLimiter, decisionTimeline);
router.get("/:reference/impact", transactionHistoryRateLimiter, decisionImpact);
router.get("/:reference/appeals", transactionHistoryRateLimiter, getDecisionAppeals);
router.get("/:reference", transactionHistoryRateLimiter, decisionDetails);
router.post("/:reference/confirm", transferRateLimiter, confirmDecision);
router.post("/:reference/appeals", transferRateLimiter, createDecisionAppeal);
export default router;
