import { randomUUID as id } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "../../app";
import { generateAccessToken } from "../../auth/utils/jwt";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";

// Its own currencies, so shared BDT/USD rates and reserves are left alone.
const letters = () => Array.from({ length: 2 }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 26)]).join("");
const FOREIGN = `Y${letters()}`;

const makeUser = async (kind: "SUPER" | "ADMIN" | "CUSTOMER") => {
  const role = kind === "SUPER" ? "ADMIN" : kind;
  const user = await prisma.user.create({
    data: { name: kind, email: `${id()}@fx.test`, passwordHash: "x", role, isSuperAdmin: kind === "SUPER", status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  return { ...user, auth: { Authorization: `Bearer ${generateAccessToken({ id: user.id, email: user.email, role, status: "ACTIVE" })}` } };
};

const makeCustomer = async (bdt = "5000000") => {
  const user = await makeUser("CUSTOMER");
  const account = await prisma.account.create({
    data: { userId: user.id, accountNumber: id().slice(0, 18), status: "ACTIVE", balances: { create: { currencyCode: "BDT", availableBalance: bdt, lockedBalance: 0 } } },
  });
  return { ...user, accountId: account.id };
};
type Customer = Awaited<ReturnType<typeof makeCustomer>>;
type User = Awaited<ReturnType<typeof makeUser>>;

const savedOtp = process.env.MONEY_OTP_REQUIRED;
beforeAll(async () => {
  process.env.MONEY_OTP_REQUIRED = "false";
  for (const code of ["BDT", FOREIGN]) {
    await prisma.currency.upsert({ where: { code }, update: { isActive: true }, create: { code, name: code, decimalPlaces: 2 } });
    await prisma.currencyReserve.upsert({
      where: { currencyCode: code },
      update: { availableReserve: "100000000", minimumReserve: 0 },
      create: { currencyCode: code, availableReserve: "100000000", minimumReserve: 0 },
    });
  }
  // 1 BDT = 0.01 FOREIGN, i.e. 1 FOREIGN = 100 BDT.
  await prisma.exchangeRate.create({ data: { baseCurrency: "BDT", quoteCurrency: FOREIGN, rate: "0.01", version: 1, status: "ACTIVE", effectiveFrom: new Date(Date.now() - 60_000) } });
});
afterAll(async () => {
  process.env.MONEY_OTP_REQUIRED = savedOtp;
  await prisma.exchangeRate.deleteMany({ where: { quoteCurrency: FOREIGN } });
});

const apply = (customer: Customer, amount = "1500", key: string = id()) =>
  request(app).post("/api/v1/fx-requests").set(customer.auth).set("Idempotency-Key", key).send({
    accountId: customer.accountId, sourceCurrency: "BDT", requestedCurrency: FOREIGN, requestedAmount: amount,
    purposeCategory: "EDUCATION", purposeDescription: "Tuition fee for next term",
  });
const applied = async (customer: Customer, amount?: string) => (await apply(customer, amount).expect(201)).body.data.fxRequest.id as string;
const decide = (admin: User, requestId: string, decision = "APPROVED") =>
  request(app).post(`/api/v1/admin/approvals/fx-requests/${requestId}/decision`).set(admin.auth).send({ decision, comment: "checked" });
const exchange = (customer: Customer, sourceAmount: string, fxRequestId?: string, key: string = id()) =>
  request(app).post("/api/v1/fx/exchange").set(customer.auth).set("Idempotency-Key", key)
    .send({ accountId: customer.accountId, sourceCurrency: "BDT", targetCurrency: FOREIGN, sourceAmount, ...(fxRequestId ? { fxRequestId } : {}) });
const balance = async (customer: Customer, currencyCode: string) =>
  Number((await prisma.accountBalance.findFirst({ where: { accountId: customer.accountId, currencyCode } }))?.availableBalance ?? 0);
const statusOf = async (requestId: string) => (await prisma.foreignCurrencyRequest.findUniqueOrThrow({ where: { id: requestId } })).status;

describe("FX approval workflow", () => {
  it("lets a customer apply once per key and see only their own requests", async () => {
    const [customer, other] = [await makeCustomer(), await makeCustomer()];
    const key = id();
    const first = await apply(customer, "1500", key).expect(201);
    const again = await apply(customer, "1500", key).expect(201);
    expect(again.body.data).toEqual(first.body.data);
    expect(Number(first.body.data.fxRequest.bdtEquivalent)).toBe(150000);
    const mine = await request(app).get("/api/v1/fx-requests").set(customer.auth).expect(200);
    expect(mine.body.data.requests).toHaveLength(1);
    const theirs = await request(app).get("/api/v1/fx-requests").set(other.auth).expect(200);
    expect(theirs.body.data.requests).toHaveLength(0);
    await apply({ ...other, accountId: customer.accountId }).expect(404);
    await apply(customer, "1.999").expect(400);
  });

  it("needs an approval above the everyday limit, and spends it once", async () => {
    const [customer, admin] = [await makeCustomer(), await makeUser("ADMIN")];
    const quote = await request(app).get(`/api/v1/fx/quote?sourceCurrency=BDT&targetCurrency=${FOREIGN}&sourceAmount=150000`).set(customer.auth).expect(200);
    expect(quote.body.data).toMatchObject({ targetAmount: "1500", needsApproval: true });
    await exchange(customer, "150000").expect(409);

    const requestId = await applied(customer);
    await exchange(customer, "150000", requestId).expect(409); // still pending
    await decide(admin, requestId).expect(200);
    await exchange(customer, "150100", requestId).expect(409); // above the approved amount

    const results = await Promise.all([exchange(customer, "150000", requestId), exchange(customer, "150000", requestId)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await balance(customer, FOREIGN)).toBe(1500);
    expect(await balance(customer, "BDT")).toBe(5000000 - 150000);
    expect(await statusOf(requestId)).toBe("USED");
    await exchange(customer, "1000", requestId).expect(409);
    // An approved exchange does not use up the everyday daily allowance.
    await exchange(customer, "100000").expect(201);
    await exchange(customer, "100000").expect(201);
    await exchange(customer, "1000").expect(409);
    expect(await prisma.outboxEvent.count({ where: { eventType: "NOTIFICATION_REQUESTED", payload: { path: ["userId"], equals: customer.id } } })).toBeGreaterThanOrEqual(2);
  });

  it("cannot be used by someone else or for another account", async () => {
    const [customer, other, admin] = [await makeCustomer(), await makeCustomer(), await makeUser("ADMIN")];
    const requestId = await applied(customer);
    await decide(admin, requestId).expect(200);
    await exchange(other, "150000", requestId).expect(404);
    expect(await statusOf(requestId)).toBe("APPROVED");
  });

  it("refuses expired approvals and requests", async () => {
    const [customer, admin] = [await makeCustomer(), await makeUser("ADMIN")];
    const old = await applied(customer);
    await prisma.foreignCurrencyRequest.update({ where: { id: old }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await decide(admin, old).expect(409);
    expect(await statusOf(old)).toBe("EXPIRED");

    const used = await applied(customer);
    await decide(admin, used).expect(200);
    await prisma.foreignCurrencyRequest.update({ where: { id: used }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await exchange(customer, "150000", used).expect(409);
  });

  it("checks the customer again at decision time", async () => {
    const [customer, admin] = [await makeCustomer(), await makeUser("ADMIN")];
    const requestId = await applied(customer);
    await prisma.account.update({ where: { id: customer.accountId }, data: { status: "FROZEN" } });
    await decide(admin, requestId).expect(409);
    await prisma.account.update({ where: { id: customer.accountId }, data: { status: "ACTIVE" } });
    await prisma.user.update({ where: { id: customer.id }, data: { status: "BLOCKED" } });
    await decide(admin, requestId).expect(409);
    await decide(admin, requestId, "REJECTED").expect(200);
  });

  it("keeps very large approvals for a super admin, and nobody decides their own", async () => {
    const [customer, admin, boss] = [await makeCustomer(), await makeUser("ADMIN"), await makeUser("SUPER")];
    const amount = String(Number(env.fx.superApprovalBdt) / 100);
    const requestId = await applied(customer, amount);
    const list = async (viewer: User) => (await request(app).get("/api/v1/admin/approvals/fx-requests?limit=100&status=ALL").set(viewer.auth).expect(200))
      .body.data.requests.find((r: { id: string }) => r.id === requestId);
    const asAdmin = await list(admin);
    if (asAdmin) {
      expect(asAdmin).toMatchObject({ requiresSuperAdmin: true, canApprove: false, canDecide: true });
      expect((await list(boss)).canApprove).toBe(true);
    }
    await decide(admin, requestId).expect(403);
    await decide(boss, requestId).expect(200);

    const own = await applied(customer);
    await prisma.foreignCurrencyRequest.update({ where: { id: own }, data: { reviewedBy: null } });
    await prisma.user.update({ where: { id: customer.id }, data: { role: "ADMIN" } });
    const self = { Authorization: `Bearer ${generateAccessToken({ id: customer.id, email: customer.email, role: "ADMIN", status: "ACTIVE" })}` };
    await decide({ ...customer, auth: self }, own).expect(403);
  });

  it("lets the customer answer a question and cancel", async () => {
    const [customer, other, admin] = [await makeCustomer(), await makeCustomer(), await makeUser("ADMIN")];
    const requestId = await applied(customer);
    const respond = (who: Customer) => request(app).post(`/api/v1/fx-requests/${requestId}/respond`).set(who.auth).send({ response: "Here is the invoice number", supportingReference: "INV-1" });
    await respond(customer).expect(409);
    await decide(admin, requestId, "NEEDS_MORE_INFORMATION").expect(200);
    await respond(other).expect(404);
    await respond(customer).expect(200);
    await decide(admin, requestId).expect(200);
    await request(app).post(`/api/v1/fx-requests/${requestId}/cancel`).set(customer.auth).expect(200);
    await exchange(customer, "150000", requestId).expect(409);
  });

  it("answers 404 for a malformed id", async () => {
    const [customer, admin] = [await makeCustomer(), await makeUser("ADMIN")];
    await decide(admin, "abc").expect(404);
    await request(app).get("/api/v1/fx-requests/abc").set(customer.auth).expect(404);
    await request(app).get("/api/v1/admin/approvals/fx-requests/abc").set(admin.auth).expect(404);
  });
});
