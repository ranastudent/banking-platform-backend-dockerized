import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../../config/prisma";
import { getTransactionHistory } from "../../transaction/history/transaction-history.service";

const tag = randomUUID();
let userId = "";
let accountId = "";
const transactionIds: string[] = [];

beforeAll(async () => {
  await prisma.currency.upsert({ where: { code: "BDT" }, update: { isActive: true }, create: { code: "BDT", name: "Taka" } });
  const user = await prisma.user.create({ data: { name: "Phase4", email: `${tag}@phase4.test`, passwordHash: "x" } });
  userId = user.id;
  const account = await prisma.account.create({ data: { userId, accountNumber: `P4-${tag}`, accountType: "SAVINGS" } });
  accountId = account.id;
  await prisma.accountBalance.create({ data: { accountId, currencyCode: "BDT", availableBalance: 100 } });
});

afterAll(async () => {
  await prisma.ledgerEntry.deleteMany({ where: { transactionId: { in: transactionIds } } });
  await prisma.transaction.deleteMany({ where: { id: { in: transactionIds } } });
  await prisma.accountBalance.deleteMany({ where: { accountId } });
  await prisma.account.deleteMany({ where: { id: accountId } });
  await prisma.user.deleteMany({ where: { id: userId } });
});

describe("Phase 4", () => {
  it.each(["availableBalance", "lockedBalance"] as const)("the database refuses a negative %s", async (column) => {
    await expect(
      prisma.accountBalance.update({
        where: { accountId_currencyCode: { accountId, currencyCode: "BDT" } },
        data: { [column]: { decrement: 1000 } },
      }),
    ).rejects.toThrow(/non_negative|check constraint/i);
  });

  it("history includes direct transactions and ones linked only by a ledger entry, once each", async () => {
    const base = { type: "DEPOSIT", status: "COMPLETED", amount: 10, currencyCode: "BDT" } as const;
    const ledger = { accountId, currencyCode: "BDT", entryType: "CREDIT", amount: 10, balanceBefore: 0, balanceAfter: 10 } as const;
    const direct = await prisma.transaction.create({
      data: { ...base, reference: `P4-A-${tag}`, destinationAccountId: accountId, ledgerEntries: { create: ledger } },
    });
    const linkedOnly = await prisma.transaction.create({
      data: { ...base, reference: `P4-B-${tag}`, ledgerEntries: { create: ledger } },
    });
    transactionIds.push(direct.id, linkedOnly.id);

    for (const query of [{ page: 1, limit: 20 }, { page: 1, limit: 20, accountId }]) {
      const result = await getTransactionHistory({ id: userId, role: "CUSTOMER" }, query);
      expect(result.transactions.map((row) => row.id).sort()).toEqual([direct.id, linkedOnly.id].sort());
      expect(result.pagination).toMatchObject({ total: 2 });
    }
  });
});
