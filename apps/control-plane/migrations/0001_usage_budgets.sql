BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS tenants (
  id text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_events (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  idempotency_key text NOT NULL,
  occurred_at timestamptz NOT NULL,
  user_id text NOT NULL,
  team_id text,
  project_id text,
  chat_id text,
  session_id text,
  run_id text NOT NULL,
  subagent_id text,
  tool_id text,
  model_id text NOT NULL,
  provider_id text NOT NULL,
  provider_request_id text,
  trace_id text,
  databricks_trace_id text,
  source text NOT NULL CHECK (source IN ('agent','provider','databricks','reconciliation')),
  local_model boolean NOT NULL DEFAULT false,
  estimated_input_tokens bigint NOT NULL DEFAULT 0 CHECK (estimated_input_tokens >= 0),
  estimated_output_tokens bigint NOT NULL DEFAULT 0 CHECK (estimated_output_tokens >= 0),
  actual_input_tokens bigint CHECK (actual_input_tokens >= 0),
  actual_output_tokens bigint CHECK (actual_output_tokens >= 0),
  cache_read_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens bigint NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  latency_ms integer CHECK (latency_ms >= 0),
  price_snapshot_id uuid,
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  currency char(3) NOT NULL DEFAULT 'USD',
  reconciliation_state text NOT NULL DEFAULT 'estimated'
    CHECK (reconciliation_state IN ('estimated','actual','reconciled','disputed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS usage_events_scope_time
  ON usage_events (tenant_id, occurred_at, user_id, team_id, project_id);
CREATE INDEX IF NOT EXISTS usage_events_trace
  ON usage_events (tenant_id, trace_id) WHERE trace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS price_snapshots (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  provider_id text NOT NULL,
  model_id text NOT NULL,
  currency char(3) NOT NULL DEFAULT 'USD',
  input_micros_per_million bigint NOT NULL CHECK (input_micros_per_million >= 0),
  output_micros_per_million bigint NOT NULL CHECK (output_micros_per_million >= 0),
  cache_read_micros_per_million bigint NOT NULL DEFAULT 0 CHECK (cache_read_micros_per_million >= 0),
  cache_write_micros_per_million bigint NOT NULL DEFAULT 0 CHECK (cache_write_micros_per_million >= 0),
  effective_at timestamptz NOT NULL,
  expires_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  EXCLUDE USING gist (
    tenant_id WITH =,
    provider_id WITH =,
    model_id WITH =,
    tstzrange(effective_at, expires_at, '[)') WITH &&
  )
);

CREATE TABLE IF NOT EXISTS budget_policies (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  scope_type text NOT NULL CHECK (scope_type IN ('organization','user','team','project','provider','model')),
  scope_id text NOT NULL,
  period_type text NOT NULL CHECK (period_type IN ('daily','monthly','custom')),
  timezone text NOT NULL DEFAULT 'UTC',
  period_start timestamptz,
  period_end timestamptz,
  soft_limit_micros bigint CHECK (soft_limit_micros >= 0),
  hard_limit_micros bigint CHECK (hard_limit_micros >= 0),
  per_run_limit_micros bigint CHECK (per_run_limit_micros >= 0),
  requests_per_minute integer CHECK (requests_per_minute > 0),
  max_concurrency integer CHECK (max_concurrency > 0),
  approved_models text[] NOT NULL DEFAULT '{}',
  block_local_models boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, scope_type, scope_id, period_type)
);

CREATE TABLE IF NOT EXISTS budget_reservations (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  idempotency_key text NOT NULL,
  run_id text NOT NULL,
  user_id text NOT NULL,
  team_id text,
  project_id text,
  provider_id text NOT NULL,
  model_id text NOT NULL,
  reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','consumed','released','expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS budget_reservations_active
  ON budget_reservations (tenant_id, user_id, team_id, project_id, provider_id, model_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS budget_bump_requests (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  idempotency_key text NOT NULL,
  requester_id text NOT NULL,
  scope_type text NOT NULL,
  scope_id text NOT NULL,
  amount_micros bigint NOT NULL CHECK (amount_micros > 0),
  currency char(3) NOT NULL DEFAULT 'USD',
  period_type text NOT NULL,
  reason text NOT NULL,
  permanent boolean NOT NULL DEFAULT false,
  effective_at timestamptz,
  expires_at timestamptz,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','denied','cancelled','expired')),
  required_stages integer NOT NULL DEFAULT 1 CHECK (required_stages > 0),
  current_stage integer NOT NULL DEFAULT 1 CHECK (current_stage > 0),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS budget_bump_actions (
  tenant_id text NOT NULL,
  id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('request','approve','deny','comment','cancel','expire')),
  stage integer NOT NULL DEFAULT 1,
  comment text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, request_id)
    REFERENCES budget_bump_requests(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS audit_events (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  actor_id text NOT NULL,
  actor_role text NOT NULL,
  action text NOT NULL,
  resource_type text NOT NULL,
  resource_id text NOT NULL,
  outcome text NOT NULL,
  correlation_id text,
  metadata jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS audit_events_time
  ON audit_events (tenant_id, occurred_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'usage_price_snapshot_fk'
       AND conrelid = 'usage_events'::regclass
  ) THEN
    ALTER TABLE usage_events
      ADD CONSTRAINT usage_price_snapshot_fk
      FOREIGN KEY (tenant_id, price_snapshot_id)
      REFERENCES price_snapshots(tenant_id, id);
  END IF;
END
$$;

COMMIT;
