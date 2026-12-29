import { isDemoMode } from "../demo/demo.config";
/**
 * The mock payment provider creates money out of nothing, so it is OFF unless it
 * is switched on explicitly in a development or test environment.
 */
export const isMockPaymentSimulatorEnabled = (): boolean =>
  (["development", "test"].includes(process.env.NODE_ENV ?? "") || isDemoMode()) &&
  (process.env.PAYMENT_SIMULATOR_ENABLED ?? "").trim().toLowerCase() === "true" &&
  (process.env.PAYMENT_PROVIDER_MODE || "mock").trim().toLowerCase() === "mock";
