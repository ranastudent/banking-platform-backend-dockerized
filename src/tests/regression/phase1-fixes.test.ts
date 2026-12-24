import { describe, expect, it } from "vitest";
import { randomUUID as id } from "node:crypto";
import { prisma } from "../../config/prisma";
import { decideRiskReview } from "../../risk/services/risk-review.service";
import { publishPendingOutboxEvents } from "../../jobs/outbox-publisher";
import { mapCustomerReasonDetails } from "../../monitoring/services/customer-reason-mapping.service";

describe("phase 1 regressions", () => {
  it("closes a held transfer when approval moves it to the daily-limit queue", async () => {
    await prisma.currency.upsert({ where: { code: "BDT" }, update: {}, create: { code: "BDT", name: "Taka", symbol: "৳" } });
    const user = (role: "CUSTOMER" | "ADMIN") => prisma.user.create({ data: { name: "r", email: `${id()}@x.test`, passwordHash: "x", role, status: "ACTIVE" } });
    const [a, b, admin] = [await user("CUSTOMER"), await user("CUSTOMER"), await user("ADMIN")];
    const account = (userId: string) => prisma.account.create({ data: { userId, accountNumber: id().slice(0, 18), accountType: "SAVINGS", status: "ACTIVE", balances: { create: { currencyCode: "BDT", availableBalance: 100000 } } } });
    const [s, d] = [await account(a.id), await account(b.id)];
    const held = await prisma.transaction.create({ data: { reference: `H-${id()}`, type: "INTERNAL_TRANSFER", status: "ON_HOLD", amount: 30000, currencyCode: "BDT", sourceAccountId: s.id, destinationAccountId: d.id, provider: "INTERNAL" } });
    const risk = await prisma.riskAnalysis.create({ data: { transactionId: held.id, riskScore: 40, riskLevel: "MEDIUM", decision: "HOLD", reviewStatus: "PENDING", reasons: [], engineVersion: "t" } });
    const approve = () => decideRiskReview(risk.id, { decision: "APPROVED" }, admin.id);

    const results = await Promise.allSettled([approve(), approve()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expect(approve()).rejects.toThrow();

    const balance = await prisma.accountBalance.findFirstOrThrow({ where: { accountId: s.id } });
    expect(balance.lockedBalance.toString()).toBe("30000");
    expect(balance.availableBalance.toString()).toBe("70000");
    expect((await prisma.transaction.findUniqueOrThrow({ where: { id: held.id } })).status).toBe("CANCELLED");
    expect((await prisma.riskAnalysis.findUniqueOrThrow({ where: { id: risk.id } })).reviewStatus).toBe("APPROVED");
  });

  it("publishes TRANSACTION types and removes malformed events from the queue", async () => {
    const event = (notificationType: string) => prisma.outboxEvent.create({ data: { eventType: "NOTIFICATION_REQUESTED", payload: { userId: id(), notificationType, title: "t", message: "m" }, createdAt: new Date(0) } });
    const events = [await event("TRANSACTION"), await event("TRANSACTION_SUCCESS"), await event("NOT_A_TYPE")];
    await publishPendingOutboxEvents();
    const statuses = await Promise.all(events.map(async (e) => (await prisma.outboxEvent.findUniqueOrThrow({ where: { id: e.id } })).status));
    expect(statuses).toEqual(["PUBLISHED", "PUBLISHED", "FAILED"]);
  });

  it("never exposes internal rule codes to customers", () => {
    for (const detail of mapCustomerReasonDetails([{ ruleId: "NEW_BENEFICIARY" }], "bn")) {
      expect(detail).not.toHaveProperty("code");
    }
  });
});
