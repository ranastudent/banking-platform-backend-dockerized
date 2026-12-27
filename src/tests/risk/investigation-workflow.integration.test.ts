import "../setup";
import request from "supertest";
import { describe, expect, it } from "vitest";

import app from "../../app";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { generateAccessToken } from "../../auth/utils/jwt";
import { updateCustomerAccountStatus } from "../../account/services/account.service";

type Role = "CUSTOMER" | "ADMIN" | "AUDITOR" | "RISK_ANALYST";
const unique = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

const createUser = (role: Role, isSuperAdmin = false) =>
  prisma.user.create({
    data: {
      name: unique("Investigator"), email: `${unique("inv")}@example.com`,
      passwordHash: "x", role, status: "ACTIVE", emailVerifiedAt: new Date(), isSuperAdmin,
    },
  });
type User = Awaited<ReturnType<typeof createUser>>;
const as = (u: User) =>
  `Bearer ${generateAccessToken({ id: u.id, email: u.email, role: u.role as Role, status: "ACTIVE" })}`;
const createAccount = (userId: string) =>
  prisma.account.create({ data: { userId, accountNumber: unique("INV").slice(-20), accountType: "SAVINGS", status: "ACTIVE" } });

const held = async (amount: string) => {
  const source = await createAccount((await createUser("CUSTOMER")).id);
  const destination = await createAccount((await createUser("CUSTOMER")).id);
  const tx = await prisma.transaction.create({
    data: {
      reference: unique("INVTX"), type: "INTERNAL_TRANSFER", status: "ON_HOLD", amount, currencyCode: "BDT",
      sourceAccountId: source.id, destinationAccountId: destination.id,
    },
  });
  return prisma.riskAnalysis.create({
    data: {
      transactionId: tx.id, riskScore: 60, riskLevel: "HIGH", decision: "HOLD", reviewStatus: "PENDING",
      reasons: [{ ruleId: "LARGE_TRANSFER", description: "Large", points: 40 }], engineVersion: "test",
    },
  });
};

const decide = (user: User, id: string) =>
  request(app).post(`/api/v1/admin/risk-reviews/${id}/decision`).set("Authorization", as(user)).send({ decision: "REJECTED" });
const recommend = (user: User, id: string, body: object) =>
  request(app).post(`/api/v1/admin/risk-reviews/${id}/recommendation`).set("Authorization", as(user)).send(body);

describe("recommendation and approval tiers", () => {
  it("lets the analyst recommend, an admin approve, and keeps the largest for a super admin", async () => {
    const [analyst, admin, superAdmin] = [await createUser("RISK_ANALYST"), await createUser("ADMIN"), await createUser("ADMIN", true)];
    const large = await held(env.riskAnalyst.maxDecisionBdt);
    const veryLarge = await held(env.riskReview.superAdminMinBdt);

    expect((await decide(analyst, large.id)).status).toBe(403);
    expect((await recommend(analyst, large.id, { recommendation: "APPROVED", comment: "no" })).status).toBe(400);
    expect((await recommend(admin, large.id, { recommendation: "APPROVED", comment: "looks fine" })).status).toBe(403);
    expect((await recommend(analyst, large.id, { recommendation: "REJECTED", comment: "Recipient looks risky" })).status).toBe(201);

    const list = await request(app).get("/api/v1/admin/risk-reviews?limit=100").set("Authorization", as(admin));
    const row = list.body.data.items.find((item: any) => item.id === large.id);
    expect(row).toMatchObject({ requiredRole: "ADMIN", viewerCanDecide: true, viewerCanRecommend: false });
    expect(row.recommendations).toHaveLength(1);
    expect(row.transaction.sourceAccount.user.name).toContain("Investigator");

    expect((await decide(admin, veryLarge.id)).status).toBe(403);
    expect((await decide(admin, large.id)).status).toBe(200);
    expect((await decide(superAdmin, veryLarge.id)).status).toBe(200);
    expect((await recommend(analyst, large.id, { recommendation: "APPROVED", comment: "too late now" })).status).toBe(409);
  });
});

