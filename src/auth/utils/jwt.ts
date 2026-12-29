import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";

import { env } from "../../config/env";
import type { AuthUser } from "../../types/auth";

const ACCESS_TOKEN_EXPIRES_IN = "15m";
const REFRESH_TOKEN_EXPIRES_IN = "7d";

export const generateAccessToken = (
  user: AuthUser,
): string =>
  jwt.sign(
    {
      sub: user.id,
      email: user.email,
      role: user.role,
      status: user.status,
      tokenType: "access",
      ...(user.sessionId ? { sid: user.sessionId } : {}),
    },
    env.jwtAccessSecret,
    {
      algorithm: "HS256",
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
    },
  );

export const generateRefreshToken = (user: AuthUser): string => {
  return jwt.sign(
    {
      sub: user.id,
      tokenType: "refresh",
      jti: randomUUID(),
    },
    env.jwtRefreshSecret,
    {
      algorithm: "HS256",
      expiresIn: REFRESH_TOKEN_EXPIRES_IN,
    },
  );
};