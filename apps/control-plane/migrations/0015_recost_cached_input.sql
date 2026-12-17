BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Cache reads and writes are part of the reported input tokens, and were also
-- charged at the full input rate, so stored costs were several times too high
-- for chats that cache most of their prompt. Recompute each priced model call
-- from the price it was matched to, charging only the uncached part as input.
UPDATE usage_events e
   SET cost_micros = ceil((
         GREATEST(COALESCE(e.actual_input_tokens, e.estimated_input_tokens, 0)
                  - e.cache_read_tokens - e.cache_write_tokens, 0)::numeric
           * p.input_micros_per_million
         + COALESCE(e.actual_output_tokens, e.estimated_output_tokens, 0)::numeric
           * p.output_micros_per_million
         + e.cache_read_tokens::numeric * p.cache_read_micros_per_million
         + e.cache_write_tokens::numeric * p.cache_write_micros_per_million
       ) / 1000000)::bigint,
       updated_at = now()
  FROM price_snapshots p
 WHERE e.tenant_id = p.tenant_id AND e.price_snapshot_id = p.id
   AND e.feature_kind IS NULL AND NOT e.local_model;

COMMIT;
