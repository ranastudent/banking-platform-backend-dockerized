CREATE TYPE "DepositActionType" AS ENUM ('REVERSE', 'REVIEW_CREDIT', 'REVIEW_REJECT');
CREATE TYPE "DepositActionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "deposit_action_requests" (
    "id" UUID NOT NULL,
    "deposit_request_id" UUID NOT NULL,
    "action" "DepositActionType" NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "DepositActionStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by_id" UUID NOT NULL,
    "reviewed_by_id" UUID,
    "review_comment" TEXT,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "deposit_action_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "deposit_action_requests_deposit_request_id_created_at_idx" ON "deposit_action_requests"("deposit_request_id", "created_at");
CREATE INDEX "deposit_action_requests_status_created_at_idx" ON "deposit_action_requests"("status", "created_at");
-- At most one request can wait for a decision on a deposit.
CREATE UNIQUE INDEX "deposit_action_requests_one_pending_idx" ON "deposit_action_requests"("deposit_request_id") WHERE "status" = 'PENDING';

ALTER TABLE "deposit_action_requests" ADD CONSTRAINT "deposit_action_requests_deposit_request_id_fkey" FOREIGN KEY ("deposit_request_id") REFERENCES "deposit_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "deposit_action_requests" ADD CONSTRAINT "deposit_action_requests_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "deposit_action_requests" ADD CONSTRAINT "deposit_action_requests_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "login_otps" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "otp_hash" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "login_otps_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "login_otps_user_id_created_at_idx" ON "login_otps"("user_id", "created_at");
ALTER TABLE "login_otps" ADD CONSTRAINT "login_otps_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
