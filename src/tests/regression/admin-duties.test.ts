import { randomUUID as id } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

type Actor = { auth: { Authorization: string } };
const get = (actor: Actor, path: string) => request(app).get(`/api/v1${path}`).set(actor.auth);
const post = (actor: Actor, path: string, body: object = {}) => request(app).post(`/api/v1${path}`).set(actor.auth).send(body);
const patch = (actor: Actor, path: string, body: object) => request(app).patch(`/api/v1${path}`).set(actor.auth).send(body);
const logged = (where: object) => vi.waitFor(async () => {
  const row = await prisma.auditLog.findFirst({ where });
  expect(row).not.toBeNull();
  return row!;
});

describe("auditors look but never act", () => {
  it.each([
    "/admin/users", "/admin/deposits", "/admin/withdrawals", "/admin/risk-reviews", "/admin/fraud/alerts",
    "/admin/fraud/cases", "/admin/fraud/dashboard", "/admin/decision-appeals", "/admin/security-incidents",
    "/admin/audit-logs", "/admin/change-requests", "/admin/dashboard/trends",
  ])("may read %s", async (path) => {
    await get(await makeUser("AUDITOR"), path).expect(200);
  });

  it("is refused every write on those screens", async () => {
    const auditor = await makeUser("AUDITOR");
    const any = id();
    const calls = [
      patch(auditor, `/admin/users/${any}/status`, { status: "BLOCKED" }),
      post(auditor, `/admin/deposits/${any}/reverse`, { reason: "no" }),
      post(auditor, `/admin/deposits/${any}/review`, { action: "REJECT", reason: "no" }),
      post(auditor, `/admin/deposits/${any}/reconcile`),
      post(auditor, `/admin/withdrawals/${any}/approve`),
      post(auditor, `/admin/withdrawals/${any}/complete`),
      post(auditor, `/admin/risk-reviews/${any}/decision`, { decision: "APPROVED" }),
      patch(auditor, `/admin/fraud/alerts/${any}`, { status: "RESOLVED" }),
      patch(auditor, `/admin/fraud/cases/${any}`, { status: "CLOSED" }),
      post(auditor, `/admin/decision-appeals/${any}/review`, { status: "APPROVED" }),
      patch(auditor, `/admin/security-incidents/${any}`, { status: "RESOLVED" }),
      post(auditor, `/admin/change-requests/${any}/decision`, { decision: "APPROVED" }),
      get(auditor, "/admin/staff"),
    ];
    for (const response of await Promise.all(calls)) expect(response.status).toBe(403);
  });

  it("sees no action marked as possible", async () => {
    const auditor = await makeUser("AUDITOR");
    await makeUser();
    const users = (await get(auditor, "/admin/users?limit=100").expect(200)).body.data.users as Array<{ canChangeStatus: boolean }>;
    expect(users.every((u) => u.canChangeStatus === false)).toBe(true);
  });
});

