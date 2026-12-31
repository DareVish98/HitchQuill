BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Sign-ins a person defines for any service (custom-signins.ts): how it
-- signs in and the variable its token is set as. An OAuth client's secret
-- is in it sealed, never in the clear.
ALTER TABLE cloud_connections ADD COLUMN IF NOT EXISTS config jsonb;
ALTER TABLE cloud_connections DROP CONSTRAINT IF EXISTS cloud_connections_kind_check;
ALTER TABLE cloud_connections
  ADD CONSTRAINT cloud_connections_kind_check
  CHECK (kind IN ('databricks','slack','gitlab','custom'));

COMMIT;
