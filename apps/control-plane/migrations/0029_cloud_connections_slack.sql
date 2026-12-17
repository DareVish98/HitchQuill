BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Slack as a second kind of cloud sign-in, next to Databricks. The person signs
-- in to Slack once; the server keeps the refresh token sealed and renews the
-- access token, exactly as for Databricks. A task that uses it may also be
-- approved to post messages as the person (`may_post`): without that the pod
-- may read Slack but never send.
ALTER TABLE cloud_connections DROP CONSTRAINT IF EXISTS cloud_connections_kind_check;
ALTER TABLE cloud_connections
  ADD CONSTRAINT cloud_connections_kind_check CHECK (kind IN ('databricks','slack'));

ALTER TABLE task_connections
  ADD COLUMN IF NOT EXISTS may_post boolean NOT NULL DEFAULT false;

COMMIT;
