import { randomUUID as id } from "node:crypto";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; html: string }> }));
vi.mock("../../utils/mailer", () => ({
  sendEmail: vi.fn(async (message: { to: string; subject: string; html: string }) => { mail.sent.push(message); }),
}));

import app from "../../app";
import { env } from "../../config/env";
import { prisma } from "../../config/prisma";
import { describeDevice } from "../../auth/utils/device";
import { createSoftPasskey } from "../helpers/softPasskey";

const PASSWORD = "Str0ng!Passw0rd";
const ORIGIN = env.corsOrigins[0]!;
const CHROME_WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const deviceA = "device-a-" + "a".repeat(20);
const deviceB = "device-b-" + "b".repeat(20);

const makeUser = async (role: "CUSTOMER" | "ADMIN" = "CUSTOMER") =>
  prisma.user.create({
    data: {
      name: `${role} tester`, email: `${id()}@devices.test`, phone: `01${Math.floor(1e8 + Math.random() * 8e8)}`,
      passwordHash: await bcrypt.hash(PASSWORD, 4), role, status: "ACTIVE", emailVerifiedAt: new Date(),
    },
  });

/** Signs in like the web app does: password, and the emailed code when one is asked. */
const signIn = async (email: string, device: string, userAgent = CHROME_WINDOWS) => {
  const first = await request(app).post("/api/v1/auth/login").set("User-Agent", userAgent).set("X-Device-Id", device)
    .send({ email, password: PASSWORD }).expect(200);
  if (!first.body.data.otpRequired) return first.body.data as { accessToken: string; refreshToken: string };
  const code = mail.sent.filter((m) => m.to === email).at(-1)!.html.match(/<h1>(\d{6})<\/h1>/)![1];
  const second = await request(app).post("/api/v1/auth/login/verify-otp").set("User-Agent", userAgent).set("X-Device-Id", device)
    .send({ challengeId: first.body.data.challengeId, otp: code }).expect(200);
  return second.body.data as { accessToken: string; refreshToken: string };
};
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const sid = (accessToken: string) => (jwt.decode(accessToken) as { sid?: string }).sid;
const newDeviceMails = (email: string) => mail.sent.filter((m) => m.to === email && /new device/i.test(m.subject));

beforeEach(() => { mail.sent.length = 0; });
afterAll(() => { vi.unstubAllEnvs(); });

