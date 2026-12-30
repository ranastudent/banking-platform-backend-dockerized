import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";

import { prisma } from "../../config/prisma";
import { env } from "../../config/env";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { writeAuditLog, writeSecurityAuditLogSafely } from "../../audit/audit.service";
import type { AuditContext } from "../../audit/audit.types";
import { comparePassword } from "../utils/password";
import { describeDevice } from "../utils/device";
import { sendEmail } from "../../utils/mailer";
import { issueSession, type SessionContext } from "./session.service";

/*
 * Passkeys (WebAuthn). The private key never leaves the user's device; the
 * device asks for a fingerprint, face or PIN before it signs, so one passkey
 * sign-in proves both "has the device" and "is the person". That is why it
 * replaces the password and the emailed code, for staff too.
 *
 * The web app's own address decides the passkey's site (RP ID): the request
 * must come from an address in CORS_ORIGINS, and the passkey is bound to it.
 */

const CHALLENGE_MINUTES = 5;
const MAX_PASSKEYS = 10;
const RP_NAME = "Banking Platform";

const siteOf = (origin: string | undefined) => {
  if (!origin || !env.corsOrigins.includes(origin)) {
    throw new AppError("Passkeys work only from the Banking Platform website", 400, ErrorCode.BAD_REQUEST);
  }
  return { origin, rpId: new URL(origin).hostname };
};

const newChallenge = async (purpose: "REGISTER" | "SIGN_IN", challenge: string, site: { origin: string; rpId: string }, userId?: string) => {
  // Old challenges are of no use; keep the table small.
  await prisma.passkeyChallenge.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 60 * 60_000) } } });
  return prisma.passkeyChallenge.create({
    data: { purpose, challenge, userId: userId ?? null, ...site, expiresAt: new Date(Date.now() + CHALLENGE_MINUTES * 60_000) },
    select: { id: true },
  });
};

/** A challenge can be answered once, before it expires, from the site it was made for. */
const useChallenge = async (id: string, purpose: "REGISTER" | "SIGN_IN", origin: string | undefined, userId?: string) => {
  const now = new Date();
  const record = await prisma.passkeyChallenge.findUnique({ where: { id } });
  const claimed = record && record.purpose === purpose && record.expiresAt > now && (purpose === "SIGN_IN" || record.userId === userId)
    ? await prisma.passkeyChallenge.updateMany({ where: { id, consumedAt: null }, data: { consumedAt: now } })
    : { count: 0 };
  if (!record || claimed.count !== 1 || record.origin !== origin) {
    throw new AppError("This passkey request has expired. Please try again.", 400, ErrorCode.BAD_REQUEST);
  }
  return record;
};

const passkeyName = (name: string | undefined, userAgent: string | undefined) =>
  (name?.trim() || `Passkey on ${describeDevice(userAgent)}`).slice(0, 60);

export const listMyPasskeys = async (userId: string) =>
  prisma.passkeyCredential.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: { id: true, name: true, createdAt: true, lastUsedAt: true, deviceType: true, backedUp: true },
  });

/** Step 1 of adding a passkey. The current password is asked again first. */
export const startPasskeyRegistration = async (userId: string, currentPassword: string, origin: string | undefined) => {
  const site = siteOf(origin);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true, passwordHash: true, passkeys: { select: { credentialId: true, transports: true } } },
  });
  if (!user) throw new AppError("User not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
  if (!(await comparePassword(currentPassword, user.passwordHash))) {
    throw new AppError("Your current password is not correct", 400, ErrorCode.BAD_REQUEST);
  }
  if (user.passkeys.length >= MAX_PASSKEYS) {
    throw new AppError(`You can have at most ${MAX_PASSKEYS} passkeys. Remove one first.`, 409, ErrorCode.CONFLICT);
  }
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: site.rpId,
    userName: user.email,
    userDisplayName: user.name,
    userID: new TextEncoder().encode(user.id),
    attestationType: "none",
    excludeCredentials: user.passkeys.map((p) => ({ id: p.credentialId, transports: p.transports as AuthenticatorTransportFuture[] })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  const challenge = await newChallenge("REGISTER", options.challenge, site, user.id);
  return { challengeId: challenge.id, options };
};

/** Step 2: the browser's answer is checked and the passkey is saved. */
export const finishPasskeyRegistration = async (
  userId: string,
  input: { challengeId: string; name?: string | undefined; response: RegistrationResponseJSON },
  origin: string | undefined,
  context: AuditContext = {},
) => {
  const challenge = await useChallenge(input.challengeId, "REGISTER", origin, userId);
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origin,
      expectedRPID: challenge.rpId,
      requireUserVerification: true,
    });
  } catch {
    throw new AppError("The passkey could not be checked. Please try again.", 400, ErrorCode.BAD_REQUEST);
  }
  if (!verification.verified) throw new AppError("The passkey could not be checked. Please try again.", 400, ErrorCode.BAD_REQUEST);
  const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;
  if (await prisma.passkeyCredential.findUnique({ where: { credentialId: credential.id }, select: { id: true } })) {
    throw new AppError("This passkey is already saved", 409, ErrorCode.CONFLICT);
  }
  const name = passkeyName(input.name, context.userAgent);
  const saved = await prisma.$transaction(async (tx) => {
    const created = await tx.passkeyCredential.create({
      data: {
        userId, credentialId: credential.id, publicKey: Buffer.from(credential.publicKey), counter: BigInt(credential.counter),
        transports: credential.transports ?? [], deviceType: credentialDeviceType, backedUp: credentialBackedUp, name,
      },
      select: { id: true, name: true, createdAt: true, lastUsedAt: true, deviceType: true, backedUp: true },
    });
    await writeAuditLog({
      userId, action: "PASSKEY_ADDED", resource: "USER", resourceId: userId,
      description: `Passkey "${name}" was added.`, ...context, metadata: { passkeyId: created.id, deviceType: credentialDeviceType },
    }, tx);
    return created;
  });
  const owner = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (owner) {
    await sendEmail({
      to: owner.email,
      subject: "A passkey was added to your account",
      html: "<div><h2>New passkey</h2><p>A passkey was added to your Banking Platform account. It can now be used to sign in. If this was not you, remove it under Profile &amp; settings → Passkeys and change your password.</p></div>",
    }).catch(() => undefined);
  }
  return saved;
};