describe("account freeze requests", () => {
  const post = (user: User, body: object) =>
    request(app).post("/api/v1/admin/account-freezes").set("Authorization", as(user)).send(body);
  const act = (user: User, id: string, path: "decision" | "cancel", body: object = {}) =>
    request(app).post(`/api/v1/admin/account-freezes/${id}/${path}`).set("Authorization", as(user)).send(body);

  it("needs a second person, and the customer cannot lift the bank's freeze", async () => {
    const [analyst, admin, otherAdmin, auditor] = [
      await createUser("RISK_ANALYST"), await createUser("ADMIN"), await createUser("ADMIN"), await createUser("AUDITOR"),
    ];
    const customer = await createUser("CUSTOMER");
    const account = await createAccount(customer.id);
    const freeze = { accountNumber: account.accountNumber, action: "FREEZE", reason: "Suspicious transfers seen" };
    const status = async () => (await prisma.account.findUnique({ where: { id: account.id } }))?.status;

    expect((await post(auditor, freeze)).status).toBe(403);
    expect((await post(analyst, { ...freeze, reason: "short" })).status).toBe(400);
    expect((await post(analyst, { ...freeze, action: "UNFREEZE" })).status).toBe(409);
    const created = await post(analyst, freeze);
    expect(created.status).toBe(201);
    expect((await post(admin, freeze)).status).toBe(403); // admins approve, they do not ask
    expect((await post(analyst, freeze)).status).toBe(409); // one open request per account
    expect((await act(analyst, created.body.data.id, "decision", { decision: "APPROVED" })).status).toBe(403);
    expect(await status()).toBe("ACTIVE");
    expect((await act(admin, created.body.data.id, "decision", { decision: "APPROVED" })).status).toBe(200);
    expect(await status()).toBe("FROZEN");

    await expect(updateCustomerAccountStatus(account.id, customer.id, "ACTIVE")).rejects.toMatchObject({ statusCode: 403 });
    await expect(updateCustomerAccountStatus(account.id, customer.id, "CLOSED")).rejects.toMatchObject({ statusCode: 403 });

    const release = await post(analyst, { ...freeze, action: "UNFREEZE", reason: "Customer confirmed the transfers" });
    expect(release.status).toBe(201);
    expect((await act(admin, release.body.data.id, "cancel")).status).toBe(404);
    expect((await act(otherAdmin, release.body.data.id, "decision", { decision: "APPROVED" })).status).toBe(200);
    expect(await status()).toBe("ACTIVE");
    expect((await act(otherAdmin, release.body.data.id, "decision", { decision: "REJECTED" })).status).toBe(409);
    await updateCustomerAccountStatus(account.id, customer.id, "FROZEN"); // self-service works again
  });
});

describe("fraud cases", () => {
  it("shows names in alerts and cases, and validates assignees", async () => {
    const [analyst, admin] = [await createUser("RISK_ANALYST"), await createUser("ADMIN")];
    const customer = await createUser("CUSTOMER");
    const account = await createAccount(customer.id);
    const alert = await prisma.fraudAlert.create({
      data: {
        dedupeKey: unique("alert"), source: "MANUAL_REVIEW", severity: "HIGH", title: "Check this", description: "Test",
        accountId: account.id, userId: customer.id,
      },
    });
    const call = (method: "get" | "post" | "patch", path: string) =>
      request(app)[method](`/api/v1/admin/fraud${path}`).set("Authorization", as(analyst));

    const alerts = await call("get", `/alerts?search=${customer.email}`);
    expect(alerts.body.data).toHaveLength(1);
    expect(alerts.body.data[0].user.name).toBe(customer.name);
    expect((await call("get", "/alerts?status=NOPE")).status).toBe(400);

    const opened = await call("post", `/alerts/${alert.id}/cases`);
    expect(opened.status).toBe(201);
    const caseId = opened.body.data.id;
    expect((await call("post", `/cases/${caseId}/assignments`).send({ assignedToId: customer.id })).status).toBe(400);
    expect((await call("post", `/cases/${caseId}/assignments`).send({ assignedToId: admin.id })).status).toBe(400);
    expect((await call("post", `/cases/${caseId}/assignments`).send({ assignedToId: analyst.id })).status).toBe(201);

    // An admin can read the case but cannot work on it.
    const asAdmin = (method: "get" | "post" | "patch", path: string) =>
      request(app)[method](`/api/v1/admin/fraud${path}`).set("Authorization", as(admin));
    expect((await asAdmin("get", `/cases/${caseId}`)).status).toBe(200);
    expect((await asAdmin("post", `/cases/${caseId}/notes`).send({ body: "x" })).status).toBe(403);
    expect((await asAdmin("patch", `/cases/${caseId}`).send({ status: "ESCALATED" })).status).toBe(403);
    expect((await asAdmin("patch", `/alerts/${alert.id}`).send({ status: "RESOLVED", comment: "admin" })).status).toBe(403);
    expect((await call("post", `/cases/${caseId}/notes`).send({ body: "Called the customer" })).status).toBe(201);

    const evidence = { evidenceType: "TRANSACTION_REFERENCE", storageRef: "TRF-123", description: "Same recipient" };
    expect((await call("post", `/cases/${caseId}/evidence`).send(evidence)).status).toBe(201);
    expect((await call("post", `/cases/${caseId}/evidence`).send({ ...evidence, evidenceType: "NOPE" })).status).toBe(400);

    const detail = await call("get", `/cases/${caseId}`);
    expect(detail.body.data.evidenceItems[0]).toMatchObject({ storageRef: "TRF-123" });
    expect(detail.body.data.assignedAnalyst.name).toBe(analyst.name);
    expect(detail.body.data.notes[0].author.name).toBe(analyst.name);
    expect(detail.body.data.accounts[0]).toMatchObject({ accountNumber: account.accountNumber, frozenByBank: false });
    expect((await call("get", "/cases/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });
});
