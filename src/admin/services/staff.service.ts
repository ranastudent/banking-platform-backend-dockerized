import { randomBytes } from "node:crypto";
import { prisma } from "../../config/prisma";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { hashPassword } from "../../auth/utils/password";
import { revokeAllRefreshTokensForUser } from "../../auth/services/token-revocation.service";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { cacheGroups, cacheService } from "../../services/cache.service";
import { sendEmail } from "../../utils/mailer";
import { isDemoEmail } from "../../demo/demo.config";

export const STAFF_ROLES = ["ADMIN", "SUPPORT", "AUDITOR", "RISK_ANALYST"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

const STAFF_SELECT = {
  id: true, name: true, email: true, role: true, status: true, isSuperAdmin: true, createdAt: true,
} as const;

/** Read from the database, never from the token, so a removed flag applies at once. */
export const assertSuperAdmin = async (userId: string): Promise<void> => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, isSuperAdmin: true } });
  if (user?.role !== "ADMIN" || !user.isSuperAdmin) {
    throw new AppError("Only a super admin can manage staff", 403, ErrorCode.FORBIDDEN);
  }
};

const refreshUserCache = async (userId: string) => {
  await cacheService.invalidateGroup(cacheGroups.adminUsers);
  await cacheService.invalidateGroup(cacheGroups.adminUser(userId));
  await cacheService.invalidateGroup(cacheGroups.user(userId));
};

export const listStaff = async () => ({
  staff: await prisma.user.findMany({ where: { role: { in: [...STAFF_ROLES] } }, orderBy: { createdAt: "asc" }, select: STAFF_SELECT }),
});

export const createStaff = async (
  input: { name: string; email: string; role: StaffRole },
  actorId: string,
  context: AuditContext,
) => {
  const email = input.email.trim().toLowerCase();
  if (await prisma.user.findUnique({ where: { email }, select: { id: true } })) {
    throw new AppError("This email is already in use", 409, ErrorCode.CONFLICT);
  }
  // Nobody knows this password; the new staff member sets their own with "Forgot password".
  const passwordHash = await hashPassword(randomBytes(32).toString("base64url"));
  const staff = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { name: input.name.trim(), email, role: input.role, status: "ACTIVE", emailVerifiedAt: new Date(), passwordHash },
      select: STAFF_SELECT,
    });
    await writeAuditLog({
      userId: actorId, action: "STAFF_CREATED", resource: "USER", resourceId: user.id,
      description: `Staff account created for ${email} as ${input.role}.`, metadata: { newRole: input.role, email },
      ...context,
    }, tx);
    return user;
  });
  await refreshUserCache(staff.id);
  let invited = true;
  // The demo password is public, so a visitor must not be able to send mail to any address.
  const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { email: true } });
  if (isDemoEmail(actor?.email)) return { staff, invited: false };
  try {
    await sendEmail({
      to: email,
      subject: "Your Banking Platform staff account",
      html: `<div><h2>Staff account created</h2><p>An administrator created a staff account for this email.</p><p>Open the sign-in page, choose <b>Forgot password</b> and set your password.</p></div>`,
    });
  } catch {
    invited = false;
  }
  return { staff, invited };
};

export const changeStaffRole = async (
  userId: string,
  role: StaffRole,
  actorId: string,
  context: AuditContext,
) => {
  if (userId === actorId) throw new AppError("You cannot change your own role", 403, ErrorCode.FORBIDDEN);
  const staff = await prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: STAFF_SELECT });
    if (!user) throw new AppError("User not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    if (user.role === "CUSTOMER") {
      throw new AppError("A customer account cannot be turned into a staff account. Create a separate staff account", 409, ErrorCode.CONFLICT);
    }
    if (user.isSuperAdmin) throw new AppError("A super admin's role cannot be changed here", 403, ErrorCode.FORBIDDEN);
    if (user.role === role) return user;
    const updated = await tx.user.update({ where: { id: userId }, data: { role }, select: STAFF_SELECT });
    await writeAuditLog({
      userId: actorId, action: "STAFF_ROLE_CHANGED", resource: "USER", resourceId: userId,
      description: `Role of ${user.email} changed from ${user.role} to ${role}.`,
      metadata: { previousRole: user.role, newRole: role }, ...context,
    }, tx);
    return updated;
  });
  await revokeAllRefreshTokensForUser(userId);
  await refreshUserCache(userId);
  return { staff };
};
