/**
 * Seed a deterministic, test-only exchange rate used by daily-transfer-limit
 * conversion. Production conversion remains fail-closed when no active rate
 * exists; test currencies must provide their own explicit fixture.
 */
import { prisma } from "../../config/prisma";

export const seedTestBdtExchangeRate = async (baseCurrency: string) => {
  if (baseCurrency.toUpperCase() === "BDT") return null;

  return prisma.exchangeRate.create({
    data: {
      baseCurrency: baseCurrency.toUpperCase(),
      quoteCurrency: "BDT",
      rate: 1,
      buyRate: 1,
      sellRate: 1,
      spread: 0,
      source: "TEST",
      version: 1,
      effectiveFrom: new Date(Date.now() - 60_000),
      effectiveTo: null,
      status: "ACTIVE",
    },
  });
};
