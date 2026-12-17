BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A file body may live in object storage instead of the row. blob_key names
-- it; content is NULL exactly when blob_key is set.
ALTER TABLE artifact_files ADD COLUMN IF NOT EXISTS blob_key text;
ALTER TABLE artifact_files ALTER COLUMN content DROP NOT NULL;
ALTER TABLE artifact_files DROP CONSTRAINT IF EXISTS artifact_files_body_check;
ALTER TABLE artifact_files
  ADD CONSTRAINT artifact_files_body_check
  CHECK ((content IS NULL) <> (blob_key IS NULL));

COMMIT;
