-- FX approval workflow: the customer applies, an admin decides, one exchange uses it.
ALTER TYPE "ForeignCurrencyRequestStatus" ADD VALUE IF NOT EXISTS 'USED';

ALTER TABLE "foreign_currency_requests"
  ADD COLUMN "source_currency" CHAR(3),
  ADD COLUMN "bdt_equivalent" DECIMAL(24,8),
  ADD COLUMN "customer_response" TEXT,
  ADD COLUMN "used_at" TIMESTAMP(3),
  ADD COLUMN "used_transaction_id" UUID;

CREATE UNIQUE INDEX "foreign_currency_requests_used_transaction_id_key" ON "foreign_currency_requests"("used_transaction_id");
