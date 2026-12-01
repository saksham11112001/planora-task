-- ============================================================================
-- Indexes for the weekly retention sweep
-- ============================================================================
--
-- The sweep in lib/inngest/functions/dataRetention.ts runs two queries, both
-- platform-wide — it trims every organisation at once, so neither filters by
-- org_id:
--
--   activity_log        ... where created_at < cutoff
--                           order by created_at limit n
--
--   notification_queue  ... where sent_at is not null and sent_at < cutoff
--                           order by sent_at limit n
--
-- Neither existing index can serve those. activity_log is indexed on (org_id)
-- and (org_id, created_at desc), both leading with a column the sweep does not
-- mention. notification_queue's indexes are all partial on `sent_at is null`,
-- which is the exact opposite of the rows being trimmed.
--
-- Without these, each weekly run reads and sorts the whole table — which is
-- precisely the shape of the query that saturated the database and returned
-- 504 across the site when the evening digest ran unindexed.
--
-- The notification_queue index is partial on `sent_at is not null`, so it
-- covers only rows that have actually been sent. Those are the only ones the
-- sweep looks at, and it keeps the index from growing with the pending queue.
--
-- Safe to re-run. CONCURRENTLY so neither table is locked while the index
-- builds — note that this means it cannot run inside a transaction block, so
-- paste these on their own rather than wrapping them in anything.

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_activity_log_created_at
  ON activity_log(created_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notif_queue_sent_at
  ON notification_queue(sent_at)
  WHERE sent_at IS NOT NULL;
