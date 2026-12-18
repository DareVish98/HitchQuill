BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- current_version is now the LIVE version (what people see), which the owner
-- can move back to an older one. latest_version is the highest number ever
-- issued, so the next publish never reuses a number after a rollback or after
-- old versions were pruned.
ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS latest_version integer;
UPDATE artifacts SET latest_version = current_version WHERE latest_version IS NULL;
ALTER TABLE artifacts ALTER COLUMN latest_version SET DEFAULT 1;
ALTER TABLE artifacts ALTER COLUMN latest_version SET NOT NULL;

COMMIT;
