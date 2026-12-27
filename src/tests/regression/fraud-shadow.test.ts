import { randomUUID as id } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { buildFraudFeatures } from "../../monitoring/services/fraud-features";
import { processMonitoringEvent } from "../../monitoring/services/monitoring-processing.service";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, afterEach } from "vitest";

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; html: string }>, fail: false }));
vi.mock("../../utils/mailer", () => ({
  sendEmail: vi.fn(async (message: { to: string; html: string }) => {
    if (mail.fail) throw new Error("smtp down");
    mail.sent.push(message);
  }),
}));

import app from "../../app";
import { isStaffOtpRequired } from "../../auth/services/staff-login-otp.service";
import { revokeAllRefreshTokensForUser } from "../../auth/services/token-revocation.service";
import { generateAccessToken } from "../../auth/utils/jwt";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { createMockDepositAdapters } from "../../deposits/providers/adapters/mock.adapter";
import { registerDepositProviderAdapter } from "../../deposits/providers/provider.registry";
import { createExternalDeposit, settleVerifiedDeposit } from "../../deposits/services/deposit.request.service";
import { createBdtRate } from "../helpers/bdtRate";

type Role = "CUSTOMER" | "ADMIN" | "SUPPORT" | "AUDITOR" | "RISK_ANALYST";
const PASSWORD = "Str0ng!Passw0rd";

