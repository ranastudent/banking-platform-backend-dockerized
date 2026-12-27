import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { requireIdempotencyKey } from "../../middleware/idempotency.middleware";
import { getFxRequest } from "../controllers/fx-request.controller";
import { cancel, create, listOwn, respond } from "../controllers/fx-application.controller";

const router = Router();

router.get("/", authenticate, authorize("CUSTOMER"), listOwn);
router.post("/", authenticate, authorize("CUSTOMER"), requireIdempotencyKey, create);
router.post("/:requestId/respond", authenticate, authorize("CUSTOMER"), respond);
router.post("/:requestId/cancel", authenticate, authorize("CUSTOMER"), cancel);

router.get(
  "/:requestId",
  authenticate,
  authorize("CUSTOMER", "ADMIN", "AUDITOR"),
  getFxRequest,
);

export default router;