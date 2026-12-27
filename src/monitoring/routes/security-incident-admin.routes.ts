import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { listCustomerSecurityIncidents, updateCustomerSecurityIncident } from "../controllers/security-incident-admin.controller";
const router = Router();
router.use(authenticate, authorize("ADMIN", "RISK_ANALYST", "AUDITOR"));
router.get("/", listCustomerSecurityIncidents);
router.patch("/:incidentId", authorize("RISK_ANALYST"), updateCustomerSecurityIncident);
export default router;
