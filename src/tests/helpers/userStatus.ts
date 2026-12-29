import request from "supertest";
import type { Express } from "express";

type Auth = { Authorization: string };

export const STATUS_REASON = "Checked by the test suite before the change";

/** Asks for a status change. Nothing changes until another admin approves it. */
export const requestUserStatus = (app: Express, auth: Auth, userId: string, status: string, reason = STATUS_REASON) =>
  request(app).patch(`/api/v1/admin/users/${userId}/status`).set(auth).send({ status, reason });

export const decideChange = (app: Express, auth: Auth, changeRequestId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") =>
  request(app).post(`/api/v1/admin/change-requests/${changeRequestId}/decision`).set(auth).send({ decision });

/**
 * The whole two-person flow: `requester` asks (expects 202), `approver` approves
 * (expects 200). Returns the change request id.
 */
export const changeUserStatus = async (
  app: Express,
  requester: Auth,
  approver: Auth,
  userId: string,
  status: string,
): Promise<string> => {
  const asked = await requestUserStatus(app, requester, userId, status).expect(202);
  const changeRequestId = asked.body.data.changeRequest.id as string;
  await decideChange(app, approver, changeRequestId).expect(200);
  return changeRequestId;
};