describe("device names", () => {
  it("are short and readable", () => {
    expect(describeDevice(CHROME_WINDOWS)).toBe("Chrome on Windows");
    expect(describeDevice(SAFARI_IPHONE)).toBe("Safari on iPhone");
    expect(describeDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Gecko/20100101 Firefox/133.0")).toBe("Firefox on macOS");
    expect(describeDevice(undefined)).toBe("Unknown browser");
  });
});

describe("signed-in devices", () => {
  it("lists each device once, marks this one, and keeps the same session across refreshes", async () => {
    const user = await makeUser();
    const a = await signIn(user.email, deviceA);
    const b = await signIn(user.email, deviceB, SAFARI_IPHONE);

    const list = await request(app).get("/api/v1/users/me/sessions").set(bearer(a.accessToken)).expect(200);
    expect(list.body.data.sharedDemoAccount).toBe(false);
    expect(list.body.data.sessions).toHaveLength(2);
    const mine = list.body.data.sessions.find((s: { current: boolean }) => s.current);
    expect(mine).toMatchObject({ id: sid(a.accessToken), deviceLabel: "Chrome on Windows", method: "PASSWORD" });
    expect(list.body.data.sessions.find((s: { current: boolean }) => !s.current).deviceLabel).toBe("Safari on iPhone");

    const refreshed = await request(app).post("/api/v1/auth/refresh").set("X-Device-Id", deviceB).send({ refreshToken: b.refreshToken }).expect(200);
    expect(sid(refreshed.body.data.accessToken)).toBe(sid(b.accessToken));
    expect(await prisma.userSession.count({ where: { userId: user.id } })).toBe(2);
  });

  it("emails about a new device, but not on the first sign-in or a known device", async () => {
    const user = await makeUser();
    await signIn(user.email, deviceA);
    expect(newDeviceMails(user.email)).toHaveLength(0);
    await signIn(user.email, deviceA);
    expect(newDeviceMails(user.email)).toHaveLength(0);

    await signIn(user.email, deviceB, SAFARI_IPHONE);
    const [alert] = newDeviceMails(user.email);
    expect(alert!.html).toContain("Safari on iPhone");
    expect(alert!.html).toMatch(/change your password/i);
    const notice = await prisma.outboxEvent.findFirst({
      where: { payload: { path: ["userId"], equals: user.id } }, orderBy: { createdAt: "desc" },
    });
    expect(notice?.payload).toMatchObject({ notificationType: "SECURITY_ALERT", metadata: { event: "NEW_DEVICE_SIGN_IN" } });
  });

  it("signs out one device at once: its access token and refresh token stop working, the others keep going", async () => {
    const user = await makeUser();
    const a = await signIn(user.email, deviceA);
    const b = await signIn(user.email, deviceB);

    await request(app).delete(`/api/v1/users/me/sessions/${sid(b.accessToken)}`).set(bearer(a.accessToken)).expect(200);

    const blocked = await request(app).get("/api/v1/users/me").set(bearer(b.accessToken)).expect(401);
    expect(blocked.body.error.message).toMatch(/sign-in was ended/);
    await request(app).post("/api/v1/auth/refresh").send({ refreshToken: b.refreshToken }).expect(401);
    // The signed-out device's app refreshing once more must not sign out everyone else.
    await request(app).get("/api/v1/users/me").set(bearer(a.accessToken)).expect(200);
    expect(await prisma.auditLog.count({ where: { action: "REFRESH_TOKEN_REUSE_DETECTED", entityId: user.id } })).toBe(0);

    const log = await prisma.auditLog.findFirst({ where: { action: "SESSION_REVOKED", entityId: user.id } });
    expect(log?.metadata).toMatchObject({ scope: "ONE", sessionIds: [sid(b.accessToken)] });
    // Somebody else's device cannot be signed out.
    const stranger = await makeUser();
    const s = await signIn(stranger.email, deviceA);
    await request(app).delete(`/api/v1/users/me/sessions/${sid(a.accessToken)}`).set(bearer(s.accessToken)).expect(404);
  });

  it("signs out every other device, and sign-out and a password change end sessions too", async () => {
    const user = await makeUser();
    const a = await signIn(user.email, deviceA);
    const b = await signIn(user.email, deviceB);
    const c = await signIn(user.email, deviceB + "c");

    const result = await request(app).post("/api/v1/users/me/sessions/sign-out-others").set(bearer(a.accessToken)).expect(200);
    expect(result.body.data.signedOut).toBe(2);
    await request(app).get("/api/v1/users/me").set(bearer(b.accessToken)).expect(401);
    await request(app).get("/api/v1/users/me").set(bearer(c.accessToken)).expect(401);
    await request(app).get("/api/v1/users/me").set(bearer(a.accessToken)).expect(200);

    await request(app).post("/api/v1/auth/logout").send({ refreshToken: a.refreshToken }).expect(200);
    await request(app).get("/api/v1/users/me").set(bearer(a.accessToken)).expect(401);

    const d = await signIn(user.email, deviceA);
    await request(app).post("/api/v1/users/me/password").set(bearer(d.accessToken))
      .send({ currentPassword: PASSWORD, newPassword: "An0ther-Passw0rd" }).expect(200);
    await request(app).get("/api/v1/users/me").set(bearer(d.accessToken)).expect(401);
    expect(await prisma.userSession.count({ where: { userId: user.id, revokedAt: null } })).toBe(0);
  });

  it("on a shared demo account shows and signs out only this browser's sessions", async () => {
    vi.stubEnv("DEMO_MODE", "true");
    // Only the one shared demo customer is needed (seedDemo would also add sample
    // exchange rates that other tests' own rates collide with).
    const email = "nusrat@demo.example";
    const demoPassword = process.env.DEMO_PASSWORD?.trim() || "Demo-Visitor-2026";
    const passwordHash = await bcrypt.hash(demoPassword, 4);
    await prisma.user.upsert({
      where: { email },
      update: { status: "ACTIVE", emailVerifiedAt: new Date(), passwordHash, twoFactorEnabled: false, failedLoginAttempts: 0, lockedUntil: null },
      create: { email, name: "Nusrat Jahan", passwordHash, role: "CUSTOMER", status: "ACTIVE", emailVerifiedAt: new Date() },
    });
    const signInDemo = async (device: string) => (await request(app).post("/api/v1/auth/login").set("X-Device-Id", device)
      .send({ email, password: demoPassword }).expect(200)).body.data;
    const visitor1 = await signInDemo(`visitor-one-${id()}`);
    const visitor2 = await signInDemo(`visitor-two-${id()}`);

    const list = await request(app).get("/api/v1/users/me/sessions").set(bearer(visitor1.accessToken)).expect(200);
    expect(list.body.data.sharedDemoAccount).toBe(true);
    expect(list.body.data.sessions.map((s: { id: string }) => s.id)).toEqual([sid(visitor1.accessToken)]);
    await request(app).delete(`/api/v1/users/me/sessions/${sid(visitor2.accessToken)}`).set(bearer(visitor1.accessToken)).expect(404);
    await request(app).post("/api/v1/users/me/sessions/sign-out-others").set(bearer(visitor1.accessToken)).expect(200);
    await request(app).get("/api/v1/users/me").set(bearer(visitor2.accessToken)).expect(200);
    // The public demo inbox never shows another visitor's IP address.
    expect(newDeviceMails(email).every((m) => !/IP address/.test(m.html))).toBe(true);
    vi.stubEnv("DEMO_MODE", "false");
    // Like the demo-mode tests: leave the demo account inactive for other tests.
    await prisma.user.update({ where: { email }, data: { status: "INACTIVE" } });
  }, 60_000);
});

describe("passkeys", () => {
  const addPasskey = async (accessToken: string, passkey = createSoftPasskey()) => {
    const start = await request(app).post("/api/v1/users/me/passkeys/registration-options").set(bearer(accessToken)).set("Origin", ORIGIN)
      .send({ currentPassword: PASSWORD }).expect(200);
    const saved = await request(app).post("/api/v1/users/me/passkeys").set(bearer(accessToken)).set("Origin", ORIGIN)
      .send({ challengeId: start.body.data.challengeId, name: "Test laptop", response: passkey.register(start.body.data.options, ORIGIN) });
    return { passkey, saved };
  };
  const passkeySignIn = async (passkey: ReturnType<typeof createSoftPasskey>, tamper = false, origin = ORIGIN) => {
    const start = await request(app).post("/api/v1/auth/passkey/options").set("Origin", origin).expect(200);
    return request(app).post("/api/v1/auth/passkey/verify").set("Origin", origin).set("X-Device-Id", deviceA)
      .send({ challengeId: start.body.data.challengeId, response: passkey.signIn(start.body.data.options, origin, tamper) });
  };

  it("needs the current password to add one, then signs in without password or code", async () => {
    const user = await makeUser();
    const { accessToken } = await signIn(user.email, deviceA);
    await request(app).post("/api/v1/users/me/passkeys/registration-options").set(bearer(accessToken)).set("Origin", ORIGIN)
      .send({ currentPassword: "not-my-password" }).expect(400);

    const { passkey, saved } = await addPasskey(accessToken);
    expect(saved.status).toBe(201);
    expect(saved.body.data).toMatchObject({ name: "Test laptop" });
    expect(mail.sent.some((m) => m.to === user.email && /passkey was added/i.test(m.subject))).toBe(true);
    const list = await request(app).get("/api/v1/users/me/passkeys").set(bearer(accessToken)).expect(200);
    expect(list.body.data).toHaveLength(1);

    const signedIn = await passkeySignIn(passkey);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data.user.email).toBe(user.email);
    const session = await prisma.userSession.findUniqueOrThrow({ where: { id: sid(signedIn.body.data.accessToken)! } });
    expect(session.method).toBe("PASSKEY");
    await request(app).get("/api/v1/users/me").set(bearer(signedIn.body.data.accessToken)).expect(200);
    expect(await prisma.auditLog.count({ where: { action: "PASSKEY_ADDED", entityId: user.id } })).toBe(1);
  });

  it("lets staff sign in with a passkey instead of the emailed code", async () => {
    const admin = await makeUser("ADMIN");
    const { accessToken } = await signIn(admin.email, deviceA);
    const { passkey } = await addPasskey(accessToken);
    mail.sent.length = 0;
    const signedIn = await passkeySignIn(passkey);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.data.otpRequired).toBeUndefined();
    expect(mail.sent.some((m) => /sign-in code/i.test(m.subject))).toBe(false);
  });

  it("refuses a wrong signature, a reused challenge, another website and a removed or blocked passkey", async () => {
    const user = await makeUser();
    const { accessToken } = await signIn(user.email, deviceA);
    const { passkey, saved } = await addPasskey(accessToken);

    expect((await passkeySignIn(passkey, true)).status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "LOGIN_FAILED", entityId: user.id, failureReason: "Passkey signature not valid" } })).toBe(1);

    const start = await request(app).post("/api/v1/auth/passkey/options").set("Origin", ORIGIN).expect(200);
    const answer = passkey.signIn(start.body.data.options, ORIGIN);
    await request(app).post("/api/v1/auth/passkey/verify").set("Origin", ORIGIN).send({ challengeId: start.body.data.challengeId, response: answer }).expect(200);
    await request(app).post("/api/v1/auth/passkey/verify").set("Origin", ORIGIN).send({ challengeId: start.body.data.challengeId, response: answer }).expect(400);

    // Another website is refused (by CORS before the passkey check is even reached).
    expect((await request(app).post("/api/v1/auth/passkey/options").set("Origin", "https://phishing.example")).status).toBeGreaterThanOrEqual(400);

    await prisma.user.update({ where: { id: user.id }, data: { status: "BLOCKED" } });
    expect((await passkeySignIn(passkey)).status).toBe(403);
    await prisma.user.update({ where: { id: user.id }, data: { status: "ACTIVE" } });

    await request(app).delete(`/api/v1/users/me/passkeys/${saved.body.data.id}`).set(bearer(accessToken)).expect(200);
    const removed = await passkeySignIn(passkey);
    expect(removed.status).toBe(401);
    // A passkey the server no longer knows (removed, or wiped by a demo reset) gets
    // its own code, so the app can explain it and ask the browser to forget it.
    expect(removed.body.error.code).toBe("PASSKEY_NOT_FOUND");
    expect(removed.body.error.message).toMatch(/no longer saved/);
    expect(await prisma.auditLog.count({ where: { action: "PASSKEY_REMOVED", entityId: user.id } })).toBe(1);
  });

  it("does not save the same passkey twice or accept an answer meant for someone else", async () => {
    const user = await makeUser();
    const other = await makeUser();
    const { accessToken } = await signIn(user.email, deviceA);
    const otherToken = (await signIn(other.email, deviceB)).accessToken;
    const start = await request(app).post("/api/v1/users/me/passkeys/registration-options").set(bearer(accessToken)).set("Origin", ORIGIN)
      .send({ currentPassword: PASSWORD }).expect(200);
    const passkey = createSoftPasskey();
    // Another user cannot finish this user's registration.
    await request(app).post("/api/v1/users/me/passkeys").set(bearer(otherToken)).set("Origin", ORIGIN)
      .send({ challengeId: start.body.data.challengeId, response: passkey.register(start.body.data.options, ORIGIN) }).expect(400);
    const again = await addPasskey(accessToken, passkey);
    expect(again.saved.status).toBe(201);
    const twice = await addPasskey(accessToken, passkey);
    expect(twice.saved.status).toBe(409);
  });
});
