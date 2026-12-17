BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A cloud task may think with the person's stored Databricks sign-in, instead of
-- one made in the browser each time it starts. That sign-in is linked to the run
-- like any other, marked `for_model`; `model_only` when the task was not also
-- given it for its own commands, so the pod uses it for model calls and does
-- not offer it to the agent as a profile.
ALTER TABLE task_connections
  ADD COLUMN IF NOT EXISTS for_model boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS model_only boolean NOT NULL DEFAULT false;

COMMIT;
