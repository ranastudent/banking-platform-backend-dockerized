import "../setup";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";

import app from "../../app";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { generateAccessToken } from "../../auth/utils/jwt";
import {
  ingestCommittedTransaction,
  sweepTransactionsForMonitoring,
} from "../../monitoring/services/monitoring-event.service";
import { decideRiskReview } from "../../risk/services/risk-review.service";

type Role = "CUSTOMER" | "ADMIN" | "SUPPORT" | "AUDITOR" | "RISK_ANALYST";

const userIds: string[] = [];
const accountIds: string[] = [];
const transactionIds: string[] = [];
const unique = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

const createUser = async (role: Role) => {
  const user = await prisma.user.create({
    data: {
      name: unique("Monitoring User"), email: `${unique("monitoring")}@example.com`,
      passwordHash: "x", role, status: "ACTIVE", emailVerifiedAt: new Date(),
    },
  });
  userIds.push(user.id);
  return user;
};
const tokenFor = (u: { id: string; email: string; role: string }) =>
  `Bearer ${generateAccessToken({ id: u.id, email: u.email, role: u.role as Role, status: "ACTIVE" })}`;

const createAccount = async (userId: string) => {
  const account = await prisma.account.create({
    data: { userId, accountNumber: unique("MON").slice(-20), accountType: "SAVINGS", status: "ACTIVE" },
  });
  accountIds.push(account.id);
  return account;
};

const createTransaction = async (data: {
  type: "DEPOSIT" | "WITHDRAWAL" | "INTERNAL_TRANSFER";
  status: "COMPLETED" | "PENDING" | "ON_HOLD";
  source?: string; destination?: string; amount?: string;
}) => {
  const tx = await prisma.transaction.create({
    data: {
      reference: unique("MONTX"), type: data.type, status: data.status,
      amount: data.amount ?? "500", currencyCode: "BDT",
      sourceAccountId: data.source, destinationAccountId: data.destination,
    },
  });
  transactionIds.push(tx.id);
  return tx;
};

const eventsOf = (transactionId: string) =>
  prisma.monitoringEvent.findMany({ where: { transactionId }, orderBy: { createdAt: "asc" } });

afterAll(async () => {
  await prisma.monitoringEvent.deleteMany({ where: { OR: [{ transactionId: { in: transactionIds } }, { source: "manual" }] } });
});

