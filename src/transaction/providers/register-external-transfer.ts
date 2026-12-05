import { registerExternalTransferProviderAdapter } from "./external-transfer.registry";
import { createExternalTransferSimulator } from "./external-transfer.simulator";
import { EXTERNAL_PAYOUT_PROVIDERS } from "./external-transfer.types";

/**
 * Real outbound provider adapters are intentionally not inferred from deposit
 * adapters. Operators must register an outbound adapter built against the
 * provider's contracted payout API. The simulator is opt-in and non-production.
 */
export const registerConfiguredExternalTransferAdapters = (): void => {
  const isProduction = (process.env.NODE_ENV || "development") === "production";
  const simulatorEnabled = (process.env.EXTERNAL_TRANSFER_SIMULATOR_ENABLED || "false").trim().toLowerCase() === "true";
  if (isProduction && simulatorEnabled) {
    throw new Error("EXTERNAL_TRANSFER_SIMULATOR_ENABLED must never be true in production");
  }
  if (!isProduction && simulatorEnabled) {
    for (const provider of EXTERNAL_PAYOUT_PROVIDERS) {
      registerExternalTransferProviderAdapter(createExternalTransferSimulator(provider));
    }
  }
};
