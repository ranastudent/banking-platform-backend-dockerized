import "../setup";
import { findUnusedCurrencyCode } from "../helpers/unused-currency";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";

import app from "../../app";
import { prisma } from "../../config/prisma";
import { env } from "../../config/env";

const createdUserIds: string[] = [];
const createdCurrencyCodes: string[] = [];
const createdExchangeRateIds: string[] = [];

const createTestUser = async (
  role: "CUSTOMER" | "ADMIN" | "SUPPORT" | "AUDITOR" | "RISK_ANALYST",
) => {
  const user = await prisma.user.create({
    data: {
      name: `Exchange Rate Create Test ${Date.now()}-${Math.random()}`,
      email: `exchange-rate-create-${Date.now()}-${Math.random()}@example.com`,
      phone: `017${Math.floor(10000000 + Math.random() * 89999999)}`,
      passwordHash: "test-password-hash",
      role,
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
    },
  });

  createdUserIds.push(user.id);

  return user;
};

const createTestCurrency = async (
  prefix: "BASE" | "QUOTE" = "BASE",
) => {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

  let currencyCode = "";

  do {
    currencyCode = Array.from({ length: 3 }, () =>
      letters[Math.floor(Math.random() * letters.length)],
    ).join("");

    const existing = await prisma.currency.findUnique({
      where: {
        code: currencyCode,
      },
    });

    if (!existing) {
      break;
    }
  } while (true);

  const currency = await prisma.currency.create({
    data: {
      code: currencyCode,
      name: `${prefix} Test Currency ${currencyCode}`,
      symbol: "T",
      decimalPlaces: 2,
      isActive: true,
    },
  });

  createdCurrencyCodes.push(currency.code);

  return currency;
};

const createCurrencyPair = async () => {
  const baseCurrency = await createTestCurrency("BASE");
  const quoteCurrency = await createTestCurrency("QUOTE");

  return {
    baseCurrency,
    quoteCurrency,
  };
};

const createAccessToken = (user: {
  id: string;
  email: string;
  role: string;
  status: string;
}) => {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      tokenType: "access",
    },
    env.jwtAccessSecret,
    {
      expiresIn: "15m",
    },
  );
};

const createRefreshToken = (user: { id: string }) => {
  return jwt.sign(
    {
      sub: user.id,
      tokenType: "refresh",
      jti: `exchange-rate-create-jti-${Date.now()}-${Math.random()}`,
    },
    env.jwtRefreshSecret,
    {
      expiresIn: "7d",
    },
  );
};

const validPayload = (
  baseCurrency: string,
  quoteCurrency: string,
  overrides: Record<string, unknown> = {},
) => {
  return {
    baseCurrency,
    quoteCurrency,
    rate: 117.5,
    buyRate: 117,
    sellRate: 118,
    spread: 1,
    source: "TEST",
    effectiveFrom: new Date(
      Date.now() + 60 * 60 * 1000,
    ).toISOString(),
    effectiveTo: null,
    status: "ACTIVE",
    ...overrides,
  };
};

/** An ordinary admin's request can only be approved by a super admin. */
const createSuperAdmin = async () => {
  const user = await createTestUser("ADMIN");
  return prisma.user.update({ where: { id: user.id }, data: { isSuperAdmin: true } });
};

/** The maker submits; nothing is live yet. */
const submit = (token: string, payload: object, key: string = randomUUID()) =>
  request(app)
    .post("/api/v1/admin/exchange-rates")
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", key)
    .send(payload);

const decide = (token: string, changeId: string, decision = "APPROVED") =>
  request(app)
    .post(`/api/v1/admin/exchange-rates/changes/${changeId}/decision`)
    .set("Authorization", `Bearer ${token}`)
    .send({ decision });

/** Submit as one admin and approve as a second one. */
const submitAndApprove = async (token: string, payload: object) => {
  const submitted = await submit(token, payload);
  expect(submitted.status).toBe(202);
  const checker = createAccessToken(await createSuperAdmin());
  const approved = await decide(checker, submitted.body.data.changeRequest.id);
  expect(approved.status).toBe(200);
  createdExchangeRateIds.push(approved.body.data.exchangeRate.id);
  return approved;
};

afterEach(async () => {
  if (createdExchangeRateIds.length > 0) {
    await prisma.exchangeRate.deleteMany({
      where: {
        id: {
          in: createdExchangeRateIds,
        },
      },
    });

    createdExchangeRateIds.length = 0;
  }

  if (createdCurrencyCodes.length > 0) {
    await prisma.currency.deleteMany({
      where: {
        code: {
          in: createdCurrencyCodes,
        },
      },
    });

    createdCurrencyCodes.length = 0;
  }

  if (createdUserIds.length > 0) {
    await prisma.user.deleteMany({
      where: {
        id: {
          in: createdUserIds,
        },
      },
    });

    createdUserIds.length = 0;
  }
});

