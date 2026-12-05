import { randomUUID } from "node:crypto";
import type { PaymentProvider } from "@prisma/client";
import type { ExternalTransferProviderAdapter } from "./external-transfer.types";
import { normalizeExternalBeneficiaryReference } from "../services/beneficiary-provider.validation";

/**
 * Non-production simulator only. It does not contact a wallet/bank or move
 * money outside this local database. Never register this adapter in production.
 */
export const createExternalTransferSimulator = (
  provider: PaymentProvider,
): ExternalTransferProviderAdapter => ({
  provider,
  verifyRecipient: async ({ accountReference, currencyCode }) => {
    normalizeExternalBeneficiaryReference(provider, accountReference, currencyCode);
    return {
      status: "SIMULATED",
      providerReference: `SIM-VERIFY-${randomUUID()}`,
      metadata: {
        mode: "SIMULATOR",
        provider,
        notice: "Identifier format was checked locally; recipient ownership/existence was not verified with the provider.",
      },
    };
  },
  initiatePayout: async ({ transactionReference, amount, currencyCode }) => ({
    providerTransactionId: `SIM-PAYOUT-${transactionReference}`,
    status: "SUCCESS",
    providerReference: `SIM-REF-${randomUUID()}`,
    metadata: {
      mode: "SIMULATOR",
      amount,
      currencyCode,
      notice: "Simulated payout only. No real external funds were sent.",
    },
  }),
  lookupPayout: async ({ transactionReference }) => ({
    providerTransactionId: `SIM-PAYOUT-${transactionReference}`,
    status: "SUCCESS",
    providerReference: `SIM-REF-${transactionReference}`,
    metadata: {
      mode: "SIMULATOR",
      notice: "Simulated payout only. No real external funds were sent.",
    },
  }),
});
