ALTER TABLE "transaction_decision_explanations"
  ADD COLUMN "customer_reasons" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN "message_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "security_status" TEXT NOT NULL DEFAULT 'INFORMATIONAL';

CREATE INDEX "transaction_decision_explanations_security_status_created_at_idx"
  ON "transaction_decision_explanations"("security_status", "created_at");

CREATE TYPE "DecisionAppealStatus" AS ENUM ('SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'CLOSED');
CREATE TYPE "CustomerDecisionConfirmationType" AS ENUM ('INITIATED', 'NOT_INITIATED');

CREATE TABLE "transaction_decision_timelines" (
  "id" UUID NOT NULL,
  "transaction_id" UUID NOT NULL,
  "customer_id" UUID NOT NULL,
  "decision_explanation_id" UUID,
  "event_type" TEXT NOT NULL,
  "public_title" TEXT NOT NULL,
  "public_message" TEXT NOT NULL,
  "internal_details" JSONB,
  "actor_type" TEXT NOT NULL DEFAULT 'SYSTEM',
  "actor_id" UUID,
  "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "transaction_decision_timelines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "decision_customer_confirmations" (
  "id" UUID NOT NULL,
  "customer_id" UUID NOT NULL,
  "decision_explanation_id" UUID NOT NULL,
  "confirmation" "CustomerDecisionConfirmationType" NOT NULL,
  "assertion_note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "decision_customer_confirmations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "customer_security_incidents" (
  "id" UUID NOT NULL,
  "customer_id" UUID NOT NULL,
  "transaction_id" UUID NOT NULL,
  "decision_explanation_id" UUID NOT NULL,
  "incident_reference" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'OPEN',
  "description" TEXT,
  "internal_notes" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolved_at" TIMESTAMP(3),
  CONSTRAINT "customer_security_incidents_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "decision_appeals" (
  "id" UUID NOT NULL,
  "customer_id" UUID NOT NULL,
  "decision_explanation_id" UUID NOT NULL,
  "reason" TEXT NOT NULL,
  "description" TEXT,
  "status" "DecisionAppealStatus" NOT NULL DEFAULT 'SUBMITTED',
  "case_reference" TEXT NOT NULL,
  "reviewed_by_id" UUID,
  "reviewer_comment" TEXT,
  "reviewed_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "decision_appeals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "decision_customer_confirmations_customer_id_decision_explanation_id_key"
  ON "decision_customer_confirmations"("customer_id", "decision_explanation_id");
CREATE UNIQUE INDEX "customer_security_incidents_incident_reference_key"
  ON "customer_security_incidents"("incident_reference");
CREATE UNIQUE INDEX "decision_appeals_case_reference_key"
  ON "decision_appeals"("case_reference");
CREATE UNIQUE INDEX "decision_appeals_customer_id_decision_explanation_id_key"
  ON "decision_appeals"("customer_id", "decision_explanation_id");

CREATE INDEX "transaction_decision_timelines_customer_id_occurred_at_idx"
  ON "transaction_decision_timelines"("customer_id", "occurred_at");
CREATE INDEX "transaction_decision_timelines_transaction_id_occurred_at_idx"
  ON "transaction_decision_timelines"("transaction_id", "occurred_at");
CREATE INDEX "transaction_decision_timelines_decision_explanation_id_idx"
  ON "transaction_decision_timelines"("decision_explanation_id");
CREATE INDEX "decision_customer_confirmations_customer_id_created_at_idx"
  ON "decision_customer_confirmations"("customer_id", "created_at");
CREATE INDEX "customer_security_incidents_customer_id_created_at_idx"
  ON "customer_security_incidents"("customer_id", "created_at");
CREATE INDEX "customer_security_incidents_status_created_at_idx"
  ON "customer_security_incidents"("status", "created_at");
CREATE INDEX "decision_appeals_status_created_at_idx"
  ON "decision_appeals"("status", "created_at");
CREATE INDEX "decision_appeals_customer_id_created_at_idx"
  ON "decision_appeals"("customer_id", "created_at");

ALTER TABLE "transaction_decision_timelines"
  ADD CONSTRAINT "transaction_decision_timelines_transaction_id_fkey"
  FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "transaction_decision_timelines_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "transaction_decision_timelines_decision_explanation_id_fkey"
  FOREIGN KEY ("decision_explanation_id") REFERENCES "transaction_decision_explanations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "decision_customer_confirmations"
  ADD CONSTRAINT "decision_customer_confirmations_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "decision_customer_confirmations_decision_explanation_id_fkey"
  FOREIGN KEY ("decision_explanation_id") REFERENCES "transaction_decision_explanations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "customer_security_incidents"
  ADD CONSTRAINT "customer_security_incidents_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "customer_security_incidents_transaction_id_fkey"
  FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "customer_security_incidents_decision_explanation_id_fkey"
  FOREIGN KEY ("decision_explanation_id") REFERENCES "transaction_decision_explanations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "decision_appeals"
  ADD CONSTRAINT "decision_appeals_customer_id_fkey"
  FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "decision_appeals_decision_explanation_id_fkey"
  FOREIGN KEY ("decision_explanation_id") REFERENCES "transaction_decision_explanations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "decision_appeals_reviewed_by_id_fkey"
  FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
