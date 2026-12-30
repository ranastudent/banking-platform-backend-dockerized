import type { NextFunction, Request, Response } from "express";
import { prisma } from "../config/prisma";
import { ensureRedisConnected, redis } from "../config/redis";
import { bootstrapSystem } from "../admin/services/bootstrap.service";
import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";
import { DEMO_ACCOUNTS, isDemoMode } from "./demo.config";
import { seedDemo } from "./demo.seed";
import { ensureDemoFraudModelInBackground } from "./demo.fraud-model";

/**
 * Puts the public demo back to its sample state. It EMPTIES THE DATABASE, keeping
 * only the owner (a super admin that is not a demo account), so it needs its own
 * switch and never runs just because demo mode is on.
 */
export const isDemoResetEnabled = (): boolean =>
  isDemoMode() && (process.env.DEMO_RESET_ENABLED ?? "").trim().toLowerCase() === "true";

const IDLE_MS = 30 * 60 * 1000;
const demoEmails = DEMO_ACCOUNTS.map((account) => account.email as string);

let running: Promise<void> | null = null;
let changedAt: number | null = null;

export const isResetting = (): boolean => running !== null;

const clearRedisData = async () => {
  await ensureRedisConnected();
  // Only cached pages and demo mail. Job queues and rate limits stay.
  for (const match of ["banking:cache:v1:*", "demo:inbox:*"]) {
    for await (const keys of redis.scanIterator({ MATCH: match, COUNT: 200 })) {
      const batch = ([] as string[]).concat(keys as string | string[]);
      if (batch.length) await redis.del(batch);
    }
  }
};

const rebuild = async () => {
  await prisma.$transaction(async (tx) => {
    const owners = await tx.user.findMany({
      where: { role: "ADMIN", isSuperAdmin: true, email: { notIn: demoEmails } },
    });
    // The owner keeps their passkeys; only the sample data is wiped.
    const ownerPasskeys = await tx.passkeyCredential.findMany({ where: { userId: { in: owners.map((o) => o.id) } } });
    const tables = await tx.$queryRaw<Array<{ tablename: string }>>`
      SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'`;
    await tx.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
    for (const owner of owners) {
      await tx.user.create({ data: { ...owner, status: "ACTIVE", failedLoginAttempts: 0, lockedUntil: null } });
    }
    if (ownerPasskeys.length) await tx.passkeyCredential.createMany({ data: ownerPasskeys });
  }, { maxWait: 10_000, timeout: 60_000 });

  await bootstrapSystem({
    email: process.env.DEFAULT_ADMIN_EMAIL ?? "",
    password: process.env.DEFAULT_ADMIN_PASSWORD ?? "",
  });
  await seedDemo();
  await clearRedisData();
};

export const resetDemo = (): Promise<void> => {
  if (!isDemoResetEnabled()) return Promise.reject(new Error("Demo reset is not enabled"));
  running ??= rebuild()
    .then(() => {
      changedAt = null;
      // The reset emptied the model record; the scoring service may need a minute to wake.
      ensureDemoFraudModelInBackground();
    })
    .finally(() => { running = null; });
  return running;
};

// Sign-in upkeep is not a change somebody made to the demo.
const NOT_A_CHANGE = /^\/api\/v1\/(auth\/(refresh|logout)|demo\/)/;

/** Turns requests away while the data is being rebuilt, and notes changes. */
export const demoResetGuard = (req: Request, res: Response, next: NextFunction) => {
  if (!isDemoResetEnabled()) return next();
  const path = req.originalUrl.split("?")[0] ?? "";
  if (isResetting() && !path.startsWith("/api/v1/demo/accounts")) {
    res.set("Retry-After", "10");
    return next(new AppError("The demo is being reset. Please try again in a few seconds", 503, ErrorCode.SERVICE_UNAVAILABLE));
  }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !NOT_A_CHANGE.test(path)) changedAt = Date.now();
  next();
};

/** Resets a changed demo that nobody has touched for half an hour. */
export const resetIfIdle = async (now = Date.now()): Promise<boolean> => {
  if (!isDemoResetEnabled() || changedAt === null || now - changedAt < IDLE_MS) return false;
  await resetDemo();
  return true;
};

export const startDemoIdleReset = (): void => {
  if (!isDemoResetEnabled()) return;
  setInterval(() => {
    resetIfIdle().catch((error: unknown) => console.error("Demo reset failed:", error));
  }, 60_000).unref();
};
