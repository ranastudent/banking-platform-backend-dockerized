import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { isFrozenByBank } from "../../risk/services/account-freeze.service";

const PERSON = { id: true, name: true, email: true } as const;

export const ALERT_INCLUDE = {
  user: { select: PERSON },
  account: { select: { id: true, accountNumber: true, status: true } },
  transaction: {
    select: {
      id: true, reference: true, type: true, status: true, amount: true, currencyCode: true, createdAt: true,
      riskAnalysis: { select: { riskScore: true, riskLevel: true, reasons: true } },
      destinationAccount: { select: { accountNumber: true, user: { select: { name: true } } } },
    },
  },
  caseLinks: { select: { fraudCase: { select: { id: true, caseNumber: true, status: true } } } },
} satisfies Prisma.FraudAlertInclude;

export const getCaseDetail = async (caseId: string) => {
  const record = await prisma.fraudCase.findUnique({
    where: { id: caseId },
    include: {
      assignedAnalyst: { select: PERSON },
      createdBy: { select: PERSON },
      alerts: { include: { fraudAlert: { include: ALERT_INCLUDE } } },
      notes: { orderBy: { createdAt: "desc" }, include: { author: { select: PERSON } } },
      evidenceItems: { orderBy: { createdAt: "desc" }, include: { uploadedBy: { select: PERSON } } },
      auditHistory: { orderBy: { createdAt: "desc" }, take: 50 },
      freezeRequests: { orderBy: { createdAt: "desc" }, select: { id: true, action: true, status: true, createdAt: true, account: { select: { accountNumber: true } } } },
    },
  });
  if (!record) throw new AppError("Fraud case not found", 404, ErrorCode.RESOURCE_NOT_FOUND);

  const actorIds = [...new Set(record.auditHistory.map((entry) => entry.actorId).filter((id): id is string => Boolean(id)))];
  const actors = await prisma.user.findMany({ where: { id: { in: actorIds } }, select: PERSON });
  const nameOf = new Map(actors.map((actor) => [actor.id, actor.name]));

  const accountsById = new Map(record.alerts.flatMap((link) => link.fraudAlert.account ? [[link.fraudAlert.account.id, link.fraudAlert.account]] : []));
  const accounts = await Promise.all([...accountsById.values()].map(async (account) => ({
    ...account, frozenByBank: await isFrozenByBank(prisma, account.id),
  })));

  return {
    ...record,
    auditHistory: record.auditHistory.map((entry) => ({ ...entry, actorName: entry.actorId ? nameOf.get(entry.actorId) ?? null : null })),
    accounts,
  };
};

export const listAssignees = () =>
  prisma.user.findMany({
    where: { role: "RISK_ANALYST", status: "ACTIVE" },
    orderBy: { name: "asc" }, take: 100,
    select: { id: true, name: true, email: true, role: true },
  });
