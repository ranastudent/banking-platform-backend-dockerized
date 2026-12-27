import { randomUUID as id } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../../app";
import { prisma } from "../../config/prisma";
import { ensureRedisConnected, redis } from "../../config/redis";
import { DEMO_ACCOUNTS, demoPassword, isBlockedForDemo } from "../../demo/demo.config";
import { seedDemo } from "../../demo/demo.seed";

const emails = DEMO_ACCOUNTS.map((a) => a.email);
const codeFor = async (email: string): Promise<string> =>
  (await request(app).get("/api/v1/demo/inbox").query({ email })).body.data.messages[0].code;

const signIn = async (email: string) => {
  const first = await request(app).post("/api/v1/auth/login").send({ email, password: demoPassword() });
  if (!first.body.data.otpRequired) return first.body.data.accessToken as string;
  const done = await request(app).post("/api/v1/auth/login/verify-otp")
    .send({ challengeId: first.body.data.challengeId, otp: await codeFor(email) });
  return done.body.data.accessToken as string;
};

describe("demo mode", () => {
  let superAdmins: string[] = [];
  beforeAll(async () => {
    vi.stubEnv("DEMO_MODE", "true");
    vi.stubEnv("STAFF_LOGIN_OTP_REQUIRED", "true");
    await ensureRedisConnected();
    superAdmins = (await prisma.user.findMany({ where: { isSuperAdmin: true }, select: { id: true } })).map((u) => u.id);
    for (const code of ["BDT", "USD", "EUR", "GBP", "JPY"]) {
      await prisma.currency.upsert({ where: { code }, update: { isActive: true }, create: { code, name: code, isActive: true } });
    }
    await redis.del(emails.map((e) => `demo:inbox:${e}`));
    await seedDemo();
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllEnvs();
    // Other tests create their own rates; the sample ones would collide with them.
    await prisma.exchangeRate.deleteMany({ where: { source: "DEMO_SEED" } });
    // Leave no extra super admin behind for other tests.
    await prisma.user.updateMany({ where: { email: { in: emails } }, data: { isSuperAdmin: false, status: "INACTIVE" } });
    await prisma.user.updateMany({ where: { id: { in: superAdmins }, email: { notIn: emails } }, data: { isSuperAdmin: true } });
  });

  it("lets every demo account sign in, with the staff code shown on screen", async () => {
    for (const { email } of DEMO_ACCOUNTS) expect(await signIn(email), email).toEqual(expect.any(String));
  }, 60_000);

  it("does not limit sign-in codes or lock a shared demo account", async () => {
    for (let i = 0; i < 7; i += 1) await request(app).post("/api/v1/auth/login").send({ email: "admin1@demo.example", password: "wrong-password" });
    for (let i = 0; i < 6; i += 1) expect(await signIn("admin1@demo.example")).toEqual(expect.any(String));
  }, 60_000);

  it("shows an inbox only for demo addresses and only in demo mode", async () => {
    await request(app).get("/api/v1/demo/inbox").query({ email: `real-${id()}@example.test` }).expect(404);
    vi.stubEnv("DEMO_MODE", "false");
    await request(app).get("/api/v1/demo/inbox").query({ email: "admin1@demo.example" }).expect(404);
    await request(app).get("/api/v1/demo/accounts").expect(404);
    await expect(seedDemo()).rejects.toThrow("DEMO_MODE");
    vi.stubEnv("DEMO_MODE", "true");
  });

  it("stops visitors changing passwords, profiles and staff", async () => {
    const token = await signIn("superadmin@demo.example");
    const auth = { Authorization: `Bearer ${token}` };
    await request(app).patch("/api/v1/users/me").set(auth).send({ name: "Changed" }).expect(403);
    await request(app).post("/api/v1/admin/staff").set(auth).send({}).expect(403);
    await request(app).patch("/API/V1/Admin/Currencies/USD/Status/").set(auth).send({}).expect(403);
    await request(app).post("/api/v1/auth/reset-password/request").send({ email: "AYESHA@demo.example" }).expect(403);
    expect(isBlockedForDemo("GET", "/api/v1/admin/staff")).toBe(false);
  });

  it("repairs a demo account without duplicating its sample data", async () => {
    const where = { sourceAccount: { user: { email: { in: emails } } } };
    const before = await prisma.transaction.count({ where });
    expect(before).toBeGreaterThan(0);
    await prisma.user.update({ where: { email: "tanvir@demo.example" }, data: { status: "BLOCKED", passwordHash: "x" } });
    await seedDemo();
    expect(await signIn("tanvir@demo.example")).toEqual(expect.any(String));
    expect(await prisma.transaction.count({ where })).toBe(before);
  }, 60_000);
});
