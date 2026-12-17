BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Part of cache_write_tokens written with the 1-hour cache TTL. Anthropic bills
-- those at 2x input against 1.25x for 5-minute writes, and the app prices them
-- that way, but the server did not know the split and billed every write at
-- the 5-minute rate, so a chat that cached with the 1-hour TTL showed less
-- spend here than in the app. Events recorded before this have no split (the
-- app did not send it), so they stay at 0 and keep their stored cost.
ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS cache_write_1h_tokens bigint NOT NULL DEFAULT 0
    CHECK (cache_write_1h_tokens >= 0 AND cache_write_1h_tokens <= cache_write_tokens);

COMMIT;
