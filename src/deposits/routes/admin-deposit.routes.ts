import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import {
  adminListDeposits, adminDepositDetail, adminReconcileDeposit, adminReverseDeposit, adminReviewDeposit, adminDecideDepositAction,
} from "../controllers/admin-deposit.controller";

const router = Router();
router.get("/", authenticate, authorize("ADMIN", "AUDITOR"), adminListDeposits);
router.get("/:depositId", authenticate, authorize("ADMIN", "AUDITOR"), adminDepositDetail);
router.post("/:depositId/reconcile", authenticate, authorize("ADMIN"), adminReconcileDeposit);
router.post("/:depositId/reverse", authenticate, authorize("ADMIN"), adminReverseDeposit);
router.post("/:depositId/review", authenticate, authorize("ADMIN"), adminReviewDeposit);
router.post("/:depositId/action-requests/:actionId/decision", authenticate, authorize("ADMIN"), adminDecideDepositAction);
export default router;
