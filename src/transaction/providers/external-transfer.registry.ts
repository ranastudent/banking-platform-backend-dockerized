import type { PaymentProvider } from "@prisma/client";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { ExternalTransferProviderAdapter } from "./external-transfer.types";
import { EXTERNAL_PAYOUT_PROVIDERS } from "./external-transfer.types";

const adapters = new Map<PaymentProvider, ExternalTransferProviderAdapter>();

export const registerExternalTransferProviderAdapter = (adapter: ExternalTransferProviderAdapter): void => {
  if (!EXTERNAL_PAYOUT_PROVIDERS.includes(adapter.provider)) {
    throw new Error(`Unsupported external transfer provider: ${adapter.provider}`);
  }
  adapters.set(adapter.provider, adapter);
};

export const unregisterExternalTransferProviderAdapter = (provider: PaymentProvider): void => {
  adapters.delete(provider);
};

export const getExternalTransferProviderAdapter = (provider: PaymentProvider): ExternalTransferProviderAdapter => {
  const adapter = adapters.get(provider);
  if (!adapter) {
    throw new AppError(
      `${provider} outbound transfer integration is not configured. No funds have been moved.`,
      503,
      ErrorCode.SERVICE_UNAVAILABLE,
    );
  }
  return adapter;
};

export const hasExternalTransferProviderAdapter = (provider: PaymentProvider): boolean => adapters.has(provider);
