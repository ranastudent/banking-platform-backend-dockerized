import { clearIdempotencyRecord } from "../../middleware/idempotency.middleware";
import type { Request,Response } from "express";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { treasuryFxSchema } from "../schemas/treasury-fx.schema";
import { requestTreasuryFx } from "../services/change-request.service";

export const createTreasuryFx = async(req:Request,res:Response):Promise<void>=>{
  if(!req.user) throw new AppError("Authentication required",401,ErrorCode.UNAUTHORIZED);
  const parsed=treasuryFxSchema.safeParse(req.body);
  if(!parsed.success) throw new AppError(parsed.error.issues[0]?.message??"Invalid treasury FX request",400,ErrorCode.VALIDATION_ERROR);
  const adminId=req.user.id;
  // Nothing moves yet: a second admin has to approve the request.
  const result=await requestTreasuryFx(parsed.data,adminId,res.locals.idempotencyRecordId)
    .catch(async(error)=>{await clearIdempotencyRecord(res);throw error;});
  res.status(202).json({success:true,data:result,requestId:req.requestId});
};
