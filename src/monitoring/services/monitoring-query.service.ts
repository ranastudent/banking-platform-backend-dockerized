import type { Prisma } from "@prisma/client";
import type { z } from "zod";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { listMonitoringEventsSchema } from "../schemas/monitoring-event.schema";

const EVENT_SELECT = {
  id: true, eventType: true, status: true, source: true, occurredAt: true,
  receivedAt: true, processedAt: true, attempts: true, lastError: true, payload: true,
  transaction: { select: { id: true, reference: true, type: true, status: true, amount: true, currencyCode: true } },
  account: { select: { id: true, accountNumber: true } },
  user: { select: { id: true, name: true, email: true } },
  _count: { select: { anomalyResults: true, alerts: true } },
} satisfies Prisma.MonitoringEventSelect;

export const listMonitoringEvents = async (filters: z.infer<typeof listMonitoringEventsSchema>) => {
  const { page, limit, status, eventType, search } = filters;
  const where: Prisma.MonitoringEventWhereInput = {
    ...(status ? { status } : {}),
    ...(eventType ? { eventType } : {}),
    ...(search
      ? {
          OR: [
            { transaction: { is: { reference: { contains: search, mode: "insensitive" } } } },
            { account: { is: { accountNumber: { contains: search } } } },
            { user: { is: { email: { contains: search, mode: "insensitive" } } } },
          ],
        }
      : {}),
  };
  const [items, total, byStatus] = await Promise.all([
    prisma.monitoringEvent.findMany({
      where, select: EVENT_SELECT,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit, take: limit,
    }),
    prisma.monitoringEvent.count({ where }),
    prisma.monitoringEvent.groupBy({ by: ["status"], _count: { _all: true } }),
  ]);
  return {
    items,
    summary: Object.fromEntries(byStatus.map((row) => [row.status, row._count._all])),
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
};

export const getMonitoringEvent = async (eventId: string) => {
  const event = await prisma.monitoringEvent.findUnique({
    where: { id: eventId },
    select: {
      ...EVENT_SELECT,
      processingLogs: {
        orderBy: { createdAt: "desc" }, take: 10,
        select: { id: true, attempt: true, outcome: true, errorMessage: true, startedAt: true, completedAt: true },
      },
      anomalyResults: {
        orderBy: { createdAt: "desc" }, take: 20,
        select: { id: true, detectionType: true, severity: true, score: true, observedValue: true, expectedValue: true, explanation: true },
      },
      alerts: {
        orderBy: { createdAt: "desc" }, take: 20,
        select: { id: true, title: true, severity: true, status: true, createdAt: true },
      },
    },
  });
  if (!event) throw new AppError("Monitoring event not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  return event;
};
