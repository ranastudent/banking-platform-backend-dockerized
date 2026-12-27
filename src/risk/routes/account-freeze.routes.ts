import { Router, type Request } from "express";
import { z } from "zod";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import {
  cancelFreezeRequest, createFreezeRequest, decideFreezeRequest, listFreezeRequests,
} from "../services/account-freeze.service";

const listSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED"]).optional(),
});
const createSchema = z.object({
  accountNumber: z.string().trim().min(1, "Account number is required").max(40),
  action: z.enum(["FREEZE", "UNFREEZE"]),
  reason: z.string().trim().min(10, "Give a reason of at least 10 characters").max(1000),
  fraudCaseId: z.string().uuid().optional(),
}).strict();
const decisionSchema = z.object({
  decision: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().trim().max(1000).optional(),
}).strict();

const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new AppError(parsed.error.issues[0]?.message ?? "Invalid request", 400, ErrorCode.VALIDATION_ERROR);
  return parsed.data;
};
const idOf = (req: Request) => parse(z.string().uuid("Request ID must be a UUID"), req.params.requestId);

const router = Router();
router.use(authenticate);
router.get("/", authorize("ADMIN", "RISK_ANALYST", "AUDITOR"), async (req, res) => {
  const { page, limit, status } = parse(listSchema, req.query);
  res.json({ success: true, data: await listFreezeRequests(page, limit, req.user!.id, status), requestId: req.requestId });
});
router.post("/", authorize("RISK_ANALYST"), async (req, res) => {
  const data = await createFreezeRequest(parse(createSchema, req.body), req.user!.id, req.requestId);
  res.status(201).json({ success: true, data, requestId: req.requestId });
});
router.post("/:requestId/decision", authorize("ADMIN"), async (req, res) => {
  const data = await decideFreezeRequest(idOf(req), parse(decisionSchema, req.body), req.user!.id, req.requestId);
  res.json({ success: true, data, requestId: req.requestId });
});
router.post("/:requestId/cancel", authorize("ADMIN", "RISK_ANALYST"), async (req, res) => {
  res.json({ success: true, data: await cancelFreezeRequest(idOf(req), req.user!.id), requestId: req.requestId });
});
export default router;
