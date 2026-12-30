/**
 * Security audit of every API that moves money.
 *
 * Each test acts like an attacker who talks to the API directly (no app, no
 * browser) and checks two things: the request is refused, and no money moved.
 * Background: in the December 2026 Bangladesh bank attacks, money was reported
 * to leave some accounts without a one-time code. These tests make sure that
 * cannot happen here by skipping the screen and calling the server directly.
 */
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID as id } from "node:crypto";

const mails: string[] = [];
vi.mock("../../utils/mailer", async (original) => ({
  ...(await original<typeof import("../../utils/mailer")>()),
  sendEmail: async (mail: { html: string }) => { mails.push(mail.html); },
}));

import app from "../../app";
import { prisma } from "../../config/prisma";
import { generateAccessToken } from "../../auth/utils/jwt";
import { isMockPaymentSimulatorEnabled } from "../../config/simulator";

const START = 10_000_000;

const user = async (role: "CUSTOMER" | "ADMIN" = "CUSTOMER") => {
  const u = await prisma.user.create({ data: { name: "sec", email: `${id()}@x.test`, passwordHash: "x", role, status: "ACTIVE", emailVerifiedAt: new Date() } });
  return { id: u.id, email: u.email, role: u.role, status: u.status };
};
type U = Awaited<ReturnType<typeof user>>;
const account = (userId: string) => prisma.account.create({ data: {
  userId, accountNumber: id().replace(/\D/g, "").padEnd(17, "7").slice(0, 17), accountType: "SAVINGS", status: "ACTIVE",
  balances: { create: [{ currencyCode: "BDT", availableBalance: START }] },
} });
const auth = (u: U) => `Bearer ${generateAccessToken(u)}`;
const bdt = async (accountId: string) =>
  Number((await prisma.accountBalance.findFirstOrThrow({ where: { accountId, currencyCode: "BDT" } })).availableBalance);
const lastCode = () => /<h1>(\d{6})<\/h1>/.exec(mails.at(-1) ?? "")?.[1] ?? "";
const post = (u: U | null, path: string, body: object, idem = true) => {
  let r = request(app).post(path);
  if (u) r = r.set("Authorization", auth(u));
  if (idem) r = r.set("Idempotency-Key", id());
  return r.send(body);
};

/** A customer with an account, plus a second customer to receive money. */
const pair = async () => {
  const [a, b] = [await user(), await user()];
  const [accA, accB] = [await account(a.id), await account(b.id)];
  return { a, b, accA, accB };
};
const transferBody = (from: string, to: string, amount: string) => ({ senderAccount: from, receiverAccount: to, amount, currency: "BDT" });

let previousOtpSetting: string | undefined;
beforeAll(async () => {
  await prisma.currency.upsert({ where: { code: "BDT" }, update: { isActive: true }, create: { code: "BDT", name: "Taka", symbol: "৳", decimalPlaces: 2 } });
  previousOtpSetting = process.env.TRANSACTION_OTP_REQUIRED;
  process.env.TRANSACTION_OTP_REQUIRED = "true"; // behave like production
});
afterAll(() => { process.env.TRANSACTION_OTP_REQUIRED = previousOtpSetting ?? "false"; });

describe("money APIs: no sign-in, no money", () => {
  it("refuses every money route without a sign-in", async () => {
    const fake = id();
    const routes: Array<[string, object]> = [
      ["/api/v1/transfers/otp/request", {}],
      ["/api/v1/transfers/otp/verify", {}],
      ["/api/v1/transfers/external/otp/verify", {}],
      [`/api/v1/accounts/${fake}/withdrawals`, {}],
      ["/api/v1/fx/exchange", {}],
      [`/api/v1/deposits/simulator/payout/${fake}`, {}],
      [`/api/v1/transfers/${fake}/cancel`, {}],
    ];
    for (const [path, body] of routes) {
      expect((await post(null, path, body)).status, path).toBe(401);
    }
  });

  it("does not let staff start customer money movements", async () => {
    const admin = await user("ADMIN");
    const { accA, accB } = await pair();
    expect((await post(admin, "/api/v1/transfers/otp/request", transferBody(accA.accountNumber, accB.accountNumber, "10"))).status).toBe(403);
    expect((await post(admin, `/api/v1/accounts/${accA.id}/withdrawals`, { amount: "10", currency: "BDT" })).status).toBe(403);
    expect(await bdt(accA.id)).toBe(START);
  });
});

