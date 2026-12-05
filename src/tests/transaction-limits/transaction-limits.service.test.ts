import "../setup";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

import { env } from "../../config/env";
import { ErrorCode } from "../../errors/errorCodes";
import {
  assertDailyTransferLimit,
  assertDailyWithdrawalLimit,
} from "../../transaction/services/transaction-limits.service";

const groupBy = vi.fn();
const aggregate = vi.fn();
const accountFindUnique = vi.fn();
const accountFindMany = vi.fn();
const exchangeRateFindFirst = vi.fn();
const queryRaw = vi.fn();
const tx = {
  transaction: { groupBy, aggregate },
  account: { findUnique: accountFindUnique, findMany: accountFindMany },
  exchangeRate: { findFirst: exchangeRateFindFirst },
  $queryRaw: queryRaw,
} as unknown as Prisma.TransactionClient;

describe("Phase 27 daily transaction limits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    accountFindUnique.mockResolvedValue({ userId: "customer-1" });
    accountFindMany.mockResolvedValue([{ id: "account-1" }, { id: "account-2" }]);
    queryRaw.mockResolvedValue([{ id: "customer-1" }]);
    groupBy.mockResolvedValue([]);
    aggregate.mockResolvedValue({ _sum: { amount: new Prisma.Decimal(0) } });
    exchangeRateFindFirst.mockResolvedValue(null);
  });

  it("allows a customer transfer within the default daily BDT limit", async () => {
    groupBy.mockResolvedValueOnce([
      { currencyCode: "BDT", _sum: { amount: new Prisma.Decimal("20000") } },
    ]);

    await expect(
      assertDailyTransferLimit(tx, {
        accountId: "account-1",
        currencyCode: "BDT",
        amount: new Prisma.Decimal("5000"),
        now: new Date("2026-10-24T10:00:00.000Z"),
      }),
    ).resolves.toBe(false);
  });


  it("excludes the held transaction itself when checking daily usage during risk approval", async () => {
    await assertDailyTransferLimit(tx, {
      accountId: "account-1",
      currencyCode: "BDT",
      amount: new Prisma.Decimal("5000"),
      excludeTransactionId: "held-transfer-1",
      onExceeded: "REQUIRE_APPROVAL",
      now: new Date("2026-10-24T10:00:00.000Z"),
    });

    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: { not: "held-transfer-1" },
      }),
    }));
  });

  it("rejects a transfer that exceeds the customer-level daily limit", async () => {
    groupBy.mockResolvedValueOnce([
      { currencyCode: "BDT", _sum: { amount: new Prisma.Decimal("24000") } },
    ]);

    await expect(
      assertDailyTransferLimit(tx, {
        accountId: "account-1",
        currencyCode: "BDT",
        amount: new Prisma.Decimal("1000.01"),
        now: new Date("2026-10-24T10:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
      statusCode: 409,
    });
  });

  it("locks the customer and aggregates transfer usage across all owned accounts", async () => {
    await assertDailyTransferLimit(tx, {
      accountId: "account-1",
      currencyCode: "BDT",
      amount: new Prisma.Decimal("100"),
      now: new Date("2026-10-24T10:00:00.000Z"),
    });

    expect(queryRaw).toHaveBeenCalledOnce();
    expect(accountFindMany).toHaveBeenCalledWith({
      where: { userId: "customer-1" },
      select: { id: true },
    });
    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({
      by: ["currencyCode"],
      where: expect.objectContaining({
        sourceAccountId: { in: ["account-1", "account-2"] },
        type: { in: ["INTERNAL_TRANSFER", "EXTERNAL_TRANSFER"] },
        status: { in: ["PENDING", "ON_HOLD", "PROCESSING", "COMPLETED"] },
        createdAt: {
          gte: new Date("2026-10-23T18:00:00.000Z"),
          lt: new Date("2026-10-24T18:00:00.000Z"),
        },
      }),
    }));
  });

  it("converts foreign-currency daily usage and requested amount to BDT", async () => {
    groupBy.mockResolvedValueOnce([
      { currencyCode: "USD", _sum: { amount: new Prisma.Decimal("100") } },
    ]);
    exchangeRateFindFirst.mockResolvedValue({ rate: new Prisma.Decimal("120") });

    // USD usage is 12,000 BDT and the requested 120 USD is 14,400 BDT.
    await expect(
      assertDailyTransferLimit(tx, {
        accountId: "account-1",
        currencyCode: "USD",
        amount: new Prisma.Decimal("120"),
        now: new Date("2026-10-24T10:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
      statusCode: 409,
    });
  });

  it("rejects foreign-currency transfer limit checks without an active FX rate", async () => {
    await expect(
      assertDailyTransferLimit(tx, {
        accountId: "account-1",
        currencyCode: "USD",
        amount: new Prisma.Decimal("1"),
        now: new Date("2026-10-24T10:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.CONFLICT,
      statusCode: 409,
    });
  });

  it("rejects a withdrawal that exceeds the configured daily limit", async () => {
    aggregate.mockResolvedValueOnce({
      _sum: {
        amount: new Prisma.Decimal(env.transactionLimits.dailyWithdrawalLimit).minus("1"),
      },
    });

    await expect(
      assertDailyWithdrawalLimit(tx, {
        accountId: "account-1",
        currencyCode: "BDT",
        amount: new Prisma.Decimal("2"),
        now: new Date("2026-10-24T10:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.TRANSACTION_LIMIT_EXCEEDED,
      statusCode: 409,
    });
  });
});
