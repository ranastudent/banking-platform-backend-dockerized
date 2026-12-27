import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { ALERT_INCLUDE, getCaseDetail, listAssignees } from "../services/fraud-queue.service";
import type { Request, Response } from "express";
import { requireRouteParam } from "./route-param";
import { prisma } from "../../config/prisma";
import { createCaseFromAlert, transitionFraudAlert, addFraudCaseNote, addFraudCaseEvidence, assignFraudCase, transitionFraudCase } from "../services/fraud-alert.service";
import { getFraudIntelligenceDashboard } from "../services/fraud-dashboard.service";
const db = prisma as any;
const CASE_RESOLUTIONS = ["CONFIRMED_FRAUD", "NO_FRAUD", "INCONCLUSIVE", "DUPLICATE", "OTHER"];
const ALERT_STATUSES = ["OPEN", "ACKNOWLEDGED", "INVESTIGATING", "RESOLVED", "ESCALATED", "FALSE_POSITIVE"];
const EVIDENCE_TYPES = ["DOCUMENT", "IMAGE", "TRANSACTION_REFERENCE", "SYSTEM_LOG", "EXTERNAL_REFERENCE", "OTHER"];
const SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];

export const listAlerts = async (req: Request, res: Response) => {
  const page = Math.max(1, Math.floor(Number(req.query.page ?? 1)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit ?? 20)) || 20));
  const status = String(req.query.status ?? "");
  const severity = String(req.query.severity ?? "");
  const search = String(req.query.search ?? "").trim().slice(0, 100);
  if (status && !ALERT_STATUSES.includes(status)) throw new AppError("Unsupported fraud alert status", 400, ErrorCode.VALIDATION_ERROR);
  if (severity && !SEVERITIES.includes(severity)) throw new AppError("Unsupported severity", 400, ErrorCode.VALIDATION_ERROR);
  const where = {
    ...(status ? { status } : {}),
    ...(severity ? { severity } : {}),
    ...(search ? { OR: [
      { user: { is: { email: { contains: search, mode: "insensitive" } } } },
      { user: { is: { name: { contains: search, mode: "insensitive" } } } },
      { account: { is: { accountNumber: { contains: search } } } },
      { transaction: { is: { reference: { contains: search, mode: "insensitive" } } } },
    ] } : {}),
  };
  const [data,total] = await Promise.all([
    db.fraudAlert.findMany({ where, include: ALERT_INCLUDE, orderBy: { createdAt: "desc" }, skip: (page-1)*limit, take: limit }),
    db.fraudAlert.count({ where }),
  ]);
  res.json({ success: true, data, pagination: { page, limit, total }, requestId: req.requestId });
};
export const getCase = async (req: Request, res: Response) => {
  const id = requireRouteParam(req, "caseId");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new AppError("Fraud case not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  res.json({ success: true, data: await getCaseDetail(id), requestId: req.requestId });
};
export const assignees = async (req: Request, res: Response) => {
  res.json({ success: true, data: await listAssignees(), requestId: req.requestId });
};
export const updateAlert = async (req: Request, res: Response) => {
  const data = await transitionFraudAlert(requireRouteParam(req, "alertId"), String(req.body.status), req.user!.id, req.body.comment);
  res.json({ success: true, data, requestId: req.requestId });
};
export const createCase = async (req: Request, res: Response) => {
  const data = await createCaseFromAlert(requireRouteParam(req, "alertId"), req.user!.id);
  res.status(201).json({ success: true, data, requestId: req.requestId });
};
export const listCases = async (_req: Request, res: Response) => {
  const data = await db.fraudCase.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { alerts: { include: { fraudAlert: { include: ALERT_INCLUDE } } }, assignments: { where: { unassignedAt: null } }, assignedAnalyst: { select: { id: true, name: true } }, _count: { select: { notes: true, evidenceItems: true } } } });
  res.json({ success: true, data });
};
export const addCaseNote = async (req: Request, res: Response) => {
  const data = await addFraudCaseNote(requireRouteParam(req, "caseId"), req.user!.id, String(req.body.body ?? ""), req.body.isInternal !== false);
  res.status(201).json({ success: true, data, requestId: req.requestId });
};
export const assignCase = async (req: Request, res: Response) => {
  const data = await assignFraudCase(requireRouteParam(req, "caseId"), String(req.body.assignedToId), req.user!.id, req.body.reason);
  res.status(201).json({ success: true, data, requestId: req.requestId });
};
export const updateCase = async (req: Request, res: Response) => {
  if (req.body.resolution && !CASE_RESOLUTIONS.includes(String(req.body.resolution))) {
    throw new AppError("Unsupported case resolution", 400, ErrorCode.VALIDATION_ERROR);
  }
  const data = await transitionFraudCase(requireRouteParam(req, "caseId"), String(req.body.status), req.user!.id, req.body.comment, req.body.resolution);
  res.json({ success: true, data, requestId: req.requestId });
};
export const dashboard = async (req: Request, res: Response) => {
  const from = req.query.from ? new Date(String(req.query.from)) : undefined;
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  res.json({ success: true, data: await getFraudIntelligenceDashboard(from, to), requestId: req.requestId });
};


export const addCaseEvidence = async (req: Request, res: Response) => {
  if (!EVIDENCE_TYPES.includes(String(req.body.evidenceType))) {
    throw new AppError("Unsupported evidence type", 400, ErrorCode.VALIDATION_ERROR);
  }
  const data = await addFraudCaseEvidence({
    caseId: requireRouteParam(req, "caseId"),
    uploadedById: req.user!.id,
    evidenceType: String(req.body.evidenceType) as any,
    storageRef: String(req.body.storageRef ?? ""),
    ...(req.body.fileName ? { fileName: String(req.body.fileName) } : {}),
    ...(req.body.mimeType ? { mimeType: String(req.body.mimeType) } : {}),
    ...(req.body.checksum ? { checksum: String(req.body.checksum) } : {}),
    ...(req.body.description ? { description: String(req.body.description) } : {}),
  });
  res.status(201).json({ success: true, data, requestId: req.requestId });
};
