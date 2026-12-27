CREATE TYPE "AdminChangeType" AS ENUM ('CURRENCY_DISABLE', 'FRAUD_MODEL', 'TREASURY_FX');
CREATE TYPE "AdminChangeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

CREATE TABLE "admin_change_requests" (
    "id" UUID NOT NULL,
    "type" "AdminChangeType" NOT NULL,
    "target_key" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "AdminChangeStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "reviewed_by_id" UUID,
    "reviewer_comment" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMP(3),
    CONSTRAINT "admin_change_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "admin_change_requests_status_created_at_idx" ON "admin_change_requests"("status", "created_at");
-- At most one request can wait for a decision on the same thing.
CREATE UNIQUE INDEX "admin_change_requests_one_pending_idx" ON "admin_change_requests"("type", "target_key") WHERE "status" = 'PENDING';

ALTER TABLE "admin_change_requests" ADD CONSTRAINT "admin_change_requests_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "admin_change_requests" ADD CONSTRAINT "admin_change_requests_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
