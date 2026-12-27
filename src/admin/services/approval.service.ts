import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { effectiveFxStatus, needsSuperAdmin } from "../../transaction/services/fx-approval.rules";
import { toBdt } from "../../transaction/services/transaction-limits.service";
import type { ApprovalDecisionInput } from "../schemas/approval.schema";

const SAFE_FX_APPROVAL_REQUEST_SELECT = {
  id: true,
  userId: true,
  accountId: true,
  requestedCurrency: true,
  requestedAmount: true,
  purposeCategory: true,
  purposeDescription: true,
  supportingReference: true,
  status: true,
  reviewedBy: true,
  reviewedAt: true,
  reviewNotes: true,
  expiresAt: true,
  sourceCurrency: true,
  bdtEquivalent: true,
  customerResponse: true,
  usedAt: true,
  createdAt: true,
  updatedAt: true,

  user: {
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      status: true,
    },
  },

  account: {
    select: {
      id: true,
      accountNumber: true,
      accountType: true,
      status: true,
    },
  },

  requestedCurrencyRef: {
    select: {
      code: true,
      name: true,
      symbol: true,
      decimalPlaces: true,
      isActive: true,
    },
  },

  approvalRecords: {
    orderBy: {
      createdAt: "desc",
    },
    select: {
      id: true,
      reviewerId: true,
      decision: true,
      comment: true,
      createdAt: true,
      reviewer: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
        },
      },
    },
  },
} as const;

export const FX_REQUEST_FILTERS = [
  "PENDING", "NEEDS_MORE_INFORMATION", "APPROVED", "REJECTED", "USED", "EXPIRED", "CANCELLED", "ALL",
] as const;
export type FxRequestFilter = (typeof FX_REQUEST_FILTERS)[number];

const filterWhere = (filter: FxRequestFilter, now: Date): Prisma.ForeignCurrencyRequestWhereInput => {
  if (filter === "ALL") return {};
  const current = { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] };
  if (filter === "PENDING" || filter === "APPROVED") return { status: filter, ...current };
  if (filter === "EXPIRED") {
    return { OR: [{ status: "EXPIRED" }, { status: { in: ["PENDING", "APPROVED"] }, expiresAt: { lte: now } }] };
  }
  return { status: filter };
};

