BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- What a cloud-task pod printed while it ran (the agent's words, the commands it
-- ran and their output), kept so it can be read after the pod is gone. This is
-- the one place the control plane holds task content, so it is deliberately
-- small and short-lived: text has secrets masked in the pod before it is sent,
-- each task keeps only its newest few MB, rows expire (default 7 days) and are
-- deleted by the retention job, and only the task's owner can read them.
CREATE TABLE IF NOT EXISTS run_logs (
  tenant_id text NOT NULL REFERENCES tenants(id),
  run_id text NOT NULL,
  seq bigint NOT NULL,
  command_id text NOT NULL,
  owner text NOT NULL,
  chat_id text,
  body text NOT NULL,
  bytes integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, run_id, seq)
);
-- A retried upload of the same chunk is stored once.
CREATE UNIQUE INDEX IF NOT EXISTS run_logs_command
  ON run_logs (tenant_id, run_id, command_id);
CREATE INDEX IF NOT EXISTS run_logs_expiry ON run_logs (expires_at);

COMMIT;
