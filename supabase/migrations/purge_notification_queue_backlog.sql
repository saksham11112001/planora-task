-- ============================================================================
-- One-time: clear the notification_queue backlog
-- ============================================================================
--
-- WHY THIS IS A ONE-OFF AND NOT LEFT TO THE WEEKLY SWEEP
--   Measured on the live database, notification_queue held 46,850 rows — 12 MB
--   of a 52 MB database, the single largest table in the product — and 38,882
--   of them were delivery receipts older than thirty days.
--
--   The weekly retention sweep is deliberately capped so a cleanup can never
--   become the long-running job that saturates the database. At that cap the
--   backlog would take about two months to clear while new rows kept arriving.
--   Clearing it once, here, lets the sweep do what it is actually for: hold a
--   table that is already the right size at the right size.
--
-- WHAT IT DELETES
--   Only rows that were SENT, and only those sent more than thirty days ago.
--   A sent row is a receipt for mail that has already gone out; nothing in the
--   product reads one back.
--
--   Unsent rows are left completely alone. Those belong to the digest, which
--   has its own staleness rule, and deleting one would silently destroy a
--   notification that was still waiting to go out.
--
-- RUN SECTION 1 FIRST and read it. If `reclaimable` is zero there is nothing
-- to do here.
-- ============================================================================


-- ── 1. Look before deleting ─────────────────────────────────────────────────
select
  count(*)                                                        as rows_total,
  count(*) filter (where sent_at is null)                         as unsent_untouched,
  count(*) filter (where sent_at is not null
                     and sent_at >= now() - interval '30 days')   as recent_kept,
  count(*) filter (where sent_at is not null
                     and sent_at <  now() - interval '30 days')   as reclaimable,
  pg_size_pretty(pg_total_relation_size('notification_queue'))    as total_size
from notification_queue;


-- ── 2. Delete, in bounded batches ───────────────────────────────────────────
-- Run this repeatedly until it reports 0 rows. Batched rather than one open
-- DELETE so the statement stays short and holds its locks briefly; at this row
-- count it should take two or three runs.
delete from notification_queue
where id in (
  select id from notification_queue
  where sent_at is not null
    and sent_at < now() - interval '30 days'
  limit 20000
);


-- ── 3. Reclaim the disk ─────────────────────────────────────────────────────
-- Deleted rows keep occupying space until vacuumed, so the reported size will
-- not drop until this runs. VACUUM FULL rewrites the table and takes an
-- EXCLUSIVE lock for the duration — on a table this size that is seconds, but
-- run it outside 08:15 and 18:00 IST, when the digest reads this table.
--
-- Must run on its own: VACUUM cannot run inside a transaction block.
vacuum (full, analyze) notification_queue;


-- ── 4. Confirm ──────────────────────────────────────────────────────────────
select
  count(*)                                                     as rows_now,
  pg_size_pretty(pg_total_relation_size('notification_queue')) as size_now
from notification_queue;
