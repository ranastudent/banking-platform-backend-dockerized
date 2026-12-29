import type { NextFunction, Request, Response } from "express";
import { isDemoEmail, maskPrivateEmails } from "./demo.config";

/**
 * Hides real email addresses from anyone signed in with a public demo account,
 * in JSON answers and in text downloads such as the audit log CSV export.
 */
export const demoPrivacy = (req: Request, res: Response, next: NextFunction): void => {
  const viewer = () => {
    const email = req.user?.email;
    return email && isDemoEmail(email) ? email : null;
  };

  const sendJson = res.json.bind(res);
  res.json = (body: unknown) => {
    const email = viewer();
    if (!email || body === undefined) return sendJson(body);
    const text = JSON.stringify(body);
    const masked = maskPrivateEmails(text, email);
    return sendJson(masked === text ? body : JSON.parse(masked));
  };

  // res.json ends in res.send with a string; masking twice changes nothing.
  const send = res.send.bind(res);
  res.send = (body?: unknown) => {
    const email = viewer();
    if (!email) return send(body);
    if (typeof body === "string") return send(maskPrivateEmails(body, email));
    if (Buffer.isBuffer(body) && /^text\//i.test(String(res.get("content-type") ?? ""))) {
      return send(Buffer.from(maskPrivateEmails(body.toString("utf8"), email), "utf8"));
    }
    return send(body);
  };
  next();
};
