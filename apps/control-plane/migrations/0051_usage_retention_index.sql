BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Retention asks every minute for the oldest usage of every tenant; the other
-- time indexes start with the tenant, so it read the whole table. On its own
-- because usage_events is the largest table: CREATE INDEX (not CONCURRENTLY,
-- as migrations run in a transaction) takes a SHARE lock until COMMIT, so
-- reads go on and usage writes wait for this one build.
CREATE INDEX IF NOT EXISTS usage_events_occurred_at
  ON usage_events (occurred_at);

COMMIT;
