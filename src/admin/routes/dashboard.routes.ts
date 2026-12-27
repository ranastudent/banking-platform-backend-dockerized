import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { getDashboard } from "../controllers/dashboard.controller";
import { getDashboardTrends } from "../services/dashboard.service";

const router = Router();

router.get("/", authenticate, authorize("ADMIN"), getDashboard);

router.get("/trends", authenticate, authorize("ADMIN", "AUDITOR"), async (req, res) => {
  res.json({ success: true, data: await getDashboardTrends(), requestId: req.requestId });
});

export default router;
