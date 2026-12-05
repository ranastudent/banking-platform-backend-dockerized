# External Beneficiary Verification and Transfers

## What is implemented

- Provider-specific recipient reference validation:
  - bKash, Nagad, Rocket: Bangladesh mobile number and BDT only.
  - PayPal and Payoneer: email reference.
  - Wise: email or 6-64 character recipient identifier.
  - Stripe: connected account reference (`acct_...`).
- External beneficiary verification state is persisted:
  `UNVERIFIED`, `PENDING`, `VERIFIED`, `SIMULATED`, or `FAILED`.
- External beneficiaries are not eligible for a transfer until verified by a
  registered provider adapter. A simulator result is accepted only outside
  production and only when its verification metadata explicitly identifies the
  simulator.
- External transfers require OTP, an idempotency key, source account ownership,
  active currency, exact beneficiary currency, risk assessment, daily limit
  enforcement, and a locked-balance reservation.
- A debit ledger entry is written when funds are reserved. If the provider
  definitively reports failure, the reservation is released and a compensating
  credit ledger entry is recorded.
- Ambiguous provider outcomes remain `PROCESSING`; funds remain locked until
  the provider can be reconciled. Do not manually unlock these funds without
  first establishing the provider outcome.
- Transaction status can be reconciled through the customer status endpoint.

## API

### Create an external beneficiary

`POST /api/v1/beneficiaries`

```json
{
  "beneficiaryType": "EXTERNAL",
  "displayName": "My wallet",
  "accountReference": "01712345678",
  "provider": "BKASH",
  "currencyCode": "BDT"
}
```

External beneficiaries start as `UNVERIFIED`.

### Verify an external beneficiary

`POST /api/v1/beneficiaries/:beneficiaryId/verify`

A configured provider adapter must perform the recipient lookup. The endpoint
returns `SIMULATED` when using the non-production simulator; this is not proof
that the external recipient exists or belongs to the intended person.

### Request OTP

`POST /api/v1/transfers/external/otp/request`

```json
{
  "senderAccount": "CUSTOMER_ACCOUNT_NUMBER",
  "beneficiaryId": "BENEFICIARY_UUID",
  "amount": "100.00",
  "currency": "BDT"
}
```

### Verify OTP and initiate payout

`POST /api/v1/transfers/external/otp/verify`

Headers: `Idempotency-Key: <unique-client-key>`

```json
{
  "senderAccount": "CUSTOMER_ACCOUNT_NUMBER",
  "beneficiaryId": "BENEFICIARY_UUID",
  "amount": "100.00",
  "currency": "BDT",
  "otp": "123456"
}
```

### Reconcile transfer status

`GET /api/v1/transfers/external/:transactionId/status`

The endpoint checks the registered adapter for the latest provider status. A
provider adapter must support lookup by the merchant transaction reference so
that a timeout after a provider accepted a payout can be reconciled safely.

## Provider integration boundary (important)

The uploaded source contains deposit adapters, not outbound disbursement
adapters. A deposit/checkout API is not a payout API. Therefore this change
introduces a separate `ExternalTransferProviderAdapter` contract with
`verifyRecipient`, `initiatePayout`, and `lookupPayout` methods.

No real bKash, Nagad, Rocket, PayPal, Payoneer, Wise, or Stripe payout adapter
is claimed to be implemented. The registry fails closed with HTTP 503 until a
provider-specific outbound adapter is registered using that provider's
contracted API and credentials. Provider-specific APIs, onboarding, recipient
verification and payout permissions differ and must be implemented against
the account's current provider documentation.

## Local simulator

Set `EXTERNAL_TRANSFER_SIMULATOR_ENABLED=true` only in a non-production
environment to register a local simulator for the supported provider enum
values. It returns `SIMULATED` recipient verification and simulated payout
results. It never contacts an external provider or sends real money.

Never enable the simulator in production. Production startup intentionally
throws if the simulator flag is enabled.


## Database rollout

The Prisma schema and migration are included in the matching `prisma` archive.
Apply the migration before starting the updated API:

```bash
npm run prisma:generate
npm run prisma:migrate:deploy
```

For a disposable local development database, `npm run prisma:migrate:dev` may
be used instead. Take a database backup before applying the migration to a
shared or production database.
