import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { getRiskReview, listRiskReviews, postRiskRecommendation, postRiskReviewDecision } from "../controllers/risk-review.controller";

const router = Router();
// Auditors may look; only analysts and admins may act.
router.use(authenticate, authorize("ADMIN", "RISK_ANALYST", "AUDITOR"));
router.get("/", listRiskReviews);
router.get("/:riskAnalysisId", getRiskReview);
router.post("/:riskAnalysisId/decision", authorize("ADMIN", "RISK_ANALYST"), postRiskReviewDecision);
router.post("/:riskAnalysisId/recommendation", authorize("RISK_ANALYST"), postRiskRecommendation);
export default router;
