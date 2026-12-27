CREATE TABLE "fraud_inference_failures" (
    "id" UUID NOT NULL,
    "transaction_id" UUID,
    "model_registry_id" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "fraud_inference_failures_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "fraud_inference_failures_model_registry_id_created_at_idx"
    ON "fraud_inference_failures"("model_registry_id", "created_at");
