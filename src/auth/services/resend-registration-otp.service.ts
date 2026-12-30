import { prisma } from "../../config/prisma";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { comparePassword } from "../utils/password";
import { OTP_TTL_MS, sendPendingRegistrationOtp } from "./otp.service";

export const RESEND_WAIT_MS = 60 * 1000;
/** The first code plus five more, then the person has to register again. */
const MAX_CODES_PER_REGISTRATION = 6;
const PENDING_REGISTRATION_TTL_MS = 30 * 60 * 1000;

const refuse = (message: string, status = 400) =>
  new AppError(message, status, ErrorCode.BAD_REQUEST);

/**
 * Sends a new registration code. The password chosen at registration is required,
 * so nobody else can make the server email a stranger again and again.
 */
export const resendRegistrationOtp = async (input: { email: string; password: string }) => {
  const email = input.email.trim().toLowerCase();
  const now = new Date();
  const pending = await prisma.pendingRegistration.findUnique({
    where: { email },
    select: { id: true, passwordHash: true, expiresAt: true, _count: { select: { otps: true } } },
  });

  if (!pending || pending.expiresAt <= now || !(await comparePassword(input.password, pending.passwordHash))) {
    throw refuse("Could not send a new code. Check the password, or register again.");
  }
  if (pending._count.otps >= MAX_CODES_PER_REGISTRATION) {
    throw refuse("Too many codes were requested. Please register again.", 429);
  }

  // Claimed in one statement, so two quick clicks send only one email.
  const claimed = await prisma.pendingRegistration.updateMany({
    where: { id: pending.id, updatedAt: { lte: new Date(now.getTime() - RESEND_WAIT_MS) } },
    data: { expiresAt: new Date(now.getTime() + PENDING_REGISTRATION_TTL_MS), updatedAt: now },
  });
  if (claimed.count !== 1) throw refuse("Please wait a minute before asking for another code.", 429);

  // Verification always uses the newest code, so earlier ones stop working.
  await sendPendingRegistrationOtp(pending.id, email);

  return { expiresInSeconds: OTP_TTL_MS / 1000, resendAfterSeconds: RESEND_WAIT_MS / 1000 };
};
