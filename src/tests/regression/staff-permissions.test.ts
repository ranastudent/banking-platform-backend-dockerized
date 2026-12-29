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

describe("only a super admin changes a staff account", () => {
  const setStatus = (actor: { auth: { Authorization: string } }, userId: string, status = "BLOCKED") =>
    request(app).patch(`/api/v1/admin/users/${userId}/status`).set(actor.auth).send({ status, reason: "Checked by the test suite before the change" });

  it.each(["SUPPORT", "AUDITOR", "RISK_ANALYST", "ADMIN"] as Role[])("refuses an ordinary admin for %s", async (role) => {
    const admin = await makeUser("ADMIN");
    const staff = await makeUser(role);
    await setStatus(admin, staff.id).expect(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: staff.id } })).status).toBe("ACTIVE");
    await setStatus(await boss(), staff.id).expect(202);
  });

  it("still lets an ordinary admin block a customer, and tells the page which buttons work", async () => {
    const admin = await makeUser("ADMIN");
    const auditor = await makeUser("AUDITOR");
    const customer = await makeUser();
    const one = async (userId: string) => (await request(app).get(`/api/v1/admin/users/${userId}`).set(admin.auth).expect(200)).body.data;
    await setStatus(admin, customer.id).expect(202);
    const list = (await request(app).get("/api/v1/admin/users?limit=100").set(admin.auth).expect(200)).body.data.users as Array<{ role: string; canChangeStatus: boolean }>;
    expect(list.filter((u) => u.role !== "CUSTOMER").every((u) => u.canChangeStatus === false)).toBe(true);
    expect((await one(auditor.id))).toBeTruthy();
  });
});

describe("large withdrawals and daily-limit transfers need a super admin", () => {
  const big = Number(env.withdrawal.superAdminMinBdt) + 1;
  const bigTransfer = Number(env.riskReview.superAdminMinBdt) + 1;

  const withdrawal = async (amount: number) => {
    const customer = await makeUser();
    const account = await makeAccount(customer.id, 0, amount);
    const row = await prisma.transaction.create({
      data: { reference: `WD-${id()}`, type: "WITHDRAWAL", status: "PENDING", amount, currencyCode: "BDT", sourceAccountId: account.id, expiresAt: new Date(Date.now() + 3600_000), metadata: { withdrawalHoldMode: "LOCKED" } },
    });
    return { account, row };
  };
  const held = async (amount: number) => {
    const customer = await makeUser();
    const source = await makeAccount(customer.id, 0, amount);
    const destination = await makeAccount((await makeUser()).id);
    const row = await prisma.transaction.create({
      data: { reference: `DL-${id()}`, type: "INTERNAL_TRANSFER", status: "PENDING", amount, currencyCode: "BDT", sourceAccountId: source.id, destinationAccountId: destination.id, metadata: { dailyLimitApprovalRequired: true } },
    });
    return { source, destination, row };
  };

  it.each(["approve", "reject"])("withdrawal %s: ordinary admin is refused, super admin succeeds", async (action) => {
    const admin = await makeUser("ADMIN");
    const w = await withdrawal(big);
    await request(app).post(`/api/v1/admin/withdrawals/${w.row.id}/${action}`).set(admin.auth).send({}).expect(403);
    expect(await balanceOf(w.account.id)).toEqual({ available: 0, locked: big });
    await request(app).post(`/api/v1/admin/withdrawals/${w.row.id}/${action}`).set((await boss()).auth).send({}).expect(200);
  });

  it("leaves a smaller withdrawal to any admin, and flags the queue rows", async () => {
    const admin = await makeUser("ADMIN");
    await prisma.transaction.updateMany({ where: { type: "WITHDRAWAL", status: "PENDING" }, data: { status: "CANCELLED" } });
    const small = await withdrawal(100);
    const large = await withdrawal(big);
    const rows = async (actor: { auth: { Authorization: string } }) =>
      Object.fromEntries((await request(app).get("/api/v1/admin/withdrawals?limit=100").set(actor.auth).expect(200)).body.data.withdrawals.map((r: { id: string; canDecide: boolean }) => [r.id, r.canDecide]));
    expect(await rows(admin)).toMatchObject({ [small.row.id]: true, [large.row.id]: false });
    expect(await rows(await boss())).toMatchObject({ [small.row.id]: true, [large.row.id]: true });
    await request(app).post(`/api/v1/admin/withdrawals/${small.row.id}/approve`).set(admin.auth).send({}).expect(200);
  });

  it.each(["APPROVED", "REJECTED"])("daily-limit %s: ordinary admin is refused, super admin succeeds", async (decision) => {
    const admin = await makeUser("ADMIN");
    const t = await held(bigTransfer);
    const url = `/api/v1/admin/approvals/transfers/${t.row.id}/decision`;
    const queue = (await request(app).get("/api/v1/admin/approvals/transfers/daily-limit?limit=100").set(admin.auth).expect(200)).body.data.transactions;
    expect(queue.find((r: { id: string }) => r.id === t.row.id)).toMatchObject({ canDecide: false, requiresSuperAdmin: true });
    await request(app).post(url).set(admin.auth).send({ decision, comment: "checked" }).expect(403);
    expect(await balanceOf(t.source.id)).toEqual({ available: 0, locked: bigTransfer });
    await request(app).post(url).set((await boss()).auth).send({ decision, comment: "checked" }).expect(200);
  });

  it("leaves a smaller held transfer to any admin", async () => {
    const t = await held(1000);
    await request(app).post(`/api/v1/admin/approvals/transfers/${t.row.id}/decision`).set((await makeUser("ADMIN")).auth).send({ decision: "APPROVED", comment: "checked" }).expect(200);
    expect((await balanceOf(t.destination.id)).available).toBe(1000);
  });
});

