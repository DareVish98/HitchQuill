BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- HitchQuill Artifacts: user-published static HTML pages served from /artifact/:id.
-- Unlike every earlier table this stores user-authored content (HTML, CSS, JS,
-- images). Bodies live only in artifact_files and are hard-deleted when the
-- owner deletes the artifact; the metadata rows remain as a tombstone.
CREATE TABLE IF NOT EXISTS artifacts (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{6,64}$'),
  tenant_id text NOT NULL REFERENCES tenants(id),
  owner_id text NOT NULL,
  owner_name text,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  description text CHECK (description IS NULL OR char_length(description) <= 1000),
  visibility text NOT NULL CHECK (visibility IN ('private','org')),
  current_version integer NOT NULL CHECK (current_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS artifacts_owner_active
  ON artifacts (tenant_id, owner_id, updated_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS artifact_versions (
  artifact_id text NOT NULL REFERENCES artifacts(id),
  version integer NOT NULL CHECK (version > 0),
  entry_path text NOT NULL,
  sha256 char(64) NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes >= 0 AND size_bytes <= 16777216),
  file_count integer NOT NULL CHECK (file_count BETWEEN 1 AND 255),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (artifact_id, version)
);

CREATE TABLE IF NOT EXISTS artifact_files (
  artifact_id text NOT NULL,
  version integer NOT NULL,
  path text NOT NULL CHECK (char_length(path) BETWEEN 1 AND 512),
  content_type text NOT NULL,
  sha256 char(64) NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes >= 0),
  content bytea NOT NULL,
  PRIMARY KEY (artifact_id, version, path),
  FOREIGN KEY (artifact_id, version) REFERENCES artifact_versions(artifact_id, version)
);

COMMIT;
