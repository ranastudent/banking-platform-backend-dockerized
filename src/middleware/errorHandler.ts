import { Request, Response, NextFunction } from "express";
import { AppError } from "../errors/AppError";
import { ErrorCode } from "../errors/errorCodes";
import { ZodError } from "zod";
import { logger } from "../observability/logger";
import { recordDatabaseError } from "../observability/metrics";

export const errorHandler = (
  error: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
) => {
  const requestId = req.requestId;

  // Request body too large
  if (
    error &&
    typeof error === "object" &&
    "type" in error &&
    error.type === "entity.too.large"
  ) {
    return res.status(413).json({
      success: false,
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body is too large",
      },
      requestId,
    });
  }


  if (error instanceof ZodError) {
    return res.status(400).json({
      success: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
      },
      requestId,
    });
  }

  if (error instanceof AppError) {
    return res.status(error.statusCode).json({
      success: false,
      error: {
        code: error.code,
        message: error.message,
      },
      requestId,
    });
  }

  // A malformed id in the URL (or a record that is gone) is the caller's mistake, not a crash.
  const lookup = classifyLookupError(error);
  if (lookup) {
    return res.status(lookup.status).json({
      success: false,
      error: { code: lookup.code, message: lookup.message },
      requestId,
    });
  }

  // Never serialize the raw error object: database/driver errors may include
  // SQL, connection strings, request data, or other sensitive values.
  const safeErrorName = error instanceof Error ? error.name : "UnknownError";
  const safeErrorCode =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const isDatabaseError =
    safeErrorName.toLowerCase().includes("prisma") ||
    safeErrorName.toLowerCase().includes("database") ||
    Boolean(safeErrorCode && /^P\d{4}$/.test(safeErrorCode));

  if (isDatabaseError) recordDatabaseError();

  logger.error("http.request.failed", {
    requestId,
    userId: req.user?.id ?? null,
    method: req.method,
    endpoint: req.route?.path ? `${req.baseUrl}${req.route.path}` : req.path,
    errorName: safeErrorName,
    errorCode: safeErrorCode,
    category: isDatabaseError ? "database" : "application",
    // Detailed stack traces are development-only; never return them to clients.
    ...(process.env.NODE_ENV !== "production"
      ? { errorMessage: error instanceof Error ? error.message : String(error), stack: error instanceof Error ? error.stack : undefined }
      : {}),
  });

  return res.status(500).json({
    success: false,
    error: {
      code: ErrorCode.INTERNAL_SERVER_ERROR,
      message: "Something went wrong",
    },
    requestId,
  });
};
/**
 * Prisma errors that mean "this id is not valid" or "this record does not exist".
 * P2023: a value such as "not-a-uuid" cannot be read as a UUID.
 * P2010 / 22P02: the same, raised by a raw SQL query with a ::uuid cast.
 * P2025: the record an update or delete needed was not found.
 */
const classifyLookupError = (error: unknown) => {
  if (!error || typeof error !== "object") return null;
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const meta = "meta" in error && error.meta && typeof error.meta === "object" ? (error.meta as Record<string, unknown>) : {};
  const message = error instanceof Error ? error.message : "";
  const badId =
    code === "P2023" ||
    (code === "P2010" && meta.code === "22P02") ||
    /invalid input syntax for type uuid|Error creating UUID/i.test(message);
  if (badId) return { status: 400, code: ErrorCode.BAD_REQUEST, message: "The id in the request is not valid" };
  if (code === "P2025") return { status: 404, code: ErrorCode.RESOURCE_NOT_FOUND, message: "Resource not found" };
  return null;
};
