import { randomInt } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { AuditContext } from "../../audit/audit.types";
import { writeAuditLog } from "../../audit/audit.service";

/** Currencies every new customer account can hold. All start at zero. */
export const WELCOME_CURRENCIES = ["BDT", "USD", "JPY", "EUR", "GBP"] as const;

const generateAccountNumber = (): string =>
  `${randomInt(10_000_000, 100_000_000)}${randomInt(100_000_000, 1_000_000_000)}`;

/**
 * Creates one savings account with empty balances. Money enters an account only
 * through a real, recorded source (deposit or transfer). Caller MUST run this in
 * the same DB transaction as creation of the newly verified customer.
 */
export const createWelcomeMultiCurrencyAccount = async (
  tx: Prisma.TransactionClient,
  userId: string,
  auditContext: AuditContext = {},
) => {
  const currencies = await tx.currency.findMany({
    where: {
      code: { in: [...WELCOME_CURRENCIES] },
      isActive: true,
    },
    select: { code: true },
  });

  const activeCodes = new Set(currencies.map(({ code }) => code));
  const missing = WELCOME_CURRENCIES.filter((code) => !activeCodes.has(code));

  if (missing.length > 0) {
    throw new Error(`Cannot create welcome account. Active currencies missing: ${missing.join(", ")}`);
  }

  let account;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      account = await tx.account.create({
        data: {
          userId,
          accountNumber: generateAccountNumber(),
          accountType: "SAVINGS",
          status: "ACTIVE",
          balances: {
            create: WELCOME_CURRENCIES.map((currencyCode) => ({
              currencyCode,
              availableBalance: new Prisma.Decimal(0),
              lockedBalance: new Prisma.Decimal(0),
            })),
          },
        },
        select: { id: true, accountNumber: true },
      });
      break;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002" || attempt === 4) {
        throw error;
      }
    }
  }

  if (!account) throw new Error("Unable to generate a unique welcome account number");

  await writeAuditLog({
    userId,
    action: "WELCOME_ACCOUNT_CREATED",
    resource: "ACCOUNT",
    resourceId: account.id,
    description: "Created one multi-currency account with zero balances.",
    ...auditContext,
    metadata: { accountNumber: account.accountNumber, currencies: [...WELCOME_CURRENCIES] },
  }, tx);

  return account;
};
