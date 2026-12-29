import "../setup";
import { randomUUID as id } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { describe, expect, it } from "vitest";

import app from "../../app";
import { generateAccessToken, generateRefreshToken } from "../../auth/utils/jwt";
import { hashRefreshToken } from "../../auth/utils/refreshTokenHash";
import { prisma } from "../../config/prisma";
import { changeUserStatus, decideChange, requestUserStatus, STATUS_REASON } from "../helpers/userStatus";

/*
 * Blocking, suspending or re-activating a user is a two-person change:
 * one admin asks with a reason, a second admin approves (Change Approvals).
 */
type Role = "CUSTOMER" | "ADMIN" | "SUPPORT" | "AUDITOR" | "RISK_ANALYST";
type Status = "ACTIVE" | "BLOCKED" | "SUSPENDED";

const makeUser = async (role: Role = "CUSTOMER", status: Status = "ACTIVE", isSuperAdmin = false) => {
  const user = await prisma.user.create({
    data: { name: `${role} status test`, email: `${id()}@status.test`, passwordHash: await bcrypt.hash("Str0ng!Passw0rd", 4), role, isSuperAdmin, status, emailVerifiedAt: new Date() },
  });
  const authUser = { id: user.id, email: user.email, role, status };
  return { ...user, authUser, auth: { Authorization: `Bearer ${generateAccessToken(authUser)}` } };
};
const admin = () => makeUser("ADMIN");
const superAdmin = () => makeUser("ADMIN", "ACTIVE", true);
const statusOf = async (userId: string) => (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).status;

describe("PATCH /api/v1/admin/users/:userId/status asks for a change", () => {
  it("needs a reason of at least 10 characters", async () => {
    const [asker, target] = await Promise.all([admin(), makeUser()]);
    await request(app).patch(`/api/v1/admin/users/${target.id}/status`).set(asker.auth).send({ status: "BLOCKED" }).expect(400);
    await requestUserStatus(app, asker.auth, target.id, "BLOCKED", "too short").expect(400);
    expect(await statusOf(target.id)).toBe("ACTIVE");
  });

  it("changes nothing until a second admin approves", async () => {
    const [asker, target] = await Promise.all([admin(), makeUser()]);
    const response = await requestUserStatus(app, asker.auth, target.id, "BLOCKED").expect(202);
    expect(response.body.data.changeRequest.status).toBe("PENDING");
    expect(response.body.data.changeRequest.summary).toContain(STATUS_REASON);
    expect(await statusOf(target.id)).toBe("ACTIVE");
  });

  it("refuses a second request for the same user while one is waiting", async () => {
    const [asker, target] = await Promise.all([admin(), makeUser()]);
    await requestUserStatus(app, asker.auth, target.id, "BLOCKED").expect(202);
    await requestUserStatus(app, asker.auth, target.id, "SUSPENDED").expect(409);
  });

  it("refuses a change to the status the user already has", async () => {
    const [asker, target] = await Promise.all([admin(), makeUser("CUSTOMER", "BLOCKED")]);
    await requestUserStatus(app, asker.auth, target.id, "BLOCKED").expect(409);
  });

  it("returns 404 for an unknown user and 400 for a malformed id", async () => {
    const asker = await admin();
    await requestUserStatus(app, asker.auth, id(), "BLOCKED").expect(404);
    await requestUserStatus(app, asker.auth, "not-a-uuid", "BLOCKED").expect(400);
  });

  it("is only for admins", async () => {
    const target = await makeUser();
    for (const role of ["CUSTOMER", "SUPPORT", "AUDITOR", "RISK_ANALYST"] as Role[]) {
      await requestUserStatus(app, (await makeUser(role)).auth, target.id, "BLOCKED").expect(403);
    }
  });

  it("refuses your own account", async () => {
    const asker = await admin();
    await requestUserStatus(app, asker.auth, asker.id, "SUSPENDED").expect(403);
  });
});

describe("approving a status change", () => {
  it.each(["BLOCKED", "SUSPENDED", "ACTIVE"] as Status[])("sets %s once a super admin approves an admin's request", async (status) => {
    const [asker, approver] = await Promise.all([admin(), superAdmin()]);
    const target = await makeUser("CUSTOMER", status === "ACTIVE" ? "BLOCKED" : "ACTIVE");
    await changeUserStatus(app, asker.auth, approver.auth, target.id, status);
    expect(await statusOf(target.id)).toBe(status);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).role).toBe("CUSTOMER");
  });

  it("does not let the asker approve their own request, nor another ordinary admin", async () => {
    const [asker, other, target] = await Promise.all([admin(), admin(), makeUser()]);
    const asked = await requestUserStatus(app, asker.auth, target.id, "BLOCKED").expect(202);
    const changeId = asked.body.data.changeRequest.id;
    await decideChange(app, asker.auth, changeId).expect(403);
    await decideChange(app, other.auth, changeId).expect(403);
    expect(await statusOf(target.id)).toBe("ACTIVE");
  });

  it("lets any other admin approve a super admin's request", async () => {
    const [asker, approver, target] = await Promise.all([superAdmin(), admin(), makeUser()]);
    await changeUserStatus(app, asker.auth, approver.auth, target.id, "SUSPENDED");
    expect(await statusOf(target.id)).toBe("SUSPENDED");
  });

  it("rejecting leaves the user as they were", async () => {
    const [asker, approver, target] = await Promise.all([admin(), superAdmin(), makeUser()]);
    const asked = await requestUserStatus(app, asker.auth, target.id, "BLOCKED").expect(202);
    await decideChange(app, approver.auth, asked.body.data.changeRequest.id, "REJECTED").expect(200);
    expect(await statusOf(target.id)).toBe("ACTIVE");
  });

  it("writes one audit entry with the reason, who asked and who approved", async () => {
    const [asker, approver, target] = await Promise.all([admin(), superAdmin(), makeUser()]);
    const changeRequestId = await changeUserStatus(app, asker.auth, approver.auth, target.id, "BLOCKED");
    const logs = await prisma.auditLog.findMany({ where: { action: "USER_STATUS_CHANGED", entityId: target.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.userId).toBe(approver.id);
    expect(logs[0]!.metadata).toMatchObject({
      previousStatus: "ACTIVE", newStatus: "BLOCKED", reason: STATUS_REASON,
      requestedBy: asker.id, approvedBy: approver.id, changeRequestId,
    });
  });

  it("signs a blocked user out of every session", async () => {
    const [asker, approver, target] = await Promise.all([admin(), superAdmin(), makeUser()]);
    for (let i = 0; i < 2; i += 1) {
      const token = generateRefreshToken(target.authUser);
      await prisma.refreshToken.create({ data: { userId: target.id, tokenHash: hashRefreshToken(token), expiresAt: new Date(Date.now() + 86_400_000) } });
    }
    await changeUserStatus(app, asker.auth, approver.auth, target.id, "BLOCKED");
    expect(await prisma.refreshToken.count({ where: { userId: target.id, revokedAt: null } })).toBe(0);
  });
});
