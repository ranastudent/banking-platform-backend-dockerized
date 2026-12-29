import { randomUUID as id } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import app from "../../app";
import { generateAccessToken } from "../../auth/utils/jwt";
import { prisma } from "../../config/prisma";

const makeUser = async (kind: "SUPER" | "ADMIN" | "CUSTOMER" | "AUDITOR") => {
  const role = kind === "SUPER" ? "ADMIN" : kind;
  const user = await prisma.user.create({
    data: { name: kind, email: `${id()}@super.test`, passwordHash: "x", role, isSuperAdmin: kind === "SUPER", status: "ACTIVE", emailVerifiedAt: new Date() },
  });
  return { ...user, auth: { Authorization: `Bearer ${generateAccessToken({ id: user.id, email: user.email, role, status: "ACTIVE" })}` } };
};
type User = Awaited<ReturnType<typeof makeUser>>;

const RESERVES = "/api/v1/admin/currency-reserves";
const RATES = "/api/v1/admin/exchange-rates";
let base = "";

beforeAll(async () => {
  base = `Z${Math.random().toString(36).slice(2, 4).toUpperCase().replace(/[0-9]/g, "Q")}`;
  for (const code of ["BDT", base]) {
    await prisma.currency.upsert({ where: { code }, update: { isActive: true }, create: { code, name: code } });
  }
  await prisma.currencyReserve.upsert({
    where: { currencyCode: base },
    update: { availableReserve: 1000, minimumReserve: 0 },
    create: { currencyCode: base, availableReserve: 1000, minimumReserve: 0 },
  });
});

afterAll(async () => {
  await prisma.exchangeRate.deleteMany({ where: { baseCurrency: base } });
  await prisma.exchangeRateChangeRequest.deleteMany({ where: { baseCurrency: base } });
});

const flows = [
  {
    name: "exchange rate change",
    list: `${RATES}/changes?status=PENDING&limit=100`,
    decisionUrl: (requestId: string) => `${RATES}/changes/${requestId}/decision`,
    submit: async (maker: User) =>
      (await request(app).post(RATES).set(maker.auth).set("Idempotency-Key", id())
        .send({ baseCurrency: base, quoteCurrency: "BDT", rate: 10 }).expect(202)).body.data.changeRequest.id as string,
  },
  {
    name: "reserve adjustment",
    list: `${RESERVES}/adjustments?status=PENDING&limit=100`,
    decisionUrl: (requestId: string) => `${RESERVES}/adjustments/${requestId}/decision`,
    submit: async (maker: User) =>
      (await request(app).post(`${RESERVES}/${base}/adjust`).set(maker.auth).set("Idempotency-Key", id())
        .send({ amount: "1", direction: "INCREASE", reason: "top up" }).expect(202)).body.data.adjustmentRequest.id as string,
  },
];

describe.each(flows)("super admin approval: $name", ({ list, decisionUrl, submit }) => {
  const decide = (user: User, requestId: string, decision = "APPROVED") =>
    request(app).post(decisionUrl(requestId)).set(user.auth).send({ decision });
  const rights = async (viewer: User, requestId: string) => {
    const response = await request(app).get(list).set(viewer.auth).expect(200);
    const row = response.body.data.requests.find((item: { id: string }) => item.id === requestId);
    return [row.canApprove, row.canReject];
  };

  it("lets only a super admin decide an ordinary admin's request", async () => {
    const [maker, other, boss, auditor] = [await makeUser("ADMIN"), await makeUser("ADMIN"), await makeUser("SUPER"), await makeUser("AUDITOR")];
    const requestId = await submit(maker);

    expect(await rights(maker, requestId)).toEqual([false, true]);
    expect(await rights(other, requestId)).toEqual([false, false]);
    expect(await rights(boss, requestId)).toEqual([true, true]);
    expect(await rights(auditor, requestId)).toEqual([false, false]);
    await decide(maker, requestId).expect(403);
    await decide(other, requestId).expect(403);
    await decide(other, requestId, "REJECTED").expect(403);
    await decide(boss, requestId).expect(200);
  });

  it("lets any other admin decide a super admin's request, but never the requester", async () => {
    const [boss, other] = [await makeUser("SUPER"), await makeUser("ADMIN")];
    const requestId = await submit(boss);

    await decide(boss, requestId).expect(403);
    expect(await rights(other, requestId)).toEqual([true, true]);
    await decide(other, requestId).expect(200);
  });

  it("stops accepting a super admin whose flag was removed, even with the old token", async () => {
    const [maker, boss] = [await makeUser("ADMIN"), await makeUser("SUPER")];
    const requestId = await submit(maker);
    await prisma.user.update({ where: { id: boss.id }, data: { isSuperAdmin: false } });
    await decide(boss, requestId).expect(403);
    await decide(maker, requestId, "REJECTED").expect(200);
  });
});

describe("super admin: admin accounts are protected", () => {
  const setStatus = (actor: User, target: User, status = "BLOCKED") =>
    request(app).patch(`/api/v1/admin/users/${target.id}/status`).set(actor.auth).send({ status, reason: "Checked by the test suite before the change" });

  it("lets only a super admin block an admin, while any admin can block a customer", async () => {
    const [admin, other, boss, customer] = [await makeUser("ADMIN"), await makeUser("ADMIN"), await makeUser("SUPER"), await makeUser("CUSTOMER")];
    await setStatus(admin, other).expect(403);
    await setStatus(admin, boss).expect(403);
    // Allowed to ask; a second admin approves (see admin-user-status.test.ts).
    await setStatus(admin, customer).expect(202);
    await setStatus(boss, other).expect(202);
    await setStatus(boss, boss).expect(403);

    const listed = async (viewer: User) => {
      const response = await request(app).get("/api/v1/admin/users?limit=100").set(viewer.auth).expect(200);
      return (target: User) => response.body.data.users.find((u: { id: string }) => u.id === target.id).canChangeStatus;
    };
    const asAdmin = await listed(admin);
    const asBoss = await listed(boss);
    expect([asAdmin(boss), asAdmin(customer), asBoss(admin), asBoss(boss)]).toEqual([false, true, true, false]);
  });
});
