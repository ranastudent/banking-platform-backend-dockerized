/**
 * Demo mode for a public portfolio deployment. Visitors sign in with published
 * demo accounts and read their one-time codes on screen instead of by email.
 * Everything here applies ONLY to the addresses below and ONLY when
 * DEMO_MODE=true. All other accounts keep the normal security rules.
 */
export const isDemoMode = (): boolean => (process.env.DEMO_MODE ?? "").trim().toLowerCase() === "true";

/** Public on purpose: it is shown on the sign-in page. */
export const demoPassword = (): string => process.env.DEMO_PASSWORD?.trim() || "Demo-Visitor-2026";

export const DEMO_ACCOUNTS = [
  { key: "customer1", name: "Ayesha Rahman", email: "ayesha@demo.example", role: "CUSTOMER" },
  { key: "customer2", name: "Tanvir Hasan", email: "tanvir@demo.example", role: "CUSTOMER" },
  { key: "customer3", name: "Nusrat Jahan", email: "nusrat@demo.example", role: "CUSTOMER" },
  { key: "admin1", name: "Demo Admin One", email: "admin1@demo.example", role: "ADMIN" },
  { key: "admin2", name: "Demo Admin Two", email: "admin2@demo.example", role: "ADMIN" },
  { key: "superadmin", name: "Demo Super Admin", email: "superadmin@demo.example", role: "ADMIN", isSuperAdmin: true },
  { key: "support1", name: "Demo Support One", email: "support1@demo.example", role: "SUPPORT" },
  { key: "support2", name: "Demo Support Two", email: "support2@demo.example", role: "SUPPORT" },
  { key: "analyst1", name: "Demo Risk Analyst One", email: "analyst1@demo.example", role: "RISK_ANALYST" },
  { key: "analyst2", name: "Demo Risk Analyst Two", email: "analyst2@demo.example", role: "RISK_ANALYST" },
  { key: "auditor1", name: "Demo Auditor One", email: "auditor1@demo.example", role: "AUDITOR" },
  { key: "auditor2", name: "Demo Auditor Two", email: "auditor2@demo.example", role: "AUDITOR" },
] as const;

const emails = new Set<string>(DEMO_ACCOUNTS.map((account) => account.email));

export const isDemoEmail = (email: unknown): boolean =>
  isDemoMode() && typeof email === "string" && emails.has(email.trim().toLowerCase());

/**
 * Changes a visitor may not make: a shared demo account's sign-in details must
 * stay as published. Everything else may be tried; "Reset demo" undoes it.
 * Matched against the request path without the query.
 */
const BLOCKED: ReadonlyArray<readonly [method: RegExp, path: RegExp]> = [
  [/^(PATCH|PUT|DELETE)$/, /^\/api\/v1\/users\/me\/?$/],
  [/^POST$/, /^\/api\/v1\/users\/me\/password\/?$/],
];

export const isBlockedForDemo = (method: string, url: string): boolean => {
  const path = (url.split("?")[0] ?? "").toLowerCase();
  return BLOCKED.some(([methods, pattern]) => methods.test(method.toUpperCase()) && pattern.test(path));
};

/** Where a one-time code goes, in words a visitor understands. */
export const otpDestination = (email: string): string =>
  isDemoEmail(email) ? "the demo inbox (bottom right of the screen)" : "your registered email";

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const maskEmail = (email: string): string => {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 2)}***@${domain}`;
};

/**
 * The demo password is public, so anyone can sign in as a demo account. They must
 * not learn the real addresses of the owner or of visitors who registered. Every
 * address in the text that is not a demo account (or the viewer's own) is masked.
 */
export const maskPrivateEmails = (text: string, viewerEmail: string): string => {
  const viewer = viewerEmail.trim().toLowerCase();
  return text.replace(EMAIL_PATTERN, (found) => {
    const lower = found.toLowerCase();
    return emails.has(lower) || lower === viewer ? found : maskEmail(found);
  });
};
