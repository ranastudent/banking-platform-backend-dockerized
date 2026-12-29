import { findParty } from "../../admin/services/approval-authority";
import { assertMayDecideReview, mayDecideTier, reviewTierFor } from "./review-authority";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { AuthUser } from "../../types/auth";
import { prepareTransfer } from "../../transaction/services/transfer.service";
import type { RiskReviewDecisionInput } from "../schemas/risk-review.schema";
import { recordRiskReview } from "../../observability/metrics";
import { createDecisionExplanationWithClient } from "../../monitoring/services/decision-explanation.service";

const USER_SELECT = { id: true, name: true, email: true } as const;

export const listRiskReviews = async (
  page: number,
  limit: number,
  status: "PENDING" | "DECIDED",
  viewerId: string,
) => {
  const where: Prisma.RiskAnalysisWhereInput = status === "PENDING"
    ? { reviewStatus: "PENDING", transaction: { is: { status: "ON_HOLD" } } }
    : { reviews: { some: {} } };
  const [rows, total] = await prisma.$transaction([
    prisma.riskAnalysis.findMany({
      where,
      orderBy: status === "PENDING" ? { analyzedAt: "asc" } : { updatedAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true, transactionId: true, riskScore: true, riskLevel: true,
        decision: true, reviewStatus: true, reasons: true, analyzedAt: true,
        transaction: {
          select: {
            id: true, reference: true, type: true, status: true, amount: true, currencyCode: true,
            provider: true, metadata: true, createdAt: true,
            sourceAccount: { select: { id: true, accountNumber: true, userId: true, status: true, user: { select: USER_SELECT } } },
            destinationAccount: { select: { id: true, accountNumber: true, user: { select: USER_SELECT } } },
            // Shadow model's view, shown next to the rules for comparison only.
            fraudPredictions: {
              orderBy: { predictedAt: "desc" }, take: 1,
              select: { modelName: true, modelVersion: true, fraudProbability: true, prediction: true, explanation: true, predictedAt: true },
            },
          },
        },
        recommendations: {
          orderBy: { createdAt: "desc" },
          select: { id: true, recommendation: true, comment: true, createdAt: true, analyst: { select: USER_SELECT } },
        },
        reviews: {
          orderBy: { createdAt: "desc" },
          select: { id: true, decision: true, comment: true, createdAt: true, reviewer: { select: { ...USER_SELECT, role: true } } },
        },
      },
    }),
    prisma.riskAnalysis.count({ where }),
  ]);
  const viewer = await findParty(prisma, viewerId);
  const items = await Promise.all(rows.map(async (row) => {
    const { tier, amountBdt } = await reviewTierFor(prisma, row.transaction);
    const pending = row.reviewStatus === "PENDING";
    const { fraudPredictions, ...transaction } = row.transaction;
    const latest = fraudPredictions[0] as any;
    return {
      ...row,
      transaction,
      modelScore: latest ? {
        modelName: latest.modelName,
        modelVersion: latest.modelVersion,
        probability: Number(latest.fraudProbability),
        flagged: Boolean(latest.prediction?.flagged),
        reasons: Array.isArray(latest.explanation?.topReasons) ? latest.explanation.topReasons : [],
        predictedAt: latest.predictedAt,
      } : null,
      requiredRole: tier,
      amountBdt: amountBdt?.toFixed(2) ?? null,
      viewerCanDecide: pending && mayDecideTier(viewer, tier),
      viewerCanRecommend: pending && viewer.role === "RISK_ANALYST",
    };
  }));
  return { items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

export const recommendRiskReview = async (
  riskAnalysisId: string,
  input: { recommendation: "APPROVED" | "REJECTED"; comment: string },
  analystId: string,
  requestId?: string,
) => prisma.$transaction(async (tx) => {
  const risk = await tx.riskAnalysis.findUnique({
    where: { id: riskAnalysisId },
    select: { reviewStatus: true, transactionId: true, transaction: { select: { status: true, reference: true } } },
  });
  if (!risk) throw new AppError("Risk assessment not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (risk.reviewStatus !== "PENDING" || risk.transaction.status !== "ON_HOLD") {
    throw new AppError("This risk assessment is no longer pending review", 409, ErrorCode.CONFLICT);
  }
  const created = await tx.riskRecommendation.create({
    data: { riskAnalysisId, analystId, recommendation: input.recommendation, comment: input.comment },
  });
  await writeAuditLog({
    userId: analystId,
    action: input.recommendation === "APPROVED" ? "RISK_RELEASE_RECOMMENDED" : "RISK_REJECTION_RECOMMENDED",
    resource: "TRANSACTION", resourceId: risk.transactionId,
    description: `Analyst recommendation on held transfer ${risk.transaction.reference}.`,
    requestId,
    metadata: { riskAnalysisId, comment: input.comment },
  }, tx);
  return created;
});

export const getRiskReviewById = async (riskAnalysisId: string) => {
  const item = await prisma.riskAnalysis.findUnique({
    where: { id: riskAnalysisId },
    include: {
      transaction: {
        select: {
          id: true, reference: true, type: true, status: true, amount: true, currencyCode: true,
          metadata: true, createdAt: true,
          sourceAccount: { select: { id: true, accountNumber: true, userId: true } },
          destinationAccount: { select: { id: true, accountNumber: true } },
          monitoringEvents: { orderBy: { createdAt: "desc" }, take: 10, select: { id: true, eventType: true, status: true, source: true, occurredAt: true, payload: true } },
          anomalyResults: { orderBy: { createdAt: "desc" }, take: 20 },
          fraudPredictions: { orderBy: { createdAt: "desc" }, take: 10 },
          fraudAlerts: { orderBy: { createdAt: "desc" }, take: 20 },
        },
      },
      recommendations: { orderBy: { createdAt: "desc" }, include: { analyst: { select: USER_SELECT } } },
      reviews: { orderBy: { createdAt: "desc" }, include: { reviewer: { select: { id: true, name: true, email: true, role: true } } } },
      decisionExplanations: { orderBy: { decisionVersion: "desc" }, select: { publicReference: true, decision: true, securityStatus: true, decisionVersion: true, createdAt: true } },
    },
  });
  if (!item) throw new AppError("Risk assessment not found", 404, ErrorCode.RESOURCE_NOT_FOUND);

  const tx = item.transaction as any;
  let linkedEntities: Record<string, unknown> = { sharedRecipientCustomerCount: 0, source: "BENEFICIARY_RECORDS" };
  const metadata = tx?.metadata && typeof tx.metadata === "object" ? tx.metadata as Record<string, unknown> : {};
  if (typeof metadata.beneficiaryId === "string") {
    const beneficiary = await prisma.beneficiary.findUnique({
      where: { id: metadata.beneficiaryId },
      select: { provider: true, accountReference: true, userId: true },
    });
    if (beneficiary?.provider) {
      const linked = await prisma.beneficiary.findMany({
        where: {
          provider: beneficiary.provider,
          accountReference: beneficiary.accountReference,
          status: "ACTIVE",
          userId: { not: beneficiary.userId },
        },
        distinct: ["userId"],
        select: { userId: true },
        take: 100,
      });
      linkedEntities = {
        sharedRecipientCustomerCount: linked.length,
        recipientMasked: `****${beneficiary.accountReference.slice(-4)}`,
        provider: beneficiary.provider,
        source: "EXTERNAL_BENEFICIARY_RECORDS",
      };
    }
  } else if (tx?.destinationAccount?.id) {
    const linked = await prisma.beneficiary.findMany({
      where: { accountId: tx.destinationAccount.id, status: "ACTIVE", userId: { not: tx.sourceAccount?.userId ?? "" } },
      distinct: ["userId"], select: { userId: true }, take: 100,
    });
    linkedEntities = {
      sharedRecipientCustomerCount: linked.length,
      recipientMasked: `****${String(tx.destinationAccount.accountNumber).slice(-4)}`,
      source: "INTERNAL_BENEFICIARY_RECORDS",
    };
  }
  return { ...item, linkedEntities, deviceContextAvailable: false };
};

export const decideRiskReview = async (
  riskAnalysisId: string,
  input: RiskReviewDecisionInput,
  adminUserId: string,
  requestId?: string,
  ipAddress?: string,
  userAgent?: string,
) => {
  const risk = await prisma.riskAnalysis.findUnique({
    where: { id: riskAnalysisId },
    include: {
      transaction: {
        include: {
          sourceAccount: { include: { user: true } },
          destinationAccount: true,
        },
      },
    },
  });
  if (!risk) throw new AppError("Risk assessment not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (risk.reviewStatus !== "PENDING" || risk.transaction.status !== "ON_HOLD") {
    throw new AppError("This risk assessment is no longer pending review", 409, ErrorCode.CONFLICT);
  }
  await assertMayDecideReview(prisma, adminUserId, risk.transaction);
  const sourceAccount = risk.transaction.sourceAccount;
  const destinationAccount = risk.transaction.destinationAccount;

  if (risk.transaction.type === "EXTERNAL_TRANSFER") {
    if (!sourceAccount) throw new AppError("External transfer owner could not be resolved", 409, ErrorCode.CONFLICT);
    const externalReview = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status FROM transactions WHERE id = ${risk.transactionId}::uuid FOR UPDATE
      `;
      if (!rows[0] || rows[0].status !== "ON_HOLD") {
        throw new AppError("External transfer is no longer pending review", 409, ErrorCode.CONFLICT);
      }
      await tx.transaction.update({ where: { id: risk.transactionId }, data: { status: "CANCELLED" } });
      await tx.riskAnalysis.update({
        where: { id: riskAnalysisId },
        data: { reviewStatus: input.decision === "APPROVED" ? "APPROVED" : "REJECTED" },
      });
      const phase32Alert = await tx.fraudAlert.findFirst({ where: { transactionId: risk.transactionId, source: "PHASE32_RULE" } });
      if (phase32Alert && phase32Alert.status !== "RESOLVED" && phase32Alert.status !== "FALSE_POSITIVE") {
        const nextStatus = input.decision === "APPROVED" ? "FALSE_POSITIVE" : "INVESTIGATING";
        await tx.fraudAlert.update({ where: { id: phase32Alert.id }, data: { status: nextStatus, resolvedAt: input.decision === "APPROVED" ? new Date() : null, acknowledgedAt: new Date() } });
        await tx.fraudAlertAudit.create({
          data: {
            fraudAlertId: phase32Alert.id, actorId: adminUserId, action: "STATUS_CHANGED",
            fromStatus: phase32Alert.status, toStatus: nextStatus,
            comment: input.comment ?? (input.decision === "APPROVED" ? "External transfer cleared after review; customer must re-initiate with OTP." : "External transfer rejected after review."),
          },
        });
      }
      await createDecisionExplanationWithClient(tx, {
        transactionId: risk.transactionId,
        customerId: sourceAccount.userId,
        phase: "PHASE32",
        source: "MANUAL_REVIEW",
        decision: input.decision === "APPROVED" ? "CANCELLED" : "REJECTED",
        riskAnalysisId,
        ...(phase32Alert ? { fraudAlertId: phase32Alert.id } : {}),
        actorType: "ADMIN",
        actorId: adminUserId,
      });
      const review = await tx.riskReview.create({
        data: {
          riskAnalysisId, reviewerId: adminUserId, decision: input.decision,
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
        },
      });
      await writeAuditLog({
        userId: adminUserId,
        action: input.decision === "APPROVED" ? "EXTERNAL_RISK_REVIEW_CLEARED" : "EXTERNAL_RISK_REVIEW_REJECTED",
        resource: "TRANSACTION", resourceId: risk.transactionId,
        description: input.decision === "APPROVED"
          ? `External transfer ${risk.transaction.reference} was cleared for customer re-initiation; no payout was executed.`
          : `External transfer ${risk.transaction.reference} was rejected after manual review.`,
        requestId, ipAddress, userAgent,
        metadata: { riskAnalysisId, comment: input.comment ?? null, fundsReserved: false },
      }, tx);
      await tx.outboxEvent.create({
        data: {
          eventType: "NOTIFICATION_REQUESTED",
          payload: {
            userId: sourceAccount.userId, notificationType: "SECURITY_ALERT",
            title: input.decision === "APPROVED" ? "Security review completed" : "External transfer rejected",
            message: input.decision === "APPROVED"
              ? "Your external transfer request was cleared after review, but the original request is closed. Submit a new transfer request and complete OTP verification to proceed. No funds were reserved."
              : "Your external transfer request was rejected after security review. No funds were reserved or moved.",
            metadata: { transactionId: risk.transactionId, reference: risk.transaction.reference },
          },
        },
      });
      return review;
    });
    recordRiskReview(input.decision);
    return { decision: input.decision, review: externalReview, transactionId: risk.transactionId, reinitiationRequired: input.decision === "APPROVED", fundsReserved: false };
  }

  if (!sourceAccount || !destinationAccount) {
    throw new AppError("Held transfer account data is incomplete", 409, ErrorCode.CONFLICT);
  }

  if (input.decision === "REJECTED") {
    const rejected = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status FROM transactions WHERE id = ${risk.transactionId}::uuid FOR UPDATE
      `;
      if (!rows[0] || rows[0].status !== "ON_HOLD") {
        throw new AppError("Held transfer is no longer pending review", 409, ErrorCode.CONFLICT);
      }
      await tx.transaction.update({ where: { id: risk.transactionId }, data: { status: "CANCELLED" } });
      await tx.riskAnalysis.update({ where: { id: riskAnalysisId }, data: { reviewStatus: "REJECTED" } });
      const phase32Alert = await tx.fraudAlert.findFirst({
        where: { transactionId: risk.transactionId, source: "PHASE32_RULE" },
      });
      if (phase32Alert && phase32Alert.status === "OPEN") {
        await tx.fraudAlert.update({ where: { id: phase32Alert.id }, data: { status: "INVESTIGATING", acknowledgedAt: new Date() } });
        await tx.fraudAlertAudit.create({
          data: { fraudAlertId: phase32Alert.id, actorId: adminUserId, action: "STATUS_CHANGED", fromStatus: "OPEN", toStatus: "INVESTIGATING", comment: input.comment ?? "Transfer rejected after manual review." },
        });
      }
      await createDecisionExplanationWithClient(tx, {
        transactionId: risk.transactionId,
        customerId: sourceAccount.userId,
        phase: "PHASE32",
        source: "MANUAL_REVIEW",
        decision: "REJECTED",
        riskAnalysisId,
        ...(phase32Alert ? { fraudAlertId: phase32Alert.id } : {}),
        actorType: "ADMIN",
        actorId: adminUserId,
      });
      const review = await tx.riskReview.create({
        data: {
          riskAnalysisId,
          reviewerId: adminUserId,
          decision: "REJECTED",
          ...(input.comment !== undefined ? { comment: input.comment } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
        },
      });
      await writeAuditLog({
        userId: adminUserId,
        action: "RISK_TRANSFER_REJECTED",
        resource: "TRANSACTION",
        resourceId: risk.transactionId,
        description: `Held transfer ${risk.transaction.reference} was rejected.`,
        requestId, ipAddress, userAgent,
        metadata: { riskAnalysisId, comment: input.comment ?? null },
      }, tx);
      await tx.outboxEvent.create({
        data: { eventType: "NOTIFICATION_REQUESTED", payload: {
          userId: sourceAccount.userId,
          notificationType: "SECURITY_ALERT",
          title: "Transfer rejected",
          message: "Your transfer request was rejected after security review. No money was moved.",
          metadata: { transactionId: risk.transactionId, reference: risk.transaction.reference },
        } },
      });
      return review;
    });
    recordRiskReview("REJECTED");
    return { decision: "REJECTED", review: rejected, transactionId: risk.transactionId };
  }

  if (!sourceAccount.user) {
    throw new AppError("Held transfer owner could not be resolved", 409, ErrorCode.CONFLICT);
  }
  const owner = sourceAccount.user;
  const authUser: AuthUser = { id: owner.id, email: owner.email, role: owner.role, status: owner.status };
  const transfer = await prepareTransfer(
    authUser,
    {
      senderAccount: sourceAccount.accountNumber,
      receiverAccount: destinationAccount.accountNumber,
      amount: risk.transaction.amount.toString(),
      currency: risk.transaction.currencyCode,
    },
    undefined,
    { requestId, ipAddress, userAgent },
    {
      heldTransactionId: risk.transactionId,
      reviewerId: adminUserId,
      ...(input.comment !== undefined ? { comment: input.comment } : {}),
    },
  );
  recordRiskReview("APPROVED");
  return { decision: "APPROVED", transaction: transfer.transaction, heldTransactionId: risk.transactionId };
};
