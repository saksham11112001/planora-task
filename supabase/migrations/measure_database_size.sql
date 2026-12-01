-- ============================================================================
-- What is actually using the database? Read-only. Changes nothing.
-- ============================================================================
--
-- Run this BEFORE deciding whether to leave Supabase Pro. The Free tier caps
-- the database at 500 MB, and the only question that matters is whether this
-- database fits under that cap once the dead weight is removed.
--
-- Run each section on its own and read the result.
-- ============================================================================


-- ── 1. Total size, and the Free-tier verdict ────────────────────────────────
select
  pg_size_pretty(pg_database_size(current_database()))           as total_size,
  round(pg_database_size(current_database()) / 1048576.0, 1)     as total_mb,
  case
    when pg_database_size(current_database()) < 350 * 1048576
      then 'Fits Free comfortably'
    when pg_database_size(current_database()) < 500 * 1048576
      then 'Fits Free, but with little headroom — trim first'
    else 'Over the 500 MB Free cap — must shrink before downgrading'
  end                                                            as free_tier_verdict;


-- ── 2. The twenty biggest tables ────────────────────────────────────────────
-- total_size includes indexes and TOAST. If index size dwarfs table size, the
-- fix is usually a redundant index rather than the rows themselves.
select
  relname                                              as table_name,
  pg_size_pretty(pg_total_relation_size(c.oid))        as total_size,
  pg_size_pretty(pg_relation_size(c.oid))              as table_only,
  pg_size_pretty(pg_indexes_size(c.oid))               as indexes,
  to_char(c.reltuples::bigint, 'FM999,999,999')        as approx_rows
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relkind = 'r'
order by pg_total_relation_size(c.oid) desc
limit 20;


-- ── 3. How much of it is rows nobody reads ──────────────────────────────────
-- These are the two append-only tables the weekly retention sweep trims.
-- `reclaimable` is what the sweep will eventually remove at current settings.
select 'activity_log' as table_name,
       count(*)                                                      as rows_total,
       count(*) filter (where created_at < now() - interval '365 days') as reclaimable,
       pg_size_pretty(pg_total_relation_size('activity_log'))        as total_size
from activity_log
union all
select 'notification_queue',
       count(*),
       count(*) filter (where sent_at is not null
                          and sent_at < now() - interval '30 days'),
       pg_size_pretty(pg_total_relation_size('notification_queue'))
from notification_queue;


-- ── 4. Indexes that have never been used ────────────────────────────────────
-- An unused index costs storage and slows every write. Counters reset when the
-- instance restarts, so treat a very recent restart as "no data yet" rather
-- than proof an index is dead. Primary keys and unique constraints are
-- excluded — those are correctness, not performance.
select
  s.relname                                      as table_name,
  s.indexrelname                                 as index_name,
  pg_size_pretty(pg_relation_size(s.indexrelid)) as index_size,
  s.idx_scan                                     as times_used
from pg_stat_user_indexes s
join pg_index i on i.indexrelid = s.indexrelid
where s.idx_scan = 0
  and not i.indisunique
  and not i.indisprimary
order by pg_relation_size(s.indexrelid) desc
limit 20;


-- ── 5. Dead rows awaiting vacuum ────────────────────────────────────────────
-- Deleted rows keep occupying disk until vacuumed. After a large cleanup this
-- is why the reported size does not drop immediately. A table with a high dead
-- ratio may need an explicit `vacuum full <table>;` to actually return the
-- space — note that one takes an exclusive lock, so run it off-hours.
select
  relname                                     as table_name,
  n_live_tup                                  as live_rows,
  n_dead_tup                                  as dead_rows,
  case when n_live_tup > 0
       then round(100.0 * n_dead_tup / n_live_tup, 1)
       else null end                          as dead_pct,
  last_autovacuum
from pg_stat_user_tables
where n_dead_tup > 1000
order by n_dead_tup desc
limit 20;
