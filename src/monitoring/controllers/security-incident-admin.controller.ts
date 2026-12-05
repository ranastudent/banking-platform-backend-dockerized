import type { Request, Response } from "express";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { writeAuditLog } from "../../audit/audit.service";
const db = prisma as any;

export const listCustomerSecurityIncidents = async (req: Request, res: Response) => {
  const page = Math.max(1, Number(req.query.page ?? 1));
  const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20)));
  const where: any = {};
  if (typeof req.query.status === "string") where.status = req.query.status;
  const [items, total] = await Promise.all([
    db.customerSecurityIncident.findMany({
      where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit,
      include: {
        customer: { select: { id: true, name: true, email: true, phone: true } },
        transaction: { select: { id: true, reference: true, type: true, status: true, amount: true, currencyCode: true } },
        decisionExplanation: { select: { publicReference: true, securityStatus: true, customerTitle: true } },
      },
    }),
    db.customerSecurityIncident.count({ where }),
  ]);
  res.json({ success: true, data: items, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }, requestId: req.requestId });
};

export const updateCustomerSecurityIncident = async (req: Request, res: Response) => {
  const id = req.params.incidentId;
  const status = req.body?.status;
  const description = req.body?.description;
  if (typeof id !== "string" || !["INVESTIGATING", "RESOLVED", "CLOSED"].includes(status)) {
    throw new AppError("Invalid security incident status", 400, ErrorCode.VALIDATION_ERROR);
  }
  if (description !== undefined && (typeof description !== "string" || description.length > 2000)) {
    throw new AppError("description must be a string up to 2000 characters", 400, ErrorCode.VALIDATION_ERROR);
  }
  const existing = await db.customerSecurityIncident.findUnique({ where: { id } });
  if (!existing) throw new AppError("Security incident not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  const updated = await db.$transaction(async (tx: any) => {
    const result = await tx.customerSecurityIncident.update({
      where: { id },
      data: { status, ...(status === "RESOLVED" || status === "CLOSED" ? { resolvedAt: new Date() } : {}), ...(description !== undefined ? { internalNotes: description } : {}) },
    });
    await writeAuditLog({
      userId: req.user!.id, action: "CUSTOMER_SECURITY_INCIDENT_UPDATED",
      resource: "CUSTOMER_SECURITY_INCIDENT", resourceId: id,
      description: `Customer security incident ${existing.incidentReference} moved to ${status}.`,
      metadata: { status },
    }, tx);
    return result;
  });
  res.json({ success: true, data: updated, requestId: req.requestId });
};
