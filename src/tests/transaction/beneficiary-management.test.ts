import "../setup";
import { afterEach, describe, expect, it } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";

import app from "../../app";
import { prisma } from "../../config/prisma";
import { env } from "../../config/env";

const testPasswordHash = "test-beneficiary-password-hash";
const createdUserIds: string[] = [];
const createdAccountIds: string[] = [];

const createCustomer = async (suffix: string) => {
  const user = await prisma.user.create({
    data: {
      name: `Beneficiary Test ${suffix}`,
      email: `beneficiary-management-${suffix}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 7)}@example.com`,
      passwordHash: testPasswordHash,
      role: "CUSTOMER",
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    },
  });

  createdUserIds.push(user.id);
  return user;
};

const createAccount = async (userId: string) => {
  const account = await prisma.account.create({
    data: {
      userId,
      accountNumber: `BNF${Date.now()}${Math.random().toString(36).slice(2, 8)}`,
      accountType: "SAVINGS",
      status: "ACTIVE",
    },
  });
  createdAccountIds.push(account.id);
  await prisma.accountBalance.create({
    data: {
      accountId: account.id,
      currencyCode: "BDT",
      availableBalance: "0",
      lockedBalance: "0",
    },
  });
  return account;
};

const createBeneficiary = async (userId: string) => {
  const account = await createAccount(userId);
  return prisma.beneficiary.create({
    data: {
      userId,
      accountId: account.id,
      beneficiaryType: "INTERNAL",
      displayName: "Existing Beneficiary",
      accountReference: account.accountNumber,
      provider: "INTERNAL",
      currencyCode: "BDT",
      status: "ACTIVE",
    },
  });
};

const createAccessToken = (user: {
  id: string;
  email: string;
  role: string;
  status: string;
}) =>
  jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      tokenType: "access",
    },
    env.jwtAccessSecret,
    { expiresIn: "15m" },
  );

const beneficiaryBody = (accountNumber: string) => ({
  beneficiaryType: "INTERNAL",
  displayName: "My New Beneficiary",
  accountReference: accountNumber,
  provider: "INTERNAL",
  currencyCode: "BDT",
});

afterEach(async () => {
  if (createdUserIds.length === 0) return;

  await prisma.beneficiary.deleteMany({
    where: { userId: { in: createdUserIds } },
  });
  if (createdAccountIds.length > 0) {
    await prisma.accountBalance.deleteMany({
      where: { accountId: { in: createdAccountIds } },
    });
    await prisma.account.deleteMany({
      where: { id: { in: createdAccountIds } },
    });
    createdAccountIds.length = 0;
  }
  await prisma.user.deleteMany({
    where: { id: { in: createdUserIds } },
  });

  createdUserIds.length = 0;
});

