import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";

export const getCustomerOwnedBeneficiary = async (
  beneficiaryId: string,
  userId: string,
) => {
  const beneficiary = await prisma.beneficiary.findUnique({
    where: {
      id: beneficiaryId,
    },
    select: {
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
    },
  });

  if (!beneficiary) {
    throw new AppError(
      "Beneficiary not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  if (beneficiary.userId !== userId) {
    throw new AppError(
      "You do not have permission to access this beneficiary",
      403,
      ErrorCode.FORBIDDEN,
    );
  }

  return beneficiary;
};

/**
 * Resolves a saved internal recipient for a transfer.
 * The customer, active status, provider, currency and destination account
 * are all checked server-side; client-supplied account data is not trusted.
 */
export const getCustomerOwnedActiveInternalBeneficiary = async (input: {
  beneficiaryId: string;
  userId: string;
  destinationAccountId: string;
  currencyCode: string;
}) => {
  const beneficiary = await prisma.beneficiary.findFirst({
    where: {
      id: input.beneficiaryId,
      userId: input.userId,
      accountId: input.destinationAccountId,
      beneficiaryType: "INTERNAL",
      provider: "INTERNAL",
      currencyCode: input.currencyCode,
      status: "ACTIVE",
    },
    select: { id: true },
  });

  if (!beneficiary) {
    throw new AppError(
      "Beneficiary is unavailable or does not match the destination account",
      403,
      ErrorCode.FORBIDDEN,
    );
  }

  return beneficiary;
};
