import { prisma } from "../../config/prisma";
import { env } from "../../config/env";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { enqueueMonitoringEvent } from "../../jobs/queues";
import type { MonitoringEventInput } from "../types/monitoring.types";
import { isPlainObject } from "../types/monitoring.types";

const db = prisma as any;

export const ingestMonitoringEvent = async (input: MonitoringEventInput) => {
  if (!input.eventKey?.trim() || !input.eventType?.trim() || !isPlainObject(input.payload)) {
    throw new AppError("eventKey, eventType and an object payload are required", 400, ErrorCode.VALIDATION_ERROR);
  }
  const existing = await db.monitoringEvent.findUnique({ where: { eventKey: input.eventKey } });
  const event = await db.monitoringEvent.upsert({
    where: { eventKey: input.eventKey },
    create: {
      eventKey: input.eventKey,
      eventType: input.eventType,
      schemaVersion: 1,
      transactionId: input.transactionId,
      accountId: input.accountId,
      userId: input.userId,
      correlationId: input.correlationId,
      source: input.source ?? "application",
      occurredAt: input.occurredAt ? new Date(input.occurredAt) : new Date(),
      payload: input.payload,
    },
    update: {},
  });
  if (event.status === "PENDING" || event.status === "FAILED") {
    await enqueueMonitoringEvent({ monitoringEventId: event.id });
  }
  return { event, duplicate: Boolean(existing) };
};

/** Transaction states that are worth an event. PENDING and PROCESSING are only steps on the way. */
export const MONITORED_TRANSACTION_STATUSES = [
  "COMPLETED", "ON_HOLD", "FAILED", "CANCELLED", "REJECTED", "REFUNDED",
] as const;

/** One event per transaction and state, whichever path notices it first. */
export const transactionEventKey = (transactionId: string, status: string) =>
  `transaction:${transactionId}:${status}`;

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string } | null)?.code === "P2002";

const ingestTransaction = async (transactionId: string, source: string, correlationId?: string) => {
  const transaction = await db.transaction.findUnique({
    where: { id: transactionId },
    include: {
      sourceAccount: { select: { id: true, userId: true } },
      destinationAccount: { select: { id: true, userId: true } },
    },
  });
  if (!transaction) throw new Error(`Transaction ${transactionId} not found`);
  // A deposit has no source account: it belongs to the receiving customer.
  const account = transaction.sourceAccount ?? transaction.destinationAccount;
  const input: MonitoringEventInput = {
    eventKey: transactionEventKey(transaction.id, transaction.status),
    eventType: `TRANSACTION_${transaction.status}`,
    transactionId: transaction.id,
    accountId: account?.id ?? undefined,
    userId: account?.userId ?? undefined,
    correlationId,
    source,
    occurredAt: transaction.updatedAt,
    payload: {
      reference: transaction.reference,
      amount: transaction.amount.toString(),
      currencyCode: transaction.currencyCode,
      status: transaction.status,
      type: transaction.type,
    },
  };
  try {
    return await ingestMonitoringEvent(input);
  } catch (error) {
    // The other path created the same event a moment ago.
    if (!isUniqueViolation(error)) throw error;
    return ingestMonitoringEvent(input);
  }
};

export const ingestCommittedTransaction = async (transactionId: string, outboxEventId: string) =>
  ingestTransaction(transactionId, "transaction-outbox", outboxEventId);

/**
 * Creates the missing events for recently changed transactions. It reads what is
 * already committed, so it covers every money flow (deposit, withdrawal,
 * exchange, held and external transfers) and can never make one of them fail.
 */
export const sweepTransactionsForMonitoring = async (batchSize = 100, settleMs?: number): Promise<number> => {
  const now = Date.now();
  const since = new Date(now - env.monitoring.lookbackHours * 60 * 60 * 1000);
  const until = new Date(now - (settleMs ?? env.monitoring.settleSeconds * 1000));
  const missing = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT t.id
    FROM transactions t
    WHERE t.updated_at >= ${since}
      AND t.updated_at <= ${until}
      AND t.status::text = ANY(${[...MONITORED_TRANSACTION_STATUSES]})
      AND NOT EXISTS (
        SELECT 1 FROM monitoring_events m
        WHERE m.transaction_id = t.id AND m.payload->>'status' = t.status::text
      )
    ORDER BY t.updated_at ASC
    LIMIT ${batchSize}
  `;

  let created = 0;
  for (const { id } of missing) {
    try {
      await ingestTransaction(id, "transaction-sweep");
      created += 1;
    } catch (error) {
      console.error("[monitoring] could not record transaction", {
        transactionId: id,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
  return created;
};