describe("staff management belongs to the super admin", () => {
  const input = () => ({ name: "New Person", email: `${id()}@staff.test`, role: "SUPPORT" });

  it("refuses an ordinary admin", async () => {
    const admin = await makeUser("ADMIN");
    await get(admin, "/admin/staff").expect(403);
    await post(admin, "/admin/staff", input()).expect(403);
  });

  it("creates staff, mails them, records it and lets them set a password", async () => {
    const owner = await boss();
    const body = input();
    const created = (await post(owner, "/admin/staff", body).expect(201)).body.data;
    expect(created).toMatchObject({ invited: true, staff: { email: body.email, role: "SUPPORT", isSuperAdmin: false } });
    expect(mail.sent.at(-1)?.to).toBe(body.email);
    await logged({ action: "STAFF_CREATED", entityId: created.staff.id, userId: owner.id });
    await post(owner, "/admin/staff", body).expect(409);
    const before = mail.sent.length;
    await request(app).post("/api/v1/auth/reset-password/request").send({ email: body.email }).expect(200);
    await vi.waitFor(() => expect(mail.sent.length).toBeGreaterThan(before));
  });

  it("never creates a customer or a super admin", async () => {
    const owner = await boss();
    await post(owner, "/admin/staff", { ...input(), role: "CUSTOMER" }).expect(400);
    const made = (await post(owner, "/admin/staff", { ...input(), role: "ADMIN", isSuperAdmin: true }).expect(201)).body.data;
    expect(made.staff.isSuperAdmin).toBe(false);
  });

  it("changes a role with before and after, and it applies at once", async () => {
    const owner = await boss();
    const staff = await makeUser("SUPPORT");
    await get(staff, "/admin/audit-logs").expect(403);
    await patch(owner, `/admin/staff/${staff.id}/role`, { role: "AUDITOR" }).expect(200);
    await get(staff, "/admin/audit-logs").expect(200);
    const log = await logged({ action: "STAFF_ROLE_CHANGED", entityId: staff.id });
    expect(log.metadata).toEqual({ previousRole: "SUPPORT", newRole: "AUDITOR" });
  });

  it("cannot change their own role, another super admin, or a customer", async () => {
    const owner = await boss();
    await patch(owner, `/admin/staff/${owner.id}/role`, { role: "SUPPORT" }).expect(403);
    await patch(owner, `/admin/staff/${(await boss()).id}/role`, { role: "SUPPORT" }).expect(403);
    await patch(owner, `/admin/staff/${(await makeUser()).id}/role`, { role: "ADMIN" }).expect(409);
  });
});

describe("appeals and incidents are the analyst's work", () => {
  const appealCase = async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.id, 0, 100);
    const transaction = await prisma.transaction.create({
      data: { reference: `APL-${id()}`, type: "INTERNAL_TRANSFER", status: "CANCELLED", amount: 100, currencyCode: "BDT", sourceAccountId: account.id, provider: "INTERNAL" },
    });
    const analysis = await prisma.riskAnalysis.create({
      data: { transactionId: transaction.id, riskScore: 80, riskLevel: "HIGH", decision: "HOLD", reviewStatus: "REJECTED", reasons: [] } as never,
    });
    const explanation = await prisma.transactionDecisionExplanation.create({
      data: {
        transactionId: transaction.id, customerId: customer.id, riskAnalysisId: analysis.id, phase: "SHARED" as never, source: "MANUAL_REVIEW" as never,
        decision: "REJECTED" as never, customerTitle: "Blocked", customerMessage: "Blocked", reasonCodes: [], transactionImpact: {}, publicReference: `DEC-${id()}`,
      },
    });
    const appeal = await prisma.decisionAppeal.create({
      data: { customerId: customer.id, decisionExplanationId: explanation.id, reason: "It was me", caseReference: `CASE-${id()}` },
    });
    const incident = await prisma.customerSecurityIncident.create({
      data: { customerId: customer.id, transactionId: transaction.id, decisionExplanationId: explanation.id, incidentReference: `INC-${id()}` },
    });
    const blockedBy = (userId: string) => prisma.riskReview.create({ data: { riskAnalysisId: analysis.id, reviewerId: userId, decision: "REJECTED" } });
    return { appeal, incident, blockedBy };
  };
  const review = (actor: Actor, appealId: string) => post(actor, `/admin/decision-appeals/${appealId}/review`, { status: "APPROVED", comment: "ok" });

  it("lets an analyst decide, and refuses an ordinary admin", async () => {
    const { appeal, incident } = await appealCase();
    const [admin, analyst] = [await makeUser("ADMIN"), await makeUser("RISK_ANALYST")];
    const mayReview = async (actor: Actor) => (await get(actor, "/admin/decision-appeals?limit=100").expect(200)).body.data
      .find((row: { id: string }) => row.id === appeal.id)?.viewerCanReview;
    expect([await mayReview(admin), await mayReview(analyst), await mayReview(await makeUser("AUDITOR"))]).toEqual([false, true, false]);
    await review(admin, appeal.id).expect(403);
    await patch(admin, `/admin/security-incidents/${incident.id}`, { status: "INVESTIGATING" }).expect(403);
    await patch(analyst, `/admin/security-incidents/${incident.id}`, { status: "INVESTIGATING" }).expect(200);
    await review(analyst, appeal.id).expect(200);
  });

  it("does not let whoever blocked the payment judge the appeal", async () => {
    const { appeal, blockedBy } = await appealCase();
    const [blocker, other] = [await makeUser("RISK_ANALYST"), await makeUser("RISK_ANALYST")];
    await blockedBy(blocker.id);
    await review(blocker, appeal.id).expect(403);
    // Another analyst is free, so even the super admin leaves it to them.
    await review(await boss(), appeal.id).expect(403);
    await review(other, appeal.id).expect(200);
  });

  it("falls back to a super admin when no analyst is free", async () => {
    const { appeal, blockedBy } = await appealCase();
    await prisma.user.updateMany({ where: { role: "RISK_ANALYST" }, data: { status: "SUSPENDED" } });
    const blocker = await makeUser("RISK_ANALYST");
    await blockedBy(blocker.id);
    await review(blocker, appeal.id).expect(403);
    await review(await makeUser("ADMIN"), appeal.id).expect(403);
    await review(await boss(), appeal.id).expect(200);
  });
});

