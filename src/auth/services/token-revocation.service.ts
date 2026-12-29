import { prisma } from "../../config/prisma";
import { hashRefreshToken } from "../utils/refreshTokenHash";
import { revokeAllSessions } from "./session.service";

export const revokeRefreshToken = async (
  refreshToken: string,
): Promise<boolean> => {
  const tokenHash = hashRefreshToken(refreshToken);

  const result = await prisma.refreshToken.updateMany({
    where: {
      tokenHash,
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
  });

  return result.count === 1;
};

export const revokeAllRefreshTokensForUser = async (
  userId: string,
  reason = "ALL_SIGNED_OUT",
): Promise<number> => {
  await revokeAllSessions(userId, reason);
  // A half-finished staff sign-in (password given, code not yet) ends as well.
  await prisma.loginOtp.updateMany({ where: { userId, consumedAt: null }, data: { consumedAt: new Date() } });

  const result = await prisma.refreshToken.updateMany({
    where: {
      userId,
      revokedAt: null,
    },
    data: {
      revokedAt: new Date(),
    },
  });

  return result.count;
};