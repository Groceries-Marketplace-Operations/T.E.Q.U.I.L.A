CREATE TABLE "cck_webhook_attempt" (
  "id" UUID NOT NULL PRIMARY KEY,
  "delivery_id" UUID NOT NULL,
  "attempt" INTEGER NOT NULL,
  "order_id" TEXT,
  "event_type" TEXT NOT NULL,
  "hostname" TEXT NOT NULL,
  "sent_at" TIMESTAMPTZ NOT NULL,
  "finished_at" TIMESTAMPTZ,
  "http_status" INTEGER,
  "error_message" TEXT,
  "duration_ms" INTEGER,
  "request_encrypted" TEXT NOT NULL,
  "response_encrypted" TEXT,
  "response_truncated" BOOLEAN NOT NULL DEFAULT false,
  "response_bytes" INTEGER,
  "response_content_type" TEXT,
  "response_encoding" TEXT
);
CREATE INDEX "cck_webhook_attempt_sent_at_id_idx" ON "cck_webhook_attempt" ("sent_at", "id");
CREATE INDEX "cck_webhook_attempt_order_id_sent_at_idx" ON "cck_webhook_attempt" ("order_id", "sent_at");
CREATE INDEX "cck_webhook_attempt_event_type_sent_at_idx" ON "cck_webhook_attempt" ("event_type", "sent_at");
