import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { auditLogWhere, toCsv, type AuditLogFilters } from "./audit-log.filters";

const SAFE_AUDIT_LOG_SELECT = {
  id: true,
  userId: true,
  action: true,
  entityType: true,
  entityId: true,
  description: true,
  ipAddress: true,
  userAgent: true,
  requestId: true,
  metadata: true,
  success: true,
  failureReason: true,
  createdAt: true,
  user: {
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      status: true,
    },
  },
} as const;

export const getAdminAuditLogs = async (
  page: number,
  limit: number,
  filters: AuditLogFilters = {},
) => {
  const where = auditLogWhere(filters);
  const skip = (page - 1) * limit;

  const [auditLogs, total] = await prisma.$transaction([
    prisma.auditLog.findMany({
      where,
      skip,
      take: limit,
      orderBy: {
        createdAt: "desc",
      },
      select: SAFE_AUDIT_LOG_SELECT,
    }),

    prisma.auditLog.count({ where }),
  ]);

  return {
    auditLogs,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
};

export const getAdminAuditLogById = async (
  auditLogId: string,
) => {
  const auditLog = await prisma.auditLog.findUnique({
    where: {
      id: auditLogId,
    },
    select: SAFE_AUDIT_LOG_SELECT,
  });

  if (!auditLog) {
    throw new AppError(
      "Audit log not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  return auditLog;
};

export const EXPORT_LIMIT = 5000;

export const exportAdminAuditLogs = async (filters: AuditLogFilters = {}) => {
  const logs = await prisma.auditLog.findMany({
    where: auditLogWhere(filters), orderBy: { createdAt: "desc" }, take: EXPORT_LIMIT, select: SAFE_AUDIT_LOG_SELECT,
  });
  const csv = toCsv([
    ["Time", "Actor name", "Actor email", "Actor role", "Action", "Entity", "Entity ID", "Description", "Success", "IP address", "Details"],
    ...logs.map((log) => [
      log.createdAt.toISOString(), log.user?.name, log.user?.email, log.user?.role, log.action, log.entityType,
      log.entityId, log.description, log.success, log.ipAddress, log.metadata,
    ]),
  ]);
  return { csv, count: logs.length };
};
