import { randomUUID } from "node:crypto";
import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { generateOtp } from "../../auth/utils/otp";
import { hashOtp, compareOtp } from "../../auth/utils/otpHash";
import { sendEmail } from "../../utils/mailer";
import { otpDestination } from "../../demo/demo.config";
import type { TransferInput } from "../schemas/transfer.schema";
import type { ExternalBeneficiaryTransferInput } from "../schemas/beneficiary.schema";
import { normalizeExternalBeneficiaryReference, isExternalBeneficiaryVerificationAllowedInCurrentMode } from "./beneficiary-provider.validation";

const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

const normalizedDetails = (input: TransferInput) => ({
  senderAccount: input.senderAccount.trim(),
  receiverAccount: input.receiverAccount.trim(),
  amount: input.amount.trim(),
  currency: input.currency.toUpperCase(),
  beneficiaryId: input.beneficiaryId ?? null,
});

export const requestTransferOtp = async (userId: string, input: TransferInput) => {
  const details = normalizedDetails(input);
  const account = await prisma.account.findFirst({
    where: { accountNumber: details.senderAccount, userId },
    select: { id: true, status: true, user: { select: { email: true, status: true } } },
  });
  if (!account) throw new AppError("Source account not found or not owned by you", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (account.status !== "ACTIVE" || account.user.status !== "ACTIVE") {
    throw new AppError("Account or customer is not active", 409, ErrorCode.CONFLICT);
  }

  const recent = await prisma.transferOtp.findMany({
    where: { userId, createdAt: { gte: new Date(Date.now() - RESEND_COOLDOWN_MS) } },
    select: { transferDetails: true },
  });
  // Withdrawal/FX codes carry a purpose and have their own cooldown.
  const latest = recent.some((row) => !(row.transferDetails as { purpose?: string }).purpose);
  if (latest) throw new AppError("Please wait 60 seconds before requesting another transfer OTP", 429, ErrorCode.CONFLICT);

  const otp = generateOtp();
  const otpHash = await hashOtp(otp);
  const otpId = randomUUID();
  await prisma.transferOtp.create({
    data: {
      id: otpId,
      userId,
      transferDetails: details,
      otpHash,
      expiresAt: new Date(Date.now() + OTP_TTL_MS),
    },
  });

  try {
    await sendEmail({
      to: account.user.email,
      subject: "Banking Platform transfer verification",
      html: `<div><h2>Confirm your transfer</h2><p>Use this 6-digit OTP to verify your transfer:</p><h1>${otp}</h1><p>This OTP expires in 5 minutes and can be used only once.</p><p>If you did not initiate this transfer, do not share this code.</p></div>`,
    });
  } catch (error) {
    await prisma.transferOtp.delete({ where: { id: otpId } }).catch(() => undefined);
    throw error;
  }
  return { message: `Transfer OTP sent to ${otpDestination(account.user.email)}. It expires in 5 minutes.`, expiresInSeconds: 300 };
};

export const verifyTransferOtp = async (userId: string, input: TransferInput, otp: string) => {
  const details = normalizedDetails(input);
  const verified = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{
      id: string; otp_hash: string; transfer_details: unknown; expires_at: Date;
      attempts: number; consumed_at: Date | null;
    }>>`
      SELECT id, otp_hash, transfer_details, expires_at, attempts, consumed_at
      FROM transfer_otps
      WHERE user_id = ${userId}::uuid AND consumed_at IS NULL
        AND transfer_details->>'purpose' IS NULL
      ORDER BY created_at DESC
      LIMIT 1
      FOR UPDATE
    `;
    const record = rows[0];
    if (!record) throw new AppError("No active transfer OTP found. Request a new OTP.", 400, ErrorCode.VALIDATION_ERROR);
    if (record.expires_at <= new Date()) throw new AppError("Transfer OTP expired. Request a new OTP.", 400, ErrorCode.VALIDATION_ERROR);
    if (record.attempts >= MAX_ATTEMPTS) throw new AppError("Too many incorrect OTP attempts. Request a new OTP later.", 429, ErrorCode.CONFLICT);

    const saved = record.transfer_details as Record<string, unknown>;
    if (
      saved.senderAccount !== details.senderAccount ||
      saved.receiverAccount !== details.receiverAccount ||
      saved.amount !== details.amount ||
      saved.currency !== details.currency ||
      (saved.beneficiaryId ?? null) !== details.beneficiaryId
    ) {
      throw new AppError("OTP does not match these transfer details. Request a new OTP for changed details.", 400, ErrorCode.VALIDATION_ERROR);
    }

    const matches = await compareOtp(otp, record.otp_hash);
    if (!matches) {
      await tx.transferOtp.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
      return false;
    }

    const consumed = await tx.transferOtp.updateMany({
      where: { id: record.id, userId, consumedAt: null, attempts: { lt: MAX_ATTEMPTS }, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) throw new AppError("Transfer OTP could not be consumed", 409, ErrorCode.CONFLICT);
    return true;
  });
  if (!verified) throw new AppError("Incorrect OTP", 400, ErrorCode.VALIDATION_ERROR);
  return { verified: true };
};


const toOtpTransferInput = (input: ExternalBeneficiaryTransferInput): TransferInput => ({
  senderAccount: input.senderAccount,
  receiverAccount: `EXTERNAL:${input.beneficiaryId}`,
  beneficiaryId: input.beneficiaryId,
  amount: input.amount,
  currency: input.currency,
});

const assertExternalBeneficiaryOtpReady = async (
  userId: string,
  input: ExternalBeneficiaryTransferInput,
): Promise<void> => {
  const [source, beneficiary, currency] = await Promise.all([
    prisma.account.findFirst({
      where: { accountNumber: input.senderAccount, userId, status: "ACTIVE", user: { is: { status: "ACTIVE" } } },
      select: { id: true },
    }),
    prisma.beneficiary.findFirst({
      where: { id: input.beneficiaryId, userId, beneficiaryType: "EXTERNAL", status: "ACTIVE" },
      select: {
        id: true, provider: true, accountReference: true, currencyCode: true,
        verificationStatus: true, verificationMetadata: true,
      },
    }),
    prisma.currency.findFirst({
      where: { code: input.currency, isActive: true },
      select: { code: true },
    }),
  ]);

  if (!source) throw new AppError("Active source account not found or not owned by you", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (!beneficiary || !beneficiary.provider || beneficiary.provider === "INTERNAL") {
    throw new AppError("Active external beneficiary not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  }
  if (beneficiary.currencyCode !== input.currency) {
    throw new AppError("Transfer currency does not match the saved beneficiary currency", 409, ErrorCode.CONFLICT);
  }
  if (!currency) throw new AppError("Currency not found or inactive", 404, ErrorCode.RESOURCE_NOT_FOUND);
  normalizeExternalBeneficiaryReference(beneficiary.provider, beneficiary.accountReference, input.currency);
  if (!isExternalBeneficiaryVerificationAllowedInCurrentMode(beneficiary.verificationStatus, beneficiary.verificationMetadata)) {
    throw new AppError("Recipient must be verified before an external transfer can be requested", 409, ErrorCode.CONFLICT);
  }
};

export const requestExternalBeneficiaryTransferOtp = async (
  userId: string,
  input: ExternalBeneficiaryTransferInput,
) => {
  await assertExternalBeneficiaryOtpReady(userId, input);
  return requestTransferOtp(userId, toOtpTransferInput(input));
};

export const verifyExternalBeneficiaryTransferOtp = async (
  userId: string,
  input: ExternalBeneficiaryTransferInput,
  otp: string,
) => {
  await assertExternalBeneficiaryOtpReady(userId, input);
  return verifyTransferOtp(userId, toOtpTransferInput(input), otp);
};
