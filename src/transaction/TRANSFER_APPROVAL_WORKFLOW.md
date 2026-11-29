# Transfer OTP and daily-limit approval workflow

## Customer API
- `POST /api/v1/transfers` — request a transfer OTP. Body: `{ "senderAccount": "...", "receiverAccount": "...", "amount": "100.00", "currency": "BDT" }`. Returns 202.
- `POST /api/v1/transfers/otp/request` — alias for OTP request.
- `POST /api/v1/transfers/otp/verify` — verify and execute/submit. Body includes the exact same transfer details plus `"otp": "123456"`.
- `POST /api/v1/transfers/:transactionId/cancel` — cancel a pending daily-limit approval and release the reservation.

OTP rules: 6 digits, five-minute expiry, max five failed attempts, 60-second resend cooldown, details-bound, single use.

## Admin API
- `GET /api/v1/admin/approvals/transfers/daily-limit?page=1&limit=20`
- `POST /api/v1/admin/approvals/transfers/:transactionId/decision`
  Body: `{ "decision": "APPROVED" | "REJECTED", "comment": "..." }`

Only ADMIN may use these endpoints. An admin cannot review a transfer from their own customer account. Decisions are recorded in transaction review fields and immutable audit logs.

## Financial behavior
Transfers within the configured daily BDT-equivalent limit execute after OTP verification. Transfers that exceed the limit become `PENDING`, reserve funds by moving available balance to locked balance, and count toward the customer's daily usage. Approval debits the reservation and credits the destination atomically; rejection or customer cancellation releases the reservation. Daily usage uses the backend exchange rate and `Asia/Dhaka` business-day window.