describe("sensitive changes need a second admin", () => {
  const newCurrency = async () => {
    for (;;) {
      const code = `Q${String.fromCharCode(65 + Math.floor(Math.random() * 26))}${String.fromCharCode(65 + Math.floor(Math.random() * 26))}`;
      if (!(await prisma.currency.findUnique({ where: { code } }))) return (await prisma.currency.create({ data: { code, name: code } })).code;
    }
  };
  const decide = (actor: Actor, requestId: string, decision = "APPROVED") =>
    post(actor, `/admin/change-requests/${requestId}/decision`, { decision });

  it("disables a currency only after another admin agrees, and only once", async () => {
    const [maker, owner] = [await makeUser("ADMIN"), await boss()];
    const code = await newCurrency();
    const isActive = async () => (await prisma.currency.findUniqueOrThrow({ where: { code } })).isActive;
    const asked = (await patch(maker, `/admin/currencies/${code}/status`, { isActive: false }).expect(202)).body.data.changeRequest;
    await patch(maker, `/admin/currencies/${code}/status`, { isActive: false }).expect(409);
    await decide(maker, asked.id).expect(403);
    await decide(await makeUser("ADMIN"), asked.id).expect(403);
    expect(await isActive()).toBe(true);
    const results = await Promise.all([decide(owner, asked.id), decide(owner, asked.id)]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await isActive()).toBe(false);
  });

  it("does nothing when rejected", async () => {
    const [maker, owner] = [await makeUser("ADMIN"), await boss()];
    const code = await newCurrency();
    const asked = (await patch(maker, `/admin/currencies/${code}/status`, { isActive: false }).expect(202)).body.data.changeRequest;
    await decide(owner, asked.id, "REJECTED").expect(200);
    expect((await prisma.currency.findUniqueOrThrow({ where: { code } })).isActive).toBe(true);
    await decide(owner, asked.id).expect(409);
  });

  it("moves treasury money only on approval", async () => {
    const [maker, owner] = [await makeUser("ADMIN"), await boss()];
    for (const code of ["USD", "BDT"]) {
      await prisma.currencyReserve.upsert({ where: { currencyCode: code }, update: { availableReserve: 1_000_000, minimumReserve: 0 }, create: { currencyCode: code, availableReserve: 1_000_000, lockedReserve: 0, minimumReserve: 0 } });
    }
    const usd = async () => Number((await prisma.currencyReserve.findUniqueOrThrow({ where: { currencyCode: "USD" } })).availableReserve);
    const asked = (await post(maker, "/admin/treasury-fx/convert", { sourceCurrency: "USD", targetCurrency: "BDT", sourceAmount: "10", reason: "liquidity" })
      .set("Idempotency-Key", id()).expect(202)).body.data.changeRequest;
    expect(await usd()).toBe(1_000_000);
    await decide(owner, asked.id).expect(200);
    expect(await usd()).toBe(999_990);
  });

  it("validates a fraud model alone but approves it with two", async () => {
    const [maker, owner] = [await makeUser("ADMIN"), await boss()];
    const model = (await post(maker, "/admin/fraud-models", { name: `m-${id()}`, version: "1", featureSchemaVersion: "v1", artifactChecksum: "a".repeat(64), evaluationMetrics: { precision: 0.9 } }).expect(201)).body.data;
    const step = (action: string) => patch(maker, `/admin/fraud-models/${model.id}/lifecycle`, { action });
    await step("DEPLOY").expect(409);
    await step("VALIDATE").expect(200);
    const asked = (await step("APPROVE").expect(202)).body.data.changeRequest;
    const status = async () => (await prisma.fraudModelRegistry.findUniqueOrThrow({ where: { id: model.id } })).status;
    expect(await status()).toBe("VALIDATING");
    await decide(owner, asked.id).expect(200);
    expect(await status()).toBe("APPROVED");
  });
});

