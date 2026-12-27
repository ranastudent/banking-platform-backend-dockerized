import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
const db = prisma as any;

export const createFraudModelDraft = async (input: {
  name: string; version: string; featureSchemaVersion: string;
  trainingDatasetVersion?: string; artifactChecksum?: string;
  evaluationMetrics?: Record<string, unknown>; metadata?: Record<string, unknown>;
}, actorId: string) => {
  if (!input.name.trim() || !input.version.trim() || !input.featureSchemaVersion.trim()) throw new AppError("Model name, version and feature schema version are required", 400, ErrorCode.VALIDATION_ERROR);
  if (input.artifactChecksum && !/^[a-f0-9]{64}$/i.test(input.artifactChecksum)) throw new AppError("Artifact checksum must be a SHA-256 hex digest", 400, ErrorCode.VALIDATION_ERROR);
  return db.$transaction(async (tx: any) => {
    const model = await tx.fraudModelRegistry.create({ data: input });
    await writeAuditLog({ userId: actorId, action: "FRAUD_MODEL_DRAFT_CREATED", resource: "FRAUD_MODEL", resourceId: model.id, description: `Fraud model draft ${model.name}:${model.version} created.` }, tx);
    return model;
  });
};

export type ModelAction = "VALIDATE" | "APPROVE" | "DEPLOY" | "DISABLE" | "RETIRE";

/** The model and the status it would move to; throws when the step is not allowed. */
export const planFraudModelTransition = async (client: any, modelId: string, action: ModelAction) => {
  const model = await client.fraudModelRegistry.findUnique({ where: { id: modelId } });
  if (!model) throw new AppError("Fraud model not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  let status: string;
  if (action === "VALIDATE" && model.status === "DRAFT") status = "VALIDATING";
  else if (action === "APPROVE" && model.status === "VALIDATING" && model.evaluationMetrics && model.artifactChecksum) status = "APPROVED";
  else if (action === "DEPLOY" && model.status === "APPROVED") status = "DEPLOYED";
  else if (action === "DISABLE" && model.status === "DEPLOYED") status = "DISABLED";
  else if (action === "RETIRE" && ["APPROVED", "DISABLED", "DEPLOYED"].includes(model.status)) status = "RETIRED";
  else throw new AppError(`Model cannot transition from ${model.status} using ${action}`, 409, ErrorCode.CONFLICT);
  return { model, status };
};

export const transitionFraudModel = async (modelId: string, action: ModelAction, actorId: string, client?: any) => {
  const run = async (tx: any) => {
    const { model, status } = await planFraudModelTransition(tx, modelId, action);
    const now = new Date();
    if (action === "DEPLOY") {
      await tx.fraudModelRegistry.updateMany({ where: { status: "DEPLOYED", id: { not: modelId } }, data: { status: "DISABLED" } });
    }
    const updated = await tx.fraudModelRegistry.update({
      where: { id: modelId },
      data: { status, ...(action === "APPROVE" ? { approvedAt: now } : {}), ...(action === "DEPLOY" ? { deployedAt: now } : {}), ...(action === "RETIRE" ? { retiredAt: now } : {}) },
    });
    await writeAuditLog({ userId: actorId, action: `FRAUD_MODEL_${action}`, resource: "FRAUD_MODEL", resourceId: modelId, description: `Fraud model ${model.name}:${model.version} transitioned to ${status}.`, metadata: { fromStatus: model.status, toStatus: status } }, tx);
    return updated;
  };
  return client ? run(client) : db.$transaction(run);
};

export const listFraudModels = async () => db.fraudModelRegistry.findMany({ orderBy: { createdAt: "desc" }, take: 100 });
