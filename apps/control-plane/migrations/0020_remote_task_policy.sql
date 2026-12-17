BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- The admin's decision about commands in cloud-task pods (one document per tenant).
ALTER TABLE control_plane_resources
  DROP CONSTRAINT IF EXISTS control_plane_resources_kind_check;
ALTER TABLE control_plane_resources
  ADD CONSTRAINT control_plane_resources_kind_check CHECK (kind IN (
    'policy','harness-catalog','harness-policy','mcp-server','automation',
    'memory','integration','scim-user','scim-group','incident',
    'evidence-reference','session','update-metadata','routing-table',
    'user-directory','feedback','feedback-attachment','remote-task-policy'
  ));

COMMIT;
