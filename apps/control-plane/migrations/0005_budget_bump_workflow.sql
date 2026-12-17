BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

ALTER TABLE budget_bump_actions
  ADD COLUMN IF NOT EXISTS actor_role text NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}';

ALTER TABLE budget_bump_actions
  ADD CONSTRAINT budget_bump_actions_metadata_object
  CHECK (jsonb_typeof(metadata) = 'object') NOT VALID;

ALTER TABLE budget_bump_actions
  VALIDATE CONSTRAINT budget_bump_actions_metadata_object;

CREATE INDEX IF NOT EXISTS budget_bump_requests_requester_history
  ON budget_bump_requests (tenant_id, requester_id, created_at DESC);

CREATE INDEX IF NOT EXISTS budget_bump_requests_approval_queue
  ON budget_bump_requests (tenant_id, status, created_at);

COMMIT;
