import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { listModels, createModel, transitionModel } from "../controllers/ml-model.controller";
import { fraudModelServiceInfo } from "../services/ml-fraud.service";
import { getFraudModelResults } from "../services/ml-results.service";
const router = Router();
router.use(authenticate, authorize("ADMIN"));
router.get("/", listModels);
router.get("/service", async (req, res) => {
  res.json({ success: true, data: await fraudModelServiceInfo(), requestId: req.requestId });
});
router.get("/:modelId/results", async (req, res) => {
  res.json({ success: true, data: await getFraudModelResults(String(req.params.modelId)), requestId: req.requestId });
});
router.post("/", createModel);
router.patch("/:modelId/lifecycle", transitionModel);
export default router;
