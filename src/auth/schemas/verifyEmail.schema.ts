import { z } from "zod";

export const verifyEmailSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Invalid email address"),

  otp: z
    .string()
    .regex(/^\d{6}$/, "OTP must be a 6-digit number"),

  password: z.string().min(1, "Password is required").max(128),
});

export const resendVerificationOtpSchema = verifyEmailSchema.omit({ otp: true });

export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;