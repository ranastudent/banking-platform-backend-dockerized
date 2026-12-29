import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { writeAuditLog } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import type { AuthUser } from "../../types/auth";
import { isDemoEmail } from "../../demo/demo.config";
import { sendEmail } from "../../utils/mailer";
import { generateAccessToken, generateRefreshToken } from "../utils/jwt";
import { hashRefreshToken } from "../utils/refreshTokenHash";
import { describeDevice, deviceKeyOf } from "../utils/device";

/*
 * A session is one signed-in device. Its refresh token is replaced on every
 * refresh, but the session (and its id in the access token) stays the same, so
 * the user can see each device and sign it out.
 */

export const SESSION_DAYS = 7;
export type SignInMethod = "PASSWORD" | "PASSWORD_AND_CODE" | "PASSKEY";
export type SessionContext = AuditContext & { deviceId?: string | undefined };

const expiry = () => new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);

type SessionUser = { id: string; email: string; role: AuthUser["role"]; status: AuthUser["status"] };

const auditPart = ({ ipAddress, userAgent, requestId }: SessionContext): AuditContext => ({ ipAddress, userAgent, requestId });

/** Signs the user in on this device: a new session, its first tokens, an audit record. */
export const issueSession = async (user: SessionUser, context: SessionContext, method: SignInMethod) => {
  const deviceKey = deviceKeyOf(context.deviceId, context.userAgent);
  const deviceLabel = describeDevice(context.userAgent);
  const [seenBefore, signedInBefore] = await Promise.all([
    prisma.userSession.count({ where: { userId: user.id, deviceKey } }),
    prisma.userSession.count({ where: { userId: user.id } }),
  ]);

  const session = await prisma.$transaction(async (tx) => {
    const created = await tx.userSession.create({
      data: {
        userId: user.id, deviceKey, deviceLabel, method,
        userAgent: context.userAgent?.slice(0, 500) ?? null,
        ipAddress: context.ipAddress ?? null,
        expiresAt: expiry(),
      },
      select: { id: true },
    });
    await writeAuditLog({
      userId: user.id, action: "LOGIN", resource: "USER", resourceId: user.id,
      description: "User logged in successfully.", success: true, ...auditPart(context),
      metadata: { role: user.role, method, sessionId: created.id, device: deviceLabel, newDevice: seenBefore === 0 },
    }, tx);
    const token = generateRefreshToken({ ...user, sessionId: created.id });
    await tx.refreshToken.create({
      data: { userId: user.id, sessionId: created.id, tokenHash: hashRefreshToken(token), expiresAt: expiry() },
    });
    return { ...created, refreshToken: token };
  });

  const authUser: AuthUser = { id: user.id, email: user.email, role: user.role, status: user.status, sessionId: session.id };
  const { refreshToken } = session;

  // The very first sign-in is not a "new device"; every later unknown one is.
  if (seenBefore === 0 && signedInBefore > 0) {
    await alertNewDevice(user, deviceLabel, context.ipAddress, method);
  }

  return {
    user: { id: user.id, email: user.email, role: user.role, status: user.status },
    accessToken: generateAccessToken(authUser),
    refreshToken,
  };
};

const METHOD_TEXT: Record<SignInMethod, string> = {
  PASSWORD: "password",
  PASSWORD_AND_CODE: "password and sign-in code",
  PASSKEY: "passkey",
};

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Email and in-app alert. Never turns a good sign-in into a failed one. */
const alertNewDevice = async (user: SessionUser, deviceLabel: string, ipAddress: string | undefined, method: SignInMethod) => {
  // Demo accounts are shared and their inbox is public: leave visitors' IP out.
  const where = !isDemoEmail(user.email) && ipAddress ? ` from IP address ${ipAddress}` : "";
  const when = new Date().toUTCString();
  const message = `Your account was signed in on a new device: ${deviceLabel}${where}, on ${when}, using a ${METHOD_TEXT[method]}. If this was not you, change your password now and sign that device out under Profile & settings → Signed-in devices.`;
  try {
    await prisma.outboxEvent.create({
      data: {
        eventType: "NOTIFICATION_REQUESTED",
        payload: {
          userId: user.id, notificationType: "SECURITY_ALERT", title: "Sign-in from a new device", message,
          metadata: { event: "NEW_DEVICE_SIGN_IN", device: deviceLabel },
        },
      },
    });
  } catch (error) {
    console.error("[auth] unable to record new-device alert", { userId: user.id, error: error instanceof Error ? error.message : String(error) });
  }
  await sendEmail({
    to: user.email,
    subject: "Sign-in from a new device",
    html: `<div><h2>New device signed in</h2><p>${escapeHtml(message)}</p><p>If it was you, you can ignore this email.</p></div>`,
  }).catch(() => undefined);
};

