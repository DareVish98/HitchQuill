BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A task keeps two logs: what the agent did and printed ("activity"), and what
-- the pod itself wrote to its standard output and error ("pod", what
-- `kubectl logs` shows). Each has its own chunk numbers (n), which is what the
-- app pages by, and its own size limit, so a noisy pod cannot push the
-- agent's activity out. Chunks written before this are all activity.
ALTER TABLE run_logs
  ADD COLUMN IF NOT EXISTS stream text NOT NULL DEFAULT 'activity'
    CHECK (stream IN ('activity','pod'));
ALTER TABLE run_logs ADD COLUMN IF NOT EXISTS n bigint;
UPDATE run_logs SET n = seq WHERE n IS NULL;
ALTER TABLE run_logs ALTER COLUMN n SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS run_logs_stream_n
  ON run_logs (tenant_id, run_id, stream, n);

COMMIT;