describe("reading customer data leaves a trace and support sees less", () => {
  it("masks contact details and account numbers for support only", async () => {
    const [support, customer] = [await makeUser("SUPPORT"), await makeUser()];
    const phone = `01${Math.floor(1e8 + Math.random() * 8e8)}`;
    await prisma.user.update({ where: { id: customer.id }, data: { phone } });
    const account = await makeAccount(customer.id, 5);
    const data = (await get(support, `/support/customers/accounts/${account.id}`).expect(200)).body.data.account;
    expect(data.accountNumber).toBe(`****${account.accountNumber.slice(-4)}`);
    expect(data.user.email).toBe(`${customer.email.slice(0, 2)}***@perm.test`);
    expect(data.user.phone).toBe(`****${phone.slice(-3)}`);
    await logged({ action: "DATA_VIEWED", userId: support.id, entityType: "CUSTOMER" });
    const stored = await prisma.account.findUniqueOrThrow({ where: { id: account.id } });
    expect(stored.accountNumber).toBe(account.accountNumber);
    const auditor = await makeUser("AUDITOR");
    const full = (await get(auditor, `/admin/users/${customer.id}`).expect(200)).body.data.user;
    expect(full.email).toBe(customer.email);
    await logged({ action: "DATA_VIEWED", userId: auditor.id, entityType: "USER" });
  });

  it("records nothing for a refused request or for an admin", async () => {
    const [support, admin] = [await makeUser("SUPPORT"), await makeUser("ADMIN")];
    await get(support, "/admin/users").expect(403);
    await get(admin, "/admin/users").expect(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await prisma.auditLog.count({ where: { action: "DATA_VIEWED", userId: { in: [support.id, admin.id] } } })).toBe(0);
  });

  it("no longer shows support the FX request queue", async () => {
    await get(await makeUser("SUPPORT"), "/admin/approvals/fx-requests").expect(403);
  });
});

describe("audit log filters and export", () => {
  it("filters by person and action and exports a safe CSV", async () => {
    const auditor = await makeUser("AUDITOR");
    const actor = await makeUser("ADMIN");
    await prisma.user.update({ where: { id: actor.id }, data: { name: "=HYPERLINK(1)" } });
    await prisma.auditLog.create({ data: { userId: actor.id, action: "FILTER_PROBE", entityType: "USER", description: 'say "hi"' } });
    const rows = (await get(auditor, `/admin/audit-logs?action=filter_probe&actor=${encodeURIComponent(actor.email)}&from=`).expect(200)).body.data.auditLogs;
    expect(rows).toHaveLength(1);
    const file = await get(auditor, `/admin/audit-logs/export?actor=${encodeURIComponent(actor.email)}`).expect(200);
    expect(file.headers["content-type"]).toContain("text/csv");
    expect(file.text).toContain(`"'=HYPERLINK(1)"`);
    expect(file.text).toContain('"say ""hi"""');
    await logged({ action: "AUDIT_LOG_EXPORTED", userId: auditor.id });
    await get(await makeUser("SUPPORT"), "/admin/audit-logs/export").expect(403);
    await get(auditor, "/admin/audit-logs?from=nonsense").expect(400);
  });
});
