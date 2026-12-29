import { Prisma, type AdminChangeType } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { retrySerializable } from "../../utils/retrySerializable";
import { planFraudModelTransition, transitionFraudModel, type ModelAction } from "../../monitoring/services/ml-model-registry.service";
import type { TreasuryFxInput } from "../schemas/treasury-fx.schema";
import { assertMayDecide, canApprove, canReject, findParty, PARTY_SELECT } from "./approval-authority";
import { assertCurrencyCanBeDisabled, changeAdminCurrencyStatus } from "./currency.service";
import { executeAdminTreasuryFx } from "./treasury-fx.service";
import { afterUserStatusChange, applyUserStatusChange, checkUserStatusChange } from "./user.service";

/*
 * Two-person rule for changes that affect everyone: one admin asks, a different
 * admin approves (same authority rules as the other approval queues).
 */
type NewRequest = { type: AdminChangeType; targetKey: string; summary: string; payload: Prisma.InputJsonValue };

const PERSON = { select: { ...PARTY_SELECT, name: true, email: true } } as const;

export const createChangeRequest = async (
  input: NewRequest,
  requestedById: string,
  afterCreate?: (tx: Prisma.TransactionClient, result: { changeRequest: { id: string; status: string; summary: string } }) => Promise<void>,
) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const changeRequest = await tx.adminChangeRequest.create({
        data: { ...input, requestedById },
        select: { id: true, status: true, summary: true },
      });
      await writeAuditLog({
        userId: requestedById, action: "CHANGE_REQUESTED", resource: "ADMIN_CHANGE_REQUEST",
        resourceId: changeRequest.id, description: input.summary, metadata: { type: input.type },
      }, tx);
      const result = { changeRequest };
      await afterCreate?.(tx, result);
      return result;
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      throw new AppError("A request for this change is already waiting for approval", 409, ErrorCode.CONFLICT);
    }
    throw error;
  }
};

