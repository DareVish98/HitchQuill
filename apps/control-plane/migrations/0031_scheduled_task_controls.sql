BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Controls for scheduled tasks that run with nobody watching.
--   spend_cap_usd: each run's spending budget (the remote task's
--     spendBudgetUsd); null leaves the deployment's default.
--   webhook_token_hash: sha256 (hex) of the secret in the task's webhook URL;
--     null while the webhook is off. The token itself is never stored.
--   webhook_filter: which deliveries start a run ('any', or only GitLab
--     "merge request opened" events).
--   webhook_last_at: when a webhook last started a run (at most one a minute).
--   paused_reason: why the service paused the task by itself (owner not seen
--     for 30 days, three failed runs in a row); cleared when it is resumed.
--   failed_streak: agent failures in a row since the last good run or resume.
ALTER TABLE scheduled_tasks
  ADD COLUMN IF NOT EXISTS spend_cap_usd numeric
    CHECK (spend_cap_usd IS NULL OR (spend_cap_usd > 0 AND spend_cap_usd <= 1000)),
  ADD COLUMN IF NOT EXISTS webhook_token_hash text,
  ADD COLUMN IF NOT EXISTS webhook_filter text NOT NULL DEFAULT 'any'
    CHECK (webhook_filter IN ('any','gitlab-merge-request-opened')),
  ADD COLUMN IF NOT EXISTS webhook_last_at timestamptz,
  ADD COLUMN IF NOT EXISTS paused_reason text,
  ADD COLUMN IF NOT EXISTS failed_streak integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_tasks_webhook
  ON scheduled_tasks (webhook_token_hash)
  WHERE webhook_token_hash IS NOT NULL AND deleted_at IS NULL;

-- Per run:
--   trigger: how it started. Rows from before this migration read 'schedule'.
--   trigger_context: what a webhook sent (at most 8 KB), handed to the agent
--     as outside data; dropped once the run is settled.
--   outcome: how its cloud task ended, once it has ('completed', 'failed',
--     'cancelled', 'interrupted', or 'startup-failed' when it ended before the
--     agent started). Null while it runs, and for runs that never started.
--   cost_micros: what its cloud task's model calls cost, once it ended.
--   retry_at: when a run that failed before the agent started is tried again
--     (once); cleared when the retry is made.
ALTER TABLE scheduled_task_runs
  ADD COLUMN IF NOT EXISTS trigger text NOT NULL DEFAULT 'schedule'
    CHECK (trigger IN ('schedule','catch-up','manual','webhook','retry')),
  ADD COLUMN IF NOT EXISTS trigger_context text
    CHECK (trigger_context IS NULL OR octet_length(trigger_context) <= 16384),
  ADD COLUMN IF NOT EXISTS outcome text
    CHECK (outcome IS NULL OR outcome IN ('completed','failed','cancelled','interrupted','startup-failed')),
  ADD COLUMN IF NOT EXISTS cost_micros bigint,
  ADD COLUMN IF NOT EXISTS retry_at timestamptz;
-- The settling scan: started runs whose cloud task has not been seen to end.
CREATE INDEX IF NOT EXISTS scheduled_task_runs_unsettled
  ON scheduled_task_runs (created_at)
  WHERE status = 'started' AND outcome IS NULL AND run_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS scheduled_task_runs_retry
  ON scheduled_task_runs (retry_at) WHERE retry_at IS NOT NULL;

COMMIT;
