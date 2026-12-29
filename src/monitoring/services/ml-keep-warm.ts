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

export const startFraudModelKeepWarm = (): void => {
  if (timer || !process.env.FRAUD_MODEL_INFERENCE_URL) return;
  if ((process.env.FRAUD_MODEL_KEEP_WARM ?? "").trim().toLowerCase() === "false") return;
  if (process.env.NODE_ENV === "test") return;
  void pingFraudModelService();
  timer = setInterval(() => void pingFraudModelService(), EVERY_MS);
  timer.unref();
};

export const stopFraudModelKeepWarm = (): void => {
  if (timer) clearInterval(timer);
  timer = null;
};
