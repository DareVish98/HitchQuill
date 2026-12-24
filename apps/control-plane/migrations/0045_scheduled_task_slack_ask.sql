BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Tasks started only when asked, and asking for them in Slack.
--   on_demand: never started on a schedule (next_run_at stays NULL); the
--     schedule column keeps whatever was given, or a placeholder, and is
--     ignored.
--   slack_ask: {"enabled","description","mayComment","channels"} when people
--     may ask for the task by tagging the Slack app; NULL when they may not.
ALTER TABLE scheduled_tasks
  ADD COLUMN IF NOT EXISTS on_demand boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS slack_ask jsonb
    CHECK (slack_ask IS NULL OR octet_length(slack_ask::text) <= 8192);
CREATE INDEX IF NOT EXISTS scheduled_tasks_slack_ask
  ON scheduled_tasks (tenant_id)
  WHERE deleted_at IS NULL AND on_demand AND slack_ask IS NOT NULL;

-- A run asked for in Slack.
--   merge_request: the merge request it is about (one run of a task per merge
--     request at a time).
--   request_key: the Slack event (or button press) and merge request it came
--     from; unique per task, so a retried event never starts a second run.
--   slack_context: where to answer (channel, thread) and who asked. Kept with
--     the run's history so the answer survives a restart.
--   slack_replied_at: when the result was posted back.
ALTER TABLE scheduled_task_runs DROP CONSTRAINT IF EXISTS scheduled_task_runs_trigger_check;
ALTER TABLE scheduled_task_runs
  ADD CONSTRAINT scheduled_task_runs_trigger_check
  CHECK (trigger IN ('schedule','catch-up','manual','webhook','retry','slack'));
ALTER TABLE scheduled_task_runs
  ADD COLUMN IF NOT EXISTS merge_request text
    CHECK (merge_request IS NULL OR char_length(merge_request) <= 2048),
  ADD COLUMN IF NOT EXISTS request_key text
    CHECK (request_key IS NULL OR char_length(request_key) <= 300),
  ADD COLUMN IF NOT EXISTS slack_context jsonb
    CHECK (slack_context IS NULL OR octet_length(slack_context::text) <= 8192),
  ADD COLUMN IF NOT EXISTS slack_replied_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_task_runs_request
  ON scheduled_task_runs (tenant_id, task_id, request_key)
  WHERE request_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS scheduled_task_runs_merge_request
  ON scheduled_task_runs (tenant_id, task_id, merge_request)
  WHERE merge_request IS NOT NULL AND outcome IS NULL;

COMMIT;
