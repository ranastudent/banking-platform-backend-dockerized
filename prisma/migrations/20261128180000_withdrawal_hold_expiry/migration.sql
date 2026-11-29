-- Withdrawal hold, admin review, and automatic expiration.
ALTER TYPE "TransactionStatus" ADD VALUE IF NOT EXISTS 'REJECTED';
ALTER TYPE "TransactionStatus" ADD VALUE IF NOT EXISTS 'EXPIRED';

CREATE TYPE "WithdrawalDecision" AS ENUM ('APPROVED', 'REJECTED');

ALTER TABLE "transactions"
  ADD COLUMN "expires_at" TIMESTAMP(3),
  ADD COLUMN "reviewed_by" UUID,
  ADD COLUMN "reviewed_at" TIMESTAMP(3),
  ADD COLUMN "withdrawal_decision" "WithdrawalDecision";

ALTER TABLE "transactions"
  ADD CONSTRAINT "transactions_reviewed_by_fkey"
  FOREIGN KEY ("reviewed_by") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- Existing PENDING withdrawals were already debited by the old implementation.
-- Give them a deadline so they are reconciled promptly; service logic recognizes
-- them as legacy (no withdrawalHoldMode=LOCKED metadata) and refunds available.
UPDATE "transactions"
SET "expires_at" = "created_at" + INTERVAL '24 hours'
WHERE "type" = 'WITHDRAWAL'
  AND "status" = 'PENDING'
  AND "expires_at" IS NULL;

CREATE INDEX "transactions_withdrawal_expiry_idx"
  ON "transactions"("type", "status", "expires_at");

CREATE INDEX "transactions_reviewed_by_reviewed_at_idx"
  ON "transactions"("reviewed_by", "reviewed_at");
