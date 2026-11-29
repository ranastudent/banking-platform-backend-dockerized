import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { AuthUser } from "../../types/auth";
import { getCustomerOwnedBeneficiary } from "../policies/beneficiary.policy";
import type {
  CreateBeneficiaryInput,
  ListBeneficiariesQuery,
  UpdateBeneficiaryInput,
} from "../schemas/beneficiary.schema";

const SAFE_BENEFICIARY_SELECT = {
  id: true,
  userId: true,
  accountId: true,
  beneficiaryType: true,
  displayName: true,
  accountReference: true,
  provider: true,
  currencyCode: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

const assertActiveCurrency = async (currencyCode: string): Promise<void> => {
  const currency = await prisma.currency.findFirst({
    where: { code: currencyCode, isActive: true },
    select: { code: true },
  });
  if (!currency) {
    throw new AppError("Currency not found or inactive", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
};

const isUniqueConstraintError = (error: unknown): boolean =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";

export const createBeneficiary = async (
  user: AuthUser,
  input: CreateBeneficiaryInput,
  auditContext: AuditContext = {},
) => {
  await assertActiveCurrency(input.currencyCode);

  let resolvedAccount: { id: string; accountNumber: string; status: string } | null = null;
  if (input.beneficiaryType === "INTERNAL") {
    resolvedAccount = await prisma.account.findUnique({
      where: { accountNumber: input.accountReference },
      select: { id: true, accountNumber: true, status: true },
    });
    if (!resolvedAccount) {
      throw new AppError("Internal beneficiary account was not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    if (resolvedAccount.status !== "ACTIVE") {
      throw new AppError("Beneficiary account is not active", 409, ErrorCode.CONFLICT);
    }

    const balance = await prisma.accountBalance.findUnique({
      where: {
        accountId_currencyCode: {
          accountId: resolvedAccount.id,
          currencyCode: input.currencyCode,
        },
      },
      select: { id: true },
    });
    if (!balance) {
      throw new AppError("Beneficiary account does not support the selected currency", 409, ErrorCode.CONFLICT);
    }
  }

  try {
    return await prisma.$transaction(async (tx) => {
      if (resolvedAccount) {
        const existing = await tx.beneficiary.findFirst({
          where: {
            userId: user.id,
            accountId: resolvedAccount.id,
            beneficiaryType: "INTERNAL",
          },
          select: { id: true, status: true },
        });
        if (existing) {
          if (existing.status === "BLOCKED") {
            throw new AppError("This beneficiary is blocked and cannot be reactivated", 409, ErrorCode.CONFLICT);
          }
          if (existing.status === "INACTIVE") {
            const reactivated = await tx.beneficiary.update({
              where: { id: existing.id },
              data: {
                displayName: input.displayName,
                accountReference: resolvedAccount.accountNumber,
                provider: "INTERNAL",
                currencyCode: input.currencyCode,
                status: "ACTIVE",
              },
              select: SAFE_BENEFICIARY_SELECT,
            });
            await writeAuditLog({
              userId: user.id,
              action: "BENEFICIARY_REACTIVATED",
              resource: "BENEFICIARY",
              resourceId: reactivated.id,
              description: "Previously removed beneficiary reactivated after account validation.",
              ...auditContext,
              metadata: { accountId: reactivated.accountId, currencyCode: reactivated.currencyCode },
            }, tx);
            return reactivated;
          }
          throw new AppError("This account is already saved as a beneficiary", 409, ErrorCode.CONFLICT);
        }
      }

      const beneficiary = await tx.beneficiary.create({
        data: {
          userId: user.id,
          accountId: resolvedAccount?.id ?? null,
          beneficiaryType: input.beneficiaryType,
          displayName: input.displayName,
          accountReference: resolvedAccount?.accountNumber ?? input.accountReference,
          provider: input.beneficiaryType === "INTERNAL" ? "INTERNAL" : input.provider ?? null,
          currencyCode: input.currencyCode,
        },
        select: SAFE_BENEFICIARY_SELECT,
      });

      await writeAuditLog({
        userId: user.id,
        action: "BENEFICIARY_ADDED",
        resource: "BENEFICIARY",
        resourceId: beneficiary.id,
        description: "Beneficiary added after validation.",
        ...auditContext,
        metadata: {
          beneficiaryType: beneficiary.beneficiaryType,
          currencyCode: beneficiary.currencyCode,
          provider: beneficiary.provider,
          accountId: beneficiary.accountId,
        },
      }, tx);

      return beneficiary;
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (isUniqueConstraintError(error)) {
      throw new AppError("This account is already saved as a beneficiary", 409, ErrorCode.CONFLICT);
    }
    throw error;
  }
};

export const listBeneficiaries = async (
  userId: string,
  query: ListBeneficiariesQuery,
) => {
  const where = { userId, ...(query.status ? { status: query.status } : {}) };
  const skip = (query.page - 1) * query.limit;
  const [beneficiaries, total] = await prisma.$transaction([
    prisma.beneficiary.findMany({
      where,
      select: SAFE_BENEFICIARY_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip,
      take: query.limit,
    }),
    prisma.beneficiary.count({ where }),
  ]);

  return {
    beneficiaries,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    },
  };
};

export const updateBeneficiary = async (
  userId: string,
  beneficiaryId: string,
  input: UpdateBeneficiaryInput,
  auditContext: AuditContext = {},
) => prisma.$transaction(async (tx) => {
  const existing = await tx.beneficiary.findFirst({
    where: { id: beneficiaryId, userId },
    select: { id: true, status: true },
  });
  if (!existing) {
    throw new AppError("Beneficiary not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }

  const beneficiary = await tx.beneficiary.update({
    where: { id: beneficiaryId },
    data: { displayName: input.displayName },
    select: SAFE_BENEFICIARY_SELECT,
  });

  await writeAuditLog({
    userId,
    action: "BENEFICIARY_UPDATED",
    resource: "BENEFICIARY",
    resourceId: beneficiary.id,
    description: "Beneficiary nickname updated.",
    ...auditContext,
    metadata: { changedFields: ["displayName"] },
  }, tx);

  return beneficiary;
});

export const deleteBeneficiary = async (
  userId: string,
  beneficiaryId: string,
  auditContext: AuditContext = {},
): Promise<void> => {
  await prisma.$transaction(async (tx) => {
    const beneficiary = await tx.beneficiary.findFirst({
      where: { id: beneficiaryId, userId },
      select: { id: true, status: true },
    });
    if (!beneficiary) {
      throw new AppError("Beneficiary not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    if (beneficiary.status === "INACTIVE") return;

    await tx.beneficiary.update({
      where: { id: beneficiaryId },
      data: { status: "INACTIVE" },
    });

    await writeAuditLog({
      userId,
      action: "BENEFICIARY_REMOVED",
      resource: "BENEFICIARY",
      resourceId: beneficiaryId,
      description: "Beneficiary was deactivated; historical records were retained.",
      ...auditContext,
    }, tx);
  });
};

/**
 * CUSTOMER access is ownership-scoped. ADMIN/AUDITOR retain privileged read.
 */
export const authorizeBeneficiaryView = async (
  beneficiaryId: string,
  userId: string,
  userRole: string,
) => {
  if (userRole === "CUSTOMER") {
    return getCustomerOwnedBeneficiary(beneficiaryId, userId);
  }
  if (userRole === "ADMIN" || userRole === "AUDITOR") {
    const beneficiary = await prisma.beneficiary.findUnique({
      where: { id: beneficiaryId },
      select: SAFE_BENEFICIARY_SELECT,
    });
    if (!beneficiary) {
      throw new AppError("Beneficiary not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    }
    return beneficiary;
  }
  throw new AppError("You do not have permission to view this beneficiary", 403, ErrorCode.FORBIDDEN);
};
