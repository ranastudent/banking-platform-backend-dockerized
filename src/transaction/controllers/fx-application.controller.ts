import type { Request, Response } from "express";
import type { z } from "zod";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { clearIdempotencyRecord } from "../../middleware/idempotency.middleware";
import { createFxRequestSchema, fxQuoteSchema, respondFxRequestSchema } from "../schemas/fx-application.schema";
import * as service from "../services/fx-application.service";

const userId = (req: Request): string => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  return req.user.id;
};

const parse = <T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new AppError(parsed.error.issues[0]?.message ?? "Invalid FX request data", 400, ErrorCode.VALIDATION_ERROR);
  }
  return parsed.data;
};

export const requestIdParam = (req: Request): string => {
  const id = req.params.requestId;
  if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new AppError("FX request not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  return id;
};

const send = (req: Request, res: Response, data: unknown, status = 200) =>
  res.status(status).json({ success: true, data, requestId: req.requestId });

export const getPairs = async (req: Request, res: Response) => {
  userId(req);
  send(req, res, { ...(await service.listCurrencyPairs()), policy: service.fxApprovalPolicy() });
};

export const getQuote = async (req: Request, res: Response) => {
  send(req, res, await service.quoteExchange(userId(req), parse(fxQuoteSchema, req.query)));
};

export const listOwn = async (req: Request, res: Response) => {
  send(req, res, await service.listOwnFxRequests(userId(req)));
};

export const create = async (req: Request, res: Response) => {
  try {
    const input = parse(createFxRequestSchema, req.body);
    const data = await service.createFxRequest(userId(req), input, req.ip, req.get("user-agent"), res.locals.idempotencyRecordId);
    send(req, res, data, 201);
  } catch (error) {
    await clearIdempotencyRecord(res);
    throw error;
  }
};

export const respond = async (req: Request, res: Response) => {
  send(req, res, await service.respondToFxRequest(requestIdParam(req), userId(req), parse(respondFxRequestSchema, req.body)));
};

export const cancel = async (req: Request, res: Response) => {
  send(req, res, await service.cancelFxRequest(requestIdParam(req), userId(req)));
};
