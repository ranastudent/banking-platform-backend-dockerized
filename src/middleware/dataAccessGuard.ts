import type { NextFunction, Request, Response } from "express";
import { writeSecurityAuditLogSafely } from "../audit/audit.service";

/*
 * Support and auditors can read other people's data, so every such read is
 * written to the audit log. Support additionally gets contact details and
 * account numbers only partly.
 */
const CUSTOMER_DATA: Array<[RegExp, string]> = [
  [/^\/support\/customers/, "CUSTOMER"],
  [/^\/staff\/lookup/, "CUSTOMER"],
  [/^\/auditor\/(accounts|transactions)/, "CUSTOMER_ACTIVITY"],
  [/^\/transactions\//, "TRANSACTION"],
  [/^\/admin\/users/, "USER"],
  [/^\/admin\/deposits/, "DEPOSIT"],
  [/^\/admin\/withdrawals/, "WITHDRAWAL"],
  [/^\/admin\/risk-reviews/, "RISK_REVIEW"],
  [/^\/admin\/fraud\/(alerts|cases)/, "FRAUD_RECORD"],
  [/^\/admin\/decision-appeals/, "DECISION_APPEAL"],
  [/^\/admin\/security-incidents/, "SECURITY_INCIDENT"],
];
const MASKED_PATHS = /^\/(support\/customers|staff\/lookup|transactions\/|beneficiaries)/;

const keepLast = (value: string, count: number) =>
  value.length <= count ? "****" : `${"*".repeat(4)}${value.slice(-count)}`;

export const maskValue = (key: string, value: string): string => {
  if (/email$/i.test(key)) {
    const [name = "", domain = ""] = value.split("@");
    return `${name.slice(0, 2)}***@${domain}`;
  }
  if (/phone(number)?$/i.test(key)) return keepLast(value, 3);
  if (/(accountNumber|cardNumber|iban|mobileNumber|walletNumber)$/i.test(key)) return keepLast(value, 4);
  return value;
};

/** A masked copy; the original object (possibly cached) is left untouched. */
export const maskSensitive = (value: unknown, key = ""): unknown => {
  if (typeof value === "string") return maskValue(key, value);
  if (Array.isArray(value)) return value.map((item) => maskSensitive(item, key));
  if (value === null || typeof value !== "object") return value;
  // Dates, decimals and the like keep their own serialisation.
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, maskSensitive(item, name)]));
};

export const dataAccessGuard = (req: Request, res: Response, next: NextFunction): void => {
  if (req.method !== "GET") return next();
  const path = req.path;
  const match = CUSTOMER_DATA.find(([pattern]) => pattern.test(path));
  const mask = MASKED_PATHS.test(path);
  if (!match && !mask) return next();

  if (mask) {
    const send = res.json.bind(res);
    // req.user is filled in by the route's authenticate step before this runs.
    res.json = (body: unknown) => send(req.user?.role === "SUPPORT" ? maskSensitive(body) : body);
  }
  if (match) {
    const context = { ipAddress: req.ip, userAgent: req.get("user-agent"), requestId: req.requestId };
    const query = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, String(v).slice(0, 100)]));
    res.on("finish", () => {
      const viewer = req.user;
      if (res.statusCode >= 400 || !viewer || (viewer.role !== "SUPPORT" && viewer.role !== "AUDITOR")) return;
      void writeSecurityAuditLogSafely({
        ...context, userId: viewer.id, action: "DATA_VIEWED", resource: match[1],
        description: `${viewer.role === "SUPPORT" ? "Support" : "Auditor"} viewed ${path}`,
        metadata: { path, ...(Object.keys(query).length ? { query } : {}) },
      });
    });
  }
  next();
};