describe("money APIs: the one-time code is enforced by the server", () => {
  it("never sends the code back in the API response", async () => {
    const { a, accA, accB } = await pair();
    const res = await post(a, "/api/v1/transfers/otp/request", transferBody(accA.accountNumber, accB.accountNumber, "100"), false);
    expect(res.status).toBe(202);
    expect(JSON.stringify(res.body)).not.toContain(lastCode());
  });

  it("refuses a transfer with no code, a made-up code, or a code for other details", async () => {
    const { a, accA, accB } = await pair();
    const small = transferBody(accA.accountNumber, accB.accountNumber, "100");
    expect((await post(a, "/api/v1/transfers/otp/request", small, false)).status).toBe(202);
    const code = lastCode();

    // No code at all
    expect((await post(a, "/api/v1/transfers/otp/verify", small)).status).toBe(400);
    // The code was asked for 100 taka: it must not work for 100,000
    expect((await post(a, "/api/v1/transfers/otp/verify", { ...transferBody(accA.accountNumber, accB.accountNumber, "100000"), otp: code })).status).toBe(400);
    // ...nor for a different receiver
    const { accA: stranger } = await pair();
    expect((await post(a, "/api/v1/transfers/otp/verify", { ...transferBody(accA.accountNumber, stranger.accountNumber, "100"), otp: code })).status).toBe(400);
    expect(await bdt(accA.id)).toBe(START);

    // The right code for the right details works once...
    expect((await post(a, "/api/v1/transfers/otp/verify", { ...small, otp: code })).status).toBeLessThan(300);
    const after = await bdt(accA.id);
    expect(after).toBeLessThan(START);
    // ...and never again
    expect((await post(a, "/api/v1/transfers/otp/verify", { ...small, otp: code })).status).toBe(400);
    expect(await bdt(accA.id)).toBe(after);
  });

  it("locks the code after five wrong guesses, even if the sixth is right", async () => {
    const { a, accA, accB } = await pair();
    const body = transferBody(accA.accountNumber, accB.accountNumber, "50");
    await post(a, "/api/v1/transfers/otp/request", body, false);
    const code = lastCode();
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i += 1) {
      expect((await post(a, "/api/v1/transfers/otp/verify", { ...body, otp: wrong })).status).toBe(400);
    }
    expect((await post(a, "/api/v1/transfers/otp/verify", { ...body, otp: code })).status).toBe(429);
    expect(await bdt(accA.id)).toBe(START);
  });

  it("refuses a withdrawal and a currency exchange without a code", async () => {
    const { a, accA } = await pair();
    expect((await post(a, `/api/v1/accounts/${accA.id}/withdrawals`, { amount: "10", currency: "BDT" })).status).toBe(400);
    expect((await post(a, `/api/v1/accounts/${accA.id}/withdrawals`, { amount: "10", currency: "BDT", otp: "123456" })).status).toBe(400);
    const fx = await post(a, "/api/v1/fx/exchange", { accountId: accA.id, sourceCurrency: "BDT", targetCurrency: "USD", sourceAmount: "100" });
    expect(fx.status).toBeGreaterThanOrEqual(400);
    expect(await bdt(accA.id)).toBe(START);
  });

  it("refuses an external payout without a valid code", async () => {
    const { a, accA } = await pair();
    const res = await post(a, "/api/v1/transfers/external/otp/verify", { senderAccount: accA.accountNumber, beneficiaryId: id(), amount: "10", currency: "BDT", otp: "123456" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await bdt(accA.id)).toBe(START);
  });

  it.runIf(isMockPaymentSimulatorEnabled())("needs the withdrawal code for a simulated payout too", async () => {
    const { a, accA } = await pair();
    const payout = { provider: "BKASH", recipientWallet: "TEST-BKASH-USER-001", amount: "25", currency: "BDT" };
    // Before the fix this route took money out with no code at all.
    expect((await post(a, `/api/v1/deposits/simulator/payout/${accA.id}`, payout)).status).toBe(400);
    expect(await bdt(accA.id)).toBe(START);

    const sent = await post(a, `/api/v1/accounts/${accA.id}/withdrawals/otp/request`, { amount: "25", currency: "BDT" }, false);
    expect(sent.status).toBe(200);
    const ok = await post(a, `/api/v1/deposits/simulator/payout/${accA.id}`, { ...payout, otp: lastCode() });
    expect(ok.status).toBe(200);
    expect(await bdt(accA.id)).toBeLessThan(START);
  });
});

