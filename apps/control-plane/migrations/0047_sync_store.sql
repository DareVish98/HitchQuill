BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- One store per person (docs/design/one-store.md): every chat, sidebar
-- folder, task, run and setting HitchQuill keeps for them, so the app and the
-- browser work from the same things. Bodies are sealed with
-- HITCHQUILL_SECRET_KEYS and bound to the person and the record; in the
-- clear are kinds, ids, sizes, places and times. `seq` grows with every
-- write: a place asks for what changed after the last one it saw.
CREATE SEQUENCE IF NOT EXISTS sync_records_seq;

CREATE TABLE IF NOT EXISTS sync_records (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('project','chat','folder','task','task-run','setting')),
  record_id text NOT NULL CHECK (char_length(record_id) BETWEEN 1 AND 512),
  body_sealed text,
  deleted boolean NOT NULL DEFAULT false,
  seq bigint NOT NULL,
  updated_by text NOT NULL CHECK (char_length(updated_by) BETWEEN 1 AND 128),
  updated_at timestamptz NOT NULL,
  bytes integer NOT NULL CHECK (bytes >= 0),
  PRIMARY KEY (tenant_id, user_id, kind, record_id)
);
CREATE INDEX IF NOT EXISTS sync_records_changes
  ON sync_records (tenant_id, user_id, seq);

-- What is too big for a record (a chat's whole history, a big tool result's
-- file), kept by name and replaced in place.
CREATE TABLE IF NOT EXISTS sync_blobs (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 600),
  body_sealed text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0),
  updated_by text NOT NULL CHECK (char_length(updated_by) BETWEEN 1 AND 128),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, name)
);

COMMIT;
