BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Which cloud run a usage event came from. A cloud run reports through its
-- worker, so the server knows it; a person's own computer reports as the
-- person, and has no cloud run.
ALTER TABLE usage_events ADD COLUMN IF NOT EXISTS cloud_run_id text;

CREATE INDEX IF NOT EXISTS usage_events_cloud_user_time
  ON usage_events (tenant_id, user_id, occurred_at)
  WHERE cloud_run_id IS NOT NULL;

-- Events from before this column: a chat that starts within three minutes of
-- one of its owner's cloud runs being created, and ends before that run does,
-- was that run's chat. Checked against production, this tags no chat that is
-- on a person's own computer; a doubtful chat is left untagged, not guessed.
UPDATE usage_events e
   SET cloud_run_id = m.run_id
  FROM (
    SELECT DISTINCT ON (c.tenant_id, c.chat_id)
           c.tenant_id, c.chat_id, r.id::text AS run_id
      FROM (
        SELECT tenant_id, chat_id, user_id::text AS user_id,
               min(occurred_at) AS first_at, max(occurred_at) AS last_at
          FROM usage_events
         WHERE chat_id IS NOT NULL AND cloud_run_id IS NULL
         GROUP BY tenant_id, chat_id, user_id
      ) c
      JOIN agent_runs r
        ON r.tenant_id = c.tenant_id
       AND r.owner_id::text = c.user_id
       AND c.first_at BETWEEN r.created_at - interval '1 minute'
                          AND r.created_at + interval '3 minutes'
       AND c.last_at <= COALESCE(r.completed_at, r.created_at + interval '2 hours')
                        + interval '1 minute'
     ORDER BY c.tenant_id, c.chat_id, r.created_at
  ) m
 WHERE e.tenant_id = m.tenant_id
   AND e.chat_id = m.chat_id
   AND e.cloud_run_id IS NULL;

COMMIT;
