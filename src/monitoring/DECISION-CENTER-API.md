# Customer Risk & Security Decision Center — Backend API

All customer routes require a valid access token and the `CUSTOMER` role.
All admin review routes require `ADMIN` or `RISK_ANALYST`.

## Customer decision APIs

- `GET /api/v1/customer/decision-explanations/me`
  - Query: `page`, `limit`, `search`, `from`, `to`, `decision`, `status`, `transactionType`, `sort`, `locale` (`en` or `bn`).
  - Returns customer-safe decision history and `{ page, limit, total, totalPages }`.
- `GET /api/v1/customer/decision-explanations/summary`
- `GET /api/v1/customer/decision-explanations/:reference`
  - Query: `locale=en|bn`.
- `GET /api/v1/customer/decision-explanations/:reference/timeline`
  - Query: `locale=en|bn`.
- `GET /api/v1/customer/decision-explanations/:reference/impact`
- `POST /api/v1/customer/decision-explanations/:reference/confirm`
  - Body: `{ "confirmation": "INITIATED" | "NOT_INITIATED", "assertionNote"?: string }`.
  - A `NOT_INITIATED` assertion creates a security incident and revokes refresh tokens. A currently issued JWT access token remains valid until expiry; the endpoint does not claim immediate access-token revocation.
- `POST /api/v1/customer/decision-explanations/:reference/appeals`
  - Body: `{ "reason": string, "description"?: string }`.
- `GET /api/v1/customer/decision-explanations/:reference/appeals`

Customer endpoints never select or serialize internal reason codes, risk score, rule thresholds, model evidence, device/IP payloads, or analyst notes.

## Admin / Risk Analyst APIs

- `GET /api/v1/admin/risk-reviews`
- `GET /api/v1/admin/risk-reviews/:riskAnalysisId`
- `POST /api/v1/admin/risk-reviews/:riskAnalysisId/decision`
- `GET /api/v1/admin/decision-appeals`
- `GET /api/v1/admin/decision-appeals/:appealId`
- `POST /api/v1/admin/decision-appeals/:appealId/review`
- `GET /api/v1/admin/security-incidents`
- `PATCH /api/v1/admin/security-incidents/:incidentId`
- Existing fraud alert/case APIs remain available.

## External transfer hold behavior

A risk `HOLD` creates an `EXTERNAL_TRANSFER` transaction in `ON_HOLD`, a `RiskAnalysis`, a fraud alert, a customer decision explanation, a timeline, and a 202 idempotency response. No balance reservation, ledger entry, or provider payout occurs.

For an external transfer manually cleared by an analyst, the original held request is closed as `CANCELLED`; the customer must submit a new transfer and complete OTP again. The analyst action does not itself reserve funds or execute a payout. This intentionally fails closed because the held request does not retain a reusable OTP authorization.

## Security / integrity notes

- Decision version allocation is serialized by locking the transaction row.
- The explanation, risk record, alerts and timeline are written in the relevant business transaction.
- Transaction status and security status are separate.
- Customer confirmation is an assertion, not a fraud/legitimate training label.
- External provider settlement remains dependent on the configured payout adapter and its reconciliation process.
- The current schema has no trusted device-fingerprint inventory; admin risk details expose existing monitoring event context and limited shared-beneficiary counts only.