const makeUser = async (role: Role = "CUSTOMER", isSuperAdmin = false) => {
  const user = await prisma.user.create({
    data: { name: role, email: `${id()}@perm.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), role, isSuperAdmin, status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  const authUser = { id: user.id, email: user.email, role, status: "ACTIVE" as const };
  return { ...user, authUser, auth: { Authorization: `Bearer ${generateAccessToken(authUser)}` } };
};
const boss = () => makeUser("ADMIN", true);

const makeAccount = (userId: string, available = 0, locked = 0) =>
  prisma.account.create({
    data: {
      userId, accountNumber: String(Math.floor(1e15 + Math.random() * 8e15)), accountType: "SAVINGS",
      balances: { create: [{ currencyCode: "BDT", availableBalance: available, lockedBalance: locked }, { currencyCode: "USD", availableBalance: 0 }] },
    },
  });
const balanceOf = async (accountId: string, currencyCode = "BDT") => {
  const row = await prisma.accountBalance.findUniqueOrThrow({ where: { accountId_currencyCode: { accountId, currencyCode } } });
  return { available: Number(row.availableBalance), locked: Number(row.lockedBalance) };
};

const cleanups: Array<() => Promise<unknown>> = [];
beforeAll(async () => {
  for (const adapter of createMockDepositAdapters()) registerDepositProviderAdapter(adapter);
  for (const code of ["BDT", "USD"]) {
    await prisma.currency.upsert({ where: { code }, update: { isActive: true, decimalPlaces: 2 }, create: { code, name: code, decimalPlaces: 2 } });
  }
  cleanups.push(await createBdtRate("USD", 100));
});
afterAll(async () => { for (const cleanup of cleanups) await cleanup(); });


const CHECKSUM = "b".repeat(64);
const answer = (probability: number, extra: object = {}) => ({
  modelName: "", modelVersion: "1", featureSchemaVersion: "v1", artifactChecksum: CHECKSUM,
  reviewThreshold: 0.02, declineThreshold: 0.66, fraudProbability: probability,
  explanation: { topReasons: [{ feature: "night", value: 1, impact: 0.5 }] }, ...extra,
});

const deployModel = async () => {
  await prisma.fraudModelRegistry.updateMany({ where: { status: "DEPLOYED" }, data: { status: "DISABLED" } });
  return prisma.fraudModelRegistry.create({
    data: { name: `shadow-${id()}`, version: "1", featureSchemaVersion: "v1", artifactChecksum: CHECKSUM, status: "DEPLOYED", deployedAt: new Date() },
  });
};

const outgoing = async (amount: number, minutesAgo: number, account?: { id: string; userId: string }) => {
  const source = account ?? (await makeAccount((await makeUser()).id, 0, 1_000_000));
  const transaction = await prisma.transaction.create({
    data: {
      reference: `SH-${id()}`, type: "INTERNAL_TRANSFER", status: "COMPLETED", amount, currencyCode: "BDT",
      sourceAccountId: source.id, provider: "INTERNAL", createdAt: new Date(Date.now() - minutesAgo * 60_000),
    },
  });
  return { source, transaction };
};

const eventFor = (transactionId: string, accountId: string, userId: string, eventType = "TRANSACTION_COMPLETED") =>
  prisma.monitoringEvent.create({
    data: { eventKey: id(), eventType, transactionId, accountId, userId, occurredAt: new Date(), payload: {}, source: "test" },
  });

describe("features of the pre-trained model", () => {
  it("counts only earlier outgoing money, in the model's amount scale", async () => {
    const { source } = await outgoing(1200, 30 * 60); // yesterday, outside 24 hours
    await outgoing(2400, 180, source);
    await outgoing(1200, 10, source);
    const { transaction } = await outgoing(3600, 5, source);
    await outgoing(999_999, 1, source); // later: must not be seen
    const features = (await buildFraudFeatures(transaction.id))!;
    expect(features).toMatchObject({ amount: 30, txn_count_1h: 1, amount_sum_1h: 10, txn_count_24h: 2, amount_ratio_24h: 2, foreign: 0, risky_mcc: 0 });
    expect(features.seconds_since_last).toBeCloseTo(300, 0);
  });

  it("has calm values for a first transaction and ignores incoming money", async () => {
    const { source, transaction } = await outgoing(120, 0);
    expect(await buildFraudFeatures(transaction.id)).toMatchObject({ txn_count_24h: 0, amount_ratio_24h: 1, seconds_since_last: 86_400 });
    const deposit = await prisma.transaction.create({
      data: { reference: `SH-${id()}`, type: "DEPOSIT", status: "COMPLETED", amount: 5, currencyCode: "BDT", destinationAccountId: source.id, provider: "INTERNAL" },
    });
    expect(await buildFraudFeatures(deposit.id)).toBeNull();
  });
});

describe("shadow mode", () => {
  const realFetch = globalThis.fetch;
  let reply: () => Promise<Response>;
  const calls = vi.fn();
  beforeEach(() => {
    vi.stubEnv("FRAUD_MODEL_INFERENCE_URL", "http://ml.test/predict");
    calls.mockReset();
    globalThis.fetch = (async (input: any, init?: any) => { calls(String(input), init); return reply(); }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; vi.unstubAllEnvs(); });

  const setUp = async (probability: number, extra: object = {}) => {
    const model = await deployModel();
    reply = async () => Response.json(answer(probability, { modelName: model.name, ...extra }));
    const { source, transaction } = await outgoing(500, 0);
    const event = await eventFor(transaction.id, source.id, source.userId);
    return { model, source, transaction, event };
  };

  it("stores a high score and does nothing else", async () => {
    const { model, source, transaction, event } = await setUp(0.999);
    await processMonitoringEvent(event.id);
    const stored = await prisma.fraudPrediction.findMany({ where: { transactionId: transaction.id } });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.prediction).toMatchObject({ mode: "SHADOW", flagged: true });
    expect(await prisma.fraudAlert.count({ where: { userId: source.userId } })).toBe(0);
    expect(await prisma.notification.count({ where: { userId: source.userId } })).toBe(0);
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: transaction.id } })).status).toBe("COMPLETED");

    const second = await eventFor(transaction.id, source.id, source.userId, "TRANSACTION_INITIATED");
    await processMonitoringEvent(second.id);
    expect(calls).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(calls.mock.calls[0]![1].body);
    expect(Object.keys(sent.features)).toHaveLength(9);
    expect(JSON.stringify(sent)).not.toContain(source.userId);
    expect(await prisma.fraudPrediction.count({ where: { modelRegistryId: model.id } })).toBe(1);
  });

  it.each([
    ["the service is down", async () => { throw new Error("connect ECONNREFUSED"); }],
    ["it answers with an error", async () => new Response("no", { status: 500 })],
    ["another model answers", async () => Response.json(answer(0.5, { artifactChecksum: "c".repeat(64), modelName: "other" }))],
  ])("keeps working and records the failure when %s", async (_name, broken) => {
    const { model, transaction, event } = await setUp(0.5);
    reply = broken as typeof reply;
    await processMonitoringEvent(event.id);
    expect((await prisma.monitoringEvent.findUniqueOrThrow({ where: { id: event.id } })).status).toBe("PROCESSED");
    expect(await prisma.fraudPrediction.count({ where: { transactionId: transaction.id } })).toBe(0);
    expect(await prisma.fraudInferenceFailure.count({ where: { modelRegistryId: model.id } })).toBe(1);
  });

  it("shows results to admins only", async () => {
    const { model, event } = await setUp(0.9);
    await processMonitoringEvent(event.id);
    const read = async (role: "ADMIN" | "AUDITOR" | "RISK_ANALYST" | "SUPPORT" | "CUSTOMER") =>
      request(app).get(`/api/v1/admin/fraud-models/${model.id}/results`).set((await makeUser(role)).auth);
    const response = await read("ADMIN");
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ total: 1, flagged: 1, comparison: { modelOnly: 1, both: 0 }, failures: { count: 0 } });
    for (const role of ["AUDITOR", "RISK_ANALYST", "SUPPORT", "CUSTOMER"] as const) expect((await read(role)).status).toBe(403);
  });
});
