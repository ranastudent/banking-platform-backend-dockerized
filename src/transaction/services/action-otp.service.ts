import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { generateOtp } from "../../auth/utils/otp";
import { hashOtp, compareOtp } from "../../auth/utils/otpHash";
import { sendEmail } from "../../utils/mailer";
import { otpDestination } from "../../demo/demo.config";

const OTP_TTL_MS = 5 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;

export type OtpPurpose = "WITHDRAWAL" | "FX_EXCHANGE";
type OtpDetails = Record<string, string>;

/** OTP is required for moving money; it can only be switched off outside production. */
export const isMoneyOtpRequired = (): boolean =>
  process.env.NODE_ENV === "production" ||
  (process.env.TRANSACTION_OTP_REQUIRED ?? "").trim().toLowerCase() !== "false";

export const requestActionOtp = async (userId: string, purpose: OtpPurpose, details: OtpDetails) => {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
  const recent = await prisma.transferOtp.findFirst({
    where: {
      userId,
      createdAt: { gte: new Date(Date.now() - RESEND_COOLDOWN_MS) },
      transferDetails: { path: ["purpose"], equals: purpose },
    },
    select: { id: true },
  });
  if (recent) throw new AppError("Please wait 60 seconds before requesting another OTP", 429, ErrorCode.CONFLICT);

  const otp = generateOtp();
  const record = await prisma.transferOtp.create({
    data: {
      userId,
      transferDetails: { ...details, purpose },
      otpHash: await hashOtp(otp),
      expiresAt: new Date(Date.now() + OTP_TTL_MS),
    },
    select: { id: true },
  });

  const label = purpose === "WITHDRAWAL" ? "withdrawal" : "currency exchange";
  try {
    await sendEmail({
      to: user.email,
      subject: `Banking Platform ${label} verification`,
      html: `<div><h2>Confirm your ${label}</h2><p>Use this 6-digit OTP:</p><h1>${otp}</h1><p>It expires in 5 minutes and can be used only once. Do not share it.</p></div>`,
    });
  } catch (error) {
    await prisma.transferOtp.delete({ where: { id: record.id } }).catch(() => undefined);
    throw error;
  }
  return { message: `OTP sent to ${otpDestination(user.email)}. It expires in 5 minutes.`, expiresInSeconds: 300 };
};

export const verifyActionOtp = async (
  userId: string,
  purpose: OtpPurpose,
  details: OtpDetails,
  otp: string | undefined,
): Promise<void> => {
  if (!otp) throw new AppError("OTP is required. Request an OTP first.", 400, ErrorCode.VALIDATION_ERROR);
  const record = await prisma.transferOtp.findFirst({
    where: { userId, consumedAt: null, transferDetails: { path: ["purpose"], equals: purpose } },
    orderBy: { createdAt: "desc" },
  });
  if (!record || record.expiresAt <= new Date()) {
    throw new AppError("No active OTP found. Request a new OTP.", 400, ErrorCode.VALIDATION_ERROR);
  }
  const saved = record.transferDetails as Record<string, unknown>;
  if (Object.entries(details).some(([key, value]) => saved[key] !== value)) {
    throw new AppError("OTP does not match these details. Request a new OTP.", 400, ErrorCode.VALIDATION_ERROR);
  }

  // Count the attempt in one atomic statement BEFORE checking the code, so
  // parallel guesses cannot get past the limit.
  const claimed = await prisma.transferOtp.updateMany({
    where: { id: record.id, consumedAt: null, attempts: { lt: MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (claimed.count !== 1) {
    throw new AppError("Too many incorrect OTP attempts. Request a new OTP later.", 429, ErrorCode.CONFLICT);
  }
  if (!(await compareOtp(otp, record.otpHash))) {
    throw new AppError("Incorrect OTP", 400, ErrorCode.VALIDATION_ERROR);
  }
  const consumed = await prisma.transferOtp.updateMany({
    where: { id: record.id, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (consumed.count !== 1) throw new AppError("OTP was already used", 409, ErrorCode.CONFLICT);
};
