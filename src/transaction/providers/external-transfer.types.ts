import type { PaymentProvider } from "@prisma/client";

export type RecipientVerificationResult = {
  status: "VERIFIED" | "SIMULATED" | "FAILED";
  providerReference?: string;
  metadata?: Record<string, unknown>;
};

export type ExternalPayoutResult = {
  providerTransactionId: string;
  status: "SUCCESS" | "PROCESSING" | "FAILED";
  providerReference?: string;
  metadata?: Record<string, unknown>;
};

export type ExternalTransferProviderAdapter = {
  provider: PaymentProvider;
  verifyRecipient: (input: {
    beneficiaryId: string;
    accountReference: string;
    currencyCode: string;
  }) => Promise<RecipientVerificationResult>;
  initiatePayout: (input: {
    transactionReference: string;
    beneficiaryId: string;
    accountReference: string;
    amount: string;
    currencyCode: string;
  }) => Promise<ExternalPayoutResult>;
  lookupPayout: (input: {
    transactionReference: string;
    providerTransactionId: string;
  }) => Promise<ExternalPayoutResult | null>;
};

export const EXTERNAL_PAYOUT_PROVIDERS: PaymentProvider[] = [
  "BKASH", "NAGAD", "ROCKET", "PAYPAL", "PAYONEER", "WISE", "STRIPE",
];
