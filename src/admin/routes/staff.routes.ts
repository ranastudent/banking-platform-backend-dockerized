import { Router, type Request } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/authenticate";
import { authorize } from "../../middleware/authorize";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { assertSuperAdmin, changeStaffRole, createStaff, listStaff, STAFF_ROLES } from "../services/staff.service";

const createSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(STAFF_ROLES),
});
const roleSchema = z.object({ role: z.enum(STAFF_ROLES) });

const context = (req: Request) => ({ ipAddress: req.ip, userAgent: req.get("user-agent"), requestId: req.requestId });
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const result = schema.safeParse(value);
  if (!result.success) throw new AppError(result.error.issues[0]?.message ?? "Invalid request", 400, ErrorCode.VALIDATION_ERROR);
  return result.data;
};

const router = Router();
router.use(authenticate, authorize("ADMIN"), async (req, _res, next) => {
  await assertSuperAdmin(req.user!.id);
  next();
});

router.get("/", async (req, res) => {
  res.json({ success: true, data: await listStaff(), requestId: req.requestId });
});
router.post("/", async (req, res) => {
  const data = await createStaff(parse(createSchema, req.body), req.user!.id, context(req));
  res.status(201).json({ success: true, data, requestId: req.requestId });
});
router.patch("/:userId/role", async (req, res) => {
  const userId = parse(z.string().uuid(), req.params.userId);
  const data = await changeStaffRole(userId, parse(roleSchema, req.body).role, req.user!.id, context(req));
  res.json({ success: true, data, requestId: req.requestId });
});

export default router;
