import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import { hashPassword } from "../../auth/utils/password";

/** Customer registration opens a balance in each of these, so they must exist. */
const CURRENCIES = [
  { code: "BDT", name: "Bangladeshi Taka", symbol: "৳", decimalPlaces: 2 },
  { code: "USD", name: "United States Dollar", symbol: "$", decimalPlaces: 2 },
  { code: "EUR", name: "Euro", symbol: "€", decimalPlaces: 2 },
  { code: "GBP", name: "British Pound", symbol: "£", decimalPlaces: 2 },
  { code: "JPY", name: "Japanese Yen", symbol: "¥", decimalPlaces: 0 },
] as const;

/**
 * Prepares an empty database for first use: the currencies and one super admin.
 * Safe to run again. It never changes an existing account, password, currency
 * or reserve, and it adds no sample rates or money.
 */
export const bootstrapSystem = async (input: { email: string; password: string }) => {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("DEFAULT_ADMIN_EMAIL is not a valid email address");
  if (input.password.length < 12) throw new Error("DEFAULT_ADMIN_PASSWORD must contain at least 12 characters");
  // Hash outside the transaction: bcrypt is slow on purpose.
  const passwordHash = await hashPassword(input.password);

  return prisma.$transaction(async (tx) => {
    // Two copies started together must not both create a super admin.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('bootstrap-system', 0))`;

    for (const currency of CURRENCIES) {
      await tx.currency.upsert({ where: { code: currency.code }, update: {}, create: { ...currency, isActive: true } });
      await tx.currencyReserve.upsert({
        where: { currencyCode: currency.code },
        update: {},
        create: { currencyCode: currency.code, availableReserve: "0", lockedReserve: "0", minimumReserve: "0" },
      });
    }

    if (await tx.user.findFirst({ where: { role: "ADMIN", isSuperAdmin: true }, select: { id: true } })) {
      return { created: false as const };
    }
    // Never promote an account somebody else may already control.
    if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
      throw new Error(`${email} already belongs to another account. Use a different DEFAULT_ADMIN_EMAIL`);
    }
    const admin = await tx.user.create({
      data: {
        name: "System Administrator", email, passwordHash, role: "ADMIN", isSuperAdmin: true,
        status: "ACTIVE", emailVerifiedAt: new Date(),
      },
      select: { id: true },
    });
    await writeAuditLog({
      userId: admin.id, action: "SUPER_ADMIN_BOOTSTRAPPED", resource: "USER", resourceId: admin.id,
      description: `First super admin created for ${email}.`,
    }, tx);
    return { created: true as const };
  }, { maxWait: 10_000, timeout: 30_000 });
};
