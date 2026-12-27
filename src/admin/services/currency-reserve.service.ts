import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { Prisma } from "@prisma/client";
import type { AdjustCurrencyReserveInput } from "../schemas/currency-reserve.schema";
import { assertMayDecide, canApprove, canReject, findParty, PARTY_SELECT } from "./approval-authority";

const SAFE_CURRENCY_RESERVE_SELECT = {
  id: true,
  currencyCode: true,
  availableReserve: true,
  lockedReserve: true,
  minimumReserve: true,
  createdAt: true,
  updatedAt: true,
  currency: {
    select: {
      code: true,
      name: true,
      symbol: true,
      decimalPlaces: true,
      isActive: true,
    },
  },
} as const;

export const getAdminCurrencyReserves = async (
  page: number,
  limit: number,
) => {
  const skip = (page - 1) * limit;

  const [reserves, total] = await prisma.$transaction([
    prisma.currencyReserve.findMany({
      skip,
      take: limit,
      orderBy: {
        currencyCode: "asc",
      },
      select: SAFE_CURRENCY_RESERVE_SELECT,
    }),

    prisma.currencyReserve.count(),
  ]);

  return {
    reserves,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const getAdminCurrencyReserveByCurrency = async (
  currencyCode: string,
) => {
  const reserve = await prisma.currencyReserve.findUnique({
    where: {
      currencyCode,
    },
    select: SAFE_CURRENCY_RESERVE_SELECT,
  });

  if (!reserve) {
    throw new AppError(
      "Currency reserve not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  return reserve;
};

const assertAdjustmentAllowed = (
  availableReserve: Prisma.Decimal,
  minimumReserve: Prisma.Decimal,
  amount: Prisma.Decimal,
  direction: "INCREASE" | "DECREASE",
): Prisma.Decimal => {
  if (direction === "INCREASE") return availableReserve.add(amount);

  const balanceAfter = availableReserve.sub(amount);
  if (balanceAfter.isNegative()) {
    throw new AppError("Reserve cannot become negative", 409, ErrorCode.CONFLICT);
  }
  if (balanceAfter.lessThan(minimumReserve)) {
    throw new AppError(
      "Reserve adjustment would violate the minimum reserve requirement",
      409,
      ErrorCode.CONFLICT,
    );
  }
  return balanceAfter;
};

const ADJUSTMENT_INCLUDE = {
  requestedBy: { select: { id: true, name: true, email: true } },
  reviewedBy: { select: { id: true, name: true, email: true } },
} as const;

/**
 * Step 1 (maker): records the wish to change a reserve. No money moves here.
 */
export const requestReserveAdjustment = async (
  currencyCode: string,
  input: AdjustCurrencyReserveInput,
  adminUserId: string,
  ipAddress?: string,
  userAgent?: string,
  idempotencyRecordId?: string,
) => {
  return prisma.$transaction(async (tx) => {
    const reserve = await tx.currencyReserve.findUnique({ where: { currencyCode } });
    if (!reserve) {
      throw new AppError("Currency reserve not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    const amount = new Prisma.Decimal(input.amount);
    // Fail early; the same rule is checked again when the request is approved.
    assertAdjustmentAllowed(reserve.availableReserve, reserve.minimumReserve, amount, input.direction);

    const created = await tx.reserveAdjustmentRequest.create({
      data: {
        currencyCode,
        amount,
        direction: input.direction,
        reason: input.reason,
        requestedById: adminUserId,
      },
      include: ADJUSTMENT_INCLUDE,
    });

    await tx.auditLog.create({
      data: {
        userId: adminUserId,
        action: "CURRENCY_RESERVE_ADJUSTMENT_REQUESTED",
        entityType: "CURRENCY_RESERVE",
        entityId: reserve.id,
        description: `Reserve ${input.direction} of ${input.amount} ${currencyCode} requested.`,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        metadata: {
          adjustmentRequestId: created.id,
          currencyCode,
          amount: input.amount,
          direction: input.direction,
          reason: input.reason,
        },
      },
    });

    const result = { adjustmentRequest: { ...created, amount: created.amount.toString() } };
    // Saved together with the request, so a retried submit replays this result
    // instead of creating a second request.
    if (idempotencyRecordId) {
      await tx.idempotencyRecord.update({
        where: { id: idempotencyRecordId },
        data: { responseStatus: 202, responseBody: JSON.parse(JSON.stringify(result)) },
      });
    }
    return result;
  });
};

export const listReserveAdjustments = async (
  viewerId: string,
  page: number,
  limit: number,
  status?: "PENDING" | "APPROVED" | "REJECTED",
) => {
  const where = status ? { status } : {};
  const [requests, total] = await prisma.$transaction([
    prisma.reserveAdjustmentRequest.findMany({
      where,
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: "desc" },
      include: { ...ADJUSTMENT_INCLUDE, requestedBy: { select: { ...ADJUSTMENT_INCLUDE.requestedBy.select, ...PARTY_SELECT } } },
    }),
    prisma.reserveAdjustmentRequest.count({ where }),
  ]);
  const viewer = await findParty(prisma, viewerId);
  return {
    requests: requests.map((request) => ({
      ...request,
      amount: request.amount.toString(),
      canApprove: request.status === "PENDING" && canApprove(viewer, request.requestedBy),
      canReject: request.status === "PENDING" && canReject(viewer, request.requestedBy),
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

/**
 * Step 2 (checker): a different admin approves (the reserve changes) or anyone
 * with admin rights rejects (the requester may use this to cancel).
 */
export const decideReserveAdjustment = async (
  requestId: string,
  adminUserId: string,
  decision: "APPROVED" | "REJECTED",
  comment: string | undefined,
  ipAddress?: string,
  userAgent?: string,
) => {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM reserve_adjustment_requests WHERE id = ${requestId}::uuid FOR UPDATE
    `;
    if (!locked[0]) {
      throw new AppError("Adjustment request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    const request = await tx.reserveAdjustmentRequest.findUniqueOrThrow({
      where: { id: requestId },
      include: { requestedBy: { select: { role: true, status: true } } },
    });
    if (request.status !== "PENDING") {
      throw new AppError("This adjustment request has already been decided", 409, ErrorCode.CONFLICT);
    }

    await assertMayDecide(tx, { reviewerId: adminUserId, requesterId: request.requestedById, decision });

    // The reserve row is locked so concurrent changes cannot use a stale balance.
    const reserves = await tx.$queryRaw<
      Array<{ id: string; available_reserve: Prisma.Decimal; minimum_reserve: Prisma.Decimal }>
    >`
      SELECT id, available_reserve, minimum_reserve
      FROM currency_reserves
      WHERE currency_code = ${request.currencyCode}
      FOR UPDATE
    `;
    const reserve = reserves[0];
    if (!reserve) {
      throw new AppError("Currency reserve not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }

    if (decision === "APPROVED") {
      if (request.requestedBy.role !== "ADMIN" || request.requestedBy.status !== "ACTIVE") {
        throw new AppError(
          "The requesting admin is no longer active; reject this request",
          409,
          ErrorCode.CONFLICT,
        );
      }

      const balanceBefore = reserve.available_reserve;
      const balanceAfter = assertAdjustmentAllowed(
        balanceBefore,
        reserve.minimum_reserve,
        request.amount,
        request.direction,
      );

      await tx.currencyReserve.update({
        where: { id: reserve.id },
        data: { availableReserve: balanceAfter },
      });
      await tx.reserveMovement.create({
        data: {
          reserveId: reserve.id,
          currencyCode: request.currencyCode,
          movementType: "ADMIN_ADJUSTMENT",
          amount: request.amount,
          balanceBefore,
          balanceAfter,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: adminUserId,
          action: "CURRENCY_RESERVE_ADJUSTED",
          entityType: "CURRENCY_RESERVE",
          entityId: reserve.id,
          description: `Currency reserve ${request.currencyCode} was ${request.direction === "INCREASE" ? "increased" : "decreased"} by ${request.amount.toString()}.`,
          ipAddress: ipAddress ?? null,
          userAgent: userAgent ?? null,
          metadata: {
            adjustmentRequestId: request.id,
            requestedById: request.requestedById,
            currencyCode: request.currencyCode,
            amount: request.amount.toString(),
            direction: request.direction,
            reason: request.reason,
            balanceBefore: balanceBefore.toString(),
            balanceAfter: balanceAfter.toString(),
            minimumReserve: reserve.minimum_reserve.toString(),
          },
        },
      });
    } else {
      await tx.auditLog.create({
        data: {
          userId: adminUserId,
          action: "CURRENCY_RESERVE_ADJUSTMENT_REJECTED",
          entityType: "CURRENCY_RESERVE",
          entityId: reserve.id,
          description: `Reserve adjustment request for ${request.currencyCode} was rejected.`,
          ipAddress: ipAddress ?? null,
          userAgent: userAgent ?? null,
          metadata: { adjustmentRequestId: request.id, comment: comment ?? null },
        },
      });
    }

    const decided = await tx.reserveAdjustmentRequest.update({
      where: { id: request.id },
      data: {
        status: decision,
        reviewedById: adminUserId,
        reviewComment: comment ?? null,
        reviewedAt: new Date(),
      },
      include: ADJUSTMENT_INCLUDE,
    });
    const updatedReserve = await tx.currencyReserve.findUniqueOrThrow({
      where: { id: reserve.id },
      select: SAFE_CURRENCY_RESERVE_SELECT,
    });
    return {
      adjustmentRequest: { ...decided, amount: decided.amount.toString() },
      reserve: updatedReserve,
    };
  });
};
