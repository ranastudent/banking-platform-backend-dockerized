import { prisma } from "../config/prisma";
import { hashPassword } from "../auth/utils/password";
import { createWelcomeMultiCurrencyAccount } from "../auth/services/create-welcome-account.service";
import { prepareDeposit } from "../transaction/services/deposit.service";
import { prepareTransfer } from "../transaction/services/transfer.service";
import { DEMO_ACCOUNTS, demoPassword, isDemoMode } from "./demo.config";

// Sample values for the demo, not market prices or real money.
const RATES = [["USD", "120.00"], ["EUR", "130.00"], ["GBP", "150.00"], ["JPY", "0.80"]] as const;
const RESERVES = [
  ["BDT", "5000000", "500000"], ["USD", "50000", "5000"], ["EUR", "50000", "5000"],
  ["GBP", "40000", "4000"], ["JPY", "5000000", "500000"],
] as const;
const OPENING = [["BDT", "200000"], ["USD", "1000"]] as const;
const LOW_BDT = 50_000;

/**
 * Creates the demo accounts and sample activity, and repairs the demo accounts
 * (password, status, balance) each time it runs. It touches no other account,
 * and needs the currencies created by the bootstrap step.
 */
export const seedDemo = async (): Promise<void> => {
  if (!isDemoMode()) throw new Error("Refusing to create demo accounts: DEMO_MODE is not true");

  for (const [baseCurrency, rate] of RATES) {
    const pair = { baseCurrency, quoteCurrency: "BDT" };
    if (await prisma.exchangeRate.findFirst({ where: { ...pair, status: "ACTIVE" }, select: { id: true } })) continue;
    const latest = await prisma.exchangeRate.aggregate({ where: pair, _max: { version: true } });
    await prisma.exchangeRate.create({
      data: { ...pair, rate, buyRate: rate, sellRate: rate, source: "DEMO_SEED", status: "ACTIVE",
        version: (latest._max.version ?? 0) + 1, effectiveFrom: new Date() },
    });
  }
  for (const [currencyCode, available, minimum] of RESERVES) {
    // Only fills a reserve that nobody has used yet.
    await prisma.currencyReserve.updateMany({
      where: { currencyCode, availableReserve: 0, lockedReserve: 0, minimumReserve: 0 },
      data: { availableReserve: available, minimumReserve: minimum },
    });
  }

  const passwordHash = await hashPassword(demoPassword());
  const customers: Array<{ id: string; email: string; accountId: string; accountNumber: string }> = [];

  for (const demo of DEMO_ACCOUNTS) {
    const fields = {
      name: demo.name, passwordHash, role: demo.role, isSuperAdmin: "isSuperAdmin" in demo,
      status: "ACTIVE" as const, failedLoginAttempts: 0, lockedUntil: null,
    };
    const user = await prisma.user.upsert({
      where: { email: demo.email },
      update: fields,
      create: { ...fields, email: demo.email, emailVerifiedAt: new Date() },
      select: { id: true },
    });
    if (demo.role !== "CUSTOMER") continue;

    const account =
      (await prisma.account.findFirst({ where: { userId: user.id }, orderBy: { createdAt: "asc" }, select: { id: true, accountNumber: true } })) ??
      (await prisma.$transaction((tx) => createWelcomeMultiCurrencyAccount(tx, user.id)));
    await prisma.account.update({ where: { id: account.id }, data: { status: "ACTIVE" } });
    customers.push({ id: user.id, email: demo.email, accountId: account.id, accountNumber: account.accountNumber });

    const bdt = await prisma.accountBalance.findUnique({
      where: { accountId_currencyCode: { accountId: account.id, currencyCode: "BDT" } },
      select: { availableBalance: true },
    });
    const isNew = !(await prisma.transaction.findFirst({ where: { destinationAccountId: account.id }, select: { id: true } }));
    if (isNew || Number(bdt?.availableBalance ?? 0) < LOW_BDT) {
      for (const [currency, amount] of isNew ? OPENING : OPENING.slice(0, 1)) {
        const { ledgerEntry } = await prepareDeposit({ id: user.id, email: demo.email, role: "CUSTOMER", status: "ACTIVE" },
          account.id, { amount, currency });
        // The direct-credit path leaves its record as PENDING although the money is in.
        await prisma.transaction.update({ where: { id: ledgerEntry.transactionId }, data: { status: "COMPLETED" } });
      }
    }
  }

  await seedTransfers(customers);
};

/** A few transfers so the review, approval and monitoring pages are not empty. */
const seedTransfers = async (customers: Array<{ id: string; email: string; accountId: string; accountNumber: string }>) => {
  const [first, second, third] = customers;
  if (!first || !second || !third) return;
  if (await prisma.transaction.findFirst({ where: { sourceAccountId: first.accountId }, select: { id: true } })) return;

  const samples = [
    [first, second, "1500"], [second, third, "800"], [third, first, "2200"],
    [first, third, "500"], [second, first, "30000"], [third, second, "40000"],
  ] as const;
  for (const [from, to, amount] of samples) {
    try {
      await prepareTransfer({ id: from.id, email: from.email, role: "CUSTOMER", status: "ACTIVE" },
        { senderAccount: from.accountNumber, receiverAccount: to.accountNumber, amount, currency: "BDT" });
    } catch (error) {
      console.warn(`[demo] sample transfer of ${amount} BDT was not made:`, error instanceof Error ? error.message : error);
    }
  }
};
