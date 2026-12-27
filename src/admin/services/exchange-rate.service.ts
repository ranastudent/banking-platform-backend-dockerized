import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { CreateExchangeRateInput } from "../schemas/exchange-rate.schema";
import { assertMayDecide, canApprove, canReject, findParty, PARTY_SELECT } from "./approval-authority";

const conflict = (message: string) => new AppError(message, 409, ErrorCode.CONFLICT);

/** One change at a time per currency pair, until the transaction ends. */
const lockPair = (tx: Prisma.TransactionClient, base: string, quote: string) =>
  tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtext(${`exchange-rate:${base}:${quote}`}))`;

const assertUsableCurrencies = async (tx: Prisma.TransactionClient, base: string, quote: string) => {
  for (const [code, label] of [[base, "Base"], [quote, "Quote"]] as const) {
    const currency = await tx.currency.findUnique({ where: { code }, select: { isActive: true } });
    if (!currency) throw new AppError(`${label} currency not found`, 404, ErrorCode.RESOURCE_NOT_FOUND);
    if (!currency.isActive) throw conflict(`${label} currency is inactive`);
  }
};

type NewRate = Omit<CreateExchangeRateInput, "effectiveFrom"> & { effectiveFrom: Date };

/** Writes the next version of a pair and retires the rates it replaces. */
const applyExchangeRate = async (
  tx: Prisma.TransactionClient,
  input: NewRate,
  actorId: string,
  context: { ipAddress?: string | undefined; userAgent?: string | undefined; extra?: Record<string, string> },
) => {
  await lockPair(tx, input.baseCurrency, input.quoteCurrency);
  await assertUsableCurrencies(tx, input.baseCurrency, input.quoteCurrency);

  const latest = await tx.exchangeRate.aggregate({
    where: { baseCurrency: input.baseCurrency, quoteCurrency: input.quoteCurrency },
    _max: { version: true },
  });
  const version = (latest._max.version ?? 0) + 1;

  if (input.status === "ACTIVE") {
    const pair = {
      baseCurrency: input.baseCurrency,
      quoteCurrency: input.quoteCurrency,
      status: "ACTIVE" as const,
    };
    const startsLater = input.effectiveFrom > new Date();

    // A future rate must not switch the current one off early: the current
    // rate only gets an end time. Rate lookups already check that window.
    await tx.exchangeRate.updateMany({
      where: {
        ...pair,
        effectiveFrom: { lt: input.effectiveFrom },
        OR: [{ effectiveTo: null }, { effectiveTo: { gt: input.effectiveFrom } }],
      },
      data: { effectiveTo: input.effectiveFrom },
    });
    // Retire rates that are replaced now, already over, or scheduled to start
    // at/after the new one.
    await tx.exchangeRate.updateMany({
      where: {
        ...pair,
        OR: [
          { effectiveTo: { lte: new Date() } },
          { effectiveFrom: { gte: input.effectiveFrom } },
          ...(startsLater ? [] : [{ effectiveFrom: { lt: input.effectiveFrom } }]),
        ],
      },
      data: { status: "INACTIVE" },
    });
  }

  const exchangeRate = await tx.exchangeRate.create({
    data: {
      baseCurrency: input.baseCurrency,
      quoteCurrency: input.quoteCurrency,
      rate: input.rate,
      ...(input.buyRate !== undefined ? { buyRate: input.buyRate } : {}),
      ...(input.sellRate !== undefined ? { sellRate: input.sellRate } : {}),
      ...(input.spread !== undefined ? { spread: input.spread } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      version,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo ?? null,
      status: input.status,
    },
    select: SAFE_EXCHANGE_RATE_SELECT,
  });

  await tx.auditLog.create({
    data: {
      userId: actorId,
      action: "EXCHANGE_RATE_CREATED",
      entityType: "EXCHANGE_RATE",
      entityId: exchangeRate.id,
      description: `Exchange rate ${input.baseCurrency}/${input.quoteCurrency} version ${version} was created with status ${input.status}.`,
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
      metadata: {
        baseCurrency: input.baseCurrency,
        quoteCurrency: input.quoteCurrency,
        version,
        rate: input.rate,
        status: input.status,
        ...context.extra,
      },
    },
  });

  return exchangeRate;
};

/**
 * Writes a rate without the approval step. Not reachable over HTTP: it exists
 * for scripts and tests that need a rate in place.
 */
export const createExchangeRateDirectly = async (
  input: Omit<CreateExchangeRateInput, "effectiveFrom"> & { effectiveFrom?: Date },
  actorId: string,
) =>
  prisma.$transaction((tx) =>
    applyExchangeRate(tx, { ...input, effectiveFrom: input.effectiveFrom ?? new Date() }, actorId, {}),
  );

const CHANGE_INCLUDE = {
  requestedBy: { select: { id: true, name: true, email: true } },
  reviewedBy: { select: { id: true, name: true, email: true } },
} as const;

const toChangeView = <T extends { rate: Prisma.Decimal; buyRate: Prisma.Decimal | null; sellRate: Prisma.Decimal | null; spread: Prisma.Decimal | null }>(change: T) => ({
  ...change,
  rate: change.rate.toString(),
  buyRate: change.buyRate?.toString() ?? null,
  sellRate: change.sellRate?.toString() ?? null,
  spread: change.spread?.toString() ?? null,
});

/** Step 1 (maker): records the proposed rate. No rate changes here. */
export const requestExchangeRateChange = async (
  input: CreateExchangeRateInput,
  adminUserId: string,
  ipAddress?: string,
  userAgent?: string,
  idempotencyRecordId?: string,
) => {
  return prisma.$transaction(async (tx) => {
    const { baseCurrency, quoteCurrency } = input;
    await lockPair(tx, baseCurrency, quoteCurrency);
    await assertUsableCurrencies(tx, baseCurrency, quoteCurrency);

    const waiting = await tx.exchangeRateChangeRequest.findFirst({
      where: { baseCurrency, quoteCurrency, status: "PENDING" },
      select: { id: true },
    });
    if (waiting) {
      throw conflict(`A ${baseCurrency}/${quoteCurrency} rate change is already waiting for approval`);
    }

    const created = await tx.exchangeRateChangeRequest.create({
      data: {
        baseCurrency,
        quoteCurrency,
        rate: input.rate,
        buyRate: input.buyRate ?? null,
        sellRate: input.sellRate ?? null,
        spread: input.spread ?? null,
        source: input.source ?? null,
        effectiveFrom: input.effectiveFrom ?? null,
        effectiveTo: input.effectiveTo ?? null,
        rateStatus: input.status,
        requestedById: adminUserId,
      },
      include: CHANGE_INCLUDE,
    });

    await tx.auditLog.create({
      data: {
        userId: adminUserId,
        action: "EXCHANGE_RATE_CHANGE_REQUESTED",
        entityType: "EXCHANGE_RATE_CHANGE",
        entityId: created.id,
        description: `Exchange rate ${baseCurrency}/${quoteCurrency} = ${input.rate} requested.`,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        metadata: { baseCurrency, quoteCurrency, rate: input.rate },
      },
    });

    const result = { changeRequest: toChangeView(created) };
    // Saved with the request, so a retried submit replays instead of repeating.
    if (idempotencyRecordId) {
      await tx.idempotencyRecord.update({
        where: { id: idempotencyRecordId },
        data: { responseStatus: 202, responseBody: JSON.parse(JSON.stringify(result)) },
      });
    }
    return result;
  });
};

export const listExchangeRateChanges = async (
  viewerId: string,
  page: number,
  limit: number,
  status?: "PENDING" | "APPROVED" | "REJECTED",
) => {
  const where = status ? { status } : {};
  const [requests, total] = await prisma.$transaction([
    prisma.exchangeRateChangeRequest.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: "desc" },
      include: { ...CHANGE_INCLUDE, requestedBy: { select: { ...CHANGE_INCLUDE.requestedBy.select, ...PARTY_SELECT } } },
    }),
    prisma.exchangeRateChangeRequest.count({ where }),
  ]);
  const viewer = await findParty(prisma, viewerId);
  return {
    requests: requests.map((request) => ({
      ...toChangeView(request),
      canApprove: request.status === "PENDING" && canApprove(viewer, request.requestedBy),
      canReject: request.status === "PENDING" && canReject(viewer, request.requestedBy),
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

/**
 * Step 2 (checker): a different admin approves (the rate takes effect), or any
 * admin rejects (the requester may use this to cancel).
 */
export const decideExchangeRateChange = async (
  changeId: string,
  adminUserId: string,
  decision: "APPROVED" | "REJECTED",
  comment: string | undefined,
  ipAddress?: string,
  userAgent?: string,
) => {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM exchange_rate_change_requests WHERE id = ${changeId}::uuid FOR UPDATE
    `;
    if (!locked[0]) throw new AppError("Rate change request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    const change = await tx.exchangeRateChangeRequest.findUniqueOrThrow({
      where: { id: changeId },
      include: { requestedBy: { select: { role: true, status: true } } },
    });
    if (change.status !== "PENDING") throw conflict("This rate change has already been decided");
    await assertMayDecide(tx, { reviewerId: adminUserId, requesterId: change.requestedById, decision });

    let exchangeRate = null;
    if (decision === "APPROVED") {
      if (change.requestedBy.role !== "ADMIN" || change.requestedBy.status !== "ACTIVE") {
        throw conflict("The requesting admin is no longer active; reject this request");
      }
      // A rate never starts before it was approved.
      const now = new Date();
      const effectiveFrom = change.effectiveFrom && change.effectiveFrom > now ? change.effectiveFrom : now;
      if (change.effectiveTo && change.effectiveTo <= effectiveFrom) {
        throw conflict("This rate has already expired; reject it and submit a new one");
      }
      exchangeRate = await applyExchangeRate(
        tx,
        {
          baseCurrency: change.baseCurrency,
          quoteCurrency: change.quoteCurrency,
          rate: change.rate.toNumber(),
          ...(change.buyRate ? { buyRate: change.buyRate.toNumber() } : {}),
          ...(change.sellRate ? { sellRate: change.sellRate.toNumber() } : {}),
          ...(change.spread ? { spread: change.spread.toNumber() } : {}),
          ...(change.source ? { source: change.source } : {}),
          effectiveFrom,
          effectiveTo: change.effectiveTo,
          status: change.rateStatus,
        },
        adminUserId,
        { ipAddress, userAgent, extra: { changeRequestId: change.id, requestedById: change.requestedById } },
      );
    } else {
      await tx.auditLog.create({
        data: {
          userId: adminUserId,
          action: "EXCHANGE_RATE_CHANGE_REJECTED",
          entityType: "EXCHANGE_RATE_CHANGE",
          entityId: change.id,
          description: `Exchange rate ${change.baseCurrency}/${change.quoteCurrency} change was rejected.`,
          ipAddress: ipAddress ?? null,
          userAgent: userAgent ?? null,
          metadata: { comment: comment ?? null },
        },
      });
    }

    const decided = await tx.exchangeRateChangeRequest.update({
      where: { id: change.id },
      data: {
        status: decision,
        reviewedById: adminUserId,
        reviewComment: comment ?? null,
        reviewedAt: new Date(),
        exchangeRateId: exchangeRate?.id ?? null,
      },
      include: CHANGE_INCLUDE,
    });
    return { changeRequest: toChangeView(decided), exchangeRate };
  });
};

