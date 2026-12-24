import type { Prisma } from "@prisma/client";

import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";

/** Rejects amounts finer than the currency's smallest unit (e.g. JPY 10.5). */
export const assertCurrencyPrecision = (
  amount: Prisma.Decimal,
  currency: { code: string; decimalPlaces: number },
): void => {
  if (amount.decimalPlaces() > currency.decimalPlaces) {
    throw new AppError(
      `${currency.code} supports at most ${currency.decimalPlaces} decimal places`,
      400,
      ErrorCode.VALIDATION_ERROR,
    );
  }
};
