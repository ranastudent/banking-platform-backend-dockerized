import "../setup";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sent: string[] = [];
vi.mock("../../auth/services/email.service", () => ({
  sendRegistrationOtpEmail: vi.fn(async (_email: string, otp: string) => { sent.push(otp); }),
}));

import { prisma } from "../../config/prisma";
import { registerUser } from "../../auth/services/auth.service";
import { resendRegistrationOtp } from "../../auth/services/resend-registration-otp.service";
import { verifyEmail } from "../../auth/services/verify-email.service";

describe("resending the registration code", () => {
  const password = "StrongPassword123!";
  let email = "";

  const waitAMinute = () => prisma.$executeRaw`UPDATE pending_registrations SET updated_at = updated_at - interval '61 seconds' WHERE email = ${email}`;

  beforeEach(async () => {
    sent.length = 0;
    email = `resend-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
    await registerUser({ name: "Resend Person", email, password });
  });

  it("makes the person wait a minute", async () => {
    await expect(resendRegistrationOtp({ email, password })).rejects.toMatchObject({ statusCode: 429 });
    expect(sent).toHaveLength(1);
  });

  it("sends nothing without the registration password or for an unknown email", async () => {
    await waitAMinute();
    await expect(resendRegistrationOtp({ email, password: "Wrong-Password-1!" })).rejects.toMatchObject({ statusCode: 400 });
    await expect(resendRegistrationOtp({ email: "nobody@example.com", password })).rejects.toMatchObject({ statusCode: 400 });
    expect(sent).toHaveLength(1);
  });

  it("sends a new code that verifies, and stops after five resends", async () => {
    for (let i = 0; i < 5; i += 1) {
      await waitAMinute();
      await resendRegistrationOtp({ email, password });
    }
    await waitAMinute();
    await expect(resendRegistrationOtp({ email, password })).rejects.toMatchObject({ statusCode: 429 });
    expect(sent).toHaveLength(6);
    await verifyEmail({ email, otp: sent[5]!, password });
    expect(await prisma.user.findUnique({ where: { email } })).not.toBeNull();
    await prisma.user.update({ where: { email }, data: { status: "INACTIVE" } });
  });
});