describe("monitoring events API", () => {
  it("rejects incomplete or wrong input with 400/404 instead of 500", async () => {
    const admin = tokenFor(await createUser("ADMIN"));
    const post = (body: object) =>
      request(app).post("/api/v1/admin/monitoring/events").set("Authorization", admin).send(body);

    expect((await post({ payload: {} })).status).toBe(400);
    expect((await post({ eventType: "X", transactionId: "not-a-uuid" })).status).toBe(400);
    expect((await post({ eventType: "X", payload: [] })).status).toBe(400);
    expect((await post({ eventType: "X", transactionId: "00000000-0000-4000-8000-000000000000" })).status).toBe(404);

    // The JSON the old screen sent by default is now accepted.
    const ok = await post({ eventType: "TRANSACTION_MONITORING", payload: {} });
    expect(ok.status).toBe(202);

    const reprocess = (id: string) =>
      request(app).post(`/api/v1/admin/monitoring/events/${id}/reprocess`).set("Authorization", admin);
    expect((await reprocess("abc")).status).toBe(400);
    expect((await reprocess("00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("lists events for admin, analyst and auditor, and nobody else", async () => {
    const [admin, analyst, auditor, support, customer] = await Promise.all(
      (["ADMIN", "RISK_ANALYST", "AUDITOR", "SUPPORT", "CUSTOMER"] as const).map(createUser),
    );
    const list = (u: { id: string; email: string; role: string }, query = "") =>
      request(app).get(`/api/v1/admin/monitoring/events${query}`).set("Authorization", tokenFor(u));

    for (const u of [admin!, analyst!, auditor!]) expect((await list(u)).status).toBe(200);
    for (const u of [support!, customer!]) expect((await list(u)).status).toBe(403);
    expect((await list(admin!, "?status=NOPE")).status).toBe(400);
    expect((await list(admin!, "?limit=1000")).status).toBe(400);

    // The auditor may only look.
    const write = await request(app).post("/api/v1/admin/monitoring/events")
      .set("Authorization", tokenFor(auditor!)).send({ eventType: "X" });
    expect(write.status).toBe(403);
  });
});

describe("automatic events from transactions", () => {
  it("records each state once, for deposits, withdrawals and transfers", async () => {
    const customer = await createUser("CUSTOMER");
    const account = await createAccount(customer.id);
    const deposit = await createTransaction({ type: "DEPOSIT", status: "COMPLETED", destination: account.id });
    const withdrawal = await createTransaction({ type: "WITHDRAWAL", status: "PENDING", source: account.id });
    const held = await createTransaction({ type: "INTERNAL_TRANSFER", status: "ON_HOLD", source: account.id });

    await sweepTransactionsForMonitoring(1000, 0);
    await sweepTransactionsForMonitoring(1000, 0);

    const depositEvents = await eventsOf(deposit.id);
    expect(depositEvents).toHaveLength(1);
    expect(depositEvents[0]).toMatchObject({ eventType: "TRANSACTION_COMPLETED", accountId: account.id, userId: customer.id });
    expect(await eventsOf(withdrawal.id)).toHaveLength(0);
    expect((await eventsOf(held.id)).map((e) => e.eventType)).toEqual(["TRANSACTION_ON_HOLD"]);

    // A later change of state gets its own event.
    await prisma.transaction.update({ where: { id: held.id }, data: { status: "COMPLETED" } });
    await sweepTransactionsForMonitoring(1000, 0);
    // The outbox path noticing the same state must not add a duplicate.
    await ingestCommittedTransaction(held.id, unique("outbox"));
    expect((await eventsOf(held.id)).map((e) => e.eventType)).toEqual(["TRANSACTION_ON_HOLD", "TRANSACTION_COMPLETED"]);
  });

  it("waits a moment before recording a brand new transaction", async () => {
    const account = await createAccount((await createUser("CUSTOMER")).id);
    const tx = await createTransaction({ type: "DEPOSIT", status: "COMPLETED", destination: account.id });
    await sweepTransactionsForMonitoring(1000, 60_000);
    expect(await eventsOf(tx.id)).toHaveLength(0);
  });
});

describe("risk analyst decision limit", () => {
  const settings = env.riskAnalyst as { maxDecisionBdt: string };

  const heldWithReview = async (amount: string) => {
    const customer = await createUser("CUSTOMER");
    const source = await createAccount(customer.id);
    const destination = await createAccount((await createUser("CUSTOMER")).id);
    const tx = await createTransaction({
      type: "INTERNAL_TRANSFER", status: "ON_HOLD", amount, source: source.id, destination: destination.id,
    });
    return prisma.riskAnalysis.create({
      data: { transactionId: tx.id, riskScore: 60, riskLevel: "HIGH", decision: "HOLD", reviewStatus: "PENDING", reasons: [], engineVersion: "test" },
    });
  };

  it("sends a large held transfer to an admin and lets the analyst decide a smaller one", async () => {
    const analyst = await createUser("RISK_ANALYST");
    const original = settings.maxDecisionBdt;
    try {
      const atLimit = await heldWithReview(original);
      await expect(decideRiskReview(atLimit.id, { decision: "REJECTED" }, analyst.id)).rejects.toMatchObject({ statusCode: 403 });
      expect((await prisma.riskAnalysis.findUnique({ where: { id: atLimit.id } }))?.reviewStatus).toBe("PENDING");

      const small = await heldWithReview("500");
      await decideRiskReview(small.id, { decision: "REJECTED" }, analyst.id);
      expect((await prisma.riskAnalysis.findUnique({ where: { id: small.id } }))?.reviewStatus).toBe("REJECTED");

      const admin = await createUser("ADMIN");
      await decideRiskReview(atLimit.id, { decision: "REJECTED" }, admin.id);
    } finally {
      settings.maxDecisionBdt = original;
    }
  });
});
