import type { Request, Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  createBeneficiary as createBeneficiaryService,
  deleteBeneficiary as deleteBeneficiaryService,
  listBeneficiaries as listBeneficiariesService,
  authorizeBeneficiaryView,
  updateBeneficiary as updateBeneficiaryService,
  verifyExternalBeneficiary as verifyExternalBeneficiaryService,
} from "../services/beneficiary.service";
import type {
  BeneficiaryIdParams,
  CreateBeneficiaryInput,
  ListBeneficiariesQuery,
  UpdateBeneficiaryInput,
} from "../schemas/beneficiary.schema";

const requireAuthenticatedUser = (req: Request) => {
  if (!req.user) {
    throw new AppError(
      "Authentication required",
      401,
      ErrorCode.UNAUTHORIZED,
    );
  }

  return req.user;
};

export const createBeneficiary = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireAuthenticatedUser(req);
  const input = req.body as CreateBeneficiaryInput;
  const beneficiary = await createBeneficiaryService(user, input, {
    requestId: req.requestId,
    ipAddress: req.ip,
    userAgent: req.get("user-agent") ?? undefined,
  });

  res.status(201).json({
    success: true,
    data: { beneficiary },
    requestId: req.requestId,
  });
};

export const listBeneficiaries = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireAuthenticatedUser(req);
  const query = req.validatedQuery as ListBeneficiariesQuery;
  const result = await listBeneficiariesService(user.id, query);

  res.status(200).json({
    success: true,
    data: result,
    requestId: req.requestId,
  });
};

export const updateBeneficiary = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireAuthenticatedUser(req);
  const params = req.validatedParams as BeneficiaryIdParams;
  const input = req.body as UpdateBeneficiaryInput;
  const beneficiary = await updateBeneficiaryService(
    user.id,
    params.beneficiaryId,
    input,
    {
      requestId: req.requestId,
      ipAddress: req.ip,
      userAgent: req.get("user-agent") ?? undefined,
    },
  );

  res.status(200).json({
    success: true,
    data: { beneficiary },
    requestId: req.requestId,
  });
};

export const deleteBeneficiary = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireAuthenticatedUser(req);
  const params = req.validatedParams as BeneficiaryIdParams;

  await deleteBeneficiaryService(user.id, params.beneficiaryId, {
    requestId: req.requestId,
    ipAddress: req.ip,
    userAgent: req.get("user-agent") ?? undefined,
  });

  res.status(200).json({
    success: true,
    data: {
      id: params.beneficiaryId,
      deleted: true,
      removed: true,
      status: "INACTIVE",
    },
    requestId: req.requestId,
  });
};

export const getBeneficiary = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireAuthenticatedUser(req);
  const params = req.validatedParams as BeneficiaryIdParams;
  const beneficiaryId = params.beneficiaryId;

  const beneficiary = await authorizeBeneficiaryView(
    beneficiaryId,
    user.id,
    user.role,
  );

  res.status(200).json({
    success: true,
    data: { beneficiary },
    requestId: req.requestId,
  });
};


export const verifyExternalBeneficiary = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const user = requireAuthenticatedUser(req);
  const params = req.validatedParams as BeneficiaryIdParams;
  const result = await verifyExternalBeneficiaryService(user.id, params.beneficiaryId, {
    requestId: req.requestId,
    ipAddress: req.ip,
    userAgent: req.get("user-agent") ?? undefined,
  });
  res.status(200).json({
    success: true,
    data: result,
    requestId: req.requestId,
  });
};
