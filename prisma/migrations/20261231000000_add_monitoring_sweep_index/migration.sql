-- The monitoring sweep reads recently changed transactions.
CREATE INDEX IF NOT EXISTS "transactions_updated_at_idx" ON "transactions"("updated_at");
