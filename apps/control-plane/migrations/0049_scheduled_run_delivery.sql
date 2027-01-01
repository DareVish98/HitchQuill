BEGIN;
SELECT pg_advisory_xact_lock(hashtext('hitchquill-control-plane-schema'));

-- Which chat a cloud run's result was brought into, and by which place (the
-- app on a computer, or the cloud workspace), so it is brought in once across
-- every place the person is signed in to, and each place can open that chat.
--   delivered_by: the place that claimed the delivery.
--   delivered_at: when it claimed it (a claim with no chat that is old enough
--     may be taken over, so a place that stopped does not lose the result).
--   delivered_session_id: the chat, once it exists.
ALTER TABLE scheduled_task_runs
  ADD COLUMN IF NOT EXISTS delivered_by text
    CHECK (delivered_by IS NULL OR char_length(delivered_by) <= 200),
  ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS delivered_session_id text
    CHECK (delivered_session_id IS NULL OR char_length(delivered_session_id) <= 200);

COMMIT;
