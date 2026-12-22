BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A database that ran 0041 before it had this column (a preview deploy):
-- the hash of the secret only the computer holds (docs/web-app.md).
ALTER TABLE relay_computers ADD COLUMN IF NOT EXISTS secret_hash text;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'relay_computers_secret_hash_shape'
  ) THEN
    ALTER TABLE relay_computers ADD CONSTRAINT relay_computers_secret_hash_shape
      CHECK (secret_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

COMMIT;
