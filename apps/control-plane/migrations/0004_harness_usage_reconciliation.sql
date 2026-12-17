BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

CREATE TABLE IF NOT EXISTS harness_usage_reconciliations (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  idempotency_key text NOT NULL,
  reservation_id uuid NOT NULL,
  run_id text NOT NULL,
  session_id text,
  harness_id text NOT NULL,
  harness_version text NOT NULL,
  model_id text NOT NULL,
  trace_id text NOT NULL,
  evidence_digest text NOT NULL CHECK (evidence_digest ~ '^[a-f0-9]{64}$'),
  reported_input_tokens bigint NOT NULL CHECK (reported_input_tokens >= 0),
  reported_output_tokens bigint NOT NULL CHECK (reported_output_tokens >= 0),
  actual_input_tokens bigint NOT NULL CHECK (actual_input_tokens >= 0),
  actual_output_tokens bigint NOT NULL CHECK (actual_output_tokens >= 0),
  actual_cost_micros bigint NOT NULL CHECK (actual_cost_micros >= 0),
  reserved_micros bigint NOT NULL CHECK (reserved_micros >= 0),
  overage boolean NOT NULL,
  fraud_suspected boolean NOT NULL,
  provider_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, reservation_id)
    REFERENCES budget_reservations(tenant_id, id)
);

CREATE INDEX IF NOT EXISTS harness_usage_trace
  ON harness_usage_reconciliations (tenant_id, trace_id);
CREATE INDEX IF NOT EXISTS harness_usage_inventory
  ON harness_usage_reconciliations
  (tenant_id, harness_id, harness_version, created_at DESC);

COMMIT;
