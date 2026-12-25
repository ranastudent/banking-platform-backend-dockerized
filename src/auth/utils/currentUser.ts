import { prisma } from "../../config/prisma";
import type { AuthUser } from "../../types/auth";

/** Reads the user's status and role as they are now, not as the token remembers them. */
export const loadCurrentUser = (user: AuthUser): Promise<Pick<AuthUser, "status" | "role"> | null> =>
  prisma.user.findUnique({ where: { id: user.id }, select: { status: true, role: true } });
