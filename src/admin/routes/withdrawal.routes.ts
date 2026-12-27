import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import {
  approveWithdrawal,
  completeWithdrawalPayout,
  failWithdrawalPayout,
  getPendingWithdrawals,
  getWithdrawal,
  rejectWithdrawal,
} from "../controllers/withdrawal.controller";

const router = Router();

// Auditors may look; only admins may act.
const viewers = authorize("ADMIN", "AUDITOR");
router.use(authenticate);

router.get("/", viewers, getPendingWithdrawals);
router.get("/:transactionId", viewers, getWithdrawal);
router.post("/:transactionId/approve", authorize("ADMIN"), approveWithdrawal);
router.post("/:transactionId/reject", authorize("ADMIN"), rejectWithdrawal);
router.post("/:transactionId/complete", authorize("ADMIN"), completeWithdrawalPayout);
router.post("/:transactionId/fail", authorize("ADMIN"), failWithdrawalPayout);

export default router;
