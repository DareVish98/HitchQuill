BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Sign-ins a person gives cloud tasks, and secrets a task is given.
--
-- A connection is one sign-in the person made once (Databricks to start with;
-- `kind` leaves room for more). The server holds its OAuth refresh token,
-- sealed (AES-256-GCM, see secret-box.ts), and renews short-lived access
-- tokens from it, so a scheduled task never asks the person to sign in again.
-- A pod only ever receives an access token, never the refresh token.
--   status 'active'         usable
--   status 'needs_sign_in'  Databricks refused the refresh token (revoked,
--                           expired, replaced); tasks that use it fail at once
--                           with a plain message until the person signs in again
-- Refreshing rotates the refresh token, so a refresh holds the row's lock from
-- reading the old token to writing the new one.
CREATE TABLE IF NOT EXISTS cloud_connections (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  owner_user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('databricks')),
  -- The profile name the pod's tools see (`databricks auth token -p <name>`).
  name text NOT NULL CHECK (name ~ '^[A-Za-z][A-Za-z0-9_-]{0,31}$'),
  host text NOT NULL CHECK (host LIKE 'https://%'),
  client_id text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','needs_sign_in')),
  refresh_sealed text,
  access_sealed text,
  access_expires_at timestamptz,
  last_refreshed_at timestamptz,
  last_used_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cloud_connections_name
  ON cloud_connections (tenant_id, owner_user_id, lower(name));
CREATE INDEX IF NOT EXISTS cloud_connections_refresh
  ON cloud_connections (status, access_expires_at);

-- Which connections a task may use. scope 'scheduled_task': scope_id is the
-- task id, used by every run. scope 'run': scope_id is the run id, and the pod's
-- own token may ask for a fresh access token for exactly these while the run is
-- live. `consented_at` is when the person agreed in the app that the task acts
-- as them; a row without it is not used.
CREATE TABLE IF NOT EXISTS task_connections (
  tenant_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('scheduled_task','run')),
  scope_id text NOT NULL,
  connection_id uuid NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  consented_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, scope, scope_id, connection_id)
);
CREATE INDEX IF NOT EXISTS task_connections_connection
  ON task_connections (tenant_id, connection_id);

-- Named secrets for a task (API keys, a .env's values). The value is sealed;
-- the name is not (the app lists names, never values).
CREATE TABLE IF NOT EXISTS task_secrets (
  tenant_id text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('scheduled_task','run')),
  scope_id text NOT NULL,
  name text NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  owner_user_id text NOT NULL,
  value_sealed text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, scope_id, name)
);
CREATE INDEX IF NOT EXISTS task_secrets_owner
  ON task_secrets (tenant_id, owner_user_id);

COMMIT;
