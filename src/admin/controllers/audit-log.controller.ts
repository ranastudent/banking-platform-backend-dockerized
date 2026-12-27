import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  getAdminAuditLogById,
  getAdminAuditLogs,
  exportAdminAuditLogs,
} from "../services/audit-log.service";
import { auditLogFilterSchema } from "../services/audit-log.filters";
import { writeAuditLog } from "../../audit/audit.service";

const parseFilters = (req: Request) => {
  // Empty query values mean "no filter".
  const given = Object.fromEntries(Object.entries(req.query).filter(([, value]) => value !== ""));
  const parsed = auditLogFilterSchema.safeParse(given);
  if (!parsed.success) throw new AppError("Invalid audit log filter", 400, ErrorCode.BAD_REQUEST);
  return parsed.data;
};

export const exportAuditLogs = async (req: Request, res: Response): Promise<void> => {
  const filters = parseFilters(req);
  const { csv, count } = await exportAdminAuditLogs(filters);
  await writeAuditLog({
    userId: req.user!.id, action: "AUDIT_LOG_EXPORTED", resource: "AUDIT_LOG",
    description: `Exported ${count} audit log rows.`, metadata: { count, filters },
    ipAddress: req.ip, userAgent: req.get("user-agent"), requestId: req.requestId,
  });
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", 'attachment; filename="audit-log.csv"');
  res.status(200).send("\uFEFF" + csv);
};

export const getAuditLogs = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const rawPage = req.query.page;
  const rawLimit = req.query.limit;

  const page =
    typeof rawPage === "string" && rawPage.trim() !== ""
      ? Number(rawPage)
      : 1;

  const limit =
    typeof rawLimit === "string" && rawLimit.trim() !== ""
      ? Number(rawLimit)
      : 20;

  if (!Number.isInteger(page) || page < 1) {
    throw new AppError(
      "Page must be a positive integer",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError(
      "Limit must be between 1 and 100",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const result = await getAdminAuditLogs(page, limit, parseFilters(req));

  res.status(200).json({
    success: true,
    data: result,
    requestId: req.requestId,
  });
};

export const getAuditLog = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const auditLogId = req.params.auditLogId;

  if (
    typeof auditLogId !== "string" ||
    auditLogId.trim() === ""
  ) {
    throw new AppError(
      "Audit log ID is required",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const auditLog = await getAdminAuditLogById(auditLogId);

  res.status(200).json({
    success: true,
    data: {
      auditLog,
    },
    requestId: req.requestId,
  });
};