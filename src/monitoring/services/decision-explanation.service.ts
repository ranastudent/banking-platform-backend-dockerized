import { randomUUID } from "node:crypto";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { extractReasonCodes, mapCustomerReasons, type Locale } from "./customer-reason-mapping.service";
import { recordDecisionTimelineWithClient } from "./decision-timeline.service";

const db = prisma as any;

const customerCopy = (decision: string, fundsMoved: boolean, phase: "PHASE32" | "PHASE33" | "SHARED", locale: Locale) => {
  const bn = locale === "bn";
  if (phase === "PHASE32" && decision === "CANCELLED") return {
    title: bn ? "নিরাপত্তা পর্যালোচনা সম্পন্ন" : "Security review completed",
    message: bn
      ? "পর্যালোচনার পর আগের অনুরোধটি বন্ধ করা হয়েছে। নতুন করে লেনদেন করতে চাইলে অনুগ্রহ করে নতুন অনুরোধ জমা দিন এবং OTP যাচাই সম্পন্ন করুন।"
      : "The original request was closed after review. If you still want to make this transfer, submit a new request and complete the required OTP verification.",
    actions: bn ? ["লেনদেনের ইতিহাস দেখুন", "নতুন লেনদেনের জন্য নতুন অনুরোধ জমা দিন"] : ["Review transaction history", "Submit a new transfer request if you still want to proceed"],
    securityStatus: "INFORMATIONAL",
  };
  if (phase === "PHASE33" && fundsMoved) return {
    title: bn ? "লেনদেন পর্যালোচনাধীন" : "Transaction review in progress",
    message: bn
      ? "আপনার লেনদেনের Ledger Posting হয়েছে। পরবর্তী নিরাপত্তা পর্যবেক্ষণে পর্যালোচনার প্রয়োজনীয় কার্যক্রম শনাক্ত হয়েছে। এই পর্যালোচনা নিজে থেকে লেনদেন বন্ধ বা বাতিল করে না।"
      : "Your transaction has ledger postings. Subsequent security monitoring identified activity that requires review. This alert does not itself mean the transaction was stopped or reversed.",
    actions: bn ? ["অ্যাকাউন্ট কার্যক্রম পরীক্ষা করুন", "লেনদেনটি আপনার না হলে সাপোর্টে যোগাযোগ করুন"] : ["Review your account activity", "Contact support if you do not recognize this transaction"],
    securityStatus: "UNDER_REVIEW",
  };
  if (decision === "ON_HOLD") return {
    title: bn ? "লেনদেন সাময়িকভাবে স্থগিত" : "Transfer temporarily on hold",
    message: bn
      ? "আপনার লেনদেন নিরাপত্তা যাচাইয়ের অপেক্ষায় আছে। এই লেনদেনের জন্য কোনো Ledger Posting পাওয়া যায়নি। যাচাই শেষ হলে আপনাকে জানানো হবে।"
      : "Your transfer is awaiting a security review. No ledger posting was found for this transaction. We will notify you when the review is complete.",
    actions: bn ? ["নিরাপত্তা যাচাই শেষ হওয়া পর্যন্ত অপেক্ষা করুন", "লেনদেনটি আপনার না হলে সাপোর্টে যোগাযোগ করুন"] : ["Wait for the security review", "Contact support if you did not initiate this transfer"],
    securityStatus: "UNDER_REVIEW",
  };
  if (decision === "NEEDS_VERIFICATION") return {
    title: bn ? "অতিরিক্ত যাচাই প্রয়োজন" : "Additional verification required",
    message: bn ? "লেনদেন চালিয়ে যেতে অতিরিক্ত যাচাই সম্পন্ন করতে হবে।" : "Additional verification is required before this transaction can proceed.",
    actions: bn ? ["অফিশিয়াল অ্যাপের মাধ্যমে যাচাই সম্পন্ন করুন"] : ["Complete verification through the official app"],
    securityStatus: "STEP_UP_REQUIRED",
  };
  if (decision === "REJECTED" || decision === "CANCELLED") return {
    title: bn ? "লেনদেন সম্পন্ন হয়নি" : "Transaction not completed",
    message: fundsMoved
      ? (bn ? "লেনদেনের Ledger Posting পাওয়া গেছে। ব্যালেন্সের অবস্থা নিশ্চিত করতে সাপোর্টে যোগাযোগ করুন।" : "Ledger postings exist for this transaction. Please contact support to confirm the balance status.")
      : (bn ? "লেনদেনটি সম্পন্ন হয়নি এবং কোনো Ledger Posting পাওয়া যায়নি।" : "Your transaction was not completed. No ledger posting was found for this transaction."),
    actions: bn ? ["আপনার ব্যালেন্স পরীক্ষা করুন", "প্রয়োজনে সাপোর্টে যোগাযোগ করুন"] : ["Check your available balance", "Contact support if the amount appears unavailable"],
    securityStatus: "REJECTED",
  };
  if (decision === "APPROVED") return {
    title: bn ? "নিরাপত্তা যাচাই অনুমোদিত" : "Security check approved",
    message: fundsMoved
      ? (bn ? "নিরাপত্তা যাচাই অনুমোদিত হয়েছে এবং লেনদেনের Ledger Posting পাওয়া গেছে।" : "The security check was approved and ledger postings are recorded for this transaction.")
      : (bn ? "নিরাপত্তা যাচাই অনুমোদিত হয়েছে। লেনদেনের চূড়ান্ত অবস্থা আপনার Transaction History-তে দেখুন।" : "The security check was approved. Check your transaction history for the final transaction status."),
    actions: bn ? ["লেনদেনের ইতিহাস দেখুন"] : ["View transaction history"],
    securityStatus: "APPROVED",
  };
  return {
    title: bn ? "লেনদেনের অবস্থা হালনাগাদ" : "Transaction status updated",
    message: fundsMoved
      ? (bn ? "লেনদেনের Ledger Posting পাওয়া গেছে। বর্তমান অবস্থা Transaction History-তে দেখুন।" : "Ledger postings are recorded. Review transaction history for the current status.")
      : (bn ? "আপনার লেনদেন প্রক্রিয়াধীন। অবস্থা পরিবর্তন হলে আপনাকে জানানো হবে।" : "Your transaction is being processed. We will update you when its status changes."),
    actions: bn ? ["লেনদেনের ইতিহাস দেখুন"] : ["Check transaction history"],
    securityStatus: "INFORMATIONAL",
  };
};


