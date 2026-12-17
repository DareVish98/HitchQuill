BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Rates depend on more than the model. A prompt over 272,000 tokens is billed
-- at the long-context rates, and a priority or flex request at its own tier's
-- rates, so a rate row now says which calls it covers. Every row that exists
-- today covers ordinary calls: short prompts at the standard tier.
ALTER TABLE price_snapshots
  ADD COLUMN IF NOT EXISTS context_length text NOT NULL DEFAULT 'short'
    CHECK (context_length IN ('short', 'long')),
  ADD COLUMN IF NOT EXISTS service_tier text NOT NULL DEFAULT 'standard';

-- One rate per model, context size and tier at a time. The old rule allowed
-- one rate per model, so a long-context row could not sit beside the ordinary
-- one.
DO $$
DECLARE
  existing text;
BEGIN
  FOR existing IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'price_snapshots'::regclass AND contype = 'x'
  LOOP
    EXECUTE format('ALTER TABLE price_snapshots DROP CONSTRAINT %I', existing);
  END LOOP;
END $$;

ALTER TABLE price_snapshots
  ADD CONSTRAINT price_snapshots_no_overlap EXCLUDE USING gist (
    tenant_id WITH =,
    provider_id WITH =,
    model_id WITH =,
    context_length WITH =,
    service_tier WITH =,
    tstzrange(effective_at, expires_at, '[)') WITH &&
  );

-- What a call was billed at, for the usage it belongs to: the tier it ran at
-- and what the app itself priced it at (millionths of a dollar), kept next to
-- the server's figure so a difference between the two is visible, not silent.
ALTER TABLE usage_events
  ADD COLUMN IF NOT EXISTS service_tier text,
  ADD COLUMN IF NOT EXISTS reported_cost_micros bigint
    CHECK (reported_cost_micros IS NULL OR reported_cost_micros >= 0);

COMMIT;
