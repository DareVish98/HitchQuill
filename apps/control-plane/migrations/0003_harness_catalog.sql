BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

ALTER TABLE control_plane_resources
  DROP CONSTRAINT IF EXISTS control_plane_resources_kind_check;
ALTER TABLE control_plane_resources
  ADD CONSTRAINT control_plane_resources_kind_check CHECK (kind IN (
    'policy','harness-catalog','harness-policy','mcp-server','automation',
    'memory','integration','scim-user','incident','evidence-reference',
    'session','update-metadata'
  ));

CREATE INDEX IF NOT EXISTS control_plane_harness_inventory
  ON control_plane_resources (
    tenant_id,
    kind,
    (document->>'harnessId'),
    (document->>'version')
  )
  WHERE deleted_at IS NULL
    AND kind IN ('harness-catalog','harness-policy');

COMMIT;
