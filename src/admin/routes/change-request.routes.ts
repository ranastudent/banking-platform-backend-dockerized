import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { decideChangeRequest, listChangeRequests } from "../services/change-request.service";

const decisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  comment: z.string().trim().max(500).optional(),
});

const router = Router();

router.get("/", authenticate, authorize("ADMIN", "AUDITOR"), async (req, res) => {
  const page = Math.max(1, Math.trunc(Number(req.query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.trunc(Number(req.query.limit)) || 20));
  const status = req.query.status === "PENDING" ? "PENDING" : undefined;
  res.json({ success: true, data: await listChangeRequests(req.user!.id, page, limit, status), requestId: req.requestId });
});

router.post("/:id/decision", authenticate, authorize("ADMIN"), async (req, res) => {
  const id = z.string().uuid().safeParse(req.params.id);
  const body = decisionSchema.safeParse(req.body);
  if (!id.success || !body.success) throw new AppError("Invalid decision", 400, ErrorCode.VALIDATION_ERROR);
  const data = await decideChangeRequest(id.data, req.user!.id, body.data.decision, body.data.comment, req.ip, req.get("user-agent"));
  res.json({ success: true, data, requestId: req.requestId });
});

export default router;
