import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBdtRate } from "../helpers/bdtRate";
import { randomUUID as id } from "node:crypto";
import { Prisma } from "@prisma/client";
import app from "../../app";
import { prisma } from "../../config/prisma";
import { generateAccessToken } from "../../auth/utils/jwt";
import { createAdminExchangeRate } from "../../admin/services/exchange-rate.service";
import { createExternalDeposit } from "../../deposits/services/deposit.request.service";
import { runDepositReconciliation } from "../../deposits/services/deposit.reconciliation.service";
import { createMockDepositAdapters } from "../../deposits/providers/adapters/mock.adapter";
import { registerDepositProviderAdapter } from "../../deposits/providers/provider.registry";
import { createExternalTransferSimulator } from "../../transaction/providers/external-transfer.simulator";
import { registerExternalTransferProviderAdapter } from "../../transaction/providers/external-transfer.registry";
import { reconcileStuckExternalTransfers } from "../../transaction/services/external-beneficiary-transfer.service";
import { recoverStuckMonitoringEvents } from "../../monitoring/services/monitoring-processing.service";
import { prepareWithdrawal } from "../../transaction/services/withdrawal.service";

const currency = (code: string, decimalPlaces: number) =>
  prisma.currency.upsert({ where: { code }, update: { isActive: true, decimalPlaces }, create: { code, name: code, symbol: code, decimalPlaces } });
const user = async (role: "CUSTOMER" | "ADMIN") => {
  const u = await prisma.user.create({ data: { name: "r", email: `${id()}@x.test`, passwordHash: "x", role, status: "ACTIVE" } });
  return { id: u.id, email: u.email, role: u.role, status: u.status };
};
const account = (userId: string) => prisma.account.create({ data: { userId, accountNumber: id().replace(/\D/g, "").padEnd(17, "1").slice(0, 17), accountType: "SAVINGS", status: "ACTIVE",
  balances: { create: [{ currencyCode: "USD", availableBalance: 1000 }, { currencyCode: "JPY", availableBalance: 0 }] } } });
const balance = (accountId: string, currencyCode: string) => prisma.accountBalance.findFirstOrThrow({ where: { accountId, currencyCode } });
const auth = (u: Awaited<ReturnType<typeof user>>) => `Bearer ${generateAccessToken(u)}`;

let removeRate: () => Promise<void>;
afterAll(async () => {
  await removeRate();
});

beforeAll(async () => {
  // Never call a real payment provider, whatever the local .env selects.
  for (const adapter of createMockDepositAdapters()) registerDepositProviderAdapter(adapter);
  await currency("USD", 2);
  removeRate = await createBdtRate("USD");
  await currency("JPY", 0);
  for (const code of ["USD", "JPY"]) {
    await prisma.currencyReserve.upsert({ where: { currencyCode: code }, update: { availableReserve: 1000000, minimumReserve: 0 }, create: { currencyCode: code, availableReserve: 1000000, lockedReserve: 0, minimumReserve: 0 } });
  }
});

describe("phase 2: FX and rates", () => {
  it("keeps the current rate until a future rate starts, then exchanges once per key", async () => {
    const admin = await user("ADMIN");
    const last = await prisma.exchangeRate.aggregate({ where: { baseCurrency: "USD", quoteCurrency: "JPY" }, _max: { version: true } });
    const v = (last._max.version ?? 0) + 1;
    const base = { baseCurrency: "USD", quoteCurrency: "JPY", status: "ACTIVE" as const };
    await createAdminExchangeRate({ ...base, rate: 150.555, version: v, effectiveFrom: new Date(Date.now() - 1000) }, admin.id);
    await createAdminExchangeRate({ ...base, rate: 999, version: v + 1, effectiveFrom: new Date(Date.now() + 86_400_000) }, admin.id);

    const customer = await user("CUSTOMER");
    const acc = await account(customer.id);
    const exchange = (key: string, sourceAmount = "10.01") => request(app).post("/api/v1/fx/exchange").set("Authorization", auth(customer)).set("Idempotency-Key", key)
      .send({ accountId: acc.id, sourceCurrency: "USD", targetCurrency: "JPY", sourceAmount });

    const key = id();
    const first = await exchange(key);
    expect(first.body).toMatchObject({ success: true });
    const replay = await exchange(key);
    expect(replay.status).toBe(201);
    expect(replay.body.data).toEqual(first.body.data);
    expect((await balance(acc.id, "USD")).availableBalance.toString()).toBe("989.99");
    // 10.01 * 150.555 = 1507.05555, rounded down in a zero-decimal currency
    expect((await balance(acc.id, "JPY")).availableBalance.toString()).toBe("1507");

    expect((await exchange(id(), "1.001")).status).toBe(400);
    const parallel = await Promise.all([exchange(id(), "1"), exchange(id(), "1"), exchange(id(), "1")]);
    expect(parallel.map((r) => r.status)).toEqual([201, 201, 201]);

    const noKey = await request(app).post("/api/v1/fx/exchange").set("Authorization", auth(customer)).send({});
    expect(noKey.status).toBe(400);

    const treasury = await request(app).post("/api/v1/admin/treasury-fx/convert").set("Authorization", auth(admin)).set("Idempotency-Key", id())
      .send({ sourceCurrency: "USD", targetCurrency: "JPY", sourceAmount: "100", reason: "liquidity test" });
    expect(treasury.status).toBe(201);
  });
});

