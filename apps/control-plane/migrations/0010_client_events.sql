-- Daemon crashes and failed starts reported by the app: codes and counts only,
-- never log text or chat content.
CREATE TABLE IF NOT EXISTS client_events (
  tenant_id text NOT NULL REFERENCES tenants(id),
  id uuid NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  user_id text NOT NULL,
  type text NOT NULL CHECK (type IN ('daemon-crash','daemon-restart-failed','startup-failed')),
  edition text CHECK (edition IN ('business','developer')),
  app_version text NOT NULL,
  os text NOT NULL,
  exit_code integer,
  signal text,
  phase text,
  error_code text,
  attempt integer,
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS client_events_time ON client_events (tenant_id, occurred_at);
