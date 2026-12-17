BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- A request key used to be unique for the whole tenant, so one person who knew
-- another's key (for example `call:<runId>:...`) could overwrite that person's
-- usage row, or claim the key first and have the other person's real usage
-- merged into theirs. A key is now unique per person.

-- Drop whichever unique constraint covers exactly (tenant_id, idempotency_key).
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT c.conrelid::regclass AS table_name, c.conname
      FROM pg_constraint c
     WHERE c.contype = 'u'
       AND c.conrelid::regclass::text IN
           ('usage_events', 'budget_reservations', 'harness_usage_reconciliations')
       AND (
         SELECT array_agg(a.attname::text ORDER BY a.attname::text)
           FROM unnest(c.conkey) AS k(attnum)
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
       ) = ARRAY['idempotency_key', 'tenant_id']
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', target.table_name, target.conname);
  END LOOP;
END $$;

ALTER TABLE usage_events
  ADD CONSTRAINT usage_events_tenant_user_idempotency_key
  UNIQUE (tenant_id, user_id, idempotency_key);

ALTER TABLE budget_reservations
  ADD CONSTRAINT budget_reservations_tenant_user_idempotency_key
  UNIQUE (tenant_id, user_id, idempotency_key);

-- Harness reconciliations had no owner of their own; it is the owner of the
-- reservation they settle.
ALTER TABLE harness_usage_reconciliations ADD COLUMN IF NOT EXISTS user_id text;
UPDATE harness_usage_reconciliations h
   SET user_id = r.user_id
  FROM budget_reservations r
 WHERE r.tenant_id = h.tenant_id AND r.id = h.reservation_id AND h.user_id IS NULL;
ALTER TABLE harness_usage_reconciliations ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE harness_usage_reconciliations
  ADD CONSTRAINT harness_usage_reconciliations_tenant_user_idempotency_key
  UNIQUE (tenant_id, user_id, idempotency_key);

COMMIT;
