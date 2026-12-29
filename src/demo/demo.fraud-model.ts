import { prisma } from "../config/prisma";
import { writeAuditLog } from "../audit/audit.service";
import { isDemoMode } from "./demo.config";

const db = prisma as any;

/*
 * The demo is emptied on every reset, the fraud model record with it. A model
 * only scores once two admins have approved and deployed its record, so the demo
 * puts back a deployed record for the model the scoring service is running.
 * Outside demo mode nothing happens: there the admins do it themselves.
 */

// A free server that has gone to sleep takes about a minute to wake up.
const WAKE_TIMEOUT_MS = 90_000;

const readModelInfo = async (endpoint: string) => {
  const key = process.env.FRAUD_MODEL_API_KEY;
  const response = await fetch(new URL("model-info", endpoint), {
    headers: key ? { authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Fraud model service returned ${response.status}`);
  return (await response.json()) as Record<string, any>;
};

const register = async (): Promise<boolean> => {
  const endpoint = process.env.FRAUD_MODEL_INFERENCE_URL;
  if (!isDemoMode() || !endpoint) return false;
  if (await db.fraudModelRegistry.findFirst({ where: { status: "DEPLOYED" }, select: { id: true } })) return false;

  const info = await readModelInfo(endpoint);
  if (!info.modelName || !info.modelVersion || !/^[a-f0-9]{64}$/i.test(String(info.artifactChecksum))) {
    throw new Error("Fraud model service did not describe its model");
  }
  const now = new Date();
  const record = {
    status: "DEPLOYED",
    featureSchemaVersion: String(info.featureSchemaVersion ?? "v1"),
    artifactChecksum: String(info.artifactChecksum).toLowerCase(),
    trainingDatasetVersion: info.trainingData ? String(info.trainingData) : null,
    evaluationMetrics: { reviewThreshold: info.reviewThreshold, declineThreshold: info.declineThreshold },
    metadata: { registeredBy: "demo setup", licence: info.licence ?? null, mode: "SHADOW" },
    approvedAt: now,
    deployedAt: now,
  };
  await db.$transaction(async (tx: any) => {
    const model = await tx.fraudModelRegistry.upsert({
      where: { name_version: { name: info.modelName, version: info.modelVersion } },
      create: { name: info.modelName, version: info.modelVersion, ...record },
      update: record,
    });
    await writeAuditLog({
      action: "FRAUD_MODEL_DEPLOY",
      resource: "FRAUD_MODEL",
      resourceId: model.id,
      description: `Demo setup deployed fraud model ${model.name}:${model.version} in shadow mode.`,
    }, tx);
  });
  return true;
};

let pending: Promise<boolean> | null = null;

/** Registers the running model once; calls made meanwhile share the same attempt. */
export const ensureDemoFraudModel = (): Promise<boolean> => {
  pending ??= register().finally(() => { pending = null; });
  return pending;
};

/** Same, for callers that must not wait or fail because of the optional model. */
export const ensureDemoFraudModelInBackground = (): void => {
  void ensureDemoFraudModel().catch((error: unknown) => {
    console.error("[demo] Fraud model was not registered:", error instanceof Error ? error.message : error);
  });
};
