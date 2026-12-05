import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { listCustomerSecurityIncidents, updateCustomerSecurityIncident } from "../controllers/security-incident-admin.controller";
const router = Router();
router.use(authenticate, authorize("ADMIN", "RISK_ANALYST"));
router.get("/", listCustomerSecurityIncidents);
router.patch("/:incidentId", updateCustomerSecurityIncident);
export default router;
