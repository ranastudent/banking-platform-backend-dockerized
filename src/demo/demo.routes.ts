import { Router } from "express";
import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";
import { DEMO_ACCOUNTS, demoPassword, isDemoEmail, isDemoMode } from "./demo.config";
import { readDemoMail } from "./demo.inbox";

const router = Router();
const notFound = () => new AppError("Resource not found", 404, ErrorCode.NOT_FOUND);

router.use((_req, _res, next) => next(isDemoMode() ? undefined : notFound()));

router.get("/accounts", (req, res) => {
  res.json({
    success: true,
    data: { password: demoPassword(), accounts: DEMO_ACCOUNTS },
    requestId: req.requestId,
  });
});

// Only demo addresses have an inbox here; nobody else's codes are ever stored.
router.get("/inbox", async (req, res) => {
  const email = req.query.email;
  if (typeof email !== "string" || !isDemoEmail(email)) throw notFound();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: { messages: await readDemoMail(email) }, requestId: req.requestId });
});

export default router;
