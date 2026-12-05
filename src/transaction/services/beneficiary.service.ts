import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { AuthUser } from "../../types/auth";
import { getExternalTransferProviderAdapter } from "../providers/external-transfer.registry";
import { normalizeExternalBeneficiaryReference } from "./beneficiary-provider.validation";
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
  verificationStatus: true,
  verifiedAt: true,
  verificationReference: true,
  verificationAttempts: true,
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
  let normalizedReference = input.accountReference;
  if (input.beneficiaryType === "EXTERNAL") {
    normalizedReference = normalizeExternalBeneficiaryReference(
      input.provider!,
      input.accountReference,
      input.currencyCode,
    );
  }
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
      const externalIdentityWhere = {
        userId: user.id,
        beneficiaryType: "EXTERNAL" as const,
        provider: input.provider!,
        currencyCode: input.currencyCode,
        accountReference: { equals: normalizedReference, mode: "insensitive" as const },
      };
      const existing = resolvedAccount
        ? await tx.beneficiary.findFirst({
            where: { userId: user.id, accountId: resolvedAccount.id, beneficiaryType: "INTERNAL" },
            select: { id: true, status: true },
          })
        : (await tx.beneficiary.findFirst({
            where: { ...externalIdentityWhere, status: { in: ["ACTIVE", "BLOCKED"] } },
            select: { id: true, status: true },
          })) ?? await tx.beneficiary.findFirst({
            where: { ...externalIdentityWhere, status: "INACTIVE" },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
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
              accountReference: resolvedAccount?.accountNumber ?? normalizedReference,
              provider: input.beneficiaryType === "INTERNAL" ? "INTERNAL" : input.provider!,
              currencyCode: input.currencyCode,
              status: "ACTIVE",
              verificationStatus: resolvedAccount ? "VERIFIED" : "UNVERIFIED",
              verifiedAt: resolvedAccount ? new Date() : null,
              verificationReference: null,
              verificationMetadata: Prisma.DbNull,
              verificationAttempts: 0,
            },
            select: SAFE_BENEFICIARY_SELECT,
          });
          await writeAuditLog({
            userId: user.id,
            action: "BENEFICIARY_REACTIVATED",
            resource: "BENEFICIARY",
            resourceId: reactivated.id,
            description: resolvedAccount
              ? "Previously removed internal beneficiary reactivated after account validation."
              : "Previously removed external beneficiary reactivated and requires recipient re-verification.",
            ...auditContext,
            metadata: {
              beneficiaryType: reactivated.beneficiaryType,
              provider: reactivated.provider,
              currencyCode: reactivated.currencyCode,
              verificationStatus: reactivated.verificationStatus,
            },
          }, tx);
          return reactivated;
        }
        throw new AppError("This beneficiary is already saved", 409, ErrorCode.CONFLICT);
      }

      const beneficiary = await tx.beneficiary.create({
        data: {
          userId: user.id,
          accountId: resolvedAccount?.id ?? null,
          beneficiaryType: input.beneficiaryType,
          displayName: input.displayName,
          accountReference: resolvedAccount?.accountNumber ?? normalizedReference,
          provider: input.beneficiaryType === "INTERNAL" ? "INTERNAL" : input.provider ?? null,
          currencyCode: input.currencyCode,
          verificationStatus: resolvedAccount ? "VERIFIED" : "UNVERIFIED",
          verifiedAt: resolvedAccount ? new Date() : null,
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



export const verifyExternalBeneficiary = async (
  userId: string,
  beneficiaryId: string,
  auditContext: AuditContext = {},
) => {
  const beneficiary = await prisma.beneficiary.findFirst({
    where: { id: beneficiaryId, userId, beneficiaryType: "EXTERNAL", status: "ACTIVE" },
    select: {
      id: true, userId: true, provider: true, accountReference: true,
      currencyCode: true, verificationAttempts: true, verificationStatus: true,
    },
  });
  if (!beneficiary) {
    throw new AppError("Active external beneficiary not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  if (!beneficiary.provider || beneficiary.provider === "INTERNAL") {
    throw new AppError("External provider is not configured for this beneficiary", 400, ErrorCode.BAD_REQUEST);
  }

  const adapter = getExternalTransferProviderAdapter(beneficiary.provider);
  const normalizedReference = normalizeExternalBeneficiaryReference(
    beneficiary.provider,
    beneficiary.accountReference,
    beneficiary.currencyCode,
  );
  const attemptRows = await prisma.$queryRaw<Array<{ verification_attempts: number }>>`
    UPDATE beneficiaries
    SET verification_status = 'PENDING',
        verification_attempts = verification_attempts + 1,
        updated_at = NOW()
    WHERE id = ${beneficiary.id}::uuid
      AND user_id = ${userId}::uuid
      AND status = 'ACTIVE'
      AND verification_attempts < 5
    RETURNING verification_attempts
  `;
  const attemptCount = attemptRows[0]?.verification_attempts;
  if (typeof attemptCount !== "number") {
    throw new AppError("Maximum recipient verification attempts reached or beneficiary is no longer active. Contact support.", 429, ErrorCode.CONFLICT);
  }

  try {
    const result = await adapter.verifyRecipient({
      beneficiaryId: beneficiary.id,
      accountReference: normalizedReference,
      currencyCode: beneficiary.currencyCode,
    });
    const updateResult = await prisma.beneficiary.updateMany({
      where: {
        id: beneficiary.id,
        userId,
        status: "ACTIVE",
        verificationStatus: "PENDING",
        verificationAttempts: attemptCount,
      },
      data: {
        verificationStatus: result.status,
        verifiedAt: result.status === "VERIFIED" || result.status === "SIMULATED" ? new Date() : null,
        verificationReference: result.providerReference ?? null,
        verificationMetadata: result.metadata ? result.metadata as Prisma.InputJsonValue : Prisma.DbNull,
      },
    });
    if (updateResult.count !== 1) {
      throw new AppError("Beneficiary became inactive during recipient verification", 409, ErrorCode.CONFLICT);
    }
    const updated = await prisma.beneficiary.findUniqueOrThrow({
      where: { id: beneficiary.id },
      select: SAFE_BENEFICIARY_SELECT,
    });
    await writeAuditLog({
      userId,
      action: "EXTERNAL_BENEFICIARY_VERIFICATION_COMPLETED",
      resource: "BENEFICIARY",
      resourceId: beneficiary.id,
      description: "External beneficiary recipient verification was processed.",
      ...auditContext,
      metadata: {
        provider: beneficiary.provider,
        verificationStatus: result.status,
        verificationMode: result.status === "SIMULATED" ? "SIMULATOR" : "PROVIDER",
      },
    });
    return {
      beneficiary: updated,
      verification: {
        status: result.status,
        simulated: result.status === "SIMULATED",
        message: result.status === "SIMULATED"
          ? "Recipient identifier passed simulator checks only. No real provider identity lookup was performed."
          : result.status === "FAILED"
            ? "The provider could not verify this recipient. External transfers remain blocked."
            : "Recipient was verified by the configured provider.",
      },
    };
  } catch (error) {
    await prisma.beneficiary.updateMany({
      where: {
        id: beneficiary.id,
        userId,
        status: "ACTIVE",
        verificationStatus: "PENDING",
        verificationAttempts: attemptCount,
      },
      data: { verificationStatus: "FAILED" },
    }).catch(() => undefined);
    await writeAuditLog({
      userId,
      action: "EXTERNAL_BENEFICIARY_VERIFICATION_FAILED",
      resource: "BENEFICIARY",
      resourceId: beneficiary.id,
      description: "External beneficiary recipient verification failed or the provider could not be reached.",
      ...auditContext,
      success: false,
      failureReason: "External provider recipient verification failed or was unavailable.",
      metadata: { provider: beneficiary.provider, attempt: attemptCount },
    }).catch(() => undefined);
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
