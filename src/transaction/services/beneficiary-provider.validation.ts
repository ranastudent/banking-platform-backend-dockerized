import type { PaymentProvider } from "@prisma/client";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";

const LOCAL_WALLET_PROVIDERS = new Set<PaymentProvider>(["BKASH", "NAGAD", "ROCKET"]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BD_MOBILE_PATTERN = /^01[3-9]\d{8}$/;

/**
 * Normalizes and validates a recipient identifier according to the selected
 * provider. This validates identifier shape only; it never proves ownership.
 */
export const normalizeExternalBeneficiaryReference = (
  provider: PaymentProvider,
  rawReference: string,
  currencyCode: string,
): string => {
  const reference = rawReference.trim();
  const currency = currencyCode.trim().toUpperCase();

  if (provider === "INTERNAL") {
    throw new AppError("INTERNAL is not an external beneficiary provider", 400, ErrorCode.BAD_REQUEST);
  }

  if (LOCAL_WALLET_PROVIDERS.has(provider)) {
    if (!BD_MOBILE_PATTERN.test(reference)) {
      throw new AppError(`${provider} recipient must be a valid Bangladesh mobile number (01XXXXXXXXX)`, 400, ErrorCode.VALIDATION_ERROR);
    }
    if (currency !== "BDT") {
      throw new AppError(`${provider} transfers currently support BDT only`, 400, ErrorCode.VALIDATION_ERROR);
    }
    return reference;
  }

  if (provider === "PAYPAL" || provider === "PAYONEER") {
    if (reference.length > 254 || !EMAIL_PATTERN.test(reference)) {
      throw new AppError(`${provider} recipient reference must be a valid email address`, 400, ErrorCode.VALIDATION_ERROR);
    }
    return reference.toLowerCase();
  }

  if (provider === "WISE") {
    const isEmail = EMAIL_PATTERN.test(reference);
    const isRecipientId = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/.test(reference);
    if (!isEmail && !isRecipientId) {
      throw new AppError("WISE recipient must be an email address or a 6-64 character recipient identifier", 400, ErrorCode.VALIDATION_ERROR);
    }
    return isEmail ? reference.toLowerCase() : reference;
  }

  if (provider === "STRIPE") {
    if (!/^acct_[A-Za-z0-9]{8,64}$/.test(reference)) {
      throw new AppError("STRIPE recipient reference must be a connected account ID (acct_...)", 400, ErrorCode.VALIDATION_ERROR);
    }
    return reference;
  }

  throw new AppError("Unsupported external beneficiary provider", 400, ErrorCode.VALIDATION_ERROR);
};

export const isExternalBeneficiaryVerificationAllowedInCurrentMode = (
  status: string,
  metadata: unknown,
): boolean => {
  if (status === "VERIFIED") return true;
  if (status !== "SIMULATED" || process.env.NODE_ENV === "production") return false;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  return (metadata as Record<string, unknown>).mode === "SIMULATOR";
};
