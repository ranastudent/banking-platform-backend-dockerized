import { Prisma } from "@prisma/client";

import { writeAuditLog } from "../../audit/audit.service";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { assertCustomerActive } from "../../utils/assertCustomerActive";
import { creditDeposit } from "./deposit.request.service";

const OPEN_REVIEW_STATUSES = ["REVIEW_REQUIRED", "MISMATCHED"] as const;

/** Deposits that are waiting for an admin decision. */
export const depositsNeedingReview: Prisma.DepositRequestWhereInput = {
  reviewResolution: null,
  status: { notIn: ["SETTLED", "REVERSED"] },
  reconciliationRecords: { some: { status: { in: [...OPEN_REVIEW_STATUSES] } } },
};

export const getDepositReview = async (
  tx: Prisma.TransactionClient,
  depositId: string,
) => {
  const deposit = await tx.depositRequest.findUniqueOrThrow({
    where: { id: depositId },
    include: {
      transaction: true,
      account: { select: { status: true } },
      user: { select: { status: true } },
      reconciliationRecords: true,
    },
  });
  const open = deposit.reconciliationRecords.filter((record) =>
    (OPEN_REVIEW_STATUSES as readonly string[]).includes(record.status));
  const required =
    !deposit.reviewResolution &&
    !["SETTLED", "REVERSED"].includes(deposit.status) &&
    open.length > 0;

  // Only records written from a verified provider message count as proof of
  // payment. They have no settlementId; rows built from settlement data that an
  // admin typed in do have one and are ignored here.
  const fromProvider = open.filter((record) => !record.settlementId && !record.performedByUserId && record.actualAmount);
  const matches = (record: (typeof fromProvider)[number]) =>
    record.actualAmount!.equals(deposit.amount) && record.actualCurrency === deposit.currencyCode;
  const confirmation = fromProvider.find((record) => record.status === "REVIEW_REQUIRED" && matches(record));

  let blockedReason: string | null = null;
  if (!required) blockedReason = "This deposit is not waiting for review";
  else if (fromProvider.some((record) => !matches(record))) {
    blockedReason = "The provider reported a different amount or currency. Reject it and refund at the provider";
  } else if (!confirmation) {
    blockedReason = "The provider has not confirmed this payment";
  } else if (deposit.account.status !== "ACTIVE") {
    blockedReason = "The destination account is not active";
  } else if (deposit.user.status !== "ACTIVE") {
    blockedReason = "The customer is not active";
  }

  return {
    deposit,
    confirmation,
    required,
    canCredit: blockedReason === null,
    blockedReason,
    notes: open.map((record) => record.notes).filter(Boolean),
  };
};

/**
 * Resolves without a second admin. Not reachable over HTTP, where the decision
 * goes through deposit-action.service; it exists for scripts and tests.
 */
export const resolveDepositReview = async (
  adminUserId: string,
  depositId: string,
  decision: "CREDIT" | "REJECT",
  reason: string,
) =>
  prisma.$transaction((tx) => resolveDepositReviewInTx(tx, adminUserId, depositId, decision, reason));

export const resolveDepositReviewInTx = async (
  tx: Prisma.TransactionClient,
  adminUserId: string,
  depositId: string,
  decision: "CREDIT" | "REJECT",
  reason: string,
) => {
    const locked = await tx.$queryRaw<Array<{ id: string; account_id: string }>>`
      SELECT id, account_id FROM deposit_requests WHERE id = ${depositId}::uuid FOR UPDATE
    `;
    if (!locked[0]) throw new AppError("Deposit not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    await tx.$queryRaw`SELECT id FROM accounts WHERE id = ${locked[0].account_id}::uuid FOR UPDATE`;

    const review = await getDepositReview(tx, depositId);
    const { deposit } = review;
    if (deposit.userId === adminUserId) {
      throw new AppError("You cannot review your own deposit", 403, ErrorCode.FORBIDDEN);
    }
    if (!review.required) {
      throw new AppError("This deposit is not waiting for review", 409, ErrorCode.CONFLICT);
    }
    if (!deposit.transaction) {
      throw new AppError("Deposit request is incomplete", 409, ErrorCode.CONFLICT);
    }

    const resolution = {
      reviewResolution: decision === "CREDIT" ? "CREDITED" : "REJECTED",
      reviewResolvedAt: new Date(),
      reviewResolvedById: adminUserId,
    };

    if (decision === "CREDIT") {
      if (!review.canCredit || !review.confirmation) {
        throw new AppError(review.blockedReason ?? "This deposit cannot be credited", 409, ErrorCode.CONFLICT);
      }
      await assertCustomerActive(tx, deposit.userId);
      const providerPayment = await tx.depositProviderPayment.findFirst({
        where: { depositRequestId: deposit.id },
        select: { providerPaymentId: true },
      });
      const providerPaymentId =
        providerPayment?.providerPaymentId ?? review.confirmation.providerReference ?? deposit.id;
      await creditDeposit(tx, { ...deposit, transaction: deposit.transaction }, {
        providerPaymentId,
        providerReference: review.confirmation.providerReference,
        metadata: { source: "admin_review", adminUserId },
      });
      await tx.outboxEvent.create({
        data: {
          eventType: "NOTIFICATION_REQUESTED",
          payload: {
            userId: deposit.userId, notificationType: "DEPOSIT_SUCCESS",
            title: "Deposit completed",
            message: `Your deposit of ${deposit.netAmount.toString()} ${deposit.currencyCode} has been credited. Reference: ${deposit.transaction.reference}.`,
            metadata: { depositId: deposit.id, transactionReference: deposit.transaction.reference, amount: deposit.netAmount.toString(), currency: deposit.currencyCode },
          },
        },
      });
    } else if (!["FAILED", "EXPIRED", "CANCELLED"].includes(deposit.status)) {
      await tx.depositRequest.update({ where: { id: deposit.id }, data: { status: "FAILED" } });
      await tx.transaction.update({ where: { id: deposit.transaction.id }, data: { status: "FAILED" } });
    }

    const updated = await tx.depositRequest.update({ where: { id: deposit.id }, data: resolution });
    await tx.depositReconciliationRecord.create({
      data: {
        depositRequestId: deposit.id, provider: deposit.provider,
        status: decision === "CREDIT" ? "MATCHED" : "UNMATCHED",
        expectedAmount: deposit.amount, expectedCurrency: deposit.currencyCode,
        notes: `Admin review ${resolution.reviewResolution.toLowerCase()}: ${reason}`,
        performedByUserId: adminUserId,
      },
    });
    await writeAuditLog({
      userId: adminUserId,
      action: decision === "CREDIT" ? "DEPOSIT_REVIEW_CREDITED" : "DEPOSIT_REVIEW_REJECTED",
      resource: "DEPOSIT_REQUEST", resourceId: deposit.id,
      description: decision === "CREDIT" ? "Reviewed deposit credited" : "Reviewed deposit rejected",
      metadata: { depositId: deposit.id, amount: deposit.amount.toString(), currency: deposit.currencyCode, reason },
    }, tx);

    return { depositId: updated.id, status: updated.status, reviewResolution: updated.reviewResolution, credited: decision === "CREDIT" };
};
