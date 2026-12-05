import { afterEach, describe, expect, it } from "vitest";
import { AppError } from "../../errors/AppError";
import {
  getExternalTransferProviderAdapter,
  registerExternalTransferProviderAdapter,
  unregisterExternalTransferProviderAdapter,
} from "../../transaction/providers/external-transfer.registry";
import type { ExternalTransferProviderAdapter } from "../../transaction/providers/external-transfer.types";

const adapter: ExternalTransferProviderAdapter = {
  provider: "BKASH",
  verifyRecipient: async () => ({ status: "VERIFIED", providerReference: "test-recipient" }),
  initiatePayout: async () => ({ providerTransactionId: "test-payout", status: "PROCESSING" }),
  lookupPayout: async () => null,
};

afterEach(() => unregisterExternalTransferProviderAdapter("BKASH"));

describe("external transfer provider registry", () => {
  it("fails closed when no outbound adapter is configured", () => {
    unregisterExternalTransferProviderAdapter("BKASH");
    expect(() => getExternalTransferProviderAdapter("BKASH")).toThrow(AppError);
  });

  it("returns a registered outbound adapter", () => {
    registerExternalTransferProviderAdapter(adapter);
    expect(getExternalTransferProviderAdapter("BKASH")).toBe(adapter);
  });
});
