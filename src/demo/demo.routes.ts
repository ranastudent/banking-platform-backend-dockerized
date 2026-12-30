import { Router } from "express";
import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";
import { DEMO_ACCOUNTS, demoPassword, isDemoEmail, isDemoMode } from "./demo.config";
import { readDemoMail } from "./demo.inbox";
import { prisma } from "../config/prisma";
import { isDemoResetEnabled, isResetting, resetDemo } from "./demo.reset";

const router = Router();
const notFound = () => new AppError("Resource not found", 404, ErrorCode.NOT_FOUND);

router.use((_req, _res, next) => next(isDemoMode() ? undefined : notFound()));

// Customers need each other's account numbers to try a transfer.
const withAccountNumbers = async () => {
  const customers = DEMO_ACCOUNTS.filter((account) => account.role === "CUSTOMER").map((account) => account.email as string);
  const rows = await prisma.account.findMany({
    where: { user: { email: { in: customers } } },
    orderBy: { createdAt: "asc" },
    select: { accountNumber: true, user: { select: { email: true } } },
  });
  const numbers = new Map<string, string>();
  for (const row of rows) if (!numbers.has(row.user.email)) numbers.set(row.user.email, row.accountNumber);
  return DEMO_ACCOUNTS.map((account) => ({ ...account, accountNumber: numbers.get(account.email) }));
};

router.get("/accounts", async (req, res) => {
  res.set("Cache-Control", "no-store");
  // The tables are locked while the data is rebuilt, so do not query them then.
  const resetting = isDemoResetEnabled() && isResetting();
  res.json({
    success: true,
    data: {
      password: demoPassword(), accounts: resetting ? [] : await withAccountNumbers(),
      resetEnabled: isDemoResetEnabled(), resetting,
    },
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

// Open to any visitor, so a locked-out demo account can always be recovered.
const COOLDOWN_MS = 60_000;
let lastReset = 0;
router.post("/reset", async (req, res) => {
  if (!isDemoResetEnabled()) throw notFound();
  if (Date.now() - lastReset < COOLDOWN_MS) {
    throw new AppError("The demo was reset a moment ago. Please wait a minute", 429, ErrorCode.CONFLICT);
  }
  lastReset = Date.now();
  await resetDemo();
  res.json({ success: true, data: { reset: true }, requestId: req.requestId });
});

export default router;
