import { describe, expect, it } from "vitest";
import {
  createBeneficiarySchema,
  externalBeneficiaryTransferSchema,
  verifyExternalBeneficiaryTransferSchema,
} from "../../transaction/schemas/beneficiary.schema";
import {
  isExternalBeneficiaryVerificationAllowedInCurrentMode,
  normalizeExternalBeneficiaryReference,
} from "../../transaction/services/beneficiary-provider.validation";

const baseInput = {
  beneficiaryType: "EXTERNAL" as const,
  displayName: "Saved recipient",
  accountReference: "01712345678",
  provider: "BKASH" as const,
  currencyCode: "BDT",
};

describe("external beneficiary provider validation", () => {
  it("accepts a valid local wallet number and BDT", () => {
    expect(createBeneficiarySchema.safeParse(baseInput).success).toBe(true);
  });

  it.each(["0171234567", "02123456789", "0171234567x"])(
    "rejects invalid local wallet number %s",
    (accountReference) => {
      expect(createBeneficiarySchema.safeParse({ ...baseInput, accountReference }).success).toBe(false);
    },
  );

  it("rejects non-BDT currency for local wallets", () => {
    expect(createBeneficiarySchema.safeParse({ ...baseInput, currencyCode: "USD" }).success).toBe(false);
  });

  it("requires email references for PayPal and Payoneer", () => {
    expect(createBeneficiarySchema.safeParse({
      ...baseInput, provider: "PAYPAL", accountReference: "recipient@example.com", currencyCode: "USD",
    }).success).toBe(true);
    expect(createBeneficiarySchema.safeParse({
      ...baseInput, provider: "PAYONEER", accountReference: "not-an-email", currencyCode: "USD",
    }).success).toBe(false);
  });

  it("requires a Stripe connected account reference", () => {
    expect(createBeneficiarySchema.safeParse({
      ...baseInput, provider: "STRIPE", accountReference: "acct_12345678", currencyCode: "USD",
    }).success).toBe(true);
    expect(createBeneficiarySchema.safeParse({
      ...baseInput, provider: "STRIPE", accountReference: "cus_12345678", currencyCode: "USD",
    }).success).toBe(false);
  });


  it("validates the external transfer request contract", () => {
    expect(externalBeneficiaryTransferSchema.safeParse({
      senderAccount: "ACC123456",
      beneficiaryId: "550e8400-e29b-41d4-a716-446655440000",
      amount: "100.25",
      currency: "bdt",
    }).success).toBe(true);
    expect(verifyExternalBeneficiaryTransferSchema.safeParse({
      senderAccount: "ACC123456",
      beneficiaryId: "550e8400-e29b-41d4-a716-446655440000",
      amount: "100.25",
      currency: "BDT",
      otp: "123456",
    }).success).toBe(true);
    expect(verifyExternalBeneficiaryTransferSchema.safeParse({
      senderAccount: "ACC123456",
      beneficiaryId: "550e8400-e29b-41d4-a716-446655440000",
      amount: "100.25",
      currency: "BDT",
      otp: "12345",
    }).success).toBe(false);
  });

  it("normalizes email recipient references", () => {
    expect(normalizeExternalBeneficiaryReference("PAYPAL", " Recipient@Example.com ", "USD"))
      .toBe("recipient@example.com");
  });

  it("does not treat simulator verification as real verification in production", () => {
    const oldNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    expect(isExternalBeneficiaryVerificationAllowedInCurrentMode("SIMULATED", { mode: "SIMULATOR" })).toBe(false);
    process.env.NODE_ENV = oldNodeEnv;
  });
});
