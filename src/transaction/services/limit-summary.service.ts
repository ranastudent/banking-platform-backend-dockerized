import { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { fromBdt } from "./transaction-limits.service";

/** Resolve the ?currency= value of a limits request. Defaults to BDT. */
export const findLimitCurrency = async (value: unknown) => {
  const code = typeof value === "string" && value.trim() ? value.trim().toUpperCase() : "BDT";
  if (code === "BDT") return { code, decimalPlaces: 2 };
  const currency = /^[A-Z]{3}$/.test(code)
    ? await prisma.currency.findUnique({ where: { code }, select: { code: true, decimalPlaces: true, isActive: true } })
    : null;
  if (!currency?.isActive) throw new AppError("Currency is unavailable", 400, ErrorCode.BAD_REQUEST);
  return { code: currency.code, decimalPlaces: currency.decimalPlaces };
};

export const getTransferLimitSummary = async (value: unknown) => {
  const { code, decimalPlaces } = await findLimitCurrency(value);
  const limits = env.transactionLimits;
  const convert = async (bdt: string, rounding: "up" | "down" = "down") =>
    (await fromBdt(prisma, code, new Prisma.Decimal(bdt), decimalPlaces, rounding)).toString();
  return {
    currency: code,
    minimum: await convert(limits.transferMinAmount, "up"),
    maximum: await convert(limits.transferMaxAmount),
    daily: await convert(limits.dailyTransferLimit),
    baseCurrency: "BDT",
    maximumBdt: limits.transferMaxAmount,
    dailyBdt: limits.dailyTransferLimit,
  };
};
