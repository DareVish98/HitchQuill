BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

ALTER TABLE control_plane_resources
  DROP CONSTRAINT IF EXISTS control_plane_resources_kind_check;
ALTER TABLE control_plane_resources
  ADD CONSTRAINT control_plane_resources_kind_check CHECK (kind IN (
    'policy','harness-catalog','harness-policy','mcp-server','automation',
    'memory','integration','scim-user','scim-group','incident',
    'evidence-reference','session','update-metadata','routing-table'
  ));

-- Business edition, auto routing and feature attribution for admin usage views.
-- Counters and identifiers only: no prompt, title or message content.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS edition text
  CHECK (edition IN ('business','developer'));
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS task_category text;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS auto_routed boolean NOT NULL DEFAULT false;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS escalated boolean NOT NULL DEFAULT false;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS failed boolean NOT NULL DEFAULT false;
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS feature_kind text
  CHECK (feature_kind IN ('tool','mcp','skill'));
CREATE INDEX IF NOT EXISTS usage_events_edition_time
  ON usage_events (tenant_id, occurred_at, edition);

COMMIT;
