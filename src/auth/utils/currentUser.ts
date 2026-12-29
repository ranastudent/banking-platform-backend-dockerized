import { prisma } from "../../config/prisma";
import type { AuthUser } from "../../types/auth";

export type CurrentUser = Pick<AuthUser, "status" | "role"> & { sessionEnded: boolean };

// "Last active" on the devices page is updated at most this often.
const TOUCH_EVERY_MS = 5 * 60 * 1000;

/**
 * Reads the user's status and role as they are now, not as the token remembers
 * them, and whether the signed-in device (session) was signed out meanwhile.
 */
export const loadCurrentUser = async (user: AuthUser): Promise<CurrentUser | null> => {
  const [current, session] = await Promise.all([
    prisma.user.findUnique({ where: { id: user.id }, select: { status: true, role: true } }),
    user.sessionId
      ? prisma.userSession.findUnique({ where: { id: user.sessionId }, select: { userId: true, revokedAt: true, lastUsedAt: true } })
      : Promise.resolve(undefined),
  ]);
  if (!current) return null;
  const sessionEnded = session === null || (session !== undefined && (session.revokedAt !== null || session.userId !== user.id));
  if (session && !sessionEnded && Date.now() - session.lastUsedAt.getTime() > TOUCH_EVERY_MS) {
    void prisma.userSession.updateMany({ where: { id: user.sessionId!, revokedAt: null }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  }
  return { ...current, sessionEnded };
};
