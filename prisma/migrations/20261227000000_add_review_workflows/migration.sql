-- Maker-checker for treasury reserve adjustments.
CREATE TYPE "ReserveAdjustmentDirection" AS ENUM ('INCREASE', 'DECREASE');
CREATE TYPE "ReserveAdjustmentStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "reserve_adjustment_requests" (
    "id" UUID NOT NULL,
    "currency_code" CHAR(3) NOT NULL,
    "amount" DECIMAL(24,8) NOT NULL,
    "direction" "ReserveAdjustmentDirection" NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "ReserveAdjustmentStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "reviewed_by_id" UUID,
    "review_comment" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "reserve_adjustment_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "reserve_adjustment_requests_status_created_at_idx" ON "reserve_adjustment_requests"("status", "created_at");

ALTER TABLE "reserve_adjustment_requests" ADD CONSTRAINT "reserve_adjustment_requests_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "reserve_adjustment_requests" ADD CONSTRAINT "reserve_adjustment_requests_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Outcome of an admin's manual review of a deposit.
ALTER TABLE "deposit_requests"
  ADD COLUMN "review_resolution" TEXT,
  ADD COLUMN "review_resolved_at" TIMESTAMP(3),
  ADD COLUMN "review_resolved_by_id" UUID;