const SAFE_EXCHANGE_RATE_SELECT = {
  id: true,
  baseCurrency: true,
  quoteCurrency: true,
  rate: true,
  buyRate: true,
  sellRate: true,
  spread: true,
  source: true,
  version: true,
  effectiveFrom: true,
  effectiveTo: true,
  status: true,
  createdAt: true,
  baseCurrencyRef: {
    select: {
      code: true,
      name: true,
      symbol: true,
      decimalPlaces: true,
    },
  },
  quoteCurrencyRef: {
    select: {
      code: true,
      name: true,
      symbol: true,
      decimalPlaces: true,
    },
  },
} as const;

export const getAdminExchangeRates = async (
  page: number,
  limit: number,
) => {
  const skip = (page - 1) * limit;

  const [exchangeRates, total] = await prisma.$transaction([
    prisma.exchangeRate.findMany({
      skip,
      take: limit,
      orderBy: [
        {
          createdAt: "desc",
        },
        {
          version: "desc",
        },
      ],
      select: SAFE_EXCHANGE_RATE_SELECT,
    }),

    prisma.exchangeRate.count(),
  ]);

  return {
    exchangeRates,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const getAdminExchangeRateById = async (
  exchangeRateId: string,
) => {
  const exchangeRate = await prisma.exchangeRate.findUnique({
    where: {
      id: exchangeRateId,
    },
    select: SAFE_EXCHANGE_RATE_SELECT,
  });

  if (!exchangeRate) {
    throw new AppError(
      "Exchange rate not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  return exchangeRate;
};

