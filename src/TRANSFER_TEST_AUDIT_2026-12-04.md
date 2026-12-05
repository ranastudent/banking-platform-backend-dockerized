# Transfer test audit — 2026-12-04

## Code correction included

Risk-review approval reuses `prepareTransfer` for an already-created `ON_HOLD` transaction.
The daily-limit aggregation includes `ON_HOLD` transactions. Before this correction, approval
counted the held transfer once as historical daily usage and again as the amount being requested
for execution. That could incorrectly route an already-held transfer into the daily-limit approval
queue a second time.

`assertDailyTransferLimit` now accepts `excludeTransactionId`, and the risk-approval path passes
the ID of the held transaction. All other pending, held, processing, and completed transfers
remain included in the daily usage calculation.

A focused unit test was added to assert that the held transaction is excluded from the aggregate.

## Important: full 75-failure suite is not certified as fixed

The supplied archive contains `src/` only; it does not include the root `package.json`,
Vitest configuration, Prisma schema/migrations, `.env.test`, or the dedicated test database.
Therefore the full suite could not be executed from this archive.

The supplied Vitest report also shows many tests posting directly to `POST /api/v1/transfers`
and expecting an immediate completed transfer. In the current source, that endpoint starts
the email-OTP request flow and correctly returns HTTP 202; execution occurs through
`POST /api/v1/transfers/otp/verify`. Those legacy tests need to be migrated to the OTP flow
(or explicitly separated into service-level tests). Do not bypass OTP in production just to
make those old tests expect HTTP 200.

Foreign-currency transfer tests also need active exchange-rate fixtures for their test
currencies. The production fail-closed behavior when no valid BDT conversion rate exists
should remain.

This archive includes the targeted risk-approval/daily-limit correction only. It is not a claim
that all reported failures have been resolved.
