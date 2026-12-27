import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { sendEmail } from "../../utils/mailer";
import { generateOtp } from "../utils/otp";
import { compareOtp, hashOtp } from "../utils/otpHash";
import { isDemoEmail } from "../../demo/demo.config";

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_WINDOW = 5;
const WINDOW_MS = 15 * 60 * 1000;

/** Staff (everyone who is not a customer) also need an emailed code; it can only be switched off outside production. */
export const isStaffOtpRequired = (role: string): boolean =>
  role !== "CUSTOMER" &&
  (process.env.NODE_ENV === "production" ||
    (process.env.STAFF_LOGIN_OTP_REQUIRED ?? "").trim().toLowerCase() !== "false");

const maskEmail = (email: string) => {
  const [name = "", domain = ""] = email.split("@");
  return `${name.slice(0, 2)}***@${domain}`;
};

/** Called only after the password has been checked. */
export const startStaffLoginChallenge = async (user: { id: string; email: string }) => {
  const recent = await prisma.loginOtp.count({
    where: { userId: user.id, createdAt: { gte: new Date(Date.now() - WINDOW_MS) } },
  });
  // Many visitors share a demo account.
  if (recent >= MAX_CODES_PER_WINDOW && !isDemoEmail(user.email)) {
    throw new AppError("Too many sign-in codes requested. Try again in 15 minutes", 429, ErrorCode.CONFLICT);
  }

  const otp = generateOtp();
  const otpHash = await hashOtp(otp);
  // Only the newest code can be used.
  await prisma.loginOtp.updateMany({ where: { userId: user.id, consumedAt: null }, data: { consumedAt: new Date() } });
  const record = await prisma.loginOtp.create({
    data: { userId: user.id, otpHash, expiresAt: new Date(Date.now() + OTP_TTL_MS) },
    select: { id: true },
  });

  try {
    await sendEmail({
      to: user.email,
      subject: "Banking Platform staff sign-in code",
      html: `<div><h2>Staff sign-in</h2><p>Use this 6-digit code:</p><h1>${otp}</h1><p>It expires in 5 minutes and can be used only once. If you did not try to sign in, change your password now.</p></div>`,
    });
  } catch (error) {
    await prisma.loginOtp.delete({ where: { id: record.id } }).catch(() => undefined);
    throw error;
  }

  return { otpRequired: true as const, challengeId: record.id, email: maskEmail(user.email), expiresInSeconds: OTP_TTL_MS / 1000 };
};

/** Returns the user whose code this is, or throws. A code works once. */
export const consumeStaffLoginChallenge = async (
  challengeId: string,
  otp: string,
  onWrongCode: (userId: string) => Promise<void>,
): Promise<string> => {
  const expired = () => new AppError("This sign-in code is no longer valid. Sign in again", 401, ErrorCode.UNAUTHORIZED);
  const record = await prisma.loginOtp.findUnique({ where: { id: challengeId } });
  if (!record || record.consumedAt || record.expiresAt <= new Date()) throw expired();

  // Count the attempt atomically BEFORE checking the code, so parallel guesses
  // cannot get past the limit.
  const claimed = await prisma.loginOtp.updateMany({
    where: { id: record.id, consumedAt: null, attempts: { lt: MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (claimed.count !== 1) throw expired();
  if (!(await compareOtp(otp, record.otpHash))) {
    await onWrongCode(record.userId);
    throw new AppError("Incorrect code", 401, ErrorCode.UNAUTHORIZED);
  }
  const consumed = await prisma.loginOtp.updateMany({
    where: { id: record.id, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (consumed.count !== 1) throw expired();
  return record.userId;
};