export const removeMyPasskey = async (userId: string, passkeyId: string, context: AuditContext = {}) => {
  await prisma.$transaction(async (tx) => {
    const removed = await tx.passkeyCredential.deleteMany({ where: { id: passkeyId, userId } });
    if (removed.count !== 1) throw new AppError("Passkey not found", 404, ErrorCode.RESOURCE_NOT_FOUND);
    await writeAuditLog({
      userId, action: "PASSKEY_REMOVED", resource: "USER", resourceId: userId,
      description: "A passkey was removed.", ...context, metadata: { passkeyId },
    }, tx);
  });
  return { removed: true };
};

/** Step 1 of signing in: any saved passkey may answer (the device offers the right one). */
export const startPasskeySignIn = async (origin: string | undefined) => {
  const site = siteOf(origin);
  const options = await generateAuthenticationOptions({ rpID: site.rpId, userVerification: "required", allowCredentials: [] });
  const challenge = await newChallenge("SIGN_IN", options.challenge, site);
  return { challengeId: challenge.id, options };
};

const FAILED = "This passkey could not sign you in";

/** Step 2: check the signature and sign in. No password or emailed code is needed. */
export const finishPasskeySignIn = async (
  input: { challengeId: string; response: AuthenticationResponseJSON },
  origin: string | undefined,
  context: SessionContext = {},
) => {
  const challenge = await useChallenge(input.challengeId, "SIGN_IN", origin);
  const passkey = await prisma.passkeyCredential.findUnique({
    where: { credentialId: input.response.id },
    include: { user: { select: { id: true, email: true, role: true, status: true, emailVerifiedAt: true } } },
  });
  const fail = async (reason: string, userId: string | null) => {
    await writeSecurityAuditLogSafely({
      action: "LOGIN_FAILED", resource: "USER", resourceId: userId, userId, success: false,
      failureReason: reason, ipAddress: context.ipAddress, userAgent: context.userAgent, requestId: context.requestId,
      metadata: { method: "PASSKEY" },
    });
    return new AppError(FAILED, 401, ErrorCode.UNAUTHORIZED);
  };
  if (!passkey) {
    // Most often the demo was reset (it empties every table) while the device
    // still remembers the passkey. Say so, and give the client a code it can use
    // to ask the browser to forget the stale passkey.
    await fail("Unknown passkey", null);
    throw new AppError(
      "This passkey is no longer saved on this site. Sign in another way, then add the passkey again.",
      401,
      "PASSKEY_NOT_FOUND",
    );
  }

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: challenge.origin,
      expectedRPID: challenge.rpId,
      requireUserVerification: true,
      credential: {
        id: passkey.credentialId,
        publicKey: new Uint8Array(passkey.publicKey),
        counter: Number(passkey.counter),
        transports: passkey.transports as AuthenticatorTransportFuture[],
      },
    });
  } catch {
    throw await fail("Passkey signature not valid", passkey.userId);
  }
  if (!verification.verified) throw await fail("Passkey signature not valid", passkey.userId);

  const { user } = passkey;
  if (!user.emailVerifiedAt || user.status !== "ACTIVE") {
    await fail("Account is not active", user.id);
    throw new AppError("Your account is not active", 403, ErrorCode.FORBIDDEN);
  }
  await prisma.passkeyCredential.update({
    where: { id: passkey.id },
    data: { counter: BigInt(verification.authenticationInfo.newCounter), lastUsedAt: new Date() },
  });
  return issueSession(user, context, "PASSKEY");
};
