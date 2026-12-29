import type { Request, Response, NextFunction } from "express";
import jwt, { type JwtPayload } from "jsonwebtoken";

import { env } from "../config/env";
import { loadCurrentUser } from "../auth/utils/currentUser";
import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";
import type { AuthUser } from "../types/auth";
import { extractBearerToken } from "../utils/bearerToken";
import { isBlockedForDemo, isDemoEmail } from "../demo/demo.config";

export const authenticate = (
  req: Request,
  _res: Response,
  next: NextFunction,
): void => {
  const authorization = req.header("Authorization");

  let token: string;

  // ------------------------------------------------------------
  // 1. Extract Bearer token
  // ------------------------------------------------------------

  try {
    token = extractBearerToken(authorization);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "Authentication required"
    ) {
      throw new AppError(
        "Authentication required",
        401,
        ErrorCode.UNAUTHORIZED,
      );
    }

    throw new AppError(
      "Invalid authorization header",
      401,
      ErrorCode.UNAUTHORIZED,
    );
  }

  // ------------------------------------------------------------
  // 2. Verify JWT access token
  // ------------------------------------------------------------

  try {
    const decoded = jwt.verify(
      token,
      env.jwtAccessSecret,
      { algorithms: ["HS256"] },
    );

    // ----------------------------------------------------------
    // 3. Make sure decoded JWT is an object
    // ----------------------------------------------------------

    if (
      typeof decoded === "string" ||
      !decoded ||
      typeof decoded !== "object"
    ) {
      throw new AppError(
        "Invalid access token",
        401,
        ErrorCode.UNAUTHORIZED,
      );
    }

    const payload = decoded as JwtPayload;

    // ----------------------------------------------------------
    // 4. Validate access-token payload
    // ----------------------------------------------------------

    if (
      typeof payload.sub !== "string" ||
      typeof payload.email !== "string" ||
      typeof payload.role !== "string" ||
      typeof payload.status !== "string" ||
      payload.tokenType !== "access" ||
      typeof payload.exp !== "number" ||
      typeof payload.iat !== "number"
    ) {
      throw new AppError(
        "Invalid access token payload",
        401,
        ErrorCode.UNAUTHORIZED,
      );
    }

    // ----------------------------------------------------------
    // 5. Build authenticated user
    // ----------------------------------------------------------

    const user: AuthUser = {
      id: payload.sub,
      email: payload.email,
      role: payload.role as AuthUser["role"],
      status: payload.status as AuthUser["status"],
      sessionId: typeof payload.sid === "string" ? payload.sid : undefined,
    };

    // ----------------------------------------------------------
    // 6. Attach authenticated user to request
    // ----------------------------------------------------------

    // ----------------------------------------------------------
    // 7. A valid token is not enough: the user may have been blocked
    //    after it was issued, so read the current status and role.
    // ----------------------------------------------------------

    void loadCurrentUser(user)
      .then((current) => {
        if (!current) {
          next(new AppError("Invalid access token", 401, ErrorCode.UNAUTHORIZED));
          return;
        }
        if (current.sessionEnded) {
          next(new AppError("This sign-in was ended. Please sign in again.", 401, ErrorCode.UNAUTHORIZED));
          return;
        }
        if (current.status !== "ACTIVE") {
          next(new AppError("Your account is not active", 403, ErrorCode.FORBIDDEN));
          return;
        }
        if (isDemoEmail(user.email) && isBlockedForDemo(req.method, req.originalUrl)) {
          next(new AppError("This action is turned off for demo accounts", 403, ErrorCode.FORBIDDEN));
          return;
        }
        req.user = { ...user, role: current.role, status: current.status };
        next();
      })
      .catch(next);
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }

    throw new AppError(
      "Invalid or expired access token",
      401,
      ErrorCode.UNAUTHORIZED,
    );
  }
};