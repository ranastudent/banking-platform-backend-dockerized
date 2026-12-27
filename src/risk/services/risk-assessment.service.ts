import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { toBdt } from "../../transaction/services/transaction-limits.service";
import { env } from "../../config/env";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import type { TransferInput } from "../../transaction/schemas/transfer.schema";
import { recordTransferVelocity } from "./velocity.service";
import { riskEngine } from "../risk.engine";

export const assessTransferRisk = async (input: {
  userId: string;
  senderAccountId: string;
  receiverAccountId: string;
  receiverAccountNumber: string;
  transfer: TransferInput;
}) => {
  const { userId, senderAccountId, receiverAccountId, receiverAccountNumber, transfer } = input;
  try {
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const [beneficiary, failedAttempts, recentTransfers, velocity] = await Promise.all([
      transfer.beneficiaryId
        ? prisma.beneficiary.findFirst({
            where: { id: transfer.beneficiaryId, userId, status: "ACTIVE" },
            select: { id: true },
          })
        : prisma.beneficiary.findFirst({
            where: { userId, accountId: receiverAccountId, beneficiaryType: "INTERNAL", status: "ACTIVE" },
            select: { id: true },
          }),
      prisma.transaction.count({
        where: { sourceAccountId: senderAccountId, type: { in: ["INTERNAL_TRANSFER", "EXTERNAL_TRANSFER"] }, status: "FAILED", createdAt: { gte: hourAgo } },
      }),
      prisma.transaction.groupBy({
        by: ["currencyCode"],
        where: { sourceAccountId: senderAccountId, type: { in: ["INTERNAL_TRANSFER", "EXTERNAL_TRANSFER"] }, status: "COMPLETED", createdAt: { gte: hourAgo } },
        _sum: { amount: true },
        _count: { _all: true },
      }),
      recordTransferVelocity(userId, senderAccountId),
    ]);

    const requested = Number(transfer.amount);
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new AppError("Invalid transfer amount for risk assessment", 400, ErrorCode.BAD_REQUEST);
    }

    // Risk thresholds are BDT values, so every amount is converted first.
    const amount = Number(await toBdt(prisma, transfer.currency, new Prisma.Decimal(transfer.amount)));
    let recentTotalBdt = new Prisma.Decimal(0);
    let recentCount = 0;
    for (const row of recentTransfers) {
      recentTotalBdt = recentTotalBdt.add(await toBdt(prisma, row.currencyCode, row._sum.amount ?? new Prisma.Decimal(0)));
      recentCount += row._count._all;
    }

    const localHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: env.transactionLimits.timeZone,
        hour: "2-digit",
        hourCycle: "h23",
      }).formatToParts(now).find((part) => part.type === "hour")?.value ?? now.getUTCHours(),
    );

    return riskEngine.assess({
      userId,
      senderAccountId,
      receiverAccountId,
      receiverAccountNumber,
      amount,
      currency: "BDT",
      isNewBeneficiary: !beneficiary,
      failedAttemptsLastHour: failedAttempts,
      transfersLastHour: velocity.transfersLastHour,
      transfersLastMinute: velocity.transfersLastMinute,
      averageCompletedTransferAmount: recentCount ? Number(recentTotalBdt.div(recentCount)) : null,
      hourOfDay: localHour,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    console.error("[risk] assessment dependency failed", {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new AppError(
      "Risk assessment is temporarily unavailable. Please retry later.",
      503,
      ErrorCode.INTERNAL_SERVER_ERROR,
    );
  }
};
