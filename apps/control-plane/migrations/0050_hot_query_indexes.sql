BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Three reads that grew with the whole tenant (or the whole table) instead of
-- with what they return. Each CREATE INDEX runs in this transaction, so it
-- cannot be CONCURRENTLY: it takes a SHARE lock on its table until COMMIT.
-- Reads go on; writes to that table wait for all the builds here to finish.

-- "My cloud runs" and the limit on how many one person has going: a person's
-- runs, oldest first. Blocks writes to agent_runs.
CREATE INDEX IF NOT EXISTS agent_runs_created_by
  ON agent_runs (tenant_id, (operational_state->>'createdBy'), created_at)
  WHERE deleted_at IS NULL;

-- The share of a person's (or everyone's) calls that were refused, on the
-- dashboard. Blocks writes to audit_events.
CREATE INDEX IF NOT EXISTS audit_events_denied
  ON audit_events (tenant_id, actor_id, occurred_at)
  WHERE outcome = 'denied';

COMMIT;
