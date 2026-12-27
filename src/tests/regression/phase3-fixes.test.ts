import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID as id } from "node:crypto";

const mails: string[] = [];
vi.mock("../../utils/mailer", async (original) => ({
  ...(await original<typeof import("../../utils/mailer")>()),
  sendEmail: async (mail: { html: string }) => { mails.push(mail.html); },
}));

import app from "../../app";
import { prisma } from "../../config/prisma";
import { generateAccessToken } from "../../auth/utils/jwt";
import { hashPassword } from "../../auth/utils/password";
import { isMockPaymentSimulatorEnabled } from "../../config/simulator";

const user = async (role: "CUSTOMER" | "ADMIN", passwordHash = "x") => {
  const u = await prisma.user.create({ data: { name: "r", email: `${id()}@x.test`, passwordHash, role, status: "ACTIVE", emailVerifiedAt: new Date() } });
  return { id: u.id, email: u.email, role: u.role, status: u.status };
};
const account = (userId: string) => prisma.account.create({ data: { userId, accountNumber: id().replace(/\D/g, "").padEnd(17, "1").slice(0, 17), accountType: "SAVINGS", status: "ACTIVE",
  balances: { create: [{ currencyCode: "BDT", availableBalance: 10_000_000 }] } } });
type U = Awaited<ReturnType<typeof user>>;
const auth = (u: U) => `Bearer ${generateAccessToken(u)}`;
const withdraw = (u: U, accountId: string, body: object) =>
  request(app).post(`/api/v1/accounts/${accountId}/withdrawals`).set("Authorization", auth(u)).set("Idempotency-Key", id()).send(body);

beforeAll(async () => {
  await prisma.currency.upsert({ where: { code: "BDT" }, update: { isActive: true }, create: { code: "BDT", name: "Taka", symbol: "৳", decimalPlaces: 2 } });
});
afterAll(() => { process.env.TRANSACTION_OTP_REQUIRED = "false"; });

describe("phase 3 controls", () => {
  it("lets only the customer start a withdrawal, and an admin settle it", async () => {
    const [customer, maker, checker] = [await user("CUSTOMER"), await user("ADMIN"), await user("ADMIN")];
    const acc = await account(customer.id);
    expect((await withdraw(maker, acc.id, { amount: "10", currency: "BDT" })).status).toBe(403);
    const created = await withdraw(customer, acc.id, { amount: "10", currency: "BDT" });
    const txId = created.body.data.transaction.id;
    const approve = (u: U) => request(app).post(`/api/v1/admin/withdrawals/${txId}/approve`).set("Authorization", auth(u)).send({});
    expect((await approve(customer)).status).toBe(403);
    expect((await approve(checker)).status).toBe(200);
    const complete = (u: U) => request(app).post(`/api/v1/admin/withdrawals/${txId}/complete`).set("Authorization", auth(u)).send({ payoutReference: "BANK-1" });
    expect((await complete(maker)).status).toBe(200);
  });

  it("applies the daily withdrawal limit per customer, not per account", async () => {
    const { env } = await import("../../config/env");
    const each = String(Math.min(Number(env.withdrawal.maxAmount), Number(env.transactionLimits.dailyWithdrawalLimit)));
    const customer = await user("CUSTOMER");
    const statuses: number[] = [];
    const count = Math.floor(Number(env.transactionLimits.dailyWithdrawalLimit) / Number(each)) + 1;
    for (let i = 0; i < count; i += 1) {
      const acc = await account(customer.id);
      statuses.push((await withdraw(customer, acc.id, { amount: each, currency: "BDT" })).status);
    }
    expect(statuses.at(-1)).toBe(409);
    expect(statuses.slice(0, -1).every((s) => s < 300)).toBe(true);
  });

  it("requires a matching, single-use OTP for a customer withdrawal", async () => {
    process.env.TRANSACTION_OTP_REQUIRED = "true";
    const customer = await user("CUSTOMER");
    const acc = await account(customer.id);
    const body = { amount: "10", currency: "BDT" };
    expect((await withdraw(customer, acc.id, body)).status).toBe(400);
    const sent = await request(app).post(`/api/v1/accounts/${acc.id}/withdrawals/otp/request`).set("Authorization", auth(customer)).send(body);
    expect(sent.status).toBe(200);
    const otp = /<h1>(\d{6})<\/h1>/.exec(mails.at(-1)!)![1]!;
    expect((await withdraw(customer, acc.id, { ...body, amount: "11", otp })).status).toBe(400);
    expect((await withdraw(customer, acc.id, { ...body, otp })).status).toBeLessThan(300);
    expect((await withdraw(customer, acc.id, { ...body, otp })).status).toBe(400);
    process.env.TRANSACTION_OTP_REQUIRED = "false";
  });

  it("blocks a blocked user's still-valid token immediately", async () => {
    const customer = await user("CUSTOMER");
    const token = auth(customer);
    const call = () => request(app).get("/api/v1/accounts").set("Authorization", token);
    expect((await call()).status).toBe(200);
    await prisma.user.update({ where: { id: customer.id }, data: { status: "SUSPENDED" as never } }).catch(() => prisma.user.update({ where: { id: customer.id }, data: { status: "INACTIVE" } }));
    expect((await call()).status).toBe(403);
  });

  it("locks login after repeated failures, even when they arrive together", async () => {
    const customer = await user("CUSTOMER", await hashPassword("Right-Password-1!"));
    const login = (password: string) => request(app).post("/api/v1/auth/login").send({ email: customer.email, password });
    const guesses = await Promise.all(Array.from({ length: 12 }, () => login("Wrong-Password-1!")));
    expect(new Set(guesses.map((g) => g.body.error.message))).toEqual(new Set(["Invalid email or password"]));
    const row = await prisma.user.findUniqueOrThrow({ where: { id: customer.id } });
    expect(row.failedLoginAttempts).toBe(5);
    expect((await login("Right-Password-1!")).status).toBe(401);
    await prisma.user.update({ where: { id: customer.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    expect((await login("Right-Password-1!")).status).toBe(200);
  });

  it("ends every session when an old refresh token is reused", async () => {
    const customer = await user("CUSTOMER", await hashPassword("Right-Password-1!"));
    const first = (await request(app).post("/api/v1/auth/login").send({ email: customer.email, password: "Right-Password-1!" })).body.data.refreshToken;
    const refresh = (refreshToken: string) => request(app).post("/api/v1/auth/refresh").send({ refreshToken });
    const second = (await refresh(first)).body.data.refreshToken;
    expect((await refresh(first)).status).toBe(401);
    expect((await refresh(second)).status).toBe(401);
  });

  it("keeps the mock payment provider off unless explicitly enabled", () => {
    const saved = { ...process.env };
    delete process.env.NODE_ENV;
    expect(isMockPaymentSimulatorEnabled()).toBe(false);
    process.env.NODE_ENV = "development";
    delete process.env.PAYMENT_SIMULATOR_ENABLED;
    expect(isMockPaymentSimulatorEnabled()).toBe(false);
    Object.assign(process.env, saved);
  });
});
