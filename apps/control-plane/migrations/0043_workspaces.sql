BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Cloud workspaces (docs/design/cloud-workspace.md): one per person, a pod
-- that comes and goes and a volume that stays. `generation` goes up on every
-- start; a workspace token names the start it was issued for and stops
-- working when that start is over.
CREATE TABLE IF NOT EXISTS workspaces (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  id uuid NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('stopped','starting','running','stopping','failed')),
  generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  job_name text CHECK (job_name IS NULL OR job_name ~ '^[a-z0-9-]{1,63}$'),
  pvc_name text NOT NULL CHECK (pvc_name ~ '^[a-z0-9-]{1,63}$'),
  storage text NOT NULL CHECK (storage ~ '^[0-9]+(Mi|Gi|Ti)$'),
  busy boolean NOT NULL DEFAULT false,
  tabs integer NOT NULL DEFAULT 0 CHECK (tabs >= 0),
  started_at timestamptz,
  last_active_at timestamptz,
  last_heartbeat_at timestamptz,
  problem text CHECK (problem IS NULL OR char_length(problem) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE INDEX IF NOT EXISTS workspaces_active
  ON workspaces (state) WHERE state IN ('starting','running','stopping');

-- The Git sign-in a workspace clones and pushes with.
ALTER TABLE cloud_connections DROP CONSTRAINT IF EXISTS cloud_connections_kind_check;
ALTER TABLE cloud_connections
  ADD CONSTRAINT cloud_connections_kind_check CHECK (kind IN ('databricks','slack','gitlab'));

COMMIT;
