import { randomUUID as id } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; html: string }> }));
vi.mock("../../utils/mailer", () => ({
  sendEmail: vi.fn(async (message: { to: string; subject: string; html: string }) => { mail.sent.push(message); }),
}));

import app from "../../app";
import { generateAccessToken, generateRefreshToken } from "../../auth/utils/jwt";
import { hashRefreshToken } from "../../auth/utils/refreshTokenHash";
import { prisma } from "../../config/prisma";

/* Fixes from the second live QA round. */
type Role = "CUSTOMER" | "ADMIN" | "SUPPORT" | "AUDITOR" | "RISK_ANALYST";
const PASSWORD = "Str0ng!Passw0rd";

const makeUser = async (role: Role = "CUSTOMER", name = role) => {
  const user = await prisma.user.create({
    data: { name, email: `${id()}@qa2.test`, phone: `01${Math.floor(1e8 + Math.random() * 8e8)}`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  const authUser = { id: user.id, email: user.email, role, status: "ACTIVE" as const };
  return { ...user, authUser, auth: { Authorization: `Bearer ${generateAccessToken(authUser)}` } };
};
const makeAccount = (userId: string) =>
  prisma.account.create({
    data: {
      userId, accountNumber: String(Math.floor(1e15 + Math.random() * 8e15)), accountType: "SAVINGS",
      balances: { create: [{ currencyCode: "BDT", availableBalance: 0 }] },
    },
  });
const lastCode = (to: string) => mail.sent.filter((m) => m.to === to).at(-1)?.html.match(/<h1>(\d{6})<\/h1>/)?.[1];

beforeEach(() => { mail.sent.length = 0; });

describe("a malformed id in the URL", () => {
  it("is a 400, not a server error", async () => {
    const customer = await makeUser();
    for (const path of ["/api/v1/accounts/not-a-uuid", "/api/v1/transactions/not-a-uuid"]) {
      const response = await request(app).get(path).set(customer.auth);
      expect(response.status, path).toBe(400);
      expect(response.body.error.code).toBe("BAD_REQUEST");
    }
  });
});

describe("changing your password", () => {
  it("needs the current password, then signs every session out", async () => {
    const user = await makeUser();
    const token = generateRefreshToken(user.authUser);
    await prisma.refreshToken.create({ data: { userId: user.id, tokenHash: hashRefreshToken(token), expiresAt: new Date(Date.now() + 86_400_000) } });

    await request(app).post("/api/v1/users/me/password").set(user.auth).send({ currentPassword: "wrong-one", newPassword: "New-Passw0rd-1" }).expect(400);
    await request(app).post("/api/v1/users/me/password").set(user.auth).send({ currentPassword: PASSWORD, newPassword: "short" }).expect(400);
    await request(app).post("/api/v1/users/me/password").set(user.auth).send({ currentPassword: PASSWORD, newPassword: PASSWORD }).expect(400);
    await request(app).post("/api/v1/users/me/password").set(user.auth).send({ currentPassword: PASSWORD, newPassword: "New-Passw0rd-1" }).expect(200);

    expect(await prisma.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "PASSWORD_CHANGED", entityId: user.id } })).toBe(1);
    expect(mail.sent.some((m) => m.to === user.email && /password was changed/i.test(m.subject))).toBe(true);
    await request(app).post("/api/v1/auth/login").send({ email: user.email, password: PASSWORD }).expect(401);
    await request(app).post("/api/v1/auth/login").send({ email: user.email, password: "New-Passw0rd-1" }).expect(200);
  });
});

describe("sign-in codes (two-step sign-in) for customers", () => {
  it("is off by default, and once on every sign-in needs the emailed code", async () => {
    const user = await makeUser();
    const me = await request(app).get("/api/v1/users/me").set(user.auth).expect(200);
    expect(me.body.data.twoFactorEnabled).toBe(false);

    await request(app).patch("/api/v1/users/me/two-factor").set(user.auth).send({ enabled: true, currentPassword: "wrong-one" }).expect(400);
    await request(app).patch("/api/v1/users/me/two-factor").set(user.auth).send({ enabled: true, currentPassword: PASSWORD }).expect(200);

    const first = await request(app).post("/api/v1/auth/login").send({ email: user.email, password: PASSWORD }).expect(200);
    expect(first.body.data.otpRequired).toBe(true);
    expect(first.body.data.accessToken).toBeUndefined();
    const done = await request(app).post("/api/v1/auth/login/verify-otp")
      .send({ challengeId: first.body.data.challengeId, otp: lastCode(user.email) }).expect(200);
    expect(done.body.data.accessToken).toEqual(expect.any(String));

    await request(app).patch("/api/v1/users/me/two-factor").set(user.auth).send({ enabled: false, currentPassword: PASSWORD }).expect(200);
    const plain = await request(app).post("/api/v1/auth/login").send({ email: user.email, password: PASSWORD }).expect(200);
    expect(plain.body.data.accessToken).toEqual(expect.any(String));
    expect(await prisma.auditLog.count({ where: { entityId: user.id, action: { in: ["TWO_FACTOR_ENABLED", "TWO_FACTOR_DISABLED"] } } })).toBe(2);
  });

  it("cannot be turned off by staff", async () => {
    const staff = await makeUser("SUPPORT");
    vi.stubEnv("STAFF_LOGIN_OTP_REQUIRED", "true");
    try {
      await request(app).patch("/api/v1/users/me/two-factor").set(staff.auth).send({ enabled: false, currentPassword: PASSWORD }).expect(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("finding a customer without knowing ids", () => {
  it("finds by name, email or account number and returns the ids the forms need", async () => {
    const customer = await makeUser("CUSTOMER", `Lookup ${id().slice(0, 8)}`);
    const account = await makeAccount(customer.id);
    const beneficiary = await prisma.beneficiary.create({
      data: { userId: customer.id, beneficiaryType: "INTERNAL", displayName: "Cousin", accountReference: "1234567890123456", currencyCode: "BDT" },
    });
    const auditor = await makeUser("AUDITOR");
    for (const query of [customer.name, customer.email, account.accountNumber.slice(-10)]) {
      const response = await request(app).get("/api/v1/staff/lookup/customers").query({ query }).set(auditor.auth).expect(200);
      const found = response.body.data.customers.find((c: { id: string }) => c.id === customer.id);
      expect(found, query).toBeTruthy();
      expect(found.accounts[0]).toMatchObject({ id: account.id, accountNumber: account.accountNumber });
      expect(found.beneficiaries[0]).toMatchObject({ id: beneficiary.id, displayName: "Cousin" });
    }
    expect(await prisma.auditLog.count({ where: { userId: auditor.id, action: "DATA_VIEWED" } })).toBeGreaterThan(0);
  });

  it("masks contact details for support, and is closed to customers", async () => {
    const customer = await makeUser("CUSTOMER", `Masked ${id().slice(0, 8)}`);
    const account = await makeAccount(customer.id);
    const support = await makeUser("SUPPORT");
    const response = await request(app).get("/api/v1/staff/lookup/customers").query({ query: customer.name }).set(support.auth).expect(200);
    const found = response.body.data.customers.find((c: { id: string }) => c.id === customer.id);
    expect(found.email).not.toBe(customer.email);
    expect(found.accounts[0].accountNumber).toBe(`****${account.accountNumber.slice(-4)}`);
    await request(app).get("/api/v1/staff/lookup/customers").query({ query: "ab" }).set(customer.auth).expect(403);
    await request(app).get("/api/v1/staff/lookup/customers").query({ query: "a" }).set(support.auth).expect(400);
  });
});
