CREATE TABLE "transfer_otps" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "transfer_details" JSONB NOT NULL,
    "otp_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "transfer_otps_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "transfer_otps_user_id_created_at_idx" ON "transfer_otps"("user_id", "created_at");
CREATE INDEX "transfer_otps_expires_at_idx" ON "transfer_otps"("expires_at");
ALTER TABLE "transfer_otps" ADD CONSTRAINT "transfer_otps_user_id_fkey"
FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
