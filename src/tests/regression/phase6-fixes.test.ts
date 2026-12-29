import { randomUUID as id } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "../../app";
import { generateAccessToken } from "../../auth/utils/jwt";
import { prisma } from "../../config/prisma";
import { createMockDepositAdapters } from "../../deposits/providers/adapters/mock.adapter";
import { registerDepositProviderAdapter } from "../../deposits/providers/provider.registry";
import { createExternalDeposit, settleVerifiedDeposit } from "../../deposits/services/deposit.request.service";
import { createBdtRate } from "../helpers/bdtRate";

const PASSWORD = "Str0ng!Passw0rd";

const makeUser = async (role: "CUSTOMER" | "ADMIN" = "CUSTOMER", isSuperAdmin = false) => {
  const u = await prisma.user.create({
    data: { name: "Phase6", email: `${id()}@phase6.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isSuperAdmin, status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  const token = generateAccessToken({ id: u.id, email: u.email, role, status: "ACTIVE" });
  return { ...u, auth: { Authorization: `Bearer ${token}` }, authUser: { id: u.id, email: u.email, role, status: "ACTIVE" as const } };
};

const makeAccount = (userId: string, balances: Record<string, number> = { USD: 10_000, JPY: 0 }) =>
  prisma.account.create({
    data: {
      userId, accountNumber: String(Math.floor(1e15 + Math.random() * 8e15)), accountType: "SAVINGS",
      balances: { create: Object.entries(balances).map(([currencyCode, availableBalance]) => ({ currencyCode, availableBalance })) },
    },
  });

const balance = async (accountId: string, currencyCode = "USD") =>
  Number((await prisma.accountBalance.findUnique({ where: { accountId_currencyCode: { accountId, currencyCode } } }))?.availableBalance ?? 0);

const cleanups: Array<() => Promise<unknown>> = [];

beforeAll(async () => {
  for (const adapter of createMockDepositAdapters()) registerDepositProviderAdapter(adapter);
  for (const [code, decimalPlaces] of [["BDT", 2], ["USD", 2], ["JPY", 0]] as const) {
    await prisma.currency.upsert({ where: { code }, update: { isActive: true, decimalPlaces }, create: { code, name: code, decimalPlaces } });
  }
  cleanups.push(await createBdtRate("USD", 100));
  for (const code of ["USD", "JPY"]) {
    await prisma.currencyReserve.upsert({
      where: { currencyCode: code },
      update: { availableReserve: 1_000_000, minimumReserve: 0 },
      create: { currencyCode: code, availableReserve: 1_000_000, minimumReserve: 0 },
    });
  }
  const latest = await prisma.exchangeRate.aggregate({ where: { baseCurrency: "USD", quoteCurrency: "JPY" }, _max: { version: true } });
  const rate = await prisma.exchangeRate.create({
    data: { baseCurrency: "USD", quoteCurrency: "JPY", rate: 150, status: "ACTIVE", version: (latest._max.version ?? 0) + 1, effectiveFrom: new Date(Date.now() - 1000) },
  });
  cleanups.push(() => prisma.exchangeRate.deleteMany({ where: { id: rate.id } }));
});

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

describe("Phase 6: admin cannot lock themselves out", () => {
  it.each(["BLOCKED", "SUSPENDED"])("refuses setting own status to %s", async (status) => {
    const admin = await makeUser("ADMIN");
    const response = await request(app).patch(`/api/v1/admin/users/${admin.id}/status`).set(admin.auth).send({ status, reason: "Checked by the test suite before the change" });
    expect(response.status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).status).toBe("ACTIVE");
  });

  it("still lets an admin ask to block someone else", async () => {
    const [admin, customer] = [await makeUser("ADMIN"), await makeUser()];
    await request(app).patch(`/api/v1/admin/users/${customer.id}/status`).set(admin.auth).send({ status: "BLOCKED", reason: "Checked by the test suite before the change" }).expect(202);
  });
});

describe("Phase 6: reserve adjustment needs a second admin", () => {
  const BASE = "/api/v1/admin/currency-reserves";
  const reserveOf = async () => Number((await prisma.currencyReserve.findUniqueOrThrow({ where: { currencyCode: "JPY" } })).availableReserve);
  const submit = (admin: { auth: { Authorization: string } }, key: string, amount = "1000") =>
    request(app).post(`${BASE}/JPY/adjust`).set(admin.auth).set("Idempotency-Key", key).send({ amount, direction: "INCREASE", reason: "top up" });
  const decide = (admin: { auth: { Authorization: string } }, requestId: string, decision = "APPROVED") =>
    request(app).post(`${BASE}/adjustments/${requestId}/decision`).set(admin.auth).send({ decision });

  it("does not move money on submit, and replays a repeated submit", async () => {
    const maker = await makeUser("ADMIN");
    const before = await reserveOf();
    await request(app).post(`${BASE}/JPY/adjust`).set(maker.auth).send({ amount: "1000", direction: "INCREASE", reason: "no key" }).expect(400);
    const key = id();
    const first = await submit(maker, key).expect(202);
    const again = await submit(maker, key).expect(202);
    expect(again.body.data).toEqual(first.body.data);
    await submit(maker, key, "2000").expect(409);
    expect(await prisma.reserveAdjustmentRequest.count({ where: { requestedById: maker.id } })).toBe(1);
    expect(await reserveOf()).toBe(before);
  });

  it("applies the change once, only after a different admin approves", async () => {
    const [maker, checker] = [await makeUser("ADMIN"), await makeUser("ADMIN")];
    await prisma.user.update({ where: { id: checker.id }, data: { isSuperAdmin: true } });
    const before = await reserveOf();
    const requestId = (await submit(maker, id()).expect(202)).body.data.adjustmentRequest.id;
    await decide(maker, requestId).expect(403);
    expect(await reserveOf()).toBe(before);

    const results = await Promise.all([decide(checker, requestId), decide(checker, requestId)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await reserveOf()).toBe(before + 1000);
    await decide(checker, requestId, "REJECTED").expect(409);
  });

  it("lets the requester cancel, and lists pending requests", async () => {
    const maker = await makeUser("ADMIN");
    const before = await reserveOf();
    const requestId = (await submit(maker, id()).expect(202)).body.data.adjustmentRequest.id;
    const pending = await request(app).get(`${BASE}/adjustments?status=PENDING&limit=100`).set(maker.auth).expect(200);
    expect(pending.body.data.requests.map((r: { id: string }) => r.id)).toContain(requestId);
    await decide(maker, requestId, "REJECTED").expect(200);
    expect(await reserveOf()).toBe(before);
  });

  it("is closed to customers", async () => {
    const customer = await makeUser();
    await request(app).get(`${BASE}/adjustments`).set(customer.auth).expect(403);
    await decide(customer, id()).expect(403);
  });
});

describe("Phase 6: deposits held for review", () => {
  const start = async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.id, { USD: 0 });
    const { depositId } = await createExternalDeposit(customer.authUser as never, { accountId: account.id, amount: "100", currency: "USD", provider: "STRIPE" } as never, id());
    const pay = (amount = "100") => settleVerifiedDeposit({
      provider: "STRIPE", providerPaymentId: `pay-${depositId}`, merchantReference: depositId,
      status: "SUCCESS", amount, currency: "USD", eventId: id(), eventType: "test",
    });
    const setAccount = (status: "ACTIVE" | "FROZEN") => prisma.account.update({ where: { id: account.id }, data: { status } });
    return { customer, account, depositId, pay, setAccount };
  };
  const detail = async (admin: { auth: { Authorization: string } }, depositId: string) =>
    (await request(app).get(`/api/v1/admin/deposits/${depositId}`).set(admin.auth).expect(200)).body.data;
  // One admin asks, a super admin approves. Returns whichever response ended it.
  const review = async (admin: { auth: { Authorization: string } }, depositId: string, decision: "CREDIT" | "REJECT") => {
    const asked = await request(app).post(`/api/v1/admin/deposits/${depositId}/review`).set(admin.auth).send({ decision, reason: "checked with provider" });
    if (asked.status !== 202) return asked;
    const boss = await makeUser("ADMIN", true);
    return request(app).post(`/api/v1/admin/deposits/${depositId}/action-requests/${asked.body.data.requestId}/decision`).set(boss.auth).send({ decision: "APPROVED" });
  };

  it("credits a paid deposit exactly once after the account is active again", async () => {
    const admin = await makeUser("ADMIN");
    const d = await start();
    const paidAmount = Number((await prisma.depositRequest.findUniqueOrThrow({ where: { id: d.depositId } })).netAmount);
    await d.setAccount("FROZEN");
    expect(await d.pay()).toMatchObject({ status: "REVIEW_REQUIRED", credited: false });

    const queue = await request(app).get("/api/v1/admin/deposits?review=required&limit=100").set(admin.auth).expect(200);
    expect(queue.body.data.items.map((i: { id: string }) => i.id)).toContain(d.depositId);
    expect((await detail(admin, d.depositId)).review).toMatchObject({ required: true, canCredit: false, blockedReason: "The destination account is not active" });
    expect((await review(admin, d.depositId, "CREDIT")).status).toBe(409);

    await d.setAccount("ACTIVE");
    const results = await Promise.all([review(admin, d.depositId, "CREDIT"), review(admin, d.depositId, "CREDIT")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await balance(d.account.id)).toBe(paidAmount);
    expect(await d.pay()).toMatchObject({ credited: false, duplicate: true });
    expect(await balance(d.account.id)).toBe(paidAmount);
    expect((await detail(admin, d.depositId)).review.required).toBe(false);
    expect(await prisma.ledgerEntry.count({ where: { accountId: d.account.id } })).toBe(1);
  });

  it("credits a payment that arrived after the request expired", async () => {
    const admin = await makeUser("ADMIN");
    const d = await start();
    await prisma.depositRequest.update({ where: { id: d.depositId }, data: { status: "EXPIRED" } });
    await d.pay();
    expect((await review(admin, d.depositId, "CREDIT")).status).toBe(200);
    expect(await balance(d.account.id)).toBeGreaterThan(0);
  });

  it("never credits a wrong amount; it can only be rejected, and stays rejected", async () => {
    const admin = await makeUser("ADMIN");
    const d = await start();
    await d.pay("60");
    expect((await detail(admin, d.depositId)).review.canCredit).toBe(false);
    expect((await review(admin, d.depositId, "CREDIT")).status).toBe(409);
    expect((await review(admin, d.depositId, "REJECT")).status).toBe(200);
    expect((await prisma.depositRequest.findUniqueOrThrow({ where: { id: d.depositId } })).status).toBe("FAILED");
    await d.pay();
    expect((await detail(admin, d.depositId)).review.required).toBe(false);
    expect((await review(admin, d.depositId, "CREDIT")).status).toBe(409);
    expect(await balance(d.account.id)).toBe(0);
  });

  it("does not treat admin-typed settlement data as proof of payment", async () => {
    const admin = await makeUser("ADMIN");
    const d = await start();
    const deposit = await prisma.depositRequest.findUniqueOrThrow({ where: { id: d.depositId } });
    const settlement = await prisma.depositProviderSettlement.create({
      data: { depositRequestId: d.depositId, provider: deposit.provider, settlementReference: id(), providerPaymentId: id(), amount: 100, currencyCode: "USD", status: "SUCCESS" },
    });
    await prisma.depositReconciliationRecord.create({
      data: { depositRequestId: d.depositId, settlementId: settlement.id, provider: deposit.provider, status: "REVIEW_REQUIRED", actualAmount: 100, actualCurrency: "USD" },
    });
    expect((await review(admin, d.depositId, "CREDIT")).status).toBe(409);
    expect(await balance(d.account.id)).toBe(0);
  });

  it("is closed to customers, and refuses deposits that are not in review", async () => {
    const admin = await makeUser("ADMIN");
    const d = await start();
    expect((await review(d.customer, d.depositId, "CREDIT")).status).toBe(403);
    expect((await review(admin, d.depositId, "CREDIT")).status).toBe(409);
    expect((await review(admin, d.depositId, "REJECT")).status).toBe(409);
  });
});

describe("Phase 6: customer exchange limits", () => {
  const exchange = (user: { auth: { Authorization: string } }, accountId: string, sourceAmount: string) =>
    request(app).post("/api/v1/fx/exchange").set(user.auth).set("Idempotency-Key", id())
      .send({ accountId, sourceCurrency: "USD", targetCurrency: "JPY", sourceAmount });

  it("limits one exchange by its BDT value", async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.id);
    const tooBig = await exchange(customer, account.id, "1000.01"); // 100,001 BDT
    expect(tooBig.status).toBe(409);
    expect(tooBig.body.error.code).toBe("TRANSACTION_LIMIT_EXCEEDED");
    await exchange(customer, account.id, "1000").expect(201);
  });

  it("shares one daily limit between the customer's accounts, also in parallel", async () => {
    const customer = await makeUser();
    const [first, second] = [await makeAccount(customer.id), await makeAccount(customer.id)];
    await exchange(customer, first.id, "1000").expect(201);
    await exchange(customer, second.id, "900").expect(201); // 190,000 BDT used
    const results = await Promise.all([exchange(customer, first.id, "100"), exchange(customer, second.id, "100")]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const last = await exchange(customer, first.id, "1");
    expect(last.body.error.message).toContain("Daily currency exchange limit");
    expect((await balance(first.id)) + (await balance(second.id))).toBe(20_000 - 2000);
  });
});

describe("Phase 6: separate auth rate limits", () => {
  const limited = (path: string, key: string, body: object) =>
    request(app).post(`/api/v1/auth/${path}`).set("X-Test-Rate-Limit", "true").set("X-Test-Rate-Limit-Key", key).send(body);

  it("counts only failed logins, per email, apart from register and refresh", async () => {
    const user = await makeUser();
    const other = await makeUser();
    const key = id();
    // Successful sign-ins never use up the allowance (shared demo account).
    for (let i = 0; i < 12; i++) await limited("login", key, { email: user.email, password: PASSWORD }).expect(200);
    for (let i = 0; i < 10; i++) await limited("login", key, { email: user.email, password: "wrong-Passw0rd!" }).expect((r) => expect(r.status).not.toBe(429));
    await limited("login", key, { email: user.email.toUpperCase(), password: PASSWORD }).expect(429);
    // Another person on the same IP is not locked out, nor are other actions.
    await limited("login", key, { email: other.email, password: PASSWORD }).expect(200);
    await limited("register", key, {}).expect(400);
    await limited("refresh", key, { refreshToken: "x".repeat(20) }).expect((r) => expect(r.status).not.toBe(429));
  });

  it("still caps failures from one IP across many emails", async () => {
    const key = id();
    for (let i = 0; i < 50; i++) await limited("login", key, { email: `${i}-${id()}@none.test`, password: PASSWORD }).expect(401);
    await limited("login", key, { email: "one-more@none.test", password: PASSWORD }).expect(429);
    // 51 deliberately slow password checks (bcrypt) need more than the default 15 s.
  }, 90_000);

  it("does not let register attempts block login", async () => {
    const user = await makeUser();
    const key = id();
    for (let i = 0; i < 5; i++) await limited("register", key, {}).expect(400);
    await limited("login", key, { email: user.email, password: PASSWORD }).expect(200);
  });
});
