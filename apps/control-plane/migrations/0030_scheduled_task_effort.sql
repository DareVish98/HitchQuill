BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- How hard the model thinks on each turn of a scheduled task's runs (the
-- ReasoningEffort values). Null lets the model decide, as before. A run carries
-- its own copy in its operational state, so no column is needed there.
ALTER TABLE scheduled_tasks
  ADD COLUMN IF NOT EXISTS effort text
  CHECK (effort IS NULL OR effort IN ('none','low','medium','high','xhigh','max'));

COMMIT;
