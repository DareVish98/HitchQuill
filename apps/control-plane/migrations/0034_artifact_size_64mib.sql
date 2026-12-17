BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A published version may now be up to 64 MiB (it was 16 MiB). The application
-- limit moved first and the table's own check still refused the larger size,
-- so a big publish failed with an internal error.
ALTER TABLE artifact_versions
  DROP CONSTRAINT IF EXISTS artifact_versions_size_bytes_check;
ALTER TABLE artifact_versions
  ADD CONSTRAINT artifact_versions_size_bytes_check
  CHECK (size_bytes >= 0 AND size_bytes <= 67108864);

COMMIT;
