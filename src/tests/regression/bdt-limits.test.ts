import { randomUUID as id } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "../../app";
import { generateAccessToken } from "../../auth/utils/jwt";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { depositConfig } from "../../deposits/services/deposit.config";
import { createMockDepositAdapters } from "../../deposits/providers/adapters/mock.adapter";
import { registerDepositProviderAdapter } from "../../deposits/providers/provider.registry";
import { createExternalDeposit } from "../../deposits/services/deposit.request.service";
import { assessTransferRisk } from "../../risk/services/risk-assessment.service";
import { prepareTransfer } from "../../transaction/services/transfer.service";
import { createBdtRate } from "../helpers/bdtRate";

// 1 USD = 100 BDT in this file, so every USD figure is the BDT limit / 100.
const RATE = 100;
const maxBdt = Number(env.transactionLimits.transferMaxAmount);
const cleanups: Array<() => Promise<unknown>> = [];

const makeCustomer = async (balances: Record<string, number> = { BDT: 1_000_000, USD: 100_000 }) => {
  const user = await prisma.user.create({
    data: { name: "Limits", email: `${id()}@limits.test`, passwordHash: "x", role: "CUSTOMER", status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  const account = await prisma.account.create({
    data: {
      userId: user.id, accountNumber: String(Math.floor(1e15 + Math.random() * 8e15)), accountType: "SAVINGS",
      balances: { create: Object.entries(balances).map(([currencyCode, availableBalance]) => ({ currencyCode, availableBalance })) },
    },
  });
  const authUser = { id: user.id, email: user.email, role: "CUSTOMER" as const, status: "ACTIVE" as const };
  return { user, account, authUser, auth: { Authorization: `Bearer ${generateAccessToken(authUser)}` } };
};

beforeAll(async () => {
  for (const adapter of createMockDepositAdapters()) registerDepositProviderAdapter(adapter);
  for (const code of ["BDT", "USD"]) {
    await prisma.currency.upsert({ where: { code }, update: { isActive: true, decimalPlaces: 2 }, create: { code, name: code } });
  }
  cleanups.push(await createBdtRate("USD", RATE));
});

afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

describe("limits are BDT values converted for other currencies", () => {
  const send = async (amount: number, currency: string) => {
    const sender = await makeCustomer();
    const receiver = await makeCustomer();
    return prepareTransfer(sender.authUser, {
      senderAccount: sender.account.accountNumber, receiverAccount: receiver.account.accountNumber,
      amount: String(amount), currency,
    } as never);
  };

  it("applies the single-transfer maximum to the BDT value", async () => {
    await expect(send(maxBdt / RATE + 1, "USD")).rejects.toThrow("single-transfer limit");
    await expect(send(maxBdt + 1, "BDT")).rejects.toThrow("single-transfer limit");
    await expect(send(maxBdt / RATE, "USD")).resolves.toBeDefined();
  });

  it("reports transfer limits in the requested currency", async () => {
    const { auth } = await makeCustomer();
    const usd = await request(app).get("/api/v1/transactions/limits?currency=usd").set(auth).expect(200);
    expect(Number(usd.body.data.maximum)).toBe(maxBdt / RATE);
    expect(Number(usd.body.data.daily)).toBe(Number(env.transactionLimits.dailyTransferLimit) / RATE);
    const bdt = await request(app).get("/api/v1/transactions/limits").set(auth).expect(200);
    expect(Number(bdt.body.data.maximum)).toBe(maxBdt);
    await request(app).get("/api/v1/transactions/limits?currency=ZZZ").set(auth).expect(400);
    await request(app).get("/api/v1/transactions/limits").expect(401);
  });

  it("uses the BDT value for the large-transfer risk rule", async () => {
    const sender = await makeCustomer();
    const receiver = await makeCustomer();
    const assessment = await assessTransferRisk({
      userId: sender.user.id, senderAccountId: sender.account.id,
      receiverAccountId: receiver.account.id, receiverAccountNumber: receiver.account.accountNumber,
      transfer: { senderAccount: sender.account.accountNumber, receiverAccount: receiver.account.accountNumber, amount: "300", currency: "USD" } as never,
    });
    expect(assessment.reasons.map((reason) => reason.ruleId)).toContain("LARGE_TRANSFER");
  });

  it("converts the deposit maximum and shows it in the requested currency", async () => {
    const customer = await makeCustomer();
    const limits = await request(app).get("/api/v1/deposits/limits?currency=USD").set(customer.auth).expect(200);
    expect(Number(limits.body.data.maximum)).toBe(depositConfig.maximum.div(RATE).toNumber());

    const tooMuch = depositConfig.maximum.div(RATE).add(1).toString();
    await expect(createExternalDeposit(customer.authUser as never, { accountId: customer.account.id, amount: tooMuch, currency: "USD", provider: "STRIPE" } as never, id()))
      .rejects.toThrow("BDT equivalent");
  });

  it("shares one daily deposit limit between currencies", async () => {
    const customer = await makeCustomer();
    const deposit = (amount: number, currency: string) =>
      createExternalDeposit(customer.authUser as never, { accountId: customer.account.id, amount: String(amount), currency, provider: "STRIPE" } as never, id());

    let remaining = depositConfig.dailyLimit.toNumber();
    let useUsd = false;
    while (remaining > 0) {
      const bdt = Math.min(remaining, depositConfig.maximum.toNumber());
      await deposit(useUsd ? bdt / RATE : bdt, useUsd ? "USD" : "BDT");
      remaining -= bdt;
      useUsd = !useUsd;
    }
    await expect(deposit(1, "USD")).rejects.toThrow("Daily deposit limit exceeded");
    await expect(deposit(100, "BDT")).rejects.toThrow("Daily deposit limit exceeded");
  });
});
