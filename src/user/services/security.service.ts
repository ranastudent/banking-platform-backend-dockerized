import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { writeAuditLog } from "../../audit/audit.service";
import { comparePassword, hashPassword } from "../../auth/utils/password";
import { revokeAllRefreshTokensForUser } from "../../auth/services/token-revocation.service";
import { isStaffOtpRequired } from "../../auth/services/staff-login-otp.service";
import { cacheGroups, cacheService } from "../../services/cache.service";
import { sendEmail } from "../../utils/mailer";

type Context = { ipAddress?: string | undefined; userAgent?: string | undefined; requestId?: string | undefined };

/** Every security change asks for the current password first. */
const userWithPassword = async (userId: string, currentPassword: string) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, role: true, passwordHash: true, twoFactorEnabled: true },
  });
  if (!user) throw new AppError("User not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (!(await comparePassword(currentPassword, user.passwordHash))) {
    throw new AppError("Your current password is not correct", 400, ErrorCode.BAD_REQUEST);
  }
  return user;
};

export const changeMyPassword = async (
  userId: string,
  input: { currentPassword: string; newPassword: string },
  context: Context = {},
) => {
  const user = await userWithPassword(userId, input.currentPassword);
  if (await comparePassword(input.newPassword, user.passwordHash)) {
    throw new AppError("Choose a password different from your current one", 400, ErrorCode.BAD_REQUEST);
  }
  const passwordHash = await hashPassword(input.newPassword);
  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { passwordHash, failedLoginAttempts: 0, lockedUntil: null } });
    await writeAuditLog({
      userId, action: "PASSWORD_CHANGED", resource: "USER", resourceId: userId,
      description: "Password changed from the profile page; every session was signed out.",
      ...context,
    }, tx);
  });
  // Any other device that knew the old password is signed out.
  await revokeAllRefreshTokensForUser(userId);
  await sendEmail({
    to: user.email,
    subject: "Your password was changed",
    html: "<div><h2>Password changed</h2><p>Your Banking Platform password was just changed and every session was signed out. If this was not you, reset your password now and contact support.</p></div>",
  }).catch(() => undefined);
  return { passwordChanged: true, signedOut: true };
};

export const setMyTwoFactor = async (
  userId: string,
  input: { enabled: boolean; currentPassword: string },
  context: Context = {},
) => {
  const user = await userWithPassword(userId, input.currentPassword);
  if (!input.enabled && isStaffOtpRequired(user.role)) {
    throw new AppError("Staff accounts always confirm sign-in with a code", 403, ErrorCode.FORBIDDEN);
  }
  if (user.twoFactorEnabled !== input.enabled) {
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { twoFactorEnabled: input.enabled } });
      await writeAuditLog({
        userId, action: input.enabled ? "TWO_FACTOR_ENABLED" : "TWO_FACTOR_DISABLED", resource: "USER", resourceId: userId,
        description: input.enabled ? "Sign-in codes turned on." : "Sign-in codes turned off.",
        ...context,
      }, tx);
    });
    await cacheService.invalidateGroup(cacheGroups.user(userId));
  }
  return { twoFactorEnabled: input.enabled || isStaffOtpRequired(user.role) };
};
