import type { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import { cacheGroups, cacheKeys, cacheService } from "../../services/cache.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { revokeAllRefreshTokensForUser } from "../../auth/services/token-revocation.service";
import { isDemoEmail } from "../../demo/demo.config";

const SAFE_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  isSuperAdmin: true,
  status: true,
  emailVerifiedAt: true,
  createdAt: true,
} as const;

// The owner is a super admin that is not a shared demo account.
const isOwner = (user: { role: string; isSuperAdmin: boolean; email: string }) =>
  user.role === "ADMIN" && user.isSuperAdmin && !isDemoEmail(user.email);

// An admin account can be blocked or suspended only by a super admin.
const mayChangeStatus = (
  viewer: { id: string; role: string; isSuperAdmin: boolean },
  target: { id: string; role: string },
) => viewer.role === "ADMIN" && target.id !== viewer.id && (target.role === "CUSTOMER" || viewer.isSuperAdmin);

export const getAdminUsers = async (
  page: number,
  limit: number,
  viewerId?: string,
) => {
  const skip = (page - 1) * limit;

  const result = await cacheService.getOrSet(
    cacheKeys.adminUserList(page, limit),
    async () => {
      const [users, total] = await prisma.$transaction([
        prisma.user.findMany({
          skip,
          take: limit,
          orderBy: {
            createdAt: "desc",
          },
          select: SAFE_USER_SELECT,
        }),
        prisma.user.count(),
      ]);

      return {
        users,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      };
    },
    15,
    [cacheGroups.adminUsers],
  );

  if (!viewerId) return result;
  // Added after the cache, which is shared by every admin.
  const viewer = await prisma.user.findUnique({ where: { id: viewerId }, select: { id: true, role: true, isSuperAdmin: true } });
  return {
    ...result,
    users: result.users.map((user) => ({ ...user, canChangeStatus: !!viewer && !isOwner(user) && mayChangeStatus(viewer, user) })),
  };
};

export const getAdminUserById = async (userId: string) => {
  const user = await cacheService.getOrSet(
    cacheKeys.adminUser(userId),
    () => prisma.user.findUnique({
      where: { id: userId },
      select: SAFE_USER_SELECT,
    }),
    15,
    [cacheGroups.adminUser(userId), cacheGroups.adminUsers],
  );

  if (!user) {
    throw new AppError(
      "User not found",
      404,
      ErrorCode.RESOURCE_NOT_FOUND,
    );
  }

  return user;
};

type UserStatusValue = "ACTIVE" | "BLOCKED" | "SUSPENDED";
type Client = Pick<Prisma.TransactionClient, "user">;

/**
 * Whether `requesterId` may ask for this status change. Checked when the request
 * is made and again when a second admin approves it, since things may change.
 */
export const checkUserStatusChange = async (
  client: Client,
  userId: string,
  status: UserStatusValue,
  requesterId: string,
) => {
  // Another admin must do this, so an admin can never lock themselves (or the
  // whole back office) out.
  if (userId === requesterId) {
    throw new AppError("You cannot change the status of your own account", 403, ErrorCode.FORBIDDEN);
  }
  const user = await client.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, role: true, status: true, isSuperAdmin: true, email: true },
  });
  if (!user) throw new AppError("User not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (status !== "ACTIVE" && isOwner(user)) {
    throw new AppError("The owner account cannot be blocked or suspended", 403, ErrorCode.FORBIDDEN);
  }
  if (user.role !== "CUSTOMER") {
    const actor = await client.user.findUnique({ where: { id: requesterId }, select: { id: true, role: true, isSuperAdmin: true } });
    if (!actor || !mayChangeStatus(actor, user)) {
      throw new AppError("Only a super admin can change the status of a staff account", 403, ErrorCode.FORBIDDEN);
    }
  }
  if (user.status === status) {
    throw new AppError(`This user is already ${status}`, 409, ErrorCode.CONFLICT);
  }
  return user;
};

/** Carries out an approved status change inside the approval's database transaction. */
export const applyUserStatusChange = async (
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    status: UserStatusValue;
    requesterId: string;
    approverId: string;
    reason: string;
    changeRequestId: string;
    ipAddress?: string;
    userAgent?: string;
  },
) => {
  if (input.userId === input.approverId) {
    throw new AppError("You cannot approve a change to your own account", 403, ErrorCode.FORBIDDEN);
  }
  const user = await checkUserStatusChange(tx, input.userId, input.status, input.requesterId);
  const updated = await tx.user.update({ where: { id: user.id }, data: { status: input.status }, select: SAFE_USER_SELECT });

  await writeAuditLog({
    userId: input.approverId,
    action: "USER_STATUS_CHANGED",
    resource: "USER",
    resourceId: user.id,
    description: `User status changed from ${user.status} to ${input.status}.`,
    ipAddress: input.ipAddress,
    userAgent: input.userAgent,
    metadata: {
      previousStatus: user.status,
      newStatus: input.status,
      reason: input.reason,
      requestedBy: input.requesterId,
      approvedBy: input.approverId,
      changeRequestId: input.changeRequestId,
    },
  }, tx);

  if (input.status === "BLOCKED") {
    await tx.outboxEvent.create({
      data: {
        eventType: "NOTIFICATION_REQUESTED",
        payload: {
          userId: user.id,
          notificationType: "ACCOUNT_BLOCKED",
          title: "Account blocked",
          message: "Your banking platform account has been blocked. Contact support if you believe this is a mistake.",
          metadata: { previousStatus: user.status, newStatus: input.status, changedBy: input.approverId },
        },
      },
    });
  }
  return updated;
};

/** Runs once the approval has been committed. */
export const afterUserStatusChange = async (userId: string, status: UserStatusValue) => {
  await Promise.all([
    cacheService.invalidateGroup(cacheGroups.user(userId)),
    cacheService.invalidateGroup(cacheGroups.adminUser(userId)),
    cacheService.invalidateGroup(cacheGroups.adminUsers),
  ]);
  // A blocked or suspended user is signed out everywhere.
  if (status === "BLOCKED" || status === "SUSPENDED") await revokeAllRefreshTokensForUser(userId);
};
