-- Maker-checker for exchange rate changes.
CREATE TYPE "ExchangeRateChangeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "exchange_rate_change_requests" (
    "id" UUID NOT NULL,
    "base_currency" CHAR(3) NOT NULL,
    "quote_currency" CHAR(3) NOT NULL,
    "rate" DECIMAL(24,10) NOT NULL,
    "buy_rate" DECIMAL(24,10),
    "sell_rate" DECIMAL(24,10),
    "spread" DECIMAL(24,10),
    "source" TEXT,
    "effective_from" TIMESTAMP(3),
    "effective_to" TIMESTAMP(3),
    "rate_status" "ExchangeRateStatus" NOT NULL DEFAULT 'ACTIVE',
    "status" "ExchangeRateChangeStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "reviewed_by_id" UUID,
    "review_comment" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "exchange_rate_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "exchange_rate_change_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "exchange_rate_change_requests_status_created_at_idx" ON "exchange_rate_change_requests"("status", "created_at");
CREATE INDEX "exchange_rate_change_requests_base_currency_quote_currency__idx" ON "exchange_rate_change_requests"("base_currency", "quote_currency", "status");

ALTER TABLE "exchange_rate_change_requests" ADD CONSTRAINT "exchange_rate_change_requests_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "exchange_rate_change_requests" ADD CONSTRAINT "exchange_rate_change_requests_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
