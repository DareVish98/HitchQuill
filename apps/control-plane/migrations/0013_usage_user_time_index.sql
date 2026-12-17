BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Reconciliation asks "what do you have for this person, by day?" for every app
-- once a day; this index keeps that a short range scan at any number of users.
CREATE INDEX IF NOT EXISTS usage_events_user_time
  ON usage_events (tenant_id, user_id, occurred_at);

COMMIT;
