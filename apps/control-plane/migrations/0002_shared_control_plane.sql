BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

CREATE TABLE IF NOT EXISTS control_plane_resources (
  tenant_id text NOT NULL REFERENCES tenants(id),
  kind text NOT NULL CHECK (kind IN (
    'policy','mcp-server','automation','memory','integration','scim-user',
    'incident','evidence-reference','session','update-metadata'
  )),
  id text NOT NULL,
  document jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  retain_until timestamptz,
  PRIMARY KEY (tenant_id, kind, id),
  CHECK (jsonb_typeof(document) = 'object')
);
CREATE INDEX IF NOT EXISTS control_plane_resources_active
  ON control_plane_resources (tenant_id, kind, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS workers (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id text NOT NULL,
  labels jsonb NOT NULL DEFAULT '{}',
  capacity integer NOT NULL CHECK (capacity > 0),
  public_key text NOT NULL,
  status text NOT NULL DEFAULT 'online'
    CHECK (status IN ('online','draining','offline','tombstoned')),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  registered_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  CHECK (jsonb_typeof(labels) = 'object')
);
CREATE INDEX IF NOT EXISTS workers_available
  ON workers (tenant_id, status, last_seen_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS agent_runs (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  idempotency_key text NOT NULL,
  repository text NOT NULL,
  base_ref text NOT NULL,
  owner_id text NOT NULL,
  objective_hash char(64) NOT NULL,
  execution text NOT NULL CHECK (execution IN ('isolated-container','isolated-vm')),
  operational_state jsonb NOT NULL,
  policy_snapshot jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued','running','waiting-approval','interrupted','completed','failed','cancelled','tombstoned'
    )),
  worker_id text,
  lease_token uuid,
  lease_expires_at timestamptz,
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  deleted_at timestamptz,
  retain_until timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, worker_id) REFERENCES workers(tenant_id, id),
  CHECK (jsonb_typeof(operational_state) = 'object'),
  CHECK (jsonb_typeof(policy_snapshot) = 'object'),
  CHECK (
    (worker_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
    OR (worker_id IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS agent_runs_claimable
  ON agent_runs (tenant_id, created_at)
  WHERE deleted_at IS NULL AND status IN ('queued','interrupted');
CREATE INDEX IF NOT EXISTS agent_runs_expired_leases
  ON agent_runs (lease_expires_at)
  WHERE status = 'running' AND lease_expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS operational_events (
  cursor bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  aggregate_type text NOT NULL,
  aggregate_id text NOT NULL,
  aggregate_version bigint NOT NULL CHECK (aggregate_version > 0),
  idempotency_key text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id text,
  trace_id text,
  UNIQUE (tenant_id, aggregate_type, aggregate_id, idempotency_key),
  UNIQUE (tenant_id, aggregate_type, aggregate_id, aggregate_version),
  CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX IF NOT EXISTS operational_events_aggregate
  ON operational_events (tenant_id, aggregate_type, aggregate_id, cursor);
CREATE INDEX IF NOT EXISTS operational_events_tenant_cursor
  ON operational_events (tenant_id, cursor);

CREATE TABLE IF NOT EXISTS automation_schedule_state (
  tenant_id text NOT NULL,
  resource_kind text NOT NULL DEFAULT 'automation' CHECK (resource_kind = 'automation'),
  automation_id text NOT NULL,
  next_run_at timestamptz,
  last_run_at timestamptz,
  lease_owner text,
  lease_expires_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, automation_id),
  FOREIGN KEY (tenant_id, resource_kind, automation_id)
    REFERENCES control_plane_resources(tenant_id, kind, id)
    DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL REFERENCES tenants(id),
  event_cursor bigint REFERENCES operational_events(cursor),
  destination text NOT NULL CHECK (destination IN ('notification','otel','siem')),
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  idempotency_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','delivering','delivered','dead')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_by text,
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  UNIQUE (tenant_id, destination, idempotency_key),
  CHECK (jsonb_typeof(payload) = 'object')
);
CREATE INDEX IF NOT EXISTS outbox_ready
  ON outbox_events (available_at, created_at)
  WHERE status IN ('pending','delivering');

CREATE TABLE IF NOT EXISTS service_instances (
  id uuid PRIMARY KEY,
  instance_name text NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version > 0),
  started_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  stopped_at timestamptz
);

CREATE OR REPLACE FUNCTION hitchquill_notify_operational_event() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'hitchquill_operational_events',
    json_build_object('cursor', NEW.cursor, 'tenantId', NEW.tenant_id)::text
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS operational_events_notify ON operational_events;
CREATE TRIGGER operational_events_notify
AFTER INSERT ON operational_events
FOR EACH ROW EXECUTE FUNCTION hitchquill_notify_operational_event();

ALTER TABLE budget_reservations
  ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS released_at timestamptz;
ALTER TABLE budget_bump_requests
  ADD COLUMN IF NOT EXISTS policy_snapshot jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE budget_policies
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE audit_events
  ADD COLUMN IF NOT EXISTS event_cursor bigint REFERENCES operational_events(cursor),
  ADD COLUMN IF NOT EXISTS retain_until timestamptz;

COMMIT;
