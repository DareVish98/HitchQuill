BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

ALTER TABLE control_plane_resources
  DROP CONSTRAINT IF EXISTS control_plane_resources_kind_check;
ALTER TABLE control_plane_resources
  ADD CONSTRAINT control_plane_resources_kind_check CHECK (kind IN (
    'policy','harness-catalog','harness-policy','mcp-server','automation',
    'memory','integration','scim-user','scim-group','incident',
    'evidence-reference','session','update-metadata'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS control_plane_scim_user_name
  ON control_plane_resources (tenant_id, lower(document->>'userName'))
  WHERE deleted_at IS NULL AND kind = 'scim-user';
CREATE UNIQUE INDEX IF NOT EXISTS control_plane_scim_group_name
  ON control_plane_resources (tenant_id, lower(document->>'displayName'))
  WHERE deleted_at IS NULL AND kind = 'scim-group';
CREATE UNIQUE INDEX IF NOT EXISTS control_plane_scim_external_id
  ON control_plane_resources (tenant_id, kind, (document->>'externalId'))
  WHERE deleted_at IS NULL AND kind IN ('scim-user','scim-group')
    AND document ? 'externalId';

COMMIT;
