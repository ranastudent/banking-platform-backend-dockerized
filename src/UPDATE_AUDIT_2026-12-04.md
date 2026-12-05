# src.zip update audit — 2026-12-04

## Applied source correction

When a previously held transfer is re-evaluated during risk approval, its existing
transaction row must not be counted as prior daily transfer usage. The transfer
amount is already being evaluated as the current request. Counting the held row
again can double-count the same transfer and incorrectly trigger daily-limit
approval.

Changes:
- `transaction-limits.service.ts`: accepts optional `excludeTransactionId` and
  excludes that transaction from the daily-usage aggregation.
- `transfer.service.ts`: supplies the held transaction ID when re-evaluating a
  transfer during risk approval.
- `transaction-limits.service.test.ts`: adds a regression test asserting the
  held row is excluded.

## Important verification status

This archive is a targeted source update, not a claim that every previously
reported test failure has been resolved.

The available source and test files show a mismatch between legacy transfer
tests and the current OTP-protected API flow: many tests call `POST /api/v1/transfers`
and expect an immediately completed transfer (HTTP 200), while the current route
starts an OTP request (HTTP 202) and execution happens after OTP verification.
Do not weaken or bypass OTP in production merely to make those legacy tests pass.
Those tests need to be updated to exercise the OTP request/verification flow.

Some currency-related tests also use currencies without active exchange-rate
fixtures. Production behavior should continue to fail closed when no active rate
exists; tests should seed valid rates.

The integration suite was not executed in this environment. The available Node
runtime is 22.16.0 while the project requires Node >=22.18.0; Docker is not
available here, and dependency installation did not complete. Therefore build,
typecheck, and test pass status are unverified.

## Excluded files

This ZIP contains `src/` only. It does not contain `.env.test`, credentials,
Prisma migrations, `node_modules`, or root project configuration.
