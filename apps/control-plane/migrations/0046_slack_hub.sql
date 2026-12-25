BEGIN;

SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- What an admin lets HitchQuill do in Slack (one document per tenant).
ALTER TABLE control_plane_resources
  DROP CONSTRAINT IF EXISTS control_plane_resources_kind_check;
ALTER TABLE control_plane_resources
  ADD CONSTRAINT control_plane_resources_kind_check CHECK (kind IN (
    'policy','harness-catalog','harness-policy','mcp-server','automation',
    'memory','integration','scim-user','scim-group','incident',
    'evidence-reference','session','update-metadata','routing-table',
    'user-directory','feedback','feedback-attachment','remote-task-policy',
    'memory-policy','slack-policy'
  ));

-- A person's Slack account, once they typed the code HitchQuill sent there,
-- and their Slack settings.
CREATE TABLE IF NOT EXISTS slack_links (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  slack_user_id text,
  slack_name text,
  linked_at timestamptz,
  pending_slack_user_id text,
  pending_name text,
  pending_code_hash text,
  pending_until timestamptz,
  pending_tries integer NOT NULL DEFAULT 0,
  prefs jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS slack_links_slack_user
  ON slack_links (slack_user_id) WHERE slack_user_id IS NOT NULL;

-- The DM thread each chat's messages go to, so a reply there reaches it.
CREATE TABLE IF NOT EXISTS slack_threads (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  session_id text NOT NULL,
  place_id text NOT NULL,
  folder text,
  title text,
  channel text NOT NULL,
  thread_ts text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id, session_id)
);
CREATE INDEX IF NOT EXISTS slack_threads_by_ts
  ON slack_threads (channel, thread_ts);

-- Where a person's HitchQuill runs (computers, cloud workspace), as last
-- heard asking for Slack's requests.
CREATE TABLE IF NOT EXISTS slack_places (
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  place_id text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('computer','cloud')),
  seen_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, user_id, place_id)
);

-- Requests from Slack waiting for one of the person's places to do them.
CREATE TABLE IF NOT EXISTS slack_commands (
  id uuid PRIMARY KEY,
  tenant_id text NOT NULL,
  user_id text NOT NULL,
  place_id text NOT NULL,
  kind text NOT NULL,
  input jsonb NOT NULL,
  reply jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('queued','taken','done','expired')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  taken_at timestamptz,
  done_at timestamptz
);
CREATE INDEX IF NOT EXISTS slack_commands_queue
  ON slack_commands (tenant_id, user_id, place_id, status, created_at);
CREATE INDEX IF NOT EXISTS slack_commands_expiry
  ON slack_commands (status, expires_at);

COMMIT;
