-- Analyst recommendations on held transfers, and staff account freeze requests.
CREATE TYPE "AccountFreezeAction" AS ENUM ('FREEZE', 'UNFREEZE');
CREATE TYPE "AccountFreezeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');

CREATE TABLE "risk_recommendations" (
  "id" UUID NOT NULL,
  "risk_analysis_id" UUID NOT NULL,
  "analyst_id" UUID NOT NULL,
  "recommendation" "RiskReviewDecision" NOT NULL,
  "comment" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "risk_recommendations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "risk_recommendations_risk_analysis_id_fkey" FOREIGN KEY ("risk_analysis_id") REFERENCES "risk_analyses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "risk_recommendations_analyst_id_fkey" FOREIGN KEY ("analyst_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "risk_recommendations_risk_analysis_id_created_at_idx" ON "risk_recommendations"("risk_analysis_id", "created_at");

CREATE TABLE "account_freeze_requests" (
  "id" UUID NOT NULL,
  "account_id" UUID NOT NULL,
  "action" "AccountFreezeAction" NOT NULL,
  "status" "AccountFreezeStatus" NOT NULL DEFAULT 'PENDING',
  "reason" TEXT NOT NULL,
  "fraud_case_id" UUID,
  "requested_by_id" UUID NOT NULL,
  "decided_by_id" UUID,
  "decision_note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decided_at" TIMESTAMP(3),
  CONSTRAINT "account_freeze_requests_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "account_freeze_requests_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "account_freeze_requests_fraud_case_id_fkey" FOREIGN KEY ("fraud_case_id") REFERENCES "fraud_cases"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "account_freeze_requests_requested_by_id_fkey" FOREIGN KEY ("requested_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "account_freeze_requests_decided_by_id_fkey" FOREIGN KEY ("decided_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "account_freeze_requests_status_created_at_idx" ON "account_freeze_requests"("status", "created_at");
CREATE INDEX "account_freeze_requests_account_id_created_at_idx" ON "account_freeze_requests"("account_id", "created_at");
-- Only one open request per account (not expressible in the Prisma schema).
CREATE UNIQUE INDEX "account_freeze_requests_one_pending_idx" ON "account_freeze_requests"("account_id") WHERE "status" = 'PENDING';