describe("Phase 20 — Beneficiary Management", () => {
  it("creates a beneficiary owned by the authenticated customer", async () => {
    const customer = await createCustomer("create");
    const account = await createAccount(customer.id);
    const token = createAccessToken(customer);

    const response = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${token}`)
      .send(beneficiaryBody(account.accountNumber));

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.data.beneficiary.userId).toBe(customer.id);
    expect(response.body.data.beneficiary.displayName).toBe(
      "My New Beneficiary",
    );
  });

  it("rejects a client-supplied userId", async () => {
    const customer = await createCustomer("no-owner-injection");
    const token = createAccessToken(customer);

    const response = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${token}`)
      .send({ ...beneficiaryBody("BNF12345678"), userId: "00000000-0000-4000-8000-000000000001" });

    expect(response.status).toBe(400);
  });

  it("lists only the authenticated customer's beneficiaries", async () => {
    const customerA = await createCustomer("list-a");
    const customerB = await createCustomer("list-b");
    await createBeneficiary(customerA.id);
    await createBeneficiary(customerB.id);

    const response = await request(app)
      .get("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${createAccessToken(customerA)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.beneficiaries).toHaveLength(1);
    expect(response.body.data.beneficiaries[0].userId).toBe(customerA.id);
  });

  it("updates a beneficiary owned by the authenticated customer", async () => {
    const customer = await createCustomer("update-own");
    const beneficiary = await createBeneficiary(customer.id);

    const response = await request(app)
      .patch(`/api/v1/beneficiaries/${beneficiary.id}`)
      .set("Authorization", `Bearer ${createAccessToken(customer)}`)
      .send({ displayName: "Updated Name" });

    expect(response.status).toBe(200);
    expect(response.body.data.beneficiary.displayName).toBe("Updated Name");
  });

  it("does not allow a customer to update another customer's beneficiary", async () => {
    const customerA = await createCustomer("update-a");
    const customerB = await createCustomer("update-b");
    const beneficiaryB = await createBeneficiary(customerB.id);

    const response = await request(app)
      .patch(`/api/v1/beneficiaries/${beneficiaryB.id}`)
      .set("Authorization", `Bearer ${createAccessToken(customerA)}`)
      .send({ displayName: "Unauthorized Update" });

    expect(response.status).toBe(404);

    const unchanged = await prisma.beneficiary.findUniqueOrThrow({
      where: { id: beneficiaryB.id },
    });
    expect(unchanged.displayName).toBe("Existing Beneficiary");
  });

  it("deletes a beneficiary owned by the authenticated customer", async () => {
    const customer = await createCustomer("delete-own");
    const beneficiary = await createBeneficiary(customer.id);

    const response = await request(app)
      .delete(`/api/v1/beneficiaries/${beneficiary.id}`)
      .set("Authorization", `Bearer ${createAccessToken(customer)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.removed).toBe(true);
    expect(
      await prisma.beneficiary.findUnique({ where: { id: beneficiary.id } }),
    ).toMatchObject({ status: "INACTIVE" });

    const readd = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${createAccessToken(customer)}`)
      .send(beneficiaryBody(beneficiary.accountReference));
    expect(readd.status).toBe(201);
    expect(readd.body.data.beneficiary.id).toBe(beneficiary.id);
    expect(readd.body.data.beneficiary.status).toBe("ACTIVE");
  });

  it("does not allow a customer to delete another customer's beneficiary", async () => {
    const customerA = await createCustomer("delete-a");
    const customerB = await createCustomer("delete-b");
    const beneficiaryB = await createBeneficiary(customerB.id);

    const response = await request(app)
      .delete(`/api/v1/beneficiaries/${beneficiaryB.id}`)
      .set("Authorization", `Bearer ${createAccessToken(customerA)}`);

    expect(response.status).toBe(404);
    expect(
      await prisma.beneficiary.findUnique({ where: { id: beneficiaryB.id } }),
    ).toMatchObject({ status: "ACTIVE" });
  });

  it("rejects an unknown internal account number", async () => {
    const customer = await createCustomer("invalid-account");
    const response = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${createAccessToken(customer)}`)
      .send(beneficiaryBody("BNF999999999999"));
    expect(response.status).toBe(404);
  });

  it("rejects an inactive internal account", async () => {
    const customer = await createCustomer("inactive-account");
    const account = await createAccount(customer.id);
    await prisma.account.update({
      where: { id: account.id },
      data: { status: "FROZEN" },
    });
    const response = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${createAccessToken(customer)}`)
      .send(beneficiaryBody(account.accountNumber));
    expect(response.status).toBe(409);
  });

  it("rejects a duplicate internal beneficiary", async () => {
    const customer = await createCustomer("duplicate");
    const account = await createAccount(customer.id);
    const token = createAccessToken(customer);
    const body = beneficiaryBody(account.accountNumber);

    const first = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${token}`)
      .send(body);
    const second = await request(app)
      .post("/api/v1/beneficiaries")
      .set("Authorization", `Bearer ${token}`)
      .send(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
  });

  it("does not allow changing the beneficiary account reference", async () => {
    const customer = await createCustomer("immutable-account");
    const beneficiary = await createBeneficiary(customer.id);
    const response = await request(app)
      .patch(`/api/v1/beneficiaries/${beneficiary.id}`)
      .set("Authorization", `Bearer ${createAccessToken(customer)}`)
      .send({ accountReference: "BNFOTHER1234" });
    expect(response.status).toBe(400);
  });

  it("requires authentication", async () => {
    const response = await request(app)
      .get("/api/v1/beneficiaries");

    expect(response.status).toBe(401);
  });
});