describe("a deposit reversal needs two admins", () => {
  const settled = async () => {
    const customer = await makeUser();
    const account = await makeAccount(customer.id);
    const { depositId } = await createExternalDeposit(customer.authUser as never, { accountId: account.id, amount: "100", currency: "USD", provider: "STRIPE" } as never, id());
    await settleVerifiedDeposit({ provider: "STRIPE", providerPaymentId: `pay-${depositId}`, merchantReference: depositId, status: "SUCCESS", amount: "100", currency: "USD", eventId: id(), eventType: "test" });
    const funds = (await balanceOf(account.id, "USD")).available;
    return { depositId, account, funds };
  };
  type Actor = { auth: { Authorization: string } };
  const ask = (actor: Actor, depositId: string) => request(app).post(`/api/v1/admin/deposits/${depositId}/reverse`).set(actor.auth).send({ reason: "paid twice by mistake" });
  const decide = (actor: Actor, depositId: string, requestId: string, decision = "APPROVED") =>
    request(app).post(`/api/v1/admin/deposits/${depositId}/action-requests/${requestId}/decision`).set(actor.auth).send({ decision });
  const status = async (depositId: string) => (await prisma.depositRequest.findUniqueOrThrow({ where: { id: depositId } })).status;

  it("moves nothing on request; neither the requester nor another ordinary admin can approve", async () => {
    const d = await settled();
    const maker = await makeUser("ADMIN");
    const requestId = (await ask(maker, d.depositId).expect(202)).body.data.requestId;
    expect(await status(d.depositId)).toBe("SETTLED");
    expect((await balanceOf(d.account.id, "USD")).available).toBe(d.funds);
    await decide(maker, d.depositId, requestId).expect(403);
    await decide(await makeUser("ADMIN"), d.depositId, requestId).expect(403);
    await ask(await makeUser("ADMIN"), d.depositId).expect(409);

    const waiting = await request(app).get("/api/v1/admin/deposits?review=approval&limit=100").set(maker.auth).expect(200);
    expect(waiting.body.data.items.find((i: { id: string }) => i.id === d.depositId)).toMatchObject({ pendingAction: "REVERSE" });
    const checker = await boss();
    const detail = (await request(app).get(`/api/v1/admin/deposits/${d.depositId}`).set(checker.auth).expect(200)).body.data;
    expect(detail.actionRequests[0]).toMatchObject({ canApprove: true, canReject: true, ownRequest: false, status: "PENDING" });

    const results = await Promise.all([decide(checker, d.depositId, requestId), decide(await boss(), d.depositId, requestId)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await status(d.depositId)).toBe("REVERSED");
    expect((await balanceOf(d.account.id, "USD")).available).toBe(0);
  });

  it("lets an ordinary admin approve a super admin's request, but not the super admin's own approval", async () => {
    const d = await settled();
    const maker = await boss();
    const requestId = (await ask(maker, d.depositId).expect(202)).body.data.requestId;
    await decide(maker, d.depositId, requestId).expect(403);
    await decide(await makeUser("ADMIN"), d.depositId, requestId).expect(200);
    expect(await status(d.depositId)).toBe("REVERSED");
  });

  it("lets the requester withdraw it, and then ask again", async () => {
    const d = await settled();
    const maker = await makeUser("ADMIN");
    const requestId = (await ask(maker, d.depositId).expect(202)).body.data.requestId;
    await decide(maker, d.depositId, requestId, "REJECTED").expect(200);
    expect(await status(d.depositId)).toBe("SETTLED");
    await ask(maker, d.depositId).expect(202);
  });

  it("keeps the request waiting when the money is no longer there", async () => {
    const d = await settled();
    const requestId = (await ask(await makeUser("ADMIN"), d.depositId).expect(202)).body.data.requestId;
    await prisma.accountBalance.update({ where: { accountId_currencyCode: { accountId: d.account.id, currencyCode: "USD" } }, data: { availableBalance: 0 } });
    await decide(await boss(), d.depositId, requestId).expect(409);
    expect((await prisma.depositActionRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("PENDING");
    expect(await status(d.depositId)).toBe("SETTLED");
  });

  it("is closed to other roles", async () => {
    const d = await settled();
    for (const role of ["CUSTOMER", "SUPPORT", "AUDITOR", "RISK_ANALYST"] as Role[]) {
      await ask(await makeUser(role), d.depositId).expect(403);
    }
  });
});

describe("staff sign in with a password and an emailed code", () => {
  const login = (email: string) => request(app).post("/api/v1/auth/login").send({ email, password: PASSWORD });
  const verify = (challengeId: string, otp: string) => request(app).post("/api/v1/auth/login/verify-otp").send({ challengeId, otp });
  const lastCode = () => /<h1>(\d{6})<\/h1>/.exec(mail.sent.at(-1)!.html)![1]!;
  const wrong = (code: string) => (code === "000000" ? "000001" : "000000");
  beforeEach(() => { mail.sent.length = 0; mail.fail = false; });

  it.each(["ADMIN", "SUPPORT", "AUDITOR", "RISK_ANALYST"] as Role[])("asks %s for the code and gives no token before it", async (role) => {
    const user = await makeUser(role);
    const first = await login(user.email).expect(200);
    expect(first.body.data).toMatchObject({ otpRequired: true });
    expect(first.body.data.accessToken).toBeUndefined();
    expect(first.body.data.refreshToken).toBeUndefined();
    expect(mail.sent.at(-1)!.to).toBe(user.email);
    expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(0);
    const done = await verify(first.body.data.challengeId, lastCode()).expect(200);
    expect(done.body.data.user.role).toBe(role);
    await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${done.body.data.accessToken}`).expect(200);
    await verify(first.body.data.challengeId, lastCode()).expect(401);
  });

  it("does not ask a customer", async () => {
    const response = await login((await makeUser()).email).expect(200);
    expect(response.body.data.accessToken).toEqual(expect.any(String));
    expect(mail.sent).toHaveLength(0);
  });

  it("sends nothing for a wrong password", async () => {
    const user = await makeUser("ADMIN");
    await request(app).post("/api/v1/auth/login").send({ email: user.email, password: "wrong-Passw0rd!" }).expect(401);
    expect(mail.sent).toHaveLength(0);
  });

  it("stops after five wrong codes, even for the right one", async () => {
    const challengeId = (await login((await makeUser("ADMIN")).email)).body.data.challengeId;
    const code = lastCode();
    for (let i = 0; i < 5; i++) await verify(challengeId, wrong(code)).expect(401);
    await verify(challengeId, code).expect(401);
  });

  it("accepts only the newest code, and none after it expired", async () => {
    const user = await makeUser("SUPPORT");
    const first = (await login(user.email)).body.data.challengeId;
    const firstCode = lastCode();
    const second = (await login(user.email)).body.data.challengeId;
    await verify(first, firstCode).expect(401);
    await prisma.loginOtp.update({ where: { id: second }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await verify(second, lastCode()).expect(401);
  });

  it("refuses the code if the account was blocked or signed out meanwhile", async () => {
    const blocked = await makeUser("AUDITOR");
    const one = (await login(blocked.email)).body.data.challengeId;
    await prisma.user.update({ where: { id: blocked.id }, data: { status: "BLOCKED" } });
    await verify(one, lastCode()).expect(403);

    const revoked = await makeUser("AUDITOR");
    const two = (await login(revoked.email)).body.data.challengeId;
    await revokeAllRefreshTokensForUser(revoked.id);
    await verify(two, lastCode()).expect(401);
  });

  it("caps how many codes can be requested", async () => {
    const user = await makeUser("ADMIN");
    for (let i = 0; i < 5; i++) await login(user.email).expect(200);
    await login(user.email).expect(429);
  });

  it("signs nobody in when the email cannot be sent", async () => {
    const user = await makeUser("ADMIN");
    mail.fail = true;
    expect((await login(user.email)).status).toBeGreaterThanOrEqual(500);
    expect(await prisma.loginOtp.count({ where: { userId: user.id } })).toBe(0);
  });

  it("cannot be switched off in production", () => {
    vi.stubEnv("STAFF_LOGIN_OTP_REQUIRED", "false");
    expect(isStaffOtpRequired("ADMIN")).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    expect(isStaffOtpRequired("ADMIN")).toBe(true);
    expect(isStaffOtpRequired("CUSTOMER")).toBe(false);
    vi.unstubAllEnvs();
  });
});