export const createDecisionExplanationWithClient = async (client: any, input: {
  transactionId: string; customerId: string; phase: "PHASE32" | "PHASE33" | "SHARED";
  source: string; decision: string; riskAnalysisId?: string; monitoringEventId?: string; fraudAlertId?: string;
  locale?: Locale; reasons?: unknown; actorType?: string; actorId?: string;
}) => {
  const locale: Locale = input.locale === "bn" ? "bn" : "en";
  // Serialize decision version allocation per transaction to prevent two
  // concurrent producers from creating competing ACTIVE versions.
  if (typeof client.$queryRaw === "function") {
    await client.$queryRaw`SELECT id FROM transactions WHERE id = ${input.transactionId}::uuid FOR UPDATE`;
  }
  const duplicateWhere: any = {
    transactionId: input.transactionId, phase: input.phase, source: input.source, decision: input.decision,
    status: "ACTIVE",
  };
  if (input.fraudAlertId) duplicateWhere.fraudAlertId = input.fraudAlertId;
  else if (input.riskAnalysisId) duplicateWhere.riskAnalysisId = input.riskAnalysisId;
  const duplicate = await client.transactionDecisionExplanation.findFirst({ where: duplicateWhere });
  if (duplicate) return duplicate;

  const [transaction, ledgerEntries, previous, riskAnalysis, providerRecord] = await Promise.all([
    client.transaction.findUnique({ where: { id: input.transactionId }, select: {
      id: true, status: true, reference: true, type: true, amount: true, currencyCode: true,
      sourceAccountId: true, destinationAccountId: true, createdAt: true, metadata: true,
    } }),
    client.ledgerEntry.findMany({ where: { transactionId: input.transactionId }, select: { accountId: true, entryType: true, amount: true } }),
    client.transactionDecisionExplanation.findFirst({ where: { transactionId: input.transactionId }, orderBy: { decisionVersion: "desc" } }),
    input.riskAnalysisId ? client.riskAnalysis.findUnique({ where: { id: input.riskAnalysisId }, select: { reasons: true } }) : null,
    client.externalProviderTransaction.findUnique({ where: { transactionId: input.transactionId }, select: { status: true } }).catch(() => null),
  ]);
  if (!transaction) throw new AppError("Transaction not found", 404, ErrorCode.RESOURCE_NOT_FOUND);

  const reasons = input.reasons ?? riskAnalysis?.reasons;
  const fundsDebited = transaction.status === "COMPLETED" && ledgerEntries.some((entry: any) =>
    entry.entryType === "DEBIT" && entry.accountId === transaction.sourceAccountId);
  const fundsCredited = Boolean(transaction.destinationAccountId) && ledgerEntries.some((entry: any) =>
    entry.entryType === "CREDIT" && entry.accountId === transaction.destinationAccountId);
  const externalReserved = transaction.type === "EXTERNAL_TRANSFER" &&
    providerRecord?.status === "PROCESSING" && transaction.status === "PROCESSING";
  const fundsMoved = transaction.status === "COMPLETED" && (fundsDebited || fundsCredited);
  const copy = customerCopy(input.decision, fundsMoved, input.source === "PHASE33_MONITORING" ? "PHASE33" : "PHASE32", locale);
  const version = (previous?.decisionVersion ?? 0) + 1;
  if (previous?.status === "ACTIVE") await client.transactionDecisionExplanation.update({ where: { id: previous.id }, data: { status: "SUPERSEDED" } });

  const customerReasons = mapCustomerReasons(reasons, locale);
  const explanation = await client.transactionDecisionExplanation.create({
    data: {
      transactionId: input.transactionId, customerId: input.customerId, phase: input.phase,
      source: input.source, decision: input.decision, decisionVersion: version,
      riskAnalysisId: input.riskAnalysisId, monitoringEventId: input.monitoringEventId, fraudAlertId: input.fraudAlertId,
      customerTitle: copy.title, customerMessage: copy.message,
      // Internal codes stay in the database and are never selected by customer APIs.
      reasonCodes: extractReasonCodes(reasons),
      customerReasons,
      messageVersion: 1,
      securityStatus: copy.securityStatus,
      requiredActions: copy.actions,
      transactionImpact: {
        transactionStatus: transaction.status,
        ledgerEntryCount: ledgerEntries.length,
        fundsMovementConfirmed: fundsMoved,
        fundsDebited: transaction.status === "COMPLETED" && fundsDebited,
        fundsCredited,
        fundsReserved: externalReserved,
        fundsReleased: transaction.type === "EXTERNAL_TRANSFER" && providerRecord?.status === "FAILED",
        fundsReversed: transaction.status === "REFUNDED",
        reference: transaction.reference,
        amount: transaction.amount.toString(),
        currencyCode: transaction.currencyCode,
        transactionType: transaction.type,
      },
      publicReference: `DEC-${randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`,
      locale,
    },
  });
  await recordDecisionTimelineWithClient(client, {
    transactionId: input.transactionId, customerId: input.customerId,
    eventType: "TRANSACTION_INITIATED",
    publicTitle: locale === "bn" ? "লেনদেনের অনুরোধ জমা হয়েছে" : "Transaction request submitted",
    publicMessage: locale === "bn" ? "আপনার লেনদেনের অনুরোধ গ্রহণ করা হয়েছে।" : "Your transaction request has been received.",
    internalDetails: { transactionReference: transaction.reference, transactionType: transaction.type },
    actorType: "CUSTOMER", actorId: input.customerId,
  });
  await recordDecisionTimelineWithClient(client, {
    transactionId: input.transactionId, customerId: input.customerId,
    eventType: "RISK_DECISION_CREATED",
    publicTitle: copy.title, publicMessage: copy.message,
    internalDetails: { phase: input.phase, source: input.source, decision: input.decision, riskAnalysisId: input.riskAnalysisId ?? null },
    actorType: input.actorType ?? "SYSTEM", actorId: input.actorId,
    decisionExplanationId: explanation.id,
  });
  if (input.source === "MANUAL_REVIEW") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "MANUAL_DECISION",
      publicTitle: copy.title,
      publicMessage: copy.message,
      internalDetails: { decision: input.decision, reviewerId: input.actorId ?? null },
      actorType: input.actorType ?? "ADMIN", actorId: input.actorId,
      decisionExplanationId: explanation.id,
    });
  }
  if (transaction.status === "CANCELLED") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "TRANSACTION_CANCELLED",
      publicTitle: locale === "bn" ? "লেনদেনের অনুরোধ বন্ধ করা হয়েছে" : "Transaction request closed",
      publicMessage: locale === "bn" ? "এই লেনদেনের অনুরোধটি বন্ধ করা হয়েছে।" : "This transaction request has been closed.",
      internalDetails: { source: input.source },
    });
  }
  if (transaction.status === "COMPLETED") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "TRANSACTION_COMPLETED",
      publicTitle: locale === "bn" ? "লেনদেন সম্পন্ন হয়েছে" : "Transaction completed",
      publicMessage: locale === "bn" ? "আপনার লেনদেন সম্পন্ন হয়েছে।" : "Your transaction has been completed.",
      internalDetails: { ledgerEntryCount: ledgerEntries.length },
    });
  } else if (transaction.status === "ON_HOLD") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "REVIEW_STARTED",
      publicTitle: locale === "bn" ? "নিরাপত্তা পর্যালোচনা শুরু হয়েছে" : "Security review started",
      publicMessage: locale === "bn" ? "আপনার লেনদেন নিরাপত্তা যাচাইয়ের জন্য পর্যালোচনাধীন।" : "Your transaction is under security review.",
      internalDetails: { riskAnalysisId: input.riskAnalysisId ?? null },
    });
  }
  if (externalReserved) {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "FUNDS_RESERVED",
      publicTitle: locale === "bn" ? "অর্থ সাময়িকভাবে সংরক্ষিত" : "Funds temporarily reserved",
      publicMessage: locale === "bn" ? "প্রদানকারী প্রতিষ্ঠানের নিশ্চিতকরণ না পাওয়া পর্যন্ত অর্থ সাময়িকভাবে সংরক্ষিত থাকবে।" : "Funds remain reserved while the external provider confirms the payout.",
      internalDetails: { providerStatus: providerRecord?.status },
    });
  }
  if (transaction.status === "COMPLETED" && transaction.type === "EXTERNAL_TRANSFER") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "FUNDS_SETTLED",
      publicTitle: locale === "bn" ? "বাহ্যিক প্রদানকারী লেনদেন নিশ্চিত করেছে" : "External payout settled",
      publicMessage: locale === "bn" ? "বাহ্যিক প্রদানকারী লেনদেনটি সম্পন্ন করেছে।" : "The external provider confirmed the payout.",
      internalDetails: { providerStatus: providerRecord?.status },
    });
  }
  if (transaction.status === "FAILED" && transaction.type === "EXTERNAL_TRANSFER") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "FUNDS_RELEASED",
      publicTitle: locale === "bn" ? "অর্থ ফেরত দেওয়া হয়েছে" : "Funds released",
      publicMessage: locale === "bn" ? "ব্যর্থ লেনদেনের সংরক্ষিত অর্থ আপনার উপলভ্য ব্যালেন্সে ফেরত দেওয়া হয়েছে।" : "Reserved funds from the failed transfer were returned to your available balance.",
      internalDetails: { providerStatus: providerRecord?.status },
    });
  }
  if (transaction.status === "FAILED") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "TRANSACTION_FAILED",
      publicTitle: locale === "bn" ? "লেনদেন ব্যর্থ হয়েছে" : "Transaction failed",
      publicMessage: locale === "bn" ? "লেনদেনটি সম্পন্ন হয়নি। লেনদেনের বর্তমান অবস্থা ও ব্যালেন্স পরীক্ষা করুন।" : "The transaction was not completed. Review its status and your available balance.",
      internalDetails: { ledgerEntryCount: ledgerEntries.length },
    });
  }
  if (transaction.status === "REFUNDED") {
    await recordDecisionTimelineWithClient(client, {
      transactionId: input.transactionId, customerId: input.customerId,
      eventType: "FUNDS_REVERSED",
      publicTitle: locale === "bn" ? "লেনদেনের অর্থ ফেরত হয়েছে" : "Transaction reversed",
      publicMessage: locale === "bn" ? "লেনদেনটি ফেরত/বাতিল করা হয়েছে।" : "The transaction has been reversed.",
    });
  }
  return explanation;
};

