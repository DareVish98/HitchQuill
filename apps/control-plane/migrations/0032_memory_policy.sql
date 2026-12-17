BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Whether HitchQuill may suggest memory from people's usage, per edition (one
-- document per tenant).
ALTER TABLE control_plane_resources
  DROP CONSTRAINT IF EXISTS control_plane_resources_kind_check;
ALTER TABLE control_plane_resources
  ADD CONSTRAINT control_plane_resources_kind_check CHECK (kind IN (
    'policy','harness-catalog','harness-policy','mcp-server','automation',
    'memory','integration','scim-user','scim-group','incident',
    'evidence-reference','session','update-metadata','routing-table',
    'user-directory','feedback','feedback-attachment','remote-task-policy',
    'memory-policy'
  ));

COMMIT;
