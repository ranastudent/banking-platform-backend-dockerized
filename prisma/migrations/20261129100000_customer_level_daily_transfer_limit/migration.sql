-- Supports customer-level daily transfer aggregation across all customer-owned accounts.
CREATE INDEX IF NOT EXISTS "transactions_customer_daily_transfer_limit_idx"
ON "transactions" ("source_account_id", "type", "status", "created_at");
