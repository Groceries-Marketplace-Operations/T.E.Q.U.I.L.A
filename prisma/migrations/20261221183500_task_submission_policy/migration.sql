BEGIN;
SET LOCAL lock_timeout = '2s';
CREATE TABLE "task_submission_policy" (
  "task_type_id" uuid PRIMARY KEY REFERENCES "task_type"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "restricted" boolean NOT NULL DEFAULT false,
  "section_ids" uuid[] NOT NULL DEFAULT '{}',
  "account_ids" uuid[] NOT NULL DEFAULT '{}',
  "approval_required" boolean NOT NULL DEFAULT true,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
-- A direct submission stays visible to Ops without inventing a reviewer or approval.
ALTER TABLE "hours_approval_request" DROP CONSTRAINT "hours_approval_request_status_check";
ALTER TABLE "hours_approval_request" ADD CONSTRAINT "hours_approval_request_status_check"
  CHECK ("status" IN ('pending','approved','rejected','direct'));
DO $$
DECLARE old_check text;
BEGIN
  SELECT conname INTO STRICT old_check FROM pg_constraint
    WHERE conrelid='hours_approval_request'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%reviewed_at%' AND pg_get_constraintdef(oid) LIKE '%expires_at%';
  EXECUTE format('ALTER TABLE hours_approval_request DROP CONSTRAINT %I',old_check);
END $$;
ALTER TABLE "hours_approval_request" ADD CONSTRAINT "hours_approval_request_decision_check" CHECK (
  ("status" IN ('pending','direct') AND reviewer_id IS NULL AND reviewed_at IS NULL)
  OR ("status" IN ('approved','rejected') AND reviewer_id IS NOT NULL AND reviewed_at IS NOT NULL AND reviewed_at < expires_at)
);
COMMIT;
