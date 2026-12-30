import { randomUUID as id } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../../app";
import { prisma } from "../../config/prisma";
import { ensureRedisConnected, redis } from "../../config/redis";
import { DEMO_ACCOUNTS, demoPassword, isBlockedForDemo } from "../../demo/demo.config";
import { seedDemo } from "../../demo/demo.seed";
import { prepareOnStart, resetDemo, resetIfIdle } from "../../demo/demo.reset";
import { ensureDemoFraudModel } from "../../demo/demo.fraud-model";
import { hashPassword } from "../../auth/utils/password";
import { isMockPaymentSimulatorEnabled } from "../../config/simulator";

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

  it("lets visitors try staff and currency changes but not change sign-in details", async () => {
    const auth = { Authorization: `Bearer ${await signIn("superadmin@demo.example")}` };
    await request(app).patch("/api/v1/users/me").set(auth).send({ name: "Changed" }).expect(403);
    await request(app).post("/api/v1/auth/reset-password/request").send({ email: "AYESHA@demo.example" }).expect(403);
    // Mail to an address the visitor typed must not be sent.
    const made = await request(app).post("/api/v1/admin/staff").set(auth)
      .send({ name: "Visitor Staff", email: `visitor-${id()}@example.test`, role: "SUPPORT" }).expect(201);
    expect(made.body.data.invited).toBe(false);
    expect(isBlockedForDemo("POST", "/api/v1/admin/currencies/disable")).toBe(false);
  });

  it("does not let anyone block the owner account", async () => {
    const owner = await prisma.user.create({ data: { name: "Owner", email: `owner-${id()}@example.test`,
      passwordHash: "x", role: "ADMIN", isSuperAdmin: true, status: "ACTIVE" } });
    const auth = { Authorization: `Bearer ${await signIn("superadmin@demo.example")}` };
    for (const status of ["BLOCKED", "SUSPENDED"]) {
      await request(app).patch(`/api/v1/admin/users/${owner.id}/status`).set(auth).send({ status, reason: "Checked by the test suite before the change" }).expect(403);
    }
    await request(app).patch(`/api/v1/admin/staff/${owner.id}/role`).set(auth).send({ role: "SUPPORT" }).expect(403);
    expect(await prisma.user.findUnique({ where: { id: owner.id }, select: { status: true, role: true } }))
      .toEqual({ status: "ACTIVE", role: "ADMIN" });
    await prisma.user.delete({ where: { id: owner.id } }).catch(() => undefined);
  });

  it("hides real email addresses from demo accounts", async () => {
    const real = await prisma.user.create({ data: { name: "Real Person", email: `real-${id()}@example.test`,
      passwordHash: "x", role: "SUPPORT", status: "ACTIVE" } });
    const token = await signIn("superadmin@demo.example");
    const staff = await request(app).get("/api/v1/admin/staff").set("Authorization", `Bearer ${token}`).expect(200);
    const text = JSON.stringify(staff.body);
    expect(text).not.toContain(real.email);
    expect(text).toContain("re***@example.test");
    expect(text).toContain("admin1@demo.example");
    await prisma.user.delete({ where: { id: real.id } });
  }, 60_000);

  it("hides real email addresses in the audit log CSV download too", async () => {
    const real = await prisma.user.create({ data: { name: "Real Owner", email: `real-${id()}@example.test`,
      passwordHash: "x", role: "ADMIN", status: "ACTIVE" } });
    await prisma.auditLog.create({ data: { userId: real.id, action: "QA_EXPORT_CHECK", entityType: "USER", entityId: real.id,
      description: `Changed by ${real.email}` } });
    const token = await signIn("auditor1@demo.example");
    const csv = await request(app).get("/api/v1/admin/audit-logs/export").query({ action: "QA_EXPORT_CHECK" })
      .set("Authorization", `Bearer ${token}`).expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text).not.toContain(real.email);
    expect(csv.text).toContain("re***@example.test");
    await prisma.auditLog.deleteMany({ where: { action: "QA_EXPORT_CHECK" } });
    await prisma.user.delete({ where: { id: real.id } });
  }, 60_000);

  it("keeps demo passwords as published but lets a visitor try sign-in codes", async () => {
    const token = await signIn("tanvir@demo.example");
    const auth = { Authorization: `Bearer ${token}` };
    await request(app).post("/api/v1/users/me/password").set(auth)
      .send({ currentPassword: demoPassword(), newPassword: "Another-Pass-2026" }).expect(403);
    await request(app).patch("/api/v1/users/me/two-factor").set(auth).send({ enabled: true, currentPassword: demoPassword() }).expect(200);
    // The code for the next sign-in shows in the demo inbox.
    expect(await signIn("tanvir@demo.example")).toEqual(expect.any(String));
    await request(app).patch("/api/v1/users/me/two-factor").set(auth).send({ enabled: false, currentPassword: demoPassword() }).expect(200);
  }, 60_000);

  it("lists each demo customer's account number and points codes to the demo inbox", async () => {
    const info = await request(app).get("/api/v1/demo/accounts").expect(200);
    const customers = info.body.data.accounts.filter((a: { role: string }) => a.role === "CUSTOMER");
    for (const customer of customers) expect(customer.accountNumber, customer.email).toMatch(/^\d+$/);

    const token = await signIn("ayesha@demo.example");
    const account = await prisma.account.findFirstOrThrow({ where: { accountNumber: customers[0].accountNumber } });
    const otp = await request(app).post(`/api/v1/accounts/${account.id}/withdrawals/otp/request`)
      .set("Authorization", `Bearer ${token}`).send({ amount: "10", currency: "BDT" }).expect(200);
    expect(otp.body.data.message).toContain("demo inbox");
  }, 60_000);

  it("puts back the running fraud model after the demo is emptied", async () => {
    const info = { modelName: `demo-model-${id()}`, modelVersion: "v1", featureSchemaVersion: "v1",
      artifactChecksum: "a".repeat(64), reviewThreshold: 0.5, declineThreshold: 0.9 };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(info), { status: 200 }));
    vi.stubEnv("FRAUD_MODEL_INFERENCE_URL", "http://fraud-model.test/predict");
    try {
      await prisma.fraudModelRegistry.updateMany({ where: { status: "DEPLOYED" }, data: { status: "DISABLED" } });
      expect(await ensureDemoFraudModel()).toBe(true);
      const model = await prisma.fraudModelRegistry.findFirstOrThrow({ where: { name: info.modelName } });
      expect(model).toMatchObject({ status: "DEPLOYED", version: "v1", artifactChecksum: info.artifactChecksum });
      expect(String(fetchMock.mock.calls[0]?.[0])).toBe("http://fraud-model.test/model-info");
      // Already deployed: nothing more to do.
      expect(await ensureDemoFraudModel()).toBe(false);
      await prisma.fraudModelRegistry.delete({ where: { id: model.id } });
    } finally {
      fetchMock.mockRestore();
      vi.stubEnv("FRAUD_MODEL_INFERENCE_URL", "");
    }
  });

  it("allows simulated payments on a live server only in demo mode", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYMENT_SIMULATOR_ENABLED", "true");
    vi.stubEnv("PAYMENT_PROVIDER_MODE", "mock");
    expect(isMockPaymentSimulatorEnabled()).toBe(true);
    vi.stubEnv("DEMO_MODE", "false");
    expect(isMockPaymentSimulatorEnabled()).toBe(false);
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("DEMO_MODE", "true");
  });

  it("lets a visitor who registered with their own email use the payment simulator", async () => {
    const email = `visitor-${Date.now()}@example.com`;
    const password = "Visitor-Own-Pass-123!";
    const user = await prisma.user.create({
      data: { name: "Own Email Visitor", email, passwordHash: await hashPassword(password), status: "ACTIVE", emailVerifiedAt: new Date() },
    });
    const login = await request(app).post("/api/v1/auth/login").send({ email, password });
    const token = login.body.data.accessToken as string;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PAYMENT_SIMULATOR_ENABLED", "true");
    vi.stubEnv("PAYMENT_PROVIDER_MODE", "mock");
    try {
      const response = await request(app).post("/api/v1/deposits/simulator/BKASH/00000000-0000-0000-0000-000000000000/complete")
        .set("Authorization", `Bearer ${token}`).send({ outcome: "success" });
      // Past the gate: the only problem left is that this deposit does not exist.
      expect([response.status, response.body.error?.message]).toEqual([404, "Deposit not found"]);
    } finally {
      vi.stubEnv("NODE_ENV", "test");
      await prisma.user.update({ where: { id: user.id }, data: { status: "INACTIVE" } });
    }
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

  it("never empties the database unless reset is switched on", async () => {
    await request(app).post("/api/v1/demo/reset").expect(404);
    await expect(resetDemo()).rejects.toThrow("not enabled");
    vi.stubEnv("DEMO_MODE", "false");
    vi.stubEnv("DEMO_RESET_ENABLED", "true");
    await expect(resetDemo()).rejects.toThrow("not enabled");
    vi.stubEnv("DEMO_MODE", "true");
    vi.stubEnv("DEMO_RESET_ENABLED", "");
  });

  it("puts the demo back to its sample state and keeps the owner", async () => {
    vi.stubEnv("DEMO_RESET_ENABLED", "true");
    const owner = await prisma.user.create({ data: { name: "Owner", email: `owner-${id()}@example.test`,
      passwordHash: "kept-hash", role: "ADMIN", isSuperAdmin: true, status: "ACTIVE" } });
    const ownerPasskey = await prisma.passkeyCredential.create({ data: { userId: owner.id, credentialId: `cred-${id()}`,
      publicKey: Buffer.from([1, 2, 3]), counter: 0, transports: [], name: "Owner laptop" } });
    const oldToken = await signIn("admin1@demo.example");
    await prisma.currency.update({ where: { code: "USD" }, data: { isActive: false } });
    await prisma.user.update({ where: { email: "admin2@demo.example" }, data: { status: "BLOCKED" } });
    const visitor = await prisma.user.create({ data: { name: "Visitor", email: `v-${id()}@example.test`, passwordHash: "x" } });

    await request(app).post("/api/v1/demo/reset").expect(200);

    expect((await prisma.user.findUnique({ where: { id: owner.id } }))?.passwordHash).toBe("kept-hash");
    expect((await prisma.passkeyCredential.findUnique({ where: { id: ownerPasskey.id } }))?.name).toBe("Owner laptop");
    expect(await prisma.user.findUnique({ where: { id: visitor.id } })).toBeNull();
    expect((await prisma.currency.findUnique({ where: { code: "USD" } }))?.isActive).toBe(true);
    expect(await signIn("admin2@demo.example")).toEqual(expect.any(String));
    expect(await signIn("ayesha@demo.example")).toEqual(expect.any(String));
    await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${oldToken}`).expect(401);
    // Pressing it again at once is refused.
    await request(app).post("/api/v1/demo/reset").expect(429);
  }, 120_000);

  it("resets a changed demo only after half an hour without changes", async () => {
    vi.stubEnv("DEMO_RESET_ENABLED", "true");
    expect(await resetIfIdle(Date.now() + 3_600_000)).toBe(true); // sign-ins above were changes
    expect(await resetIfIdle(Date.now() + 3_600_000)).toBe(false);
    await request(app).post("/api/v1/auth/login").send({ email: "nusrat@demo.example", password: demoPassword() });
    expect(await resetIfIdle(Date.now() + 60_000)).toBe(false);
    expect(await resetIfIdle(Date.now() + 31 * 60_000)).toBe(true);
    await prisma.user.deleteMany({ where: { name: "Owner" } });
  }, 120_000);

  it("keeps an unchanged demo at start-up and rebuilds it after a change", async () => {
    vi.stubEnv("DEMO_RESET_ENABLED", "true");
    await redis.del("demo:data:clean");
    await prepareOnStart();
    const balance = async () => (await prisma.user.findUnique({ where: { email: "nusrat@demo.example" } }))!.id;
    const first = await balance();

    // A restart with untouched data, even after someone signed in, keeps it.
    const token = await signIn("admin1@demo.example");
    await prepareOnStart();
    expect(await balance()).toBe(first);

    // Any other change means the next start rebuilds.
    await request(app).patch("/api/v1/admin/currencies/USD").set("Authorization", `Bearer ${token}`).send({});
    await vi.waitFor(async () => expect(await redis.get("demo:data:clean")).toBeNull());
    await prepareOnStart();
    expect(await balance()).not.toBe(first);

    // While it rebuilds, the account list says so instead of waiting on the database.
    await redis.del("demo:data:clean");
    const running = prepareOnStart();
    const during = await request(app).get("/api/v1/demo/accounts").expect(200);
    expect(during.body.data).toMatchObject({ resetting: true, accounts: [] });
    await running;
    await redis.del("demo:data:clean");
  }, 180_000);
});