describe("phase 2: withdrawal payout", () => {
  it.each(["complete", "fail"] as const)("%s settles the locked money exactly once", async (action) => {
    const [customer, admin] = [await user("CUSTOMER"), await user("ADMIN")];
    const acc = await account(customer.id);
    const { transaction } = await prepareWithdrawal(customer, acc.id, { amount: "100", currency: "USD" } as never);
    const post = (step: string) => request(app).post(`/api/v1/admin/withdrawals/${transaction.id}/${step}`).set("Authorization", auth(admin))
      .send(step === "approve" ? {} : { payoutReference: "BANK-123", reason: "bank rejected" });
    expect((await post("approve")).status).toBe(200);
    expect((await balance(acc.id, "USD")).lockedBalance.toString()).toBe("100");
    expect((await post(action)).status).toBe(200);
    expect((await post(action)).status).toBe(409);
    const after = await balance(acc.id, "USD");
    expect(after.lockedBalance.toString()).toBe("0");
    expect(after.availableBalance.toString()).toBe(action === "complete" ? "900" : "1000");
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: transaction.id } })).status).toBe(action === "complete" ? "COMPLETED" : "FAILED");
  });
});

describe("phase 2: deposits", () => {
  const start = async () => {
    const customer = await user("CUSTOMER");
    const acc = await account(customer.id);
    const deposit = await createExternalDeposit(customer, { accountId: acc.id, amount: "100", currency: "USD", provider: "STRIPE" } as never, id());
    return { acc, depositId: deposit.depositId };
  };
  const pay = (depositId: string) => prisma.depositProviderPayment.updateMany({ where: { depositRequestId: depositId }, data: { status: "SUCCESS" } });
  const expire = (depositId: string) => prisma.depositRequest.update({ where: { id: depositId }, data: { expiresAt: new Date(Date.now() - 1000) } });

  it("asks the provider before expiring", async () => {
    const { acc, depositId } = await start();
    await pay(depositId);
    await expire(depositId);
    await runDepositReconciliation();
    expect((await prisma.depositRequest.findUniqueOrThrow({ where: { id: depositId } })).status).toBe("SETTLED");
    expect((await balance(acc.id, "USD")).availableBalance.gt(new Prisma.Decimal(1000))).toBe(true);
  });

  it("sends a late success to manual review without crediting", async () => {
    const { acc, depositId } = await start();
    await expire(depositId);
    await runDepositReconciliation();
    expect((await prisma.depositRequest.findUniqueOrThrow({ where: { id: depositId } })).status).toBe("EXPIRED");
    await pay(depositId);
    const { settleVerifiedDeposit } = await import("../../deposits/services/deposit.request.service");
    const result = await settleVerifiedDeposit({ provider: "STRIPE", providerPaymentId: `late-${depositId}`, merchantReference: depositId, status: "SUCCESS", amount: "100", currency: "USD", eventId: id(), eventType: "test" });
    expect(result).toMatchObject({ status: "REVIEW_REQUIRED", credited: false });
    expect((await balance(acc.id, "USD")).availableBalance.toString()).toBe("1000");
  });
});

describe("phase 2: retries and stuck work", () => {
  it("credits a bKash deposit when a later callback reports success", async () => {
    const customer = await user("CUSTOMER");
    const acc = await account(customer.id);
    const deposit = await createExternalDeposit(customer, { accountId: acc.id, amount: "100", currency: "USD", provider: "STRIPE" } as never, id());
    const depositId = deposit.depositId;
    await prisma.depositRequest.update({ where: { id: depositId }, data: { provider: "BKASH" } });
    const paymentID = `BK-${depositId}`;
    let status: "PROCESSING" | "SUCCESS" = "PROCESSING";
    const mock = createMockDepositAdapters()[0]!;
    registerDepositProviderAdapter({ ...mock, provider: "BKASH", verifyPayment: async () => ({ provider: "BKASH", providerPaymentId: paymentID, merchantReference: depositId, status, amount: "100", currency: "USD" }) });
    const callback = () => request(app).get(`/api/v1/deposits/bkash/callback?paymentID=${paymentID}&status=success`);
    expect((await callback()).status).toBe(200);
    status = "SUCCESS";
    expect((await callback()).status).toBe(200);
    expect((await callback()).body.data).toMatchObject({ duplicate: true });
    const credits = await prisma.ledgerEntry.count({ where: { accountId: acc.id } });
    expect(credits).toBe(1);
  });

  it("finishes a stuck external transfer and a stuck monitoring event", async () => {
    registerExternalTransferProviderAdapter(createExternalTransferSimulator("BKASH"));
    const customer = await user("CUSTOMER");
    const acc = await account(customer.id);
    await prisma.accountBalance.updateMany({ where: { accountId: acc.id, currencyCode: "USD" }, data: { availableBalance: 900, lockedBalance: 100 } });
    const old = new Date(Date.now() - 3_600_000);
    const tx = await prisma.transaction.create({ data: { reference: `EXT-${id()}`, type: "EXTERNAL_TRANSFER", status: "PROCESSING", amount: 100, currencyCode: "USD", sourceAccountId: acc.id, provider: "BKASH", updatedAt: old,
      externalProviderTransaction: { create: { provider: "BKASH", providerTransactionId: `PENDING-${id()}`, currencyCode: "USD", amount: 100, status: "PROCESSING" } } } });
    await reconcileStuckExternalTransfers(500);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: tx.id } })).status).toBe("COMPLETED");
    expect((await balance(acc.id, "USD")).lockedBalance.toString()).toBe("0");

    const event = await prisma.monitoringEvent.create({ data: { eventKey: id(), eventType: "TEST", status: "PROCESSING", attempts: 1, occurredAt: old, payload: {}, updatedAt: old } });
    await recoverStuckMonitoringEvents(500);
    expect((await prisma.monitoringEvent.findUniqueOrThrow({ where: { id: event.id } })).status).toBe("PROCESSED");
  });
});
