/*
 * A free host puts the scoring service to sleep after about 15 minutes without
 * requests, and the next score then waits about a minute for it to wake. While
 * this API is awake it calls the service's /health now and then, so the service
 * stays awake too. Turn it off with FRAUD_MODEL_KEEP_WARM=false.
 */
const EVERY_MS = 10 * 60 * 1000;
const WAKE_TIMEOUT_MS = 90_000;

let timer: NodeJS.Timeout | null = null;

export const pingFraudModelService = async (): Promise<boolean> => {
  const endpoint = process.env.FRAUD_MODEL_INFERENCE_URL;
  if (!endpoint) return false;
  try {
    const response = await fetch(new URL("health", endpoint), { signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) });
    return response.ok;
  } catch {
    return false;
  }
};

/*
 * One round: ping the service and, in the demo, make sure its model is
 * registered. If the service was still asleep or restarting when this API
 * started, the demo model could not be registered then; it is done on the
 * first ping that gets an answer. When the model is already deployed this
 * does nothing.
 */
let demoModelChecked = false;

export const keepWarmTick = async (): Promise<boolean> => {
  const ok = await pingFraudModelService();
  if (ok && !demoModelChecked) {
    // Only until it has worked once: after that a visitor who disables the
    // model keeps it disabled, and a demo reset registers it again itself.
    const { ensureDemoFraudModel } = await import("../../demo/demo.fraud-model");
    await ensureDemoFraudModel().then(() => { demoModelChecked = true; }, (error: unknown) => {
      console.error("[demo] Fraud model was not registered:", error instanceof Error ? error.message : error);
    });
  }
  return ok;
};

// Until the service first answers, ask again every minute instead of every ten.
const RETRY_MS = 60 * 1000;

const schedule = (delay: number): void => {
  timer = setTimeout(() => {
    void keepWarmTick().then((ok) => { if (timer) schedule(ok ? EVERY_MS : RETRY_MS); });
  }, delay);
  timer.unref();
};

export const startFraudModelKeepWarm = (): void => {
  if (timer || !process.env.FRAUD_MODEL_INFERENCE_URL) return;
  if ((process.env.FRAUD_MODEL_KEEP_WARM ?? "").trim().toLowerCase() === "false") return;
  if (process.env.NODE_ENV === "test") return;
  schedule(0);
};

export const stopFraudModelKeepWarm = (): void => {
  if (timer) clearTimeout(timer);
  timer = null;
};