export const createDecisionExplanation = async (input: Parameters<typeof createDecisionExplanationWithClient>[1]) =>
  db.$transaction((tx: any) => createDecisionExplanationWithClient(tx, input));

const safeDecisionSelect = {
  id: true, reasonCodes: true, publicReference: true, phase: true, source: true, decision: true, securityStatus: true, status: true,
  customerTitle: true, customerMessage: true, customerReasons: true, requiredActions: true,
  transactionImpact: true, decisionAt: true, createdAt: true, locale: true, decisionVersion: true,
  transaction: { select: { reference: true, type: true, status: true, amount: true, currencyCode: true, createdAt: true, metadata: true, sourceAccountId: true, sourceAccount: { select: { userId: true } }, destinationAccount: { select: { accountNumber: true } } } },
};

export const listCustomerDecisionExplanations = async (customerId: string, params: {
  page?: number; limit?: number; search?: string; from?: Date; to?: Date; decision?: string; status?: string; transactionType?: string; sort?: "asc" | "desc"; locale?: Locale;
} = {}) => {
  const page = Math.max(1, params.page ?? 1);
  const limit = Math.min(50, Math.max(1, params.limit ?? 20));
  const where: any = { customerId };
  if (params.search) where.publicReference = { contains: params.search.trim(), mode: "insensitive" };
  if (params.from || params.to) where.createdAt = { ...(params.from ? { gte: params.from } : {}), ...(params.to ? { lte: params.to } : {}) };
  if (params.decision) where.decision = params.decision;
  if (params.status) where.securityStatus = params.status;
  if (params.transactionType) where.transaction = { is: { type: params.transactionType } };
  const [items, total] = await Promise.all([
    db.transactionDecisionExplanation.findMany({ where, orderBy: { createdAt: params.sort ?? "desc" }, skip: (page - 1) * limit, take: limit, select: safeDecisionSelect }),
    db.transactionDecisionExplanation.count({ where }),
  ]);
  return { items: items.map((item: any) => toCustomerDecision(item, params.locale)), pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

const toCustomerDecision = (item: any, requestedLocale?: Locale) => {
  const tx = item.transaction;
  const locale: Locale = requestedLocale ?? (item.locale === "bn" ? "bn" : "en");
  const recipient = tx?.destinationAccount?.accountNumber;
  const metadataRecipient = tx?.metadata && typeof tx.metadata === "object" && typeof tx.metadata.recipientMasked === "string"
    ? tx.metadata.recipientMasked : null;
  const impact = item.transactionImpact && typeof item.transactionImpact === "object" ? item.transactionImpact : {};
  const localizedCopy = customerCopy(
    item.decision,
    Boolean((impact as any).fundsMovementConfirmed),
    item.source === "PHASE33_MONITORING" ? "PHASE33" : "PHASE32",
    locale,
  );
  return {
    publicReference: item.publicReference, phase: item.phase, decision: item.decision,
    securityStatus: item.securityStatus, status: item.status,
    customerTitle: localizedCopy.title, customerMessage: localizedCopy.message,
    customerReasons: extractReasonCodes(item.reasonCodes).length === 0 && item.securityStatus === "APPROVED"
      ? []
      : mapCustomerReasons(item.reasonCodes, locale),
    requiredActions: localizedCopy.actions,
    transaction: {
      reference: tx?.reference, type: tx?.type, status: tx?.status,
      amount: tx?.amount?.toString?.() ?? null, currency: tx?.currencyCode,
      recipient: typeof recipient === "string" ? `****${recipient.slice(-4)}` : metadataRecipient,
      createdAt: tx?.createdAt,
    },
    transactionImpact: item.transactionImpact,
    decisionAt: item.decisionAt, createdAt: item.createdAt, locale: item.locale,
    decisionVersion: item.decisionVersion,
  };
};

const ownedDecision = async (customerId: string, reference: string) => {
  const item = await db.transactionDecisionExplanation.findFirst({
    where: { publicReference: reference, customerId },
    select: { ...safeDecisionSelect, id: true, transactionId: true },
  });
  if (!item) throw new AppError("Decision explanation not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  return item;
};

export const getCustomerDecisionDetails = async (customerId: string, reference: string, locale?: Locale) =>
  toCustomerDecision(await ownedDecision(customerId, reference), locale);

export const getCustomerDecisionTimeline = async (customerId: string, reference: string, locale: Locale = "en") => {
  const item = await ownedDecision(customerId, reference);
  const events = await db.transactionDecisionTimeline.findMany({
    where: { transactionId: item.transactionId, customerId },
    orderBy: { occurredAt: "asc" },
    select: { eventType: true, publicTitle: true, publicMessage: true, occurredAt: true },
  });
  if (locale !== "bn") return events;
  const translations: Record<string, { title: string; message: string }> = {
    TRANSACTION_INITIATED: { title: "লেনদেনের অনুরোধ জমা হয়েছে", message: "আপনার লেনদেনের অনুরোধ গ্রহণ করা হয়েছে।" },
    RISK_DECISION_CREATED: { title: "নিরাপত্তা সিদ্ধান্ত তৈরি হয়েছে", message: "আপনার লেনদেনের নিরাপত্তা অবস্থা হালনাগাদ হয়েছে।" },
    TRANSACTION_COMPLETED: { title: "লেনদেন সম্পন্ন হয়েছে", message: "আপনার লেনদেন সম্পন্ন হয়েছে।" },
    REVIEW_STARTED: { title: "নিরাপত্তা পর্যালোচনা শুরু হয়েছে", message: "আপনার লেনদেন নিরাপত্তা যাচাইয়ের জন্য পর্যালোচনাধীন।" },
    FUNDS_RESERVED: { title: "অর্থ সাময়িকভাবে সংরক্ষিত", message: "প্রদানকারী প্রতিষ্ঠানের নিশ্চিতকরণ না পাওয়া পর্যন্ত অর্থ সাময়িকভাবে সংরক্ষিত থাকবে।" },
    FUNDS_RELEASED: { title: "অর্থ ফেরত দেওয়া হয়েছে", message: "সংরক্ষিত অর্থ আপনার উপলভ্য ব্যালেন্সে ফেরত দেওয়া হয়েছে।" },
    FUNDS_SETTLED: { title: "বাহ্যিক প্রদানকারী লেনদেন নিশ্চিত করেছে", message: "বাহ্যিক প্রদানকারী লেনদেনটি সম্পন্ন করেছে।" },
    FUNDS_REVERSED: { title: "লেনদেনের অর্থ ফেরত হয়েছে", message: "লেনদেনটি ফেরত/বাতিল করা হয়েছে।" },
    TRANSACTION_FAILED: { title: "লেনদেন ব্যর্থ হয়েছে", message: "লেনদেনটি সম্পন্ন হয়নি। লেনদেনের বর্তমান অবস্থা ও ব্যালেন্স পরীক্ষা করুন।" },
    TRANSACTION_CANCELLED: { title: "লেনদেনের অনুরোধ বন্ধ করা হয়েছে", message: "এই লেনদেনের অনুরোধটি বন্ধ করা হয়েছে।" },
    MANUAL_DECISION: { title: "নিরাপত্তা পর্যালোচনার সিদ্ধান্ত", message: "নিরাপত্তা পর্যালোচনার পর সিদ্ধান্ত হালনাগাদ হয়েছে।" },
    CUSTOMER_SECURITY_CONFIRMATION: { title: "আপনার নিরাপত্তা নিশ্চিতকরণ গ্রহণ করা হয়েছে", message: "আপনার দেওয়া তথ্য সংরক্ষণ করা হয়েছে।" },
  };
  return events.map((event: any) => ({
    ...event,
    publicTitle: translations[event.eventType]?.title ?? event.publicTitle,
    publicMessage: translations[event.eventType]?.message ?? event.publicMessage,
  }));
};

export const getCustomerDecisionImpact = async (customerId: string, reference: string) => {
  const item = await ownedDecision(customerId, reference);
  const ledgerEntries = await db.ledgerEntry.findMany({
    where: { transactionId: item.transactionId },
    select: { accountId: true, entryType: true, amount: true, createdAt: true },
  });
  const tx = await db.transaction.findUnique({ where: { id: item.transactionId }, select: { status: true, type: true, sourceAccountId: true, destinationAccountId: true } });
  return {
    transactionStatus: tx?.status,
    fundsDebited: tx?.status === "COMPLETED" && ledgerEntries.some((x: any) => x.entryType === "DEBIT" && x.accountId === tx.sourceAccountId),
    fundsCredited: Boolean(tx?.destinationAccountId) && ledgerEntries.some((x: any) => x.entryType === "CREDIT" && x.accountId === tx.destinationAccountId),
    fundsReserved: tx?.type === "EXTERNAL_TRANSFER" && tx?.status === "PROCESSING",
    fundsReleased: tx?.status === "FAILED" && tx?.type === "EXTERNAL_TRANSFER",
    fundsReversed: tx?.status === "REFUNDED",
    ledgerEntryCount: ledgerEntries.length,
  };
};

export const getCustomerDecisionSummary = async (customerId: string) => {
  const rows = await db.transactionDecisionExplanation.groupBy({
    by: ["securityStatus"], where: { customerId, status: "ACTIVE" }, _count: { _all: true },
  });
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.securityStatus] = row._count._all;
  const totalDecisions = Object.values(counts).reduce((a, b) => a + b, 0);
  return {
    totalDecisions,
    approved: counts.APPROVED ?? 0,
    underReview: counts.UNDER_REVIEW ?? 0,
    stepUpRequired: counts.STEP_UP_REQUIRED ?? 0,
    blocked: (counts.BLOCKED ?? 0) + (counts.REJECTED ?? 0),
    informational: counts.INFORMATIONAL ?? 0,
  };
};

export const submitCustomerDecisionConfirmation = async (customerId: string, reference: string, confirmation: "INITIATED" | "NOT_INITIATED", assertionNote?: string) => {
  const item = await ownedDecision(customerId, reference);
  if (!["UNDER_REVIEW", "BLOCKED", "REJECTED", "STEP_UP_REQUIRED"].includes(item.securityStatus)) {
    throw new AppError("This decision does not require a security confirmation", 409, ErrorCode.CONFLICT);
  }
  const existing = await db.decisionCustomerConfirmation.findUnique({
    where: { customerId_decisionExplanationId: { customerId, decisionExplanationId: item.id } },
  });
  if (existing) throw new AppError("You have already submitted a confirmation for this decision", 409, ErrorCode.CONFLICT);
  return db.$transaction(async (tx: any) => {
    const row = await tx.decisionCustomerConfirmation.create({
      data: { customerId, decisionExplanationId: item.id, confirmation, assertionNote: assertionNote?.slice(0, 500) },
    });
    await recordDecisionTimelineWithClient(tx, {
      transactionId: item.transactionId, customerId, eventType: "CUSTOMER_SECURITY_CONFIRMATION",
      publicTitle: confirmation === "INITIATED" ? "You confirmed this transaction" : "You reported an unrecognized transaction",
      publicMessage: confirmation === "INITIATED"
        ? "Your confirmation was recorded."
        : "Your report was received. We have started a security review.",
      internalDetails: { confirmation, assertionNote: assertionNote ?? null },
      actorType: "CUSTOMER", actorId: customerId, decisionExplanationId: item.id,
    });
    if (confirmation === "NOT_INITIATED") {
      const incident = await tx.customerSecurityIncident.create({
        data: {
          customerId, transactionId: item.transactionId, decisionExplanationId: item.id,
          incidentReference: `SEC-${randomUUID().replace(/-/g, "").slice(0, 14).toUpperCase()}`,
          description: assertionNote?.slice(0, 1000),
        },
      });
      const securityAlert = await tx.fraudAlert.create({
        data: {
          dedupeKey: `customer-security-incident:${incident.id}`,
          transactionId: item.transactionId,
          accountId: item.transaction.sourceAccountId,
          userId: customerId,
          source: "MANUAL_REVIEW",
          severity: "CRITICAL",
          status: "OPEN",
          title: "Customer reported an unrecognized transaction",
          description: "The customer asserted that they did not initiate this transaction. Analyst investigation is required.",
          evidence: { incidentReference: incident.incidentReference, customerAssertion: "NOT_INITIATED" },
        },
      });
      await tx.fraudAlertAudit.create({
        data: {
          fraudAlertId: securityAlert.id, action: "ALERT_CREATED", toStatus: "OPEN",
          comment: "Created from a customer security incident report.",
        },
      });
      // Revoke refresh sessions; do not silently disable the account or alter ledger state.
      await tx.refreshToken.updateMany({ where: { userId: customerId, revokedAt: null }, data: { revokedAt: new Date() } });
      const securityReviewers = await tx.user.findMany({
        where: { role: { in: ["ADMIN", "RISK_ANALYST"] }, status: "ACTIVE" },
        select: { id: true },
      });
      if (securityReviewers.length) {
        await tx.notification.createMany({
          data: securityReviewers.map((reviewer: any) => ({
            userId: reviewer.id, type: "SECURITY", title: "Customer reported an unrecognized transaction",
            message: `A customer security incident ${incident.incidentReference} requires review.`,
            channel: "IN_APP", status: "SENT",
            dedupeKey: `security-incident-review-${incident.id}-${reviewer.id}`,
            metadata: { incidentReference: incident.incidentReference, transactionId: item.transactionId },
          })),
          skipDuplicates: true,
        });
      }
      await tx.notification.create({
        data: {
          userId: customerId, type: "SECURITY", title: "Security incident received",
          message: "We received your report. Refresh sessions have been revoked; your current access session may remain active until its short expiry. Please follow the account security instructions and contact support if needed.",
          channel: "IN_APP", status: "SENT", dedupeKey: `security-incident-${incident.id}`,
          metadata: { incidentReference: incident.incidentReference, transactionReference: item.transaction.reference },
        },
      });
      await writeAuditLog({
        userId: customerId, action: "CUSTOMER_REPORTED_UNRECOGNIZED_TRANSACTION",
        resource: "TRANSACTION", resourceId: item.transactionId,
        description: "Customer reported a transaction as not initiated by them.",
        metadata: { incidentReference: incident.incidentReference, decisionReference: reference },
      }, tx);
      return { confirmation: row, incidentReference: incident.incidentReference, refreshSessionsRevoked: true };
    }
    return { confirmation: row, refreshSessionsRevoked: false };
  });
};

export const submitDecisionAppeal = async (customerId: string, reference: string, reason: string, description?: string) => {
  const item = await ownedDecision(customerId, reference);
  const existing = await db.decisionAppeal.findFirst({ where: { customerId, decisionExplanationId: item.id } });
  if (existing) throw new AppError("An appeal has already been submitted for this decision", 409, ErrorCode.CONFLICT);
  if (!["UNDER_REVIEW", "BLOCKED", "REJECTED", "STEP_UP_REQUIRED"].includes(item.securityStatus)) {
    throw new AppError("This decision is not currently eligible for an appeal", 409, ErrorCode.CONFLICT);
  }
  return db.$transaction(async (tx: any) => {
    const appeal = await tx.decisionAppeal.create({
      data: {
        customerId, decisionExplanationId: item.id, reason: reason.slice(0, 120),
        description: description?.slice(0, 2000),
        caseReference: `APL-${randomUUID().replace(/-/g, "").slice(0, 14).toUpperCase()}`,
      },
    });
    await writeAuditLog({
      userId: customerId, action: "DECISION_APPEAL_SUBMITTED", resource: "TRANSACTION",
      resourceId: item.transactionId, description: "Customer submitted an appeal for a transaction security decision.",
      metadata: { caseReference: appeal.caseReference, decisionReference: reference },
    }, tx);
    return appeal;
  });
};

export const listCustomerDecisionAppeals = async (customerId: string, reference: string) => {
  const item = await ownedDecision(customerId, reference);
  return db.decisionAppeal.findMany({
    where: { customerId, decisionExplanationId: item.id },
    orderBy: { createdAt: "desc" },
    select: { caseReference: true, reason: true, description: true, status: true, reviewerComment: true, reviewedAt: true, createdAt: true },
  });
};
