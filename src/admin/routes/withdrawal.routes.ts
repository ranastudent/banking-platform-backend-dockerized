import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import {
  approveWithdrawal,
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

export default router;
