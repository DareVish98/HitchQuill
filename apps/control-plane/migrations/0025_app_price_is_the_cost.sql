BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- The app prices every call from the Databricks rate card, the same table the
-- chat panel and the Library use. The server's own rate rows are a copy that
-- can lag behind it, so a call the app priced from that table is stored at the
-- app's figure (cost_micros), and the server's own figure is kept beside it
-- (server_cost_micros) to show where its rate rows have drifted.
--   reported_cost_basis: 'table' when the app's figure came from the rate card,
--   'list' when the card was not loaded and it fell back to public list rates
--   (a figure the server does not prefer over its own rows).
ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS reported_cost_basis text
    CHECK (reported_cost_basis IS NULL OR reported_cost_basis IN ('table', 'list')),
  ADD COLUMN IF NOT EXISTS server_cost_micros bigint
    CHECK (server_cost_micros IS NULL OR server_cost_micros >= 0);

-- Until now cost_micros was always the server's own figure.
UPDATE usage_events SET server_cost_micros = cost_micros
 WHERE server_cost_micros IS NULL;

COMMIT;