describe("ADMIN Exchange Rate Create Authorization", () => {
  it("should make an ADMIN's rate live only after a second admin approves", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } = await createCurrencyPair();
    const pair = { baseCurrency: baseCurrency.code, quoteCurrency: quoteCurrency.code };
    const token = createAccessToken(admin);
    const key = randomUUID();
    const payload = validPayload(baseCurrency.code, quoteCurrency.code);

    const submitted = await submit(token, payload, key);
    expect(submitted.status).toBe(202);
    const changeId = submitted.body.data.changeRequest.id;
    expect(submitted.body.data.changeRequest.status).toBe("PENDING");
    expect(await prisma.exchangeRate.count({ where: pair })).toBe(0);

    // A retry of the same submit replays; a new submit for the pair is refused.
    const replay = await submit(token, payload, key);
    expect(replay.body.data.changeRequest.id).toBe(changeId);
    expect((await submit(token, payload)).status).toBe(409);
    expect(await prisma.exchangeRateChangeRequest.count({ where: pair })).toBe(1);

    expect((await decide(token, changeId)).status).toBe(403);
    const checker = createAccessToken(await createSuperAdmin());
    const approved = await decide(checker, changeId);
    expect(approved.status).toBe(200);
    expect(approved.body.data.exchangeRate.version).toBe(1);
    expect(approved.body.data.exchangeRate.status).toBe("ACTIVE");
    createdExchangeRateIds.push(approved.body.data.exchangeRate.id);

    expect((await decide(checker, changeId)).status).toBe(409);
    expect((await decide(checker, changeId, "REJECTED")).status).toBe(409);
    expect(await prisma.exchangeRate.count({ where: pair })).toBe(1);
  });

  it("should let the requester cancel, leaving rates untouched", async () => {
    const token = createAccessToken(await createTestUser("ADMIN"));
    const { baseCurrency, quoteCurrency } = await createCurrencyPair();
    const pair = { baseCurrency: baseCurrency.code, quoteCurrency: quoteCurrency.code };
    const submitted = await submit(token, validPayload(baseCurrency.code, quoteCurrency.code));

    expect((await decide(token, submitted.body.data.changeRequest.id, "REJECTED")).status).toBe(200);
    expect(await prisma.exchangeRate.count({ where: pair })).toBe(0);
    expect((await submit(token, validPayload(baseCurrency.code, quoteCurrency.code))).status).toBe(202);
  });

  it("should approve only once when two admins approve at the same moment", async () => {
    const token = createAccessToken(await createTestUser("ADMIN"));
    const { baseCurrency, quoteCurrency } = await createCurrencyPair();
    const submitted = await submit(token, validPayload(baseCurrency.code, quoteCurrency.code));
    const changeId = submitted.body.data.changeRequest.id;
    const checkers = [await createSuperAdmin(), await createSuperAdmin()];

    const results = await Promise.all(checkers.map((user) => decide(createAccessToken(user), changeId)));
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    createdExchangeRateIds.push(results.find((result) => result.status === 200)!.body.data.exchangeRate.id);
    expect(await prisma.exchangeRate.count({ where: { baseCurrency: baseCurrency.code, quoteCurrency: quoteCurrency.code } })).toBe(1);
  });

  it("should reject CUSTOMER from creating an exchange rate", async () => {
    const customer = await createTestUser("CUSTOMER");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(customer);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(validPayload(baseCurrency.code, quoteCurrency.code));

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("FORBIDDEN");
  });

  it("should reject SUPPORT from creating an exchange rate", async () => {
    const support = await createTestUser("SUPPORT");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(support);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(validPayload(baseCurrency.code, quoteCurrency.code));

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("FORBIDDEN");
  });

  it("should reject AUDITOR from creating an exchange rate", async () => {
    const auditor = await createTestUser("AUDITOR");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(auditor);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(validPayload(baseCurrency.code, quoteCurrency.code));

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("FORBIDDEN");
  });

  it("should reject unauthenticated exchange-rate creation", async () => {
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .send(validPayload(baseCurrency.code, quoteCurrency.code));

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject a refresh token for exchange-rate creation", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const refreshToken = createRefreshToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${refreshToken}`)
      .send(validPayload(baseCurrency.code, quoteCurrency.code));

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("UNAUTHORIZED");
  });

  it("should reject a missing base currency", async () => {
    const admin = await createTestUser("ADMIN");
    const quoteCurrency = await createTestCurrency("QUOTE");

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send({
        quoteCurrency: quoteCurrency.code,
        rate: 117.5,
        version: 1,
        effectiveFrom: new Date().toISOString(),
      });

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject an invalid currency code format", async () => {
    const admin = await createTestUser("ADMIN");

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload("USDT", "BDT"),
      );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject when base and quote currencies are the same", async () => {
    const admin = await createTestUser("ADMIN");
    const currency = await createTestCurrency();

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(currency.code, currency.code),
      );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should return 404 when the base currency does not exist", async () => {
    const admin = await createTestUser("ADMIN");
    const quoteCurrency = await createTestCurrency("QUOTE");

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(await findUnusedCurrencyCode(), quoteCurrency.code),
      );

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("should return 404 when the quote currency does not exist", async () => {
    const admin = await createTestUser("ADMIN");
    const baseCurrency = await createTestCurrency("BASE");

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(baseCurrency.code, await findUnusedCurrencyCode()),
      );

    expect(response.status).toBe(404);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("should reject an inactive base currency", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    await prisma.currency.update({
      where: {
        code: baseCurrency.code,
      },
      data: {
        isActive: false,
      },
    });

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
        ),
      );

    expect(response.status).toBe(409);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("CONFLICT");
  });

  it("should reject an inactive quote currency", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    await prisma.currency.update({
      where: {
        code: quoteCurrency.code,
      },
      data: {
        isActive: false,
      },
    });

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
        ),
      );

    expect(response.status).toBe(409);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("CONFLICT");
  });

  it("should reject a non-positive rate", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
          {
            rate: 0,
          },
        ),
      );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should assign the version itself and ignore one sent by the client", async () => {
    const token = createAccessToken(await createTestUser("ADMIN"));
    const { baseCurrency, quoteCurrency } = await createCurrencyPair();
    const payload = validPayload(baseCurrency.code, quoteCurrency.code, { version: 99 });

    expect((await submitAndApprove(token, payload)).body.data.exchangeRate.version).toBe(1);
    expect((await submitAndApprove(token, payload)).body.data.exchangeRate.version).toBe(2);
  });

  it("should reject an invalid effective date range", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const effectiveFrom = new Date(
      Date.now() + 2 * 60 * 60 * 1000,
    );

    const effectiveTo = new Date(
      Date.now() + 60 * 60 * 1000,
    );

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
          {
            effectiveFrom: effectiveFrom.toISOString(),
            effectiveTo: effectiveTo.toISOString(),
          },
        ),
      );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject buyRate greater than the main rate", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
          {
            rate: 117,
            buyRate: 118,
          },
        ),
      );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should reject sellRate lower than the main rate", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
          {
            rate: 117,
            sellRate: 116,
          },
        ),
      );

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("should end the previous version when the new version starts", async () => {
    const token = createAccessToken(await createTestUser("ADMIN"));
    const { baseCurrency, quoteCurrency } = await createCurrencyPair();

    const first = await submitAndApprove(token, validPayload(baseCurrency.code, quoteCurrency.code));
    const second = await submitAndApprove(token, validPayload(baseCurrency.code, quoteCurrency.code, {
      rate: 118.5, buyRate: 118, sellRate: 119,
      effectiveFrom: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    }));

    const previousRate = await prisma.exchangeRate.findUnique({ where: { id: first.body.data.exchangeRate.id } });
    const newRate = await prisma.exchangeRate.findUnique({ where: { id: second.body.data.exchangeRate.id } });
    // The new rate starts later, so the previous one stays active until then.
    expect(previousRate?.status).toBe("ACTIVE");
    expect(previousRate?.effectiveTo).toEqual(newRate?.effectiveFrom);
    expect(newRate?.status).toBe("ACTIVE");
    expect(newRate?.version).toBe(2);
  });

  it("should record both admins in the audit log", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } = await createCurrencyPair();
    const approved = await submitAndApprove(createAccessToken(admin), validPayload(baseCurrency.code, quoteCurrency.code));

    const auditLog = await prisma.auditLog.findFirst({
      where: { action: "EXCHANGE_RATE_CREATED", entityType: "EXCHANGE_RATE", entityId: approved.body.data.exchangeRate.id },
    });
    expect(auditLog?.userId).toBe(approved.body.data.changeRequest.reviewedById);
    expect(auditLog?.userId).not.toBe(admin.id);
    expect(auditLog?.metadata).toEqual({
      baseCurrency: baseCurrency.code,
      quoteCurrency: quoteCurrency.code,
      version: 1,
      rate: 117.5,
      status: "ACTIVE",
      requestedById: admin.id,
      changeRequestId: approved.body.data.changeRequest.id,
    });
  });

  it("should include requestId after successful exchange-rate creation", async () => {
    const admin = await createTestUser("ADMIN");
    const { baseCurrency, quoteCurrency } =
      await createCurrencyPair();

    const token = createAccessToken(admin);

    const response = await request(app)
      .post("/api/v1/admin/exchange-rates")
      .set("Idempotency-Key", randomUUID())
      .set("Authorization", `Bearer ${token}`)
      .send(
        validPayload(
          baseCurrency.code,
          quoteCurrency.code,
        ),
      );

    expect(response.status).toBe(202);

    expect(response.body.requestId).toBeDefined();
    expect(typeof response.body.requestId).toBe("string");
    expect(response.body.requestId.length).toBeGreaterThan(0);

  });
});
