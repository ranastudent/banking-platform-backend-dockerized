import { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { assertCurrencyPrecision } from "../../utils/currencyPrecision";
import type { CreateFxRequestInput, FxQuoteInput, RespondFxRequestInput } from "../schemas/fx-application.schema";
import { effectiveFxStatus } from "./fx-approval.rules";
import { assertCustomerFxLimits, toBdt } from "./transaction-limits.service";

const MAX_OPEN_REQUESTS = 5;

const currentRateWhere = (now: Date) => ({
  status: "ACTIVE" as const,
  effectiveFrom: { lte: now },
  OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
});

const findRate = async (client: Prisma.TransactionClient, sourceCurrency: string, targetCurrency: string) => {
  const rate = await client.exchangeRate.findFirst({
    where: { baseCurrency: sourceCurrency, quoteCurrency: targetCurrency, ...currentRateWhere(new Date()) },
    orderBy: { version: "desc" },
  });
  if (!rate) throw new AppError("No active exchange rate exists for this currency pair", 409, ErrorCode.CONFLICT);
  return rate;
};

const findCurrencies = async (client: Prisma.TransactionClient, sourceCode: string, targetCode: string) => {
  if (sourceCode === targetCode) {
    throw new AppError("Source and target currencies must be different", 400, ErrorCode.VALIDATION_ERROR);
  }
  const [source, target] = await Promise.all([
    client.currency.findUnique({ where: { code: sourceCode } }),
    client.currency.findUnique({ where: { code: targetCode } }),
  ]);
  if (!source?.isActive || !target?.isActive) {
    throw new AppError("One or both currencies are unavailable", 400, ErrorCode.VALIDATION_ERROR);
  }
  return { source, target };
};

const view = <T extends { status: string; expiresAt: Date | null }>(request: T) => ({
  ...request,
  status: effectiveFxStatus(request),
});

export const listCurrencyPairs = async () => {
  const rates = await prisma.exchangeRate.findMany({
    where: {
      ...currentRateWhere(new Date()),
      baseCurrencyRef: { isActive: true },
      quoteCurrencyRef: { isActive: true },
    },
    distinct: ["baseCurrency", "quoteCurrency"],
    orderBy: [{ baseCurrency: "asc" }, { quoteCurrency: "asc" }, { version: "desc" }],
    select: { baseCurrency: true, quoteCurrency: true, rate: true, buyRate: true },
  });
  return {
    pairs: rates.map((r) => ({
      sourceCurrency: r.baseCurrency,
      targetCurrency: r.quoteCurrency,
      rate: (r.buyRate ?? r.rate).toString(),
    })),
  };
};

/** What the customer would get, and whether this amount needs an approval first. */
export const quoteExchange = async (userId: string, input: FxQuoteInput) =>
  prisma.$transaction(async (tx) => {
    const { source, target } = await findCurrencies(tx, input.sourceCurrency, input.targetCurrency);
    const rate = await findRate(tx, source.code, target.code);
    const sourceAmount = new Prisma.Decimal(input.sourceAmount);
    assertCurrencyPrecision(sourceAmount, source);
    const appliedRate = rate.buyRate ?? rate.rate;
    let approvalReason: string | null = null;
    try {
      await assertCustomerFxLimits(tx, { userId, currencyCode: source.code, amount: sourceAmount });
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== ErrorCode.TRANSACTION_LIMIT_EXCEEDED) throw error;
      approvalReason = error.message;
    }
    return {
      rate: appliedRate.toString(),
      targetAmount: sourceAmount.mul(appliedRate).toDecimalPlaces(target.decimalPlaces, Prisma.Decimal.ROUND_DOWN).toString(),
      needsApproval: approvalReason !== null,
      approvalReason,
    };
  });

