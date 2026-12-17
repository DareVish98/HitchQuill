BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Personal folders for organizing your own artifacts. A folder is a path such
-- as "Campaigns/Q4"; only its owner sees it, and it is just a label on the
-- artifact (nothing about who can open the artifact changes).
CREATE TABLE IF NOT EXISTS artifact_folders (
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 260),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, owner_id, path)
);
ALTER TABLE artifacts ADD COLUMN IF NOT EXISTS folder text
  CHECK (folder IS NULL OR char_length(folder) BETWEEN 1 AND 260);

COMMIT;
