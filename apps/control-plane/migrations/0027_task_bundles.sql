BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Cloud tasks that need no git repository. A person's files go up as a
-- bundle (a gzip tar the control plane checked, see packages/core
-- task-bundle.ts); the pod unpacks it instead of cloning, and hands back what
-- it wrote the same way.
--   kind 'input'   what a task starts from. One-off tasks keep it until
--                  expires_at; a scheduled task's bundle has no expiry and goes
--                  with the task (scheduled_task_id).
--   kind 'outputs' what a run wrote under outputs/, one per run (replaced each
--                  time the pod saves a checkpoint), kept until expires_at.
-- The bytes are the only task content the control plane stores besides
-- run_logs; every read names the owner.
CREATE TABLE IF NOT EXISTS task_bundles (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  owner_user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('input','outputs')),
  run_id text,
  scheduled_task_id uuid,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  uncompressed_bytes bigint NOT NULL CHECK (uncompressed_bytes >= 0),
  file_count integer NOT NULL CHECK (file_count >= 0),
  sha256 char(64) NOT NULL,
  -- Paths and sizes only (capped), so the app can list a bundle without
  -- downloading it.
  manifest jsonb NOT NULL DEFAULT '[]'::jsonb,
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS task_bundles_owner
  ON task_bundles (tenant_id, owner_user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS task_bundles_one_outputs_per_run
  ON task_bundles (tenant_id, run_id) WHERE kind = 'outputs';
CREATE INDEX IF NOT EXISTS task_bundles_expiry
  ON task_bundles (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS task_bundles_task
  ON task_bundles (tenant_id, scheduled_task_id) WHERE scheduled_task_id IS NOT NULL;

-- A run or a scheduled task may have a repository, files, both, or neither.
-- Neither is allowed only when it is said outright (empty_workspace), so a
-- client that forgot the source cannot create an empty task by accident. Older
-- rows all have a repository, and older app versions keep sending one, so
-- nothing that worked before changes.
ALTER TABLE agent_runs ALTER COLUMN repository DROP NOT NULL;

ALTER TABLE scheduled_tasks ALTER COLUMN repository DROP NOT NULL;
ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS bundle_id uuid;
ALTER TABLE scheduled_tasks ADD COLUMN IF NOT EXISTS empty_workspace boolean NOT NULL DEFAULT false;
ALTER TABLE scheduled_tasks DROP CONSTRAINT IF EXISTS scheduled_tasks_repository_check;
ALTER TABLE scheduled_tasks ADD CONSTRAINT scheduled_tasks_repository_check
  CHECK (repository IS NULL OR repository LIKE 'https://%');
ALTER TABLE scheduled_tasks DROP CONSTRAINT IF EXISTS scheduled_tasks_source_check;
ALTER TABLE scheduled_tasks ADD CONSTRAINT scheduled_tasks_source_check
  CHECK ((repository IS NOT NULL OR bundle_id IS NOT NULL) <> empty_workspace);

COMMIT;
