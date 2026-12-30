import { z } from "zod";
import { prisma } from "../../config/prisma";
import { isMoneyOtpRequired, requestActionOtp, verifyActionOtp } from "../services/action-otp.service";
import type { Request, Response } from "express";

import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import {
  clearIdempotencyRecord,
  completeIdempotencyRecord,
} from "../../middleware/idempotency.middleware";
import { prepareWithdrawal } from "../services/withdrawal.service";

export const processWithdrawal = async (
  req: Request,
  res: Response,
): Promise<void> => {
  const accountId = req.params.accountId;

  if (!req.user) {
    throw new AppError(
      "Authentication required",
      401,
      ErrorCode.UNAUTHORIZED,
    );
  }

  if (
    typeof accountId !== "string" ||
    accountId.trim() === ""
  ) {
    throw new AppError(
      "Account ID is required",
      400,
      ErrorCode.BAD_REQUEST,
    );
  }

  let result;
  const { otp, ...withdrawal } = req.body;

  try {
    // Customers confirm with an OTP. Admin-created withdrawals instead need a
    // second admin's approval.
    if (req.user.role === "CUSTOMER" && isMoneyOtpRequired()) {
      await verifyActionOtp(req.user.id, "WITHDRAWAL", withdrawalOtpDetails(accountId, withdrawal), otp);
    }
    result = await prepareWithdrawal(
      req.user,
      accountId,
      withdrawal,
      {
        auditContext: {
          requestId: req.requestId,
          ipAddress: req.ip,
          userAgent: req.get("user-agent") ?? undefined,
        },
      },
    );
  } catch (error) {
    /*
     * The financial operation failed.
     * Release the idempotency reservation so a
     * failed request can be retried.
     */
    await clearIdempotencyRecord(res);
    throw error;
  }

  const responseData = {
    message:
      "Withdrawal request created successfully; funds are on hold pending admin review",

    accountId:
      result.account.id,

    accountNumber:
      result.account.accountNumber,

    currency:
      result.currency.code,

    amount:
      result.amount.toString(),

    balance: {
      balanceBefore:
        result.balanceBefore,

      balanceAfter:
        result.balanceAfter,

      lockedBalance:
        result.lockedBalance,
    },

    transaction:
      result.transaction,

    ledgerEntry:
      result.ledgerEntry,

    auditLog:
      result.auditLog,

    userId:
      req.user.id,

    userRole:
      req.user.role,
  };

  /*
   * Save the exact successful response.
   */
  await completeIdempotencyRecord(
    res,
    200,
    responseData,
  );

  res.status(200).json({
    success: true,
    data: responseData,
    requestId: req.requestId,
  });
};
export const withdrawalOtpDetails = (accountId: string, input: { amount: string; currency: string }) => ({
  accountId,
  amount: input.amount,
  currency: input.currency,
});

export const requestWithdrawalOtp = async (req: Request, res: Response): Promise<void> => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  const accountId = String(req.params.accountId);
  const owned = z.uuid().safeParse(accountId).success &&
    (await prisma.account.count({ where: { id: accountId, userId: req.user.id, status: "ACTIVE" } })) === 1;
  if (!owned) throw new AppError("Active account not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  const data = await requestActionOtp(req.user.id, "WITHDRAWAL", withdrawalOtpDetails(accountId, req.body));
  res.status(200).json({ success: true, data, requestId: req.requestId });
};
