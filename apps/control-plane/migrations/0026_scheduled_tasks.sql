BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A person's saved prompt that starts a new cloud task each time it is due.
-- The server keeps the prompt and the schedule, never a credential: a task that
-- needs the person's own sign-in waits for their computer (see
-- scheduled_task_runs.status = 'waiting').
--   handled_through: everything up to this moment is dealt with (started or
--     deliberately skipped); it starts at creation, and moves on whenever the
--     task is resumed, so a pause never fires a backlog.
--   next_run_at: when the scheduler next looks at the task; NULL while paused.
--   owner_teams / owner_seen_at: refreshed whenever the owner uses the API, so
--     an unattended run is checked against the owner's teams as last seen, and
--     stops when the owner has not been seen for a long time.
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  owner_user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  prompt text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 100000),
  repository text NOT NULL CHECK (repository LIKE 'https://%'),
  base_ref text NOT NULL DEFAULT 'HEAD',
  model_id text,
  profile text NOT NULL DEFAULT 'default',
  permissions text NOT NULL DEFAULT 'read-only'
    CHECK (permissions IN ('read-only','trusted')),
  schedule jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  next_run_at timestamptz,
  handled_through timestamptz NOT NULL,
  owner_teams jsonb NOT NULL DEFAULT '[]'::jsonb,
  owner_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  deleted_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
-- The scheduler's scan: live, enabled tasks by when they are next due.
CREATE INDEX IF NOT EXISTS scheduled_tasks_due
  ON scheduled_tasks (next_run_at)
  WHERE deleted_at IS NULL AND enabled AND next_run_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS scheduled_tasks_owner
  ON scheduled_tasks (tenant_id, owner_user_id, created_at)
  WHERE deleted_at IS NULL;

-- One row per moment a task was meant to run. The unique slot is what keeps a
-- moment from starting twice, whichever control-plane instance gets there.
CREATE TABLE IF NOT EXISTS scheduled_task_runs (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  task_id uuid NOT NULL,
  slot timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('started','skipped','waiting','failed')),
  reason text,
  run_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, task_id) REFERENCES scheduled_tasks (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_task_runs_slot
  ON scheduled_task_runs (tenant_id, task_id, slot);
CREATE INDEX IF NOT EXISTS scheduled_task_runs_waiting
  ON scheduled_task_runs (tenant_id, created_at) WHERE status = 'waiting';

COMMIT;