export const createFxRequest = async (
  userId: string,
  input: CreateFxRequestInput,
  ipAddress?: string,
  userAgent?: string,
  idempotencyRecordId?: string,
) =>
  prisma.$transaction(async (tx) => {
    // Serialises this customer's submissions, so the open-request cap holds.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    const account = await tx.account.findFirst({ where: { id: input.accountId, userId, status: "ACTIVE" } });
    if (!account) throw new AppError("Active account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);

    const { source, target } = await findCurrencies(tx, input.sourceCurrency, input.requestedCurrency);
    await findRate(tx, source.code, target.code);
    const requestedAmount = new Prisma.Decimal(input.requestedAmount);
    assertCurrencyPrecision(requestedAmount, target);

    const open = await tx.foreignCurrencyRequest.count({
      where: { userId, status: { in: ["PENDING", "NEEDS_MORE_INFORMATION"] } },
    });
    if (open >= MAX_OPEN_REQUESTS) {
      throw new AppError(`You already have ${MAX_OPEN_REQUESTS} open FX requests`, 409, ErrorCode.CONFLICT);
    }

    const created = await tx.foreignCurrencyRequest.create({
      data: {
        userId,
        accountId: account.id,
        sourceCurrency: source.code,
        requestedCurrency: target.code,
        requestedAmount,
        bdtEquivalent: (await toBdt(tx, target.code, requestedAmount)).toDecimalPlaces(8),
        purposeCategory: input.purposeCategory,
        purposeDescription: input.purposeDescription,
        supportingReference: input.supportingReference || null,
      },
    });
    await tx.auditLog.create({
      data: {
        userId,
        action: "FX_REQUEST_SUBMITTED",
        entityType: "FOREIGN_CURRENCY_REQUEST",
        entityId: created.id,
        description: `FX request for ${requestedAmount.toString()} ${target.code} submitted.`,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
      },
    });

    const result = JSON.parse(JSON.stringify({ fxRequest: created }));
    if (idempotencyRecordId) {
      await tx.idempotencyRecord.update({
        where: { id: idempotencyRecordId },
        data: { responseStatus: 201, responseBody: result },
      });
    }
    return result;
  });

export const listOwnFxRequests = async (userId: string) => {
  const requests = await prisma.foreignCurrencyRequest.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: { account: { select: { accountNumber: true } } },
  });
  return { requests: requests.map(view) };
};

/** Moves the customer's own request on, only from the statuses that allow it. */
const changeOwnRequest = async (
  requestId: string,
  userId: string,
  from: Array<"PENDING" | "NEEDS_MORE_INFORMATION" | "APPROVED">,
  data: Prisma.ForeignCurrencyRequestUpdateManyMutationInput,
  action: string,
) =>
  prisma.$transaction(async (tx) => {
    const changed = await tx.foreignCurrencyRequest.updateMany({
      where: { id: requestId, userId, status: { in: from } },
      data,
    });
    if (changed.count !== 1) {
      const exists = await tx.foreignCurrencyRequest.count({ where: { id: requestId, userId } });
      throw exists
        ? new AppError("This FX request can no longer be changed this way", 409, ErrorCode.CONFLICT)
        : new AppError("FX request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    await tx.auditLog.create({
      data: { userId, action, entityType: "FOREIGN_CURRENCY_REQUEST", entityId: requestId, description: action },
    });
    return { fxRequest: view(await tx.foreignCurrencyRequest.findUniqueOrThrow({ where: { id: requestId } })) };
  });

export const respondToFxRequest = (requestId: string, userId: string, input: RespondFxRequestInput) =>
  changeOwnRequest(
    requestId,
    userId,
    ["NEEDS_MORE_INFORMATION"],
    {
      status: "PENDING",
      customerResponse: input.response,
      ...(input.supportingReference ? { supportingReference: input.supportingReference } : {}),
    },
    "FX_REQUEST_INFORMATION_PROVIDED",
  );

export const cancelFxRequest = (requestId: string, userId: string) =>
  changeOwnRequest(requestId, userId, ["PENDING", "NEEDS_MORE_INFORMATION", "APPROVED"], { status: "CANCELLED" }, "FX_REQUEST_CANCELLED");

export const fxApprovalPolicy = () => ({
  maxWithoutApprovalBdt: env.fx.maxAmountBdt,
  dailyWithoutApprovalBdt: env.fx.dailyLimitBdt,
  approvalValidHours: env.fx.approvalValidHours,
});
