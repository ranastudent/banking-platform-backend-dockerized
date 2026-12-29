import { Router, type Request, type Response } from "express";

import { authenticate } from "../../middleware/authenticate";
import { validate } from "../../middleware/validate";
import { passwordResetRateLimiter, sessionRateLimiter } from "../../middleware/rateLimiter";
import { AppError } from "../../errors/AppError";
import { ErrorCode } from "../../errors/errorCodes";
import { listMySessions, revokeMyOtherSessions, revokeMySession } from "../../auth/services/session.service";
import {
  finishPasskeyRegistration,
  listMyPasskeys,
  removeMyPasskey,
  startPasskeyRegistration,
} from "../../auth/services/passkey.service";
import { passkeyIdParams, passkeyOptionsSchema, savePasskeySchema, sessionIdParams } from "../schemas/devices.schema";

/** Signed-in devices and passkeys of the signed-in user (any role). Mounted on /users. */
const router = Router();

const me = (req: Request) => {
  if (!req.user) throw new AppError("Authentication required", 401, ErrorCode.UNAUTHORIZED);
  return req.user;
};
const contextOf = (req: Request) => ({ ipAddress: req.ip, userAgent: req.get("user-agent") ?? undefined, requestId: req.requestId });
const ok = (req: Request, res: Response, data: unknown, status = 200) =>
  res.status(status).json({ success: true, data, requestId: req.requestId });

router.get("/me/sessions", authenticate, async (req, res) => { ok(req, res, await listMySessions(me(req))); });
router.post("/me/sessions/sign-out-others", authenticate, sessionRateLimiter, async (req, res) => {
  ok(req, res, await revokeMyOtherSessions(me(req), contextOf(req)));
});
router.delete("/me/sessions/:sessionId", authenticate, sessionRateLimiter, validate({ params: sessionIdParams }), async (req, res) => {
  ok(req, res, await revokeMySession(me(req), String(req.params.sessionId), contextOf(req)));
});

router.get("/me/passkeys", authenticate, async (req, res) => { ok(req, res, await listMyPasskeys(me(req).id)); });
// Adding a passkey asks for the password again, like other security changes.
router.post("/me/passkeys/registration-options", authenticate, passwordResetRateLimiter, validate({ body: passkeyOptionsSchema }), async (req, res) => {
  ok(req, res, await startPasskeyRegistration(me(req).id, req.body.currentPassword, req.get("origin")));
});
router.post("/me/passkeys", authenticate, passwordResetRateLimiter, validate({ body: savePasskeySchema }), async (req, res) => {
  ok(req, res, await finishPasskeyRegistration(me(req).id, req.body, req.get("origin"), contextOf(req)), 201);
});
router.delete("/me/passkeys/:passkeyId", authenticate, sessionRateLimiter, validate({ params: passkeyIdParams }), async (req, res) => {
  ok(req, res, await removeMyPasskey(me(req).id, String(req.params.passkeyId), contextOf(req)));
});

export default router;
