import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  getAdminCurrencyReserveByCurrency,
  getAdminCurrencyReserves,
} from "../services/currency-reserve.service";
import {
  adjustCurrencyReserveSchema,
  reserveAdjustmentDecisionSchema,
} from "../schemas/currency-reserve.schema";
import {
  decideReserveAdjustment,
  listReserveAdjustments,
  requestReserveAdjustment,
} from "../services/currency-reserve.service";

export const getCurrencyReserves = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const rawPage = req.query.page;
  const rawLimit = req.query.limit;

  const page =
    typeof rawPage === "string" && rawPage.trim() !== ""
      ? Number(rawPage)
      : 1;

  const limit =
    typeof rawLimit === "string" && rawLimit.trim() !== ""
      ? Number(rawLimit)
      : 20;

  if (!Number.isInteger(page) || page < 1) {
    throw new AppError(
      "Page must be a positive integer",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError(
      "Limit must be between 1 and 100",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const result = await getAdminCurrencyReserves(page, limit);

  res.status(200).json({
    success: true,
    data: result,
    requestId: req.requestId,
  });
};

export const getCurrencyReserve = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const rawCurrencyCode = req.params.currencyCode;

  if (
    typeof rawCurrencyCode !== "string" ||
    rawCurrencyCode.trim() === ""
  ) {
    throw new AppError(
      "Currency code is required",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const currencyCode = rawCurrencyCode.trim().toUpperCase();

  if (!/^[A-Z]{3}$/.test(currencyCode)) {
    throw new AppError(
      "Currency code must be a valid 3-letter code",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const reserve =
    await getAdminCurrencyReserveByCurrency(currencyCode);

  res.status(200).json({
    success: true,
    data: {
      reserve,
    },
    requestId: req.requestId,
  });
};

export const adjustCurrencyReserve = async (
  req: Request,
  res: Response,
): Promise<void> => {
  if (!req.user) {
    throw new AppError(
      "Authentication required",
      401,
      ErrorCode.UNAUTHORIZED,
    );
  }

  const rawCurrencyCode = req.params.currencyCode;

  if (
    typeof rawCurrencyCode !== "string" ||
    rawCurrencyCode.trim() === ""
  ) {
    throw new AppError(
      "Currency code is required",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const currencyCode = rawCurrencyCode.trim().toUpperCase();

  if (!/^[A-Z]{3}$/.test(currencyCode)) {
    throw new AppError(
      "Currency code must be a valid 3-letter code",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  const parsed = adjustCurrencyReserveSchema.safeParse(
    req.body,
  );

  if (!parsed.success) {
    throw new AppError(
      parsed.error.issues[0]?.message ??
        "Invalid reserve adjustment data",
      400,
      ErrorCode.VALIDATION_ERROR,
    );
  }

  const result = await requestReserveAdjustment(
    currencyCode,
    parsed.data,
    req.user.id,
    req.ip,
    req.get("user-agent"),
    res.locals.idempotencyRecordId,
  );

  res.status(202).json({
    success: true,
    data: result,
    requestId: req.requestId,
  });
};

export const getReserveAdjustments = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const page = typeof req.query.page === "string" ? Number(req.query.page) : 1;
  const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 20;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new AppError("Invalid pagination values", 400, ErrorCode.BAD_REQUEST);
  }
  const status = req.query.status;
  if (status !== undefined && status !== "PENDING" && status !== "APPROVED" && status !== "REJECTED") {
    throw new AppError("Invalid status filter", 400, ErrorCode.BAD_REQUEST);
  }
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  const data = await listReserveAdjustments(req.user.id, page, limit, status);
  res.status(200).json({ success: true, data, requestId: req.requestId });
};

export const decideReserveAdjustmentRequest = async (
  req: Request,
  res: Response,
): Promise<void> => {
  if (!req.user) {
    throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  }
  const id = req.params.adjustmentId;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError("Adjustment request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  const parsed = reserveAdjustmentDecisionSchema.safeParse(req.body);
  if (!parsed.success) {
    throw new AppError(
      parsed.error.issues[0]?.message ?? "Invalid decision",
      400,
      ErrorCode.VALIDATION_ERROR,
    );
  }
  const data = await decideReserveAdjustment(
    id,
    req.user.id,
    parsed.data.decision,
    parsed.data.comment,
    req.ip,
    req.get("user-agent"),
  );
  res.status(200).json({ success: true, data, requestId: req.requestId });
};
