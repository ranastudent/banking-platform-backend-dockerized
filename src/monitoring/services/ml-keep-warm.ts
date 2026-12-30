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
  noteAnswer(ok);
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

/* What the screen says about the scoring service while it wakes up. */
export type FraudModelStatus = "off" | "ready" | "waking" | "unavailable";

// A free service wakes in about a minute. After this long it is not coming.
const GIVE_UP_MS = 3 * 60 * 1000;
const FRESH_MS = 5_000;
const STATUS_WAIT_MS = 4_000;

let answered: boolean | null = null;
let downSince = 0;
let checkedAt = 0;
let catchingUp = false;

/* Transactions booked while the service slept have no score yet. */
const scoreMissed = (): void => {
  if (catchingUp) return;
  catchingUp = true;
  void import("../../demo/demo.fraud-model")
    .then(({ scoreEarlierTransactions }) => scoreEarlierTransactions())
    .catch((error: unknown) => console.error("Missed fraud scores were not made:", error instanceof Error ? error.message : error))
    .finally(() => { catchingUp = false; });
};

const noteAnswer = (ok: boolean): void => {
  checkedAt = Date.now();
  if (ok) {
    if (answered !== true) scoreMissed();
    downSince = 0;
  } else {
    downSince ||= checkedAt;
  }
  answered = ok;
};

let round: Promise<boolean> | null = null;

/**
 * Sends a ping now, for example when somebody signs in, so a sleeping service
 * starts waking. Nobody waits for it.
 */
export const wakeFraudModel = (): Promise<boolean> => {
  if (!process.env.FRAUD_MODEL_INFERENCE_URL) return Promise.resolve(false);
  round ??= keepWarmTick().catch(() => false).finally(() => { round = null; });
  return round;
};

export const fraudModelStatus = async (): Promise<{ status: FraudModelStatus; healthUrl: string | null }> => {
  const endpoint = process.env.FRAUD_MODEL_INFERENCE_URL;
  if (!endpoint) return { status: "off", healthUrl: null };
  if (answered === null || Date.now() - checkedAt > FRESH_MS) {
    // The ping goes on after this answer if the service is slow to wake.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      wakeFraudModel(),
      new Promise((resolve) => { timer = setTimeout(resolve, STATUS_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  }
  // Still no answer to the ping in flight counts as waking.
  const ready = answered === true && round === null;
  if (!ready) downSince ||= Date.now();
  const status = ready ? "ready" : Date.now() - downSince > GIVE_UP_MS ? "unavailable" : "waking";
  return { status, healthUrl: new URL("health", endpoint).toString() };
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