export const getAdminApprovalRequests = async (
  page: number,
  limit: number,
  status: FxRequestFilter = "PENDING",
  viewerId?: string,
) => {
  const skip = (page - 1) * limit;
  const where = filterWhere(status, new Date());

  const [requests, total] = await prisma.$transaction([
    prisma.foreignCurrencyRequest.findMany({
      where,
      skip,
      take: limit,
      // The queue is worked oldest first; history reads newest first.
      orderBy: { createdAt: status === "PENDING" ? "asc" : "desc" },
      select: SAFE_FX_APPROVAL_REQUEST_SELECT,
    }),
    prisma.foreignCurrencyRequest.count({ where }),
  ]);
  const viewer = viewerId
    ? await prisma.user.findUnique({ where: { id: viewerId }, select: { id: true, role: true, isSuperAdmin: true } })
    : null;

  return {
    requests: requests.map((request) => {
      const requiresSuperAdmin = needsSuperAdmin(request.bdtEquivalent);
      const effective = effectiveFxStatus(request);
      return {
        ...request,
        status: effective,
        requiresSuperAdmin,
        canDecide: effective === "PENDING" && viewer?.role === "ADMIN" && viewer.id !== request.userId,
        canApprove:
          effective === "PENDING" && viewer?.role === "ADMIN" && viewer.id !== request.userId &&
          (!requiresSuperAdmin || viewer.isSuperAdmin),
      };
    }),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const getAdminApprovalRequestById = async (
  requestId: string,
) => {
  const request = await prisma.foreignCurrencyRequest.findUnique({
    where: {
      id: requestId,
    },
    select: SAFE_FX_APPROVAL_REQUEST_SELECT,
  });

  if (!request) {
    throw new AppError(
      "Foreign currency request not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  return request;
};

export const decideAdminApprovalRequest = async (
  requestId: string,
  input: ApprovalDecisionInput,
  adminUserId: string,
  ipAddress?: string,
  userAgent?: string,
) => {
  const outcome = await prisma.$transaction(async (tx) => {
    const requests = await tx.$queryRaw<
      Array<{
        id: string;
        user_id: string;
        account_id: string;
        requested_currency: string;
        requested_amount: Prisma.Decimal;
        status:
          | "PENDING"
          | "APPROVED"
          | "REJECTED"
          | "NEEDS_MORE_INFORMATION"
          | "EXPIRED"
          | "CANCELLED"
          | "USED";
        source_currency: string | null;
        bdt_equivalent: Prisma.Decimal | null;
        expires_at: Date | null;
      }>
    >`
      SELECT
        id,
        user_id,
        account_id,
        requested_currency,
        requested_amount,
        status,
        source_currency,
        bdt_equivalent,
        expires_at
      FROM foreign_currency_requests
      WHERE id = ${requestId}::uuid
      FOR UPDATE
    `;

    const requestData = requests[0];

    if (!requestData) {
      throw new AppError(
        "Foreign currency request not found",
        404,
        ErrorCode.RESOURCE_NOT_FOUND,
      );
    }

    if (requestData.status !== "PENDING") {
      throw new AppError(
        `Cannot make an approval decision for a request with status ${requestData.status}`,
        409,
        ErrorCode.CONFLICT,
      );
    }

    if (effectiveFxStatus({ status: requestData.status, expiresAt: requestData.expires_at }) === "EXPIRED") {
      await tx.foreignCurrencyRequest.update({ where: { id: requestId }, data: { status: "EXPIRED" } });
      return { expired: true as const };
    }

    if (requestData.user_id === adminUserId) {
      throw new AppError("You cannot decide your own FX request", 403, ErrorCode.FORBIDDEN);
    }

    if (input.decision === "APPROVED") {
      // The customer's situation may have changed since the request was made.
      const [customer, account, currencies] = await Promise.all([
        tx.user.findUnique({ where: { id: requestData.user_id }, select: { status: true } }),
        tx.account.findUnique({ where: { id: requestData.account_id }, select: { status: true } }),
        tx.currency.findMany({
          where: { code: { in: [requestData.requested_currency, requestData.source_currency ?? requestData.requested_currency] } },
          select: { isActive: true },
        }),
      ]);
      if (customer?.status !== "ACTIVE") throw new AppError("The customer is not active", 409, ErrorCode.CONFLICT);
      if (account?.status !== "ACTIVE") throw new AppError("The account is not active", 409, ErrorCode.CONFLICT);
      if (currencies.some((currency) => !currency.isActive)) {
        throw new AppError("A currency in this request is no longer active", 409, ErrorCode.CONFLICT);
      }

      // Judged on the higher of the value when requested and the value today.
      let value = requestData.bdt_equivalent;
      try {
        const today = await toBdt(tx, requestData.requested_currency, requestData.requested_amount);
        if (!value || today.gt(value)) value = today;
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
      }
      if (needsSuperAdmin(value)) {
        const reviewer = await tx.user.findUnique({ where: { id: adminUserId }, select: { isSuperAdmin: true } });
        if (!reviewer?.isSuperAdmin) {
          throw new AppError("Only a super admin can approve an amount this large", 403, ErrorCode.FORBIDDEN);
        }
      }
    }

    const nextStatus =
      input.decision === "APPROVED"
        ? "APPROVED"
        : input.decision === "REJECTED"
          ? "REJECTED"
          : "NEEDS_MORE_INFORMATION";

    const updatedRequest =
      await tx.foreignCurrencyRequest.update({
        where: {
          id: requestId,
        },
        data: {
          status: nextStatus,
          reviewedBy: adminUserId,
          reviewedAt: new Date(),
          reviewNotes: input.comment,
          ...(input.decision === "APPROVED"
            ? { expiresAt: new Date(Date.now() + env.fx.approvalValidHours * 3_600_000) }
            : {}),
        },
        select: {
          id: true,
          userId: true,
          accountId: true,
          requestedCurrency: true,
          requestedAmount: true,
          purposeCategory: true,
          purposeDescription: true,
          supportingReference: true,
          status: true,
          reviewedBy: true,
          reviewedAt: true,
          reviewNotes: true,
          expiresAt: true,
          createdAt: true,
          updatedAt: true,
        },
      });

    await tx.approvalRecord.create({
      data: {
        requestId,
        reviewerId: adminUserId,
        decision: input.decision,
        comment: input.comment,
      },
    });

    await tx.auditLog.create({
      data: {
        userId: adminUserId,
        action: "FX_REQUEST_APPROVAL_DECISION",
        entityType: "FOREIGN_CURRENCY_REQUEST",
        entityId: requestId,
        description: `Foreign currency request ${requestId} received decision ${input.decision}.`,
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
        metadata: {
          decision: input.decision,
          requestStatusBefore: requestData.status,
          requestStatusAfter: nextStatus,
          requestedCurrency: requestData.requested_currency,
          requestedAmount:
            requestData.requested_amount.toString(),
          comment: input.comment,
        },
      },
    });

    await tx.outboxEvent.create({
      data: {
        eventType: "NOTIFICATION_REQUESTED",
        payload: {
          userId: requestData.user_id,
          notificationType: "FX_APPROVAL",
          title:
            input.decision === "APPROVED" ? "FX request approved"
              : input.decision === "REJECTED" ? "FX request rejected"
                : "More information needed for your FX request",
          message:
            `Your request for ${requestData.requested_amount.toString()} ${requestData.requested_currency}: ${input.comment}` +
            (input.decision === "APPROVED" ? ` Use it within ${env.fx.approvalValidHours} hours.` : ""),
          metadata: { fxRequestId: requestId },
        },
      },
    });

    return updatedRequest;
  });

  if ("expired" in outcome) {
    throw new AppError("This FX request has expired", 409, ErrorCode.CONFLICT);
  }
  return outcome;
};