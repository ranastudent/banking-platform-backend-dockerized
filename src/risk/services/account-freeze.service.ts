import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { findParty } from "../../admin/services/approval-authority";
import { writeAuditLog } from "../../audit/audit.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";

type Action = "FREEZE" | "UNFREEZE";
type Status = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";

const USER_SELECT = { id: true, name: true, email: true, role: true } as const;
const REQUEST_SELECT = {
  id: true, action: true, status: true, reason: true, decisionNote: true, createdAt: true, decidedAt: true,
  account: { select: { id: true, accountNumber: true, status: true, user: { select: { id: true, name: true, email: true } } } },
  fraudCase: { select: { id: true, caseNumber: true } },
  requestedBy: { select: USER_SELECT },
  decidedBy: { select: USER_SELECT },
} satisfies Prisma.AccountFreezeRequestSelect;

/** True while the bank's own freeze is in force; the customer must not lift it. */
export const isFrozenByBank = async (
  client: Pick<Prisma.TransactionClient, "accountFreezeRequest">,
  accountId: string,
): Promise<boolean> => {
  const last = await client.accountFreezeRequest.findFirst({
    where: { accountId, status: "APPROVED" },
    orderBy: { decidedAt: "desc" },
    select: { action: true },
  });
  return last?.action === "FREEZE";
};

const assertActionFits = async (
  tx: Prisma.TransactionClient,
  account: { id: string; status: string },
  action: Action,
) => {
  if (account.status === "CLOSED") throw new AppError("This account is closed", 409, ErrorCode.CONFLICT);
  const bankHold = await isFrozenByBank(tx, account.id);
  if (action === "FREEZE" && bankHold) throw new AppError("The bank has already frozen this account", 409, ErrorCode.CONFLICT);
  if (action === "UNFREEZE" && !bankHold) throw new AppError("The bank has not frozen this account", 409, ErrorCode.CONFLICT);
};

export const listFreezeRequests = async (page: number, limit: number, viewerId: string, status?: Status) => {
  const where = status ? { status } : {};
  const [rows, total, pending, viewer] = await Promise.all([
    prisma.accountFreezeRequest.findMany({
      where, select: REQUEST_SELECT, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * limit, take: limit,
    }),
    prisma.accountFreezeRequest.count({ where }),
    prisma.accountFreezeRequest.count({ where: { status: "PENDING" } }),
    findParty(prisma, viewerId),
  ]);
  const items = rows.map((row) => ({
    ...row,
    viewerCanDecide: row.status === "PENDING" && viewer.role === "ADMIN" && row.requestedBy.id !== viewer.id,
    viewerCanCancel: row.status === "PENDING" && row.requestedBy.id === viewer.id,
  }));
  return { items, pending, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
};

export const createFreezeRequest = async (
  input: { accountNumber: string; action: Action; reason: string; fraudCaseId?: string | undefined },
  requesterId: string,
  requestId?: string,
) => {
  try {
    return await prisma.$transaction(async (tx) => {
      const account = await tx.account.findUnique({
        where: { accountNumber: input.accountNumber }, select: { id: true, status: true },
      });
      if (!account) throw new AppError("Account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
      if (input.fraudCaseId && !(await tx.fraudCase.count({ where: { id: input.fraudCaseId } }))) {
        throw new AppError("Fraud case not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
      }
      await assertActionFits(tx, account, input.action);
      const created = await tx.accountFreezeRequest.create({
        data: {
          accountId: account.id, action: input.action, reason: input.reason, requestedById: requesterId,
          ...(input.fraudCaseId ? { fraudCaseId: input.fraudCaseId } : {}),
        },
        select: REQUEST_SELECT,
      });
      await writeAuditLog({
        userId: requesterId, action: `ACCOUNT_${input.action}_REQUESTED`, resource: "ACCOUNT", resourceId: account.id,
        description: `${input.action === "FREEZE" ? "Freeze" : "Unfreeze"} requested for account ${input.accountNumber}.`,
        requestId, metadata: { freezeRequestId: created.id, reason: input.reason },
      }, tx);
      return created;
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      throw new AppError("This account already has a request waiting for a decision", 409, ErrorCode.CONFLICT);
    }
    throw error;
  }
};

export const decideFreezeRequest = async (
  freezeRequestId: string,
  input: { decision: "APPROVED" | "REJECTED"; note?: string | undefined },
  adminId: string,
  requestId?: string,
) => prisma.$transaction(async (tx) => {
  const admin = await findParty(tx, adminId);
  if (admin.role !== "ADMIN") throw new AppError("Only an admin can decide this request", 403, ErrorCode.FORBIDDEN);
  await tx.$queryRaw`SELECT id FROM account_freeze_requests WHERE id = ${freezeRequestId}::uuid FOR UPDATE`;
  const request = await tx.accountFreezeRequest.findUnique({ where: { id: freezeRequestId } });
  if (!request) throw new AppError("Request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (request.status !== "PENDING") throw new AppError("This request has already been decided", 409, ErrorCode.CONFLICT);
  if (request.requestedById === adminId) {
    throw new AppError("A different admin must approve your own request", 403, ErrorCode.FORBIDDEN);
  }

  if (input.decision === "APPROVED") {
    // Same lock order as money movement: the account row first.
    const rows = await tx.$queryRaw<Array<{ id: string; status: string; user_id: string }>>`
      SELECT id, status::text AS status, user_id FROM accounts WHERE id = ${request.accountId}::uuid FOR UPDATE
    `;
    const account = rows[0]!;
    await assertActionFits(tx, account, request.action);
    const next = request.action === "FREEZE" ? "FROZEN" as const : "ACTIVE" as const;
    await tx.account.update({ where: { id: account.id }, data: { status: next } });
    await tx.outboxEvent.create({
      data: { eventType: "NOTIFICATION_REQUESTED", payload: {
        userId: account.user_id,
        notificationType: "SECURITY_ALERT",
        title: request.action === "FREEZE" ? "Account frozen" : "Account reactivated",
        message: request.action === "FREEZE"
          ? "Your account was frozen for a security review. Please contact support."
          : "The security freeze on your account was removed.",
        metadata: { accountId: account.id },
      } },
    });
  }

  const updated = await tx.accountFreezeRequest.update({
    where: { id: freezeRequestId },
    data: { status: input.decision, decidedById: adminId, decidedAt: new Date(), ...(input.note ? { decisionNote: input.note } : {}) },
    select: REQUEST_SELECT,
  });
  await writeAuditLog({
    userId: adminId, action: `ACCOUNT_${request.action}_${input.decision}`, resource: "ACCOUNT", resourceId: request.accountId,
    description: `${request.action} request ${input.decision.toLowerCase()}.`,
    requestId, metadata: { freezeRequestId, note: input.note ?? null },
  }, tx);
  return updated;
});

export const cancelFreezeRequest = async (freezeRequestId: string, userId: string) => {
  const { count } = await prisma.accountFreezeRequest.updateMany({
    where: { id: freezeRequestId, requestedById: userId, status: "PENDING" },
    data: { status: "CANCELLED", decidedAt: new Date() },
  });
  if (!count) throw new AppError("You have no waiting request with this ID", 404, ErrorCode.RESOURCE_NOT_FOUND);
  return { id: freezeRequestId, status: "CANCELLED" };
};
