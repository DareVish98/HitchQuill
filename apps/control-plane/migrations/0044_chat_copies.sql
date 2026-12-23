BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- The server copy of a person's computer chats (docs/design/cloud-workspace.md,
-- "When a computer is off"): the chat's export and summary, sealed with
-- HITCHQUILL_SECRET_KEYS and bound to the person and the row. Only the
-- person's own sign-in reads them; in the clear are ids, sizes and times.
CREATE TABLE IF NOT EXISTS chat_copies (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  computer_id text NOT NULL CHECK (computer_id ~ '^[A-Za-z0-9-]{1,64}$'),
  session_id text NOT NULL CHECK (session_id ~ '^[A-Za-z0-9-]{1,64}$'),
  summary_sealed text NOT NULL,
  bundle_sealed text NOT NULL,
  moved_sealed text,
  bytes integer NOT NULL CHECK (bytes >= 0),
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, computer_id, session_id)
);
CREATE INDEX IF NOT EXISTS chat_copies_recent
  ON chat_copies (tenant_id, user_id, updated_at DESC);

-- Memory, skills, agents and the connector list (never sign-ins), kept the
-- same in every place of a person: last change wins per item. `updated_at` is
-- when the place changed it; `synced_at` when the server took it, which is
-- what a place's next pull asks after.
CREATE TABLE IF NOT EXISTS library_items (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('memory','skill','agent','connector')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  content_sealed text,
  deleted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL,
  updated_by text NOT NULL CHECK (char_length(updated_by) <= 64),
  synced_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, kind, name)
);
CREATE INDEX IF NOT EXISTS library_items_synced
  ON library_items (tenant_id, user_id, synced_at);

COMMIT;
