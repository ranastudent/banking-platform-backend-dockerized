import { prisma } from "../../config/prisma";
import { buildFraudFeatures } from "./fraud-features";
const db = prisma as any;

/*
 * Shadow mode: a score is stored next to what the rules decided, and nothing
 * else happens. No alert, no notification, no effect on the transaction.
 */

const headers = () => ({
  "content-type": "application/json",
  ...(process.env.FRAUD_MODEL_API_KEY ? { authorization: `Bearer ${process.env.FRAUD_MODEL_API_KEY}` } : {}),
});

const callService = async (url: string, init: RequestInit = {}) => {
  const response = await fetch(url, {
    ...init,
    headers: headers(),
    signal: AbortSignal.timeout(Number(process.env.FRAUD_MODEL_TIMEOUT_MS ?? 2500)),
  });
  if (!response.ok) throw new Error(`Fraud model service returned ${response.status}`);
  return (await response.json()) as Record<string, any>;
};

/** What the running service says about its model; null when none is configured or it is down. */
export const fraudModelServiceInfo = async () => {
  const endpoint = process.env.FRAUD_MODEL_INFERENCE_URL;
  if (!endpoint) return { configured: false as const, reachable: false as const, model: null };
  try {
    const model = await callService(new URL("model-info", endpoint).toString());
    return { configured: true as const, reachable: true as const, model };
  } catch {
    return { configured: true as const, reachable: false as const, model: null };
  }
};

export const runFraudModelInference = async (event: { id: string; transactionId?: string | null }) => {
  const endpoint = process.env.FRAUD_MODEL_INFERENCE_URL;
  if (!endpoint || !event.transactionId) return null;
  const registry = await db.fraudModelRegistry.findFirst({ where: { status: "DEPLOYED" }, orderBy: { deployedAt: "desc" } });
  if (!registry) return null;

  // One transaction raises several events; it is scored once per model.
  const scored = { transactionId: event.transactionId, modelRegistryId: registry.id };
  if (await db.fraudPrediction.findFirst({ where: scored, select: { id: true } })) return null;
  if (await isReleasedCopyOfHeldTransfer(event.transactionId)) return null;

  const started = Date.now();
  try {
    const features = await buildFraudFeatures(event.transactionId);
    if (!features) return null;
    const output = await callService(endpoint, { method: "POST", body: JSON.stringify({ features }) });
    const probability = output.fraudProbability;
    if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) {
      throw new Error("Model returned invalid fraudProbability");
    }
    // The model that answered must be the one the two admins approved.
    if (
      output.modelName !== registry.name || output.modelVersion !== registry.version ||
      String(output.artifactChecksum).toLowerCase() !== String(registry.artifactChecksum).toLowerCase()
    ) {
      throw new Error("The running model does not match the deployed model record (name, version or checksum)");
    }
    return await db.$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`fraud-score:${event.transactionId}`}, 0))`;
      if (await tx.fraudPrediction.findFirst({ where: scored, select: { id: true } })) return null;
      return tx.fraudPrediction.create({
        data: {
          ...scored,
          monitoringEventId: event.id,
          modelName: registry.name,
          modelVersion: registry.version,
          featureSchemaVersion: String(output.featureSchemaVersion ?? "v1"),
          fraudProbability: probability,
          prediction: {
            mode: "SHADOW",
            flagged: probability >= Number(output.reviewThreshold),
            reviewThreshold: Number(output.reviewThreshold),
            declineThreshold: Number(output.declineThreshold),
            features,
          },
          explanation: output.explanation ?? undefined,
          latencyMs: Date.now() - started,
        },
      });
    });
  } catch (error) {
    await db.fraudInferenceFailure.create({
      data: { transactionId: event.transactionId, modelRegistryId: registry.id, reason: (error instanceof Error ? error.message : String(error)).slice(0, 500) },
    });
    throw error;
  }
};

/*
 * Releasing a held transfer cancels it and books a new transaction that carries
 * the same (already reviewed) risk decision. The held one was scored; scoring the
 * copy as well would count one review twice in the model's results.
 */
const isReleasedCopyOfHeldTransfer = async (transactionId: string): Promise<boolean> => {
  const tx = await db.transaction.findUnique({
    where: { id: transactionId },
    select: { status: true, riskAnalysis: { select: { decision: true } } },
  });
  return tx?.riskAnalysis?.decision === "HOLD" && tx.status !== "ON_HOLD" && tx.status !== "CANCELLED";
};
