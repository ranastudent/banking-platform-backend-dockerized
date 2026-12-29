import type { NextFunction, Request, Response } from "express";
import { isDemoEmail, maskPrivateEmails } from "./demo.config";

/** Hides real email addresses from anyone signed in with a public demo account. */
export const demoPrivacy = (req: Request, res: Response, next: NextFunction): void => {
  const send = res.json.bind(res);
  res.json = (body: unknown) => {
    const viewer = req.user?.email;
    if (!viewer || !isDemoEmail(viewer) || body === undefined) return send(body);
    const text = JSON.stringify(body);
    const masked = maskPrivateEmails(text, viewer);
    return send(masked === text ? body : JSON.parse(masked));
  };
  next();
};
