BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE "hours_approval_member" (
  "account_id" uuid PRIMARY KEY REFERENCES "account"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "mode" text NOT NULL CHECK ("mode" IN ('reviewer','observer'))
);
CREATE TABLE "hours_approval_request" (
  "id" uuid PRIMARY KEY,
  "task_type_id" uuid NOT NULL,
  "review_id" text NOT NULL UNIQUE,
  "filename" text NOT NULL,
  "fingerprint" text NOT NULL,
  "requester_id" uuid NOT NULL REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reviewer_id" uuid REFERENCES "account"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "status" text NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','approved','rejected')),
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "expires_at" timestamptz NOT NULL,
  "reviewed_at" timestamptz,
  "schedule_at" timestamptz,
  "time_zone" text,
  "brands" text[] NOT NULL,
  "shops" integer NOT NULL CHECK ("shops" > 0),
  "weekly" boolean NOT NULL,
  "special" boolean NOT NULL,
  "simulation" boolean NOT NULL,
  "comment" text,
  CHECK ("reviewer_id" IS DISTINCT FROM "requester_id"),
  CHECK (("status" = 'pending' AND reviewer_id IS NULL AND reviewed_at IS NULL)
    OR ("status" <> 'pending' AND reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL AND reviewed_at < expires_at)),
  CHECK ("status" <> 'rejected' OR length(trim(coalesce("comment",''))) > 0)
);
CREATE INDEX "hours_approval_request_status_expires_at_idx" ON "hours_approval_request"("status","expires_at");
CREATE INDEX "hours_approval_request_requester_id_created_at_idx" ON "hours_approval_request"("requester_id","created_at");
CREATE INDEX "hours_approval_request_created_at_idx" ON "hours_approval_request"("created_at");
CREATE INDEX "hours_approval_request_fingerprint_idx" ON "hours_approval_request"("fingerprint");
CREATE TABLE "hours_approval_task" (
  "task_id" uuid PRIMARY KEY REFERENCES "task"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "request_id" uuid NOT NULL REFERENCES "hours_approval_request"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "weekly" boolean NOT NULL,
  "brand" text NOT NULL
);
CREATE INDEX "hours_approval_task_request_id_idx" ON "hours_approval_task"("request_id");
COMMIT;
