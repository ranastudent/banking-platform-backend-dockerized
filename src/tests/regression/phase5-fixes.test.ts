import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const otps: string[] = [];
vi.mock("../../auth/services/otp.service", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../auth/services/otp.service")>();
  const { hashOtp } = await import("../../auth/utils/otpHash");
  const { prisma: db } = await import("../../config/prisma");
  return {
    ...real,
    sendPendingRegistrationOtp: async (pendingRegistrationId: string) => {
      const otp = String(100000 + otps.length);
      otps.push(otp);
      await db.pendingRegistrationOtp.create({
        data: { pendingRegistrationId, otpHash: await hashOtp(otp), expiresAt: new Date(Date.now() + 600_000) },
      });
    },
  };
});

import app from "../../app";
import { generateAccessToken } from "../../auth/utils/jwt";
import { prisma } from "../../config/prisma";
import { prepareWithdrawal } from "../../transaction/services/withdrawal.service";

const tag = randomUUID();
let sequence = 0;

const makeUser = async (role: "CUSTOMER" | "ADMIN" = "CUSTOMER") => {
  const user = await prisma.user.create({
    data: { name: "Phase5", email: `${tag}-${sequence++}@phase5.test`, passwordHash: "x", role, status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  const auth = { Authorization: `Bearer ${generateAccessToken({ id: user.id, email: user.email, role, status: "ACTIVE" })}` };
  return { user, auth, authUser: { id: user.id, email: user.email, role, status: "ACTIVE" as const } };
};

const makeAccount = (userId: string, balances: Record<string, number>) =>
  prisma.account.create({
    data: {
      userId,
      accountNumber: String(Math.floor(1e15 + Math.random() * 8e15)),
      accountType: "SAVINGS",
      balances: { create: Object.entries(balances).map(([currencyCode, availableBalance]) => ({ currencyCode, availableBalance })) },
    },
  });

const balanceOf = async (accountId: string, currencyCode = "BDT") => {
  const row = await prisma.accountBalance.findUniqueOrThrow({ where: { accountId_currencyCode: { accountId, currencyCode } } });
  return [Number(row.availableBalance), Number(row.lockedBalance)];
};

const requestWithdrawal = (accountId: string, auth: { Authorization: string }, amount: string, currency = "BDT") =>
  request(app).post(`/api/v1/accounts/${accountId}/withdrawals`).set(auth).set("Idempotency-Key", randomUUID()).send({ amount, currency });

let rateId = "";

beforeAll(async () => {
  for (const code of ["BDT", "USD", "EUR", "JPY", "GBP"]) {
    await prisma.currency.upsert({ where: { code }, update: { isActive: true }, create: { code, name: code } });
  }
  // Other suites may leave rates behind; use a version above all of them.
  const latest = await prisma.exchangeRate.findFirst({ where: { baseCurrency: "USD", quoteCurrency: "BDT" }, orderBy: { version: "desc" } });
  const rate = await prisma.exchangeRate.create({
    data: {
      baseCurrency: "USD", quoteCurrency: "BDT", rate: 120, buyRate: 119, sellRate: 121, status: "ACTIVE",
      version: (latest?.version ?? 0) + 1, effectiveFrom: new Date(Date.now() - 1000),
    },
  });
  rateId = rate.id;
});

afterAll(async () => {
  await prisma.exchangeRate.deleteMany({ where: { id: rateId } });
});

describe("Phase 5: withdrawals", () => {
  it("has no legacy route, and never accepts a negative amount", async () => {
    const customer = await makeUser();
    const admin = await makeUser("ADMIN");
    const account = await makeAccount(customer.user.id, { BDT: 1000 });
    await requestWithdrawal(account.id, customer.auth, "800").expect(200);

    await request(app).post(`/api/v1/transactions/withdrawal/${account.id}`).set(admin.auth).send({ amount: "-800", currency: "BDT" }).expect(404);
    await expect(prepareWithdrawal(admin.authUser, account.id, { amount: "-800", currency: "BDT" })).rejects.toThrow("greater than zero");
    expect(await balanceOf(account.id)).toEqual([200, 800]);
  });

  it("applies the per-request maximum to the BDT value", async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.user.id, { USD: 100_000 });
    // 500 USD = 60,000 BDT, above the 50,000 maximum.
    const response = await requestWithdrawal(account.id, customer.auth, "500", "USD");
    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain("exceeds the transaction limit");
    await requestWithdrawal(account.id, customer.auth, "400", "USD").expect(200);
  });

  it("shares one daily limit between currencies", async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.user.id, { BDT: 200_000, USD: 10_000 });
    await requestWithdrawal(account.id, customer.auth, "50000").expect(200);
    await requestWithdrawal(account.id, customer.auth, "400", "USD").expect(200); // 48,000 BDT
    const response = await requestWithdrawal(account.id, customer.auth, "20", "USD"); // 2,400 BDT over 100,000
    expect(response.status).toBe(409);
    expect(response.body.error.message).toContain("Daily withdrawal limit");
    expect(await balanceOf(account.id, "USD")).toEqual([9600, 400]);
  });
});