describe("money APIs: nobody can touch another customer's account", () => {
  it("refuses transfers, withdrawals, exchanges and payouts from someone else's account", async () => {
    const { a: victim, accA: victimAcc } = await pair();
    const { a: attacker, accA: attackerAcc } = await pair();

    expect((await post(attacker, "/api/v1/transfers/otp/request", transferBody(victimAcc.accountNumber, attackerAcc.accountNumber, "1000"), false)).status).toBe(404);
    expect((await post(attacker, `/api/v1/accounts/${victimAcc.id}/withdrawals/otp/request`, { amount: "1000", currency: "BDT" }, false)).status).toBeGreaterThanOrEqual(400);
    expect((await post(attacker, `/api/v1/accounts/${victimAcc.id}/withdrawals`, { amount: "1000", currency: "BDT", otp: "123456" })).status).toBeGreaterThanOrEqual(400);
    expect((await post(attacker, "/api/v1/fx/exchange", { accountId: victimAcc.id, sourceCurrency: "BDT", targetCurrency: "USD", sourceAmount: "1000", otp: "123456" })).status).toBeGreaterThanOrEqual(400);
    expect((await post(attacker, `/api/v1/deposits/simulator/payout/${victimAcc.id}`, { provider: "BKASH", recipientWallet: "TEST-BKASH-USER-001", amount: "1000", currency: "BDT", otp: "123456" })).status).toBeGreaterThanOrEqual(400);

    expect(await bdt(victimAcc.id)).toBe(START);
    expect(await bdt(attackerAcc.id)).toBe(START);
    void victim;
  });

  it("does not let a customer use another customer's code", async () => {
    const { a: victim, accA: victimAcc, accB } = await pair();
    const { a: attacker } = await pair();
    const body = transferBody(victimAcc.accountNumber, accB.accountNumber, "500");
    await post(victim, "/api/v1/transfers/otp/request", body, false);
    const stolenCode = lastCode();
    // Even with the victim's real code, the attacker's own session cannot use it.
    expect((await post(attacker, "/api/v1/transfers/otp/verify", { ...body, otp: stolenCode })).status).toBeGreaterThanOrEqual(400);
    expect(await bdt(victimAcc.id)).toBe(START);
  });

  it("does not let a customer cancel someone else's transfer", async () => {
    const { a: owner, accA, accB } = await pair();
    const { a: attacker } = await pair();
    const body = transferBody(accA.accountNumber, accB.accountNumber, "75");
    await post(owner, "/api/v1/transfers/otp/request", body, false);
    const done = await post(owner, "/api/v1/transfers/otp/verify", { ...body, otp: lastCode() });
    const txId = done.body?.data?.transaction?.id as string;
    expect(txId).toBeTruthy();
    expect((await post(attacker, `/api/v1/transfers/${txId}/cancel`, {}, false)).status).toBeGreaterThanOrEqual(400);
  });
});
