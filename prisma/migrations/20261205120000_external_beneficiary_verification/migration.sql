-- External beneficiary verification and provider-specific duplicate protection.
CREATE TYPE "BeneficiaryVerificationStatus" AS ENUM (
  'UNVERIFIED',
  'PENDING',
  'VERIFIED',
  'SIMULATED',
  'FAILED'
);

ALTER TABLE "beneficiaries"
  ADD COLUMN "verification_status" "BeneficiaryVerificationStatus" NOT NULL DEFAULT 'UNVERIFIED',
  ADD COLUMN "verified_at" TIMESTAMP(3),
  ADD COLUMN "verification_reference" TEXT,
  ADD COLUMN "verification_metadata" JSONB,
  ADD COLUMN "verification_attempts" INTEGER NOT NULL DEFAULT 0;

-- Existing internal beneficiaries are resolved against the platform's own
-- account database and do not require a third-party recipient inquiry.
UPDATE "beneficiaries"
SET "verification_status" = 'VERIFIED',
    "verified_at" = COALESCE("updated_at", "created_at")
WHERE "beneficiary_type" = 'INTERNAL';

-- Keep the oldest BLOCKED/ACTIVE external record for each duplicate key and
-- deactivate later duplicates before creating the partial unique index.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id, provider, lower(account_reference), currency_code
           ORDER BY CASE WHEN status = 'BLOCKED' THEN 0 ELSE 1 END,
                    created_at ASC,
                    id ASC
         ) AS row_number
  FROM beneficiaries
  WHERE beneficiary_type = 'EXTERNAL'
    AND provider IS NOT NULL
    AND status IN ('ACTIVE', 'BLOCKED')
)
UPDATE beneficiaries AS b
SET status = 'INACTIVE'
FROM ranked AS r
WHERE b.id = r.id AND r.row_number > 1;

-- Prevent duplicate active/blocked external recipients. Inactive history is
-- retained and can be reactivated through the service after revalidation.
CREATE UNIQUE INDEX "beneficiaries_external_recipient_unique"
ON "beneficiaries" (
  "user_id",
  "provider",
  lower("account_reference"),
  "currency_code"
)
WHERE "beneficiary_type" = 'EXTERNAL'
  AND "provider" IS NOT NULL
  AND "status" IN ('ACTIVE', 'BLOCKED');

CREATE INDEX "beneficiaries_verification_status_idx"
ON "beneficiaries" ("verification_status", "updated_at");
