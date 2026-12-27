import { z } from "zod";

export const MONITORING_EVENT_STATUSES = ["PENDING", "PROCESSING", "PROCESSED", "FAILED", "DEAD_LETTER"] as const;

export const ingestMonitoringEventSchema = z
  .object({
    eventKey: z.string().trim().min(1).max(200).optional(),
    eventType: z.string().trim().min(1, "eventType is required").max(100),
    transactionId: z.string().uuid("transactionId must be a UUID").optional(),
    accountId: z.string().uuid("accountId must be a UUID").optional(),
    userId: z.string().uuid("userId must be a UUID").optional(),
    correlationId: z.string().max(200).optional(),
    occurredAt: z.string().datetime({ offset: true, message: "occurredAt must be an ISO date-time" }).optional(),
    payload: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

export const listMonitoringEventsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(MONITORING_EVENT_STATUSES).optional(),
  eventType: z.string().trim().max(100).optional(),
  search: z.string().trim().max(100).optional(),
});

export const monitoringEventIdSchema = z.string().uuid("Event ID must be a UUID");
