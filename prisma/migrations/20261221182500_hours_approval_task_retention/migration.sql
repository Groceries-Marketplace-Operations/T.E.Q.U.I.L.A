-- Let the standard annual task archiver retire a task without losing the review decision.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE "hours_approval_task"
  DROP CONSTRAINT "hours_approval_task_task_id_fkey",
  ADD CONSTRAINT "hours_approval_task_task_id_fkey"
    FOREIGN KEY ("task_id") REFERENCES "task"("id") ON DELETE CASCADE ON UPDATE CASCADE;
COMMIT;
