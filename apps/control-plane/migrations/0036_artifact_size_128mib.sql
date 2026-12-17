BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A published version may now be up to 128 MiB (it was 64 MiB). The table's
-- own check must move with the application limit or a big publish fails with
-- an internal error.
ALTER TABLE artifact_versions
  DROP CONSTRAINT IF EXISTS artifact_versions_size_bytes_check;
ALTER TABLE artifact_versions
  ADD CONSTRAINT artifact_versions_size_bytes_check
  CHECK (size_bytes >= 0 AND size_bytes <= 134217728);

COMMIT;