/** Ends every session of a user, for example after a password change or a block. */
export const revokeAllSessions = async (userId: string, reason: string): Promise<number> => {
  const result = await prisma.userSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count;
};

/*
 * Demo accounts are shared by every visitor. A visitor sees and signs out only
 * the sessions of their own browser, never another visitor's.
 */
const visibleSessions = async (user: AuthUser) => {
  const where: Record<string, unknown> = { userId: user.id, revokedAt: null, expiresAt: { gt: new Date() } };
  if (isDemoEmail(user.email)) {
    const current = user.sessionId
      ? await prisma.userSession.findUnique({ where: { id: user.sessionId }, select: { deviceKey: true } })
      : null;
    where.deviceKey = current?.deviceKey ?? "-";
  }
  return where;
};

export const listMySessions = async (user: AuthUser) => {
  const sessions = await prisma.userSession.findMany({
    where: await visibleSessions(user),
    orderBy: { lastUsedAt: "desc" },
    select: { id: true, deviceLabel: true, ipAddress: true, method: true, createdAt: true, lastUsedAt: true },
  });
  return {
    sharedDemoAccount: isDemoEmail(user.email),
    sessions: sessions.map((s) => ({ ...s, current: s.id === user.sessionId })),
  };
};

const signOut = async (user: AuthUser, ids: string[], scope: "ONE" | "OTHERS", context: AuditContext) => {
  if (ids.length === 0) return 0;
  const now = new Date();
  return prisma.$transaction(async (tx) => {
    const result = await tx.userSession.updateMany({
      where: { id: { in: ids }, userId: user.id, revokedAt: null },
      data: { revokedAt: now, revokedReason: scope === "ONE" ? "SIGNED_OUT_BY_USER" : "OTHER_DEVICES_SIGNED_OUT" },
    });
    await tx.refreshToken.updateMany({ where: { sessionId: { in: ids }, revokedAt: null }, data: { revokedAt: now } });
    await writeAuditLog({
      userId: user.id, action: "SESSION_REVOKED", resource: "USER", resourceId: user.id,
      description: scope === "ONE" ? "A signed-in device was signed out." : "All other signed-in devices were signed out.",
      ...context,
      metadata: { scope, sessionIds: ids, count: result.count, fromSessionId: user.sessionId ?? null },
    }, tx);
    return result.count;
  });
};

export const revokeMySession = async (user: AuthUser, sessionId: string, context: AuditContext = {}) => {
  const allowed = await prisma.userSession.findFirst({ where: { ...(await visibleSessions(user)), id: sessionId }, select: { id: true } });
  if (!allowed) throw new AppError("That device is not signed in", 404, ErrorCode.RESOURCE_NOT_FOUND);
  await signOut(user, [sessionId], "ONE", context);
  return { signedOut: 1, current: sessionId === user.sessionId };
};

export const revokeMyOtherSessions = async (user: AuthUser, context: AuditContext = {}) => {
  const others = await prisma.userSession.findMany({
    where: { ...(await visibleSessions(user)), ...(user.sessionId ? { id: { not: user.sessionId } } : {}) },
    select: { id: true },
  });
  return { signedOut: await signOut(user, others.map((s) => s.id), "OTHERS", context) };
};
