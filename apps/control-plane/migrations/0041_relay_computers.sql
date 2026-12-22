BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- HitchQuill in the browser (docs/web-app.md): the computers a person has
-- turned on for use from the browser, and which control plane replica holds
-- each one's connection right now. Rows are the owner's alone.
CREATE TABLE IF NOT EXISTS relay_computers (
  tenant_id text NOT NULL REFERENCES tenants(id),
  user_id text NOT NULL,
  computer_id text NOT NULL CHECK (computer_id ~ '^[0-9a-f-]{36}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  replica_url text,
  online boolean NOT NULL DEFAULT false,
  connected_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz NOT NULL DEFAULT now(),
  -- The hash of a secret only that computer holds: another device with the
  -- same sign-in can't take over its line.
  secret_hash text CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (tenant_id, user_id, computer_id)
);

-- Relay tickets already used: each opens one socket, on whichever replica
-- it reaches first. Rows outlive their ticket by seconds and are pruned.
CREATE TABLE IF NOT EXISTS relay_tickets (
  jti text PRIMARY KEY CHECK (char_length(jti) BETWEEN 1 AND 64),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS relay_tickets_expires_at ON relay_tickets (expires_at);

COMMIT;
