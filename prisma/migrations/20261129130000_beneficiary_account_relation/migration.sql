-- Link internal beneficiaries to the canonical Account record.
-- Existing internal records are backfilled when their account number matches.
ALTER TABLE "beneficiaries"
ADD COLUMN "account_id" UUID;

UPDATE "beneficiaries" AS b
SET "account_id" = a."id"
FROM "accounts" AS a
WHERE b."beneficiary_type" = 'INTERNAL'
  AND b."account_reference" = a."account_number";

-- Preserve legacy duplicate rows for history while retaining only one linked
-- beneficiary per customer/account pair. Unlinked legacy duplicates can be
-- reviewed and removed by an operator if desired.
WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY user_id, account_id
           ORDER BY created_at ASC, id ASC
         ) AS row_number
  FROM beneficiaries
  WHERE account_id IS NOT NULL
)
UPDATE beneficiaries AS b
SET account_id = NULL
FROM ranked AS r
WHERE b.id = r.id AND r.row_number > 1;

CREATE INDEX "beneficiaries_account_id_idx"
ON "beneficiaries"("account_id");

CREATE UNIQUE INDEX "beneficiaries_user_account_unique"
ON "beneficiaries"("user_id", "account_id");

ALTER TABLE "beneficiaries"
ADD CONSTRAINT "beneficiaries_account_id_fkey"
FOREIGN KEY ("account_id") REFERENCES "accounts"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