export const requestCurrencyDisable = async (code: string, adminUserId: string) => {
  const currency = await prisma.currency.findUnique({ where: { code }, select: { code: true, isActive: true } });
  if (!currency) throw new AppError("Currency not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (!currency.isActive) throw new AppError("Currency is already inactive", 409, ErrorCode.CONFLICT);
  await assertCurrencyCanBeDisabled(prisma, code);
  return createChangeRequest({ type: "CURRENCY_DISABLE", targetKey: code, summary: `Disable currency ${code}`, payload: { code } }, adminUserId);
};

export const requestFraudModelChange = async (modelId: string, action: ModelAction, adminUserId: string) => {
  const { model, status } = await planFraudModelTransition(prisma, modelId, action);
  return createChangeRequest({
    type: "FRAUD_MODEL", targetKey: modelId,
    summary: `Fraud model ${model.name}:${model.version}: ${model.status} to ${status}`,
    payload: { modelId, action, fromStatus: model.status, toStatus: status },
  }, adminUserId);
};

type UserStatusValue = "ACTIVE" | "BLOCKED" | "SUSPENDED";

/** Blocking, suspending or re-activating a user: one admin asks, with a reason; another approves. */
export const requestUserStatusChange = async (
  userId: string,
  status: UserStatusValue,
  reason: string,
  adminUserId: string,
) => {
  const user = await checkUserStatusChange(prisma, userId, status, adminUserId);
  return createChangeRequest({
    type: "USER_STATUS",
    targetKey: userId,
    summary: `Change ${user.name} (${user.email}) from ${user.status} to ${status}: ${reason}`,
    payload: { userId, status, reason, fromStatus: user.status },
  }, adminUserId);
};

export const requestTreasuryFx = async (
  input: TreasuryFxInput,
  adminUserId: string,
  idempotencyRecordId?: string,
) => {
  if (input.sourceCurrency === input.targetCurrency) {
    throw new AppError("Source and target currencies must be different", 400, ErrorCode.VALIDATION_ERROR);
  }
  const currencies = await prisma.currency.findMany({
    where: { code: { in: [input.sourceCurrency, input.targetCurrency] }, isActive: true }, select: { code: true },
  });
  if (currencies.length !== 2) throw new AppError("One or both currencies are unavailable", 400, ErrorCode.VALIDATION_ERROR);
  return createChangeRequest({
    type: "TREASURY_FX",
    targetKey: `${input.sourceCurrency}>${input.targetCurrency}`,
    summary: `Treasury conversion of ${input.sourceAmount} ${input.sourceCurrency} to ${input.targetCurrency}: ${input.reason}`,
    payload: input,
  }, adminUserId, async (tx, result) => {
    if (!idempotencyRecordId) return;
    const completion = await tx.idempotencyRecord.updateMany({
      where: { id: idempotencyRecordId, userId: adminUserId, responseStatus: null },
      data: { responseStatus: 202, responseBody: result },
    });
    if (completion.count !== 1) throw new AppError("Unable to complete idempotency record", 409, ErrorCode.CONFLICT);
  });
};

export const listChangeRequests = async (viewerId: string, page: number, limit: number, status?: "PENDING") => {
  const where = status ? { status } : {};
  const [rows, total, viewer] = await Promise.all([
    prisma.adminChangeRequest.findMany({
      where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit,
      include: { requestedBy: PERSON, reviewedBy: PERSON },
    }),
    prisma.adminChangeRequest.count({ where }),
    findParty(prisma, viewerId),
  ]);
  return {
    requests: rows.map((row) => ({
      ...row,
      canApprove: row.status === "PENDING" && canApprove(viewer, row.requestedBy),
      canReject: row.status === "PENDING" && canReject(viewer, row.requestedBy),
    })),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const decideChangeRequest = async (
  id: string,
  reviewerId: string,
  decision: "APPROVED" | "REJECTED",
  comment: string | undefined,
  ipAddress?: string,
  userAgent?: string,
) => retrySerializable(() => prisma.$transaction(async (tx) => {
  const request = await tx.adminChangeRequest.findUnique({ where: { id } });
  if (!request) throw new AppError("Change request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (request.status !== "PENDING") throw new AppError("This request was already decided", 409, ErrorCode.CONFLICT);
  await assertMayDecide(tx, { reviewerId, requesterId: request.requestedById, decision });

  const status = decision === "APPROVED" ? "APPROVED" : reviewerId === request.requestedById ? "CANCELLED" : "REJECTED";
  // Claim the request first so two reviewers cannot both carry it out.
  const claimed = await tx.adminChangeRequest.updateMany({
    where: { id, status: "PENDING" },
    data: { status, reviewedById: reviewerId, reviewerComment: comment ?? null, reviewedAt: new Date() },
  });
  if (claimed.count !== 1) throw new AppError("This request was already decided", 409, ErrorCode.CONFLICT);

  if (status === "APPROVED") {
    const payload = request.payload as any;
    if (request.type === "CURRENCY_DISABLE") {
      await changeAdminCurrencyStatus(payload.code, false, reviewerId, ipAddress, userAgent, tx);
    } else if (request.type === "FRAUD_MODEL") {
      await transitionFraudModel(payload.modelId, payload.action, reviewerId, tx);
    } else if (request.type === "USER_STATUS") {
      await applyUserStatusChange(tx, {
        userId: payload.userId, status: payload.status, reason: payload.reason,
        requesterId: request.requestedById, approverId: reviewerId, changeRequestId: id, ipAddress, userAgent,
      });
    } else {
      await executeAdminTreasuryFx(payload as TreasuryFxInput, reviewerId, ipAddress, userAgent, undefined, tx);
    }
  }
  await writeAuditLog({
    userId: reviewerId, action: `CHANGE_${status}`, resource: "ADMIN_CHANGE_REQUEST", resourceId: id,
    description: request.summary, ipAddress, userAgent,
    metadata: { type: request.type, requestedById: request.requestedById, previousStatus: "PENDING", newStatus: status },
  }, tx);
  return { id, status, type: request.type, payload: request.payload as any };
}, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable })).then(async (result) => {
  if (result.status === "APPROVED" && result.type === "USER_STATUS") {
    await afterUserStatusChange(result.payload.userId, result.payload.status);
  }
  return { id: result.id, status: result.status };
});