describe("Phase 5: registration", () => {
  it("does not create an account with a password the verifier does not know", async () => {
    const email = `${tag}@hijack.test`;
    const register = (password: string) => request(app).post("/api/v1/auth/register").send({ name: "Person", email, password });
    const verify = (password?: string) => request(app).post("/api/v1/auth/verify-email").send({ email, otp: otps.at(-1), password });

    await register("Victim#Pass123").expect(201);
    await register("Attacker#Pass123").expect(201);
    await verify().expect(400);
    await verify("Victim#Pass123").expect(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();

    await register("Victim#Pass123").expect(201);
    await verify("Victim#Pass123").expect(200);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(await bcrypt.compare("Victim#Pass123", user.passwordHash)).toBe(true);
  });
});

describe("Phase 5: blocked customers", () => {
  const decide = (url: string, auth: { Authorization: string }, decision: string) =>
    request(app).post(url).set(auth).send({ decision, comment: "phase five" });

  it("cannot have a held or pending transfer approved, but it can still be rejected", async () => {
    const sender = await makeUser();
    const receiver = await makeUser();
    const admin = await makeUser("ADMIN");
    const source = await makeAccount(sender.user.id, { BDT: 100_000 });
    const destination = await makeAccount(receiver.user.id, { BDT: 0 });
    const { prepareTransfer } = await import("../../transaction/services/transfer.service");
    await prepareTransfer(sender.authUser, {
      senderAccount: source.accountNumber, receiverAccount: destination.accountNumber, amount: "30000", currency: "BDT",
    });
    const held = await prisma.transaction.findFirstOrThrow({ where: { sourceAccountId: source.id, status: "ON_HOLD" } });
    const risk = await prisma.riskAnalysis.findFirstOrThrow({ where: { transactionId: held.id } });
    const riskUrl = `/api/v1/admin/risk-reviews/${risk.id}/decision`;
    const setStatus = (status: "ACTIVE" | "BLOCKED") => prisma.user.update({ where: { id: sender.user.id }, data: { status } });

    await setStatus("BLOCKED");
    await decide(riskUrl, admin.auth, "APPROVED").expect(409);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: held.id } })).status).toBe("ON_HOLD");

    await setStatus("ACTIVE");
    await decide(riskUrl, admin.auth, "APPROVED").expect(200);
    const pending = await prisma.transaction.findFirstOrThrow({ where: { sourceAccountId: source.id, status: "PENDING" } });
    const limitUrl = `/api/v1/admin/approvals/transfers/${pending.id}/decision`;

    await setStatus("BLOCKED");
    await decide(limitUrl, admin.auth, "APPROVED").expect(409);
    expect(await balanceOf(destination.id)).toEqual([0, 0]);
    await decide(limitUrl, admin.auth, "REJECTED").expect(200);
    expect(await balanceOf(source.id)).toEqual([100_000, 0]);
  });

  it("cannot have a withdrawal approved", async () => {
    const customer = await makeUser();
    const admin = await makeUser("ADMIN");
    const account = await makeAccount(customer.user.id, { BDT: 1000 });
    const created = await requestWithdrawal(account.id, customer.auth, "100").expect(200);
    const url = `/api/v1/admin/withdrawals/${created.body.data.transaction.id}`;
    await prisma.user.update({ where: { id: customer.user.id }, data: { status: "SUSPENDED" } });
    await request(app).post(`${url}/approve`).set(admin.auth).send({}).expect(409);
    await request(app).post(`${url}/reject`).set(admin.auth).send({ reason: "customer suspended" }).expect(200);
    expect(await balanceOf(account.id)).toEqual([1000, 0]);
  });
});

describe("Phase 5: closing an account", () => {
  const close = (accountId: string, auth: { Authorization: string }) =>
    request(app).patch(`/api/v1/accounts/${accountId}/status`).set(auth).send({ status: "CLOSED" });

  it("is refused while money is available or reserved", async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.user.id, { BDT: 500, USD: 0 });
    await close(account.id, customer.auth).expect(409);
    await requestWithdrawal(account.id, customer.auth, "500").expect(200);
    await close(account.id, customer.auth).expect(409);
    expect((await prisma.account.findUniqueOrThrow({ where: { id: account.id } })).status).toBe("ACTIVE");
  });

  it("works once the account is empty", async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.user.id, { BDT: 0, USD: 0 });
    await close(account.id, customer.auth).expect(200);
  });
});
