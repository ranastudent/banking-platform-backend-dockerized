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

router.use(authenticate, authorize("ADMIN"));

router.get("/", getPendingWithdrawals);
router.get("/:transactionId", getWithdrawal);
router.post("/:transactionId/approve", approveWithdrawal);
router.post("/:transactionId/reject", rejectWithdrawal);
router.post("/:transactionId/complete", completeWithdrawalPayout);
router.post("/:transactionId/fail", failWithdrawalPayout);

export default router;
