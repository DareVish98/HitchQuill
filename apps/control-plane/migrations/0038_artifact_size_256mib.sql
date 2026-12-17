BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A published version may now be up to 256 MiB (it was 128 MiB). The table's
-- own check moves with the application limit, as in 0034 and 0036.
ALTER TABLE artifact_versions
  DROP CONSTRAINT IF EXISTS artifact_versions_size_bytes_check;
ALTER TABLE artifact_versions
  ADD CONSTRAINT artifact_versions_size_bytes_check
  CHECK (size_bytes >= 0 AND size_bytes <= 268435456);

COMMIT;
