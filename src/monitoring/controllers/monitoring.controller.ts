import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { z } from "zod";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  ingestMonitoringEventSchema,
  listMonitoringEventsSchema,
  monitoringEventIdSchema,
} from "../schemas/monitoring-event.schema";
import { ingestMonitoringEvent } from "../services/monitoring-event.service";
import { processMonitoringEvent } from "../services/monitoring-processing.service";
import { getMonitoringEvent, listMonitoringEvents } from "../services/monitoring-query.service";
import { requireRouteParam } from "./route-param";

const parse = <S extends z.ZodTypeAny>(schema: S, value: unknown): z.infer<S> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join(".");
    throw new AppError(
      issue ? `${field ? `${field}: ` : ""}${issue.message}` : "Invalid request",
      400,
      ErrorCode.VALIDATION_ERROR,
    );
  }
  return parsed.data;
};

/** A link to a record that does not exist is the caller's mistake, not a server error. */
const assertReferencesExist = async (input: { transactionId?: string; accountId?: string; userId?: string }) => {
  const checks = [
    [input.transactionId, "Transaction", (id: string) => prisma.transaction.count({ where: { id } })],
    [input.accountId, "Account", (id: string) => prisma.account.count({ where: { id } })],
    [input.userId, "User", (id: string) => prisma.user.count({ where: { id } })],
  ] as const;
  for (const [id, label, count] of checks) {
    if (id && (await count(id)) === 0) throw new AppError(`${label} not found`, 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
};

export const listEvents = async (req: Request, res: Response) => {
  const data = await listMonitoringEvents(parse(listMonitoringEventsSchema, req.query));
  res.status(200).json({ success: true, data, requestId: req.requestId });
};

export const getEvent = async (req: Request, res: Response) => {
  const id = parse(monitoringEventIdSchema, requireRouteParam(req, "eventId"));
  res.status(200).json({ success: true, data: await getMonitoringEvent(id), requestId: req.requestId });
};

export const ingestEvent = async (req: Request, res: Response) => {
  const input = parse(ingestMonitoringEventSchema, req.body ?? {});
  await assertReferencesExist(input);
  const result = await ingestMonitoringEvent({
    ...input,
    eventKey: input.eventKey ?? `manual:${randomUUID()}`,
    source: "manual",
  });
  res.status(202).json({ success: true, data: { eventId: result.event.id, status: result.event.status, duplicate: result.duplicate }, requestId: req.requestId });
};

export const retryEvent = async (req: Request, res: Response) => {
  const id = parse(monitoringEventIdSchema, requireRouteParam(req, "eventId"));
  await getMonitoringEvent(id); // 404 for an unknown ID
  const result = await processMonitoringEvent(id);
  res.status(200).json({ success: true, data: result, requestId: req.requestId });
};
