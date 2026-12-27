import { Router } from "express";

import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { validate } from "../../middleware/validate";
import {
  transferRateLimiter,
  transactionHistoryRateLimiter,
} from "../../middleware/rateLimiter";

import {
  authorizeDeposit,
} from "../controllers/deposit.controller";

import {
  transferAuthorizationController,
} from "../controllers/transfer.controller";

import {
  getTransaction,
} from "../controllers/transaction.controller";

import {
  getTransactionHistoryController,
} from "../controllers/transaction-history.controller";

import {
  transactionHistoryQuerySchema,
} from "../validation/transaction-history-query";

import { getTransferLimitSummary } from "../services/limit-summary.service";

const router = Router();

// Transfer limits, expressed in ?currency= (default BDT). Keep before "/:id".
router.get("/limits", authenticate, authorize("CUSTOMER"), async (req, res) => {
  res.json({ success: true, data: await getTransferLimitSummary(req.query.currency) });
});

// ============================================================
// TRANSACTION HISTORY
// ============================================================

/**
 * GET /
 *
 * Retrieves paginated transaction history for the authenticated
 * user, subject to role-based authorization and account ownership.
 *
 * Query parameters:
 * page, limit, type, status, startDate, endDate,
 * accountId, minAmount, maxAmount
 */
router.get(
  "/",
  authenticate,
  transactionHistoryRateLimiter,
  authorize("CUSTOMER", "ADMIN", "SUPPORT", "AUDITOR"),
  validate({
    query: transactionHistoryQuerySchema,
  }),
  getTransactionHistoryController,
);

// ============================================================
// DEPOSIT
// ============================================================

router.post(
  "/deposit/:accountId",
  authenticate,
  authorize("CUSTOMER", "ADMIN"),
  authorizeDeposit,
);

// ============================================================
// INTERNAL TRANSFER
// ============================================================

router.post(
  "/transfer/:sourceAccountId/:destinationAccountId",
  authenticate,
  transferRateLimiter,
  authorize("CUSTOMER", "ADMIN"),
  transferAuthorizationController,
);

// ============================================================
// SINGLE TRANSACTION
// ============================================================

router.get(
  "/:transactionId",
  authenticate,
  transactionHistoryRateLimiter,
  authorize("CUSTOMER", "ADMIN", "SUPPORT", "AUDITOR"),
  getTransaction,
);

export default router;