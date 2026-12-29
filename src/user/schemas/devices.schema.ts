import { z } from "zod";

/** What the browser returns from navigator.credentials; checked in detail by WebAuthn. */
export const passkeyResponseSchema = z.object({
  id: z.string().min(1).max(1024),
  rawId: z.string().min(1).max(1024),
  type: z.literal("public-key"),
  response: z.record(z.string(), z.unknown()),
  clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  authenticatorAttachment: z.string().max(40).optional(),
});

export const passkeyOptionsSchema = z.object({ currentPassword: z.string().min(1).max(128) }).strict();

export const savePasskeySchema = z.object({
  challengeId: z.string().uuid(),
  name: z.string().trim().max(60).optional(),
  response: passkeyResponseSchema,
}).strict();

export const passkeySignInSchema = z.object({
  challengeId: z.string().uuid(),
  response: passkeyResponseSchema,
}).strict();

export const sessionIdParams = z.object({ sessionId: z.string().uuid() });
export const passkeyIdParams = z.object({ passkeyId: z.string().uuid() });
