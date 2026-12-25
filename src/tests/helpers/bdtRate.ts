import { prisma } from "../../config/prisma";

/** Limits are in BDT, so a foreign-currency withdrawal needs an active rate. */
export const createBdtRate = async (currencyCode: string, rate = 100) => {
  await prisma.currency.upsert({ where: { code: "BDT" }, update: { isActive: true }, create: { code: "BDT", name: "Taka" } });
  const latest = await prisma.exchangeRate.aggregate({ where: { baseCurrency: currencyCode, quoteCurrency: "BDT" }, _max: { version: true } });
  const row = await prisma.exchangeRate.create({
    data: {
      baseCurrency: currencyCode, quoteCurrency: "BDT", rate, status: "ACTIVE",
      version: (latest._max.version ?? 0) + 1, effectiveFrom: new Date(Date.now() - 1000),
    },
  });
  return async () => {
    await prisma.exchangeRate.deleteMany({ where: { id: row.id } });
  };
};
