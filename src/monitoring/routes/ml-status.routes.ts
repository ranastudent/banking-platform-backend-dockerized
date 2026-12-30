import { Router } from "express";
import { authenticate } from "../../middleware/authenticate";
import { fraudModelStatus, wakeFraudModel } from "../services/ml-keep-warm";

/* For anyone signed in: whether the optional scoring service has woken up. */
const router = Router();

router.get("/status", authenticate, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ success: true, data: await fraudModelStatus(), requestId: req.requestId });
});

export default router;

const SIGN_IN = /^\/(login|login\/verify-otp|passkey\/verify)\/?$/;

/** Pings the scoring service when somebody has signed in. */
export const wakeFraudModelOnSignIn: import("express").RequestHandler = (req, res, next) => {
  if (req.method === "POST" && SIGN_IN.test(req.path)) {
    res.on("finish", () => { if (res.statusCode < 300) void wakeFraudModel(); });
  }
  next();
};
