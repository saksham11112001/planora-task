-- ============================================================================
-- email_daily_log — make the schema match the gate that writes to it
-- Idempotent. Safe to run more than once, and safe on a fresh project.
-- ============================================================================
--
-- THE DRIFT
-- ---------
-- `create_email_log.sql` created this table with a column `email_type` and a
-- unique key of (user_id, sent_date). `lib/email/gate.ts` writes a column
-- called `event_type` and its own comment claims the key is
-- (user_id, event_type, sent_date). No migration ever reconciled the two.
--
-- Three states this database could be in, and all three end up correct here:
--
--   A. `event_type` was never added. Every insert fails with 42703, which is
--      not 23505, so the gate logs and FAILS OPEN — the daily cap does not
--      exist at all.
--   B. `event_type` was added by hand AND the key widened. Already correct;
--      this migration is a no-op.
--   C. `event_type` was added by hand but the key was NOT widened. Inserts
--      succeed, but the first email of the day consumes the only slot, so
--      every later notification that day is silently dropped — an approval
--      request lost because a due-soon reminder went out first.
--
-- WHY THE WIDER KEY IS THE RIGHT ONE
-- ----------------------------------
-- The callers settle it. `dailyReminders.ts` passes
-- `daily_reminder_${task.id}` and `escalation_${task.id}`, so the key is
-- deliberately per task: one reminder per task per person per day. A key of
-- (user_id, sent_date) cannot express that, and makes every reminder after the
-- first a silent no-send.
--
-- READ THIS BEFORE APPLYING
-- -------------------------
-- Widening the key REMOVES the accidental one-email-per-user-per-day ceiling
-- that state C was enforcing. Brevo's free plan allows 300 emails a day across
-- the whole product, and a 402 drops every further email that day including
-- transactional mail. `lib/email/gate.ts` therefore gains an explicit
-- per-user daily ceiling in the same change as this migration. Apply the two
-- together; this file alone lifts a limit without putting one back.
-- ============================================================================


-- ── 1. The column the code actually writes ──────────────────────────────────
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where  table_schema = 'public'
      and  table_name   = 'email_daily_log'
      and  column_name  = 'event_type'
  ) then
    alter table email_daily_log add column event_type text;
    raise notice 'added email_daily_log.event_type';
  end if;
end $$;


-- ── 2. Carry the old column across, so no history is thrown away ────────────
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where  table_schema = 'public'
      and  table_name   = 'email_daily_log'
      and  column_name  = 'email_type'
  ) then
    -- EXECUTE, not a plain statement: PL/pgSQL would otherwise have to resolve
    -- `email_type` to plan this, and the whole point of the branch is that the
    -- column may not exist.
    execute 'update email_daily_log '
         || '   set event_type = coalesce(event_type, email_type, ''any'') '
         || ' where event_type is null';
  else
    update email_daily_log
       set event_type = 'any'
     where event_type is null;
  end if;
end $$;

alter table email_daily_log alter column event_type set default 'any';
alter table email_daily_log alter column event_type set not null;


-- ── 3. Remove exact duplicates on the new key ───────────────────────────────
-- Defensive only. Under state B every row already differs by event_type, and
-- under state C the narrow key made duplicates impossible — so this should
-- delete nothing. It exists so that step 4 cannot fail on data this migration
-- could have fixed itself. Deletes ONLY rows that are duplicates of a row that
-- is kept, never a unique row.
-- row_number() rather than min(id): ORDER BY on a uuid is always available,
-- whereas the min(uuid) aggregate is not on every Postgres version.
delete from email_daily_log
 where id in (
   select id
     from (
       select id,
              row_number() over (
                partition by user_id, event_type, sent_date
                order by     id
              ) as rn
         from email_daily_log
     ) dupes
    where dupes.rn > 1
 );


-- ── 4. Swap the narrow key for the one the code means ───────────────────────
-- The wide key is added BEFORE the narrow one is dropped, so there is never a
-- moment when the table has no uniqueness protecting it.
do $$
declare
  c record;
begin
  -- Add (user_id, event_type, sent_date) if it is not already there.
  if not exists (
    select 1
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
     where rel.relname = 'email_daily_log'
       and con.contype = 'u'
       and (
         select array_agg(att.attname::text order by att.attname)
           from unnest(con.conkey) k
           join pg_attribute att
             on att.attrelid = con.conrelid and att.attnum = k
       ) = array['event_type','sent_date','user_id']
  ) then
    alter table email_daily_log
      add constraint email_daily_log_user_event_date_key
      unique (user_id, event_type, sent_date);
    raise notice 'added wide unique key (user_id, event_type, sent_date)';
  end if;

  -- Then drop any unique key that is exactly (user_id, sent_date), whatever
  -- it happens to be named — `create_email_log.sql` used an inline UNIQUE(),
  -- so the name was chosen by Postgres.
  for c in
    select con.conname
      from pg_constraint con
      join pg_class rel on rel.oid = con.conrelid
     where rel.relname = 'email_daily_log'
       and con.contype = 'u'
       and (
         select array_agg(att.attname::text order by att.attname)
           from unnest(con.conkey) k
           join pg_attribute att
             on att.attrelid = con.conrelid and att.attnum = k
       ) = array['sent_date','user_id']
  loop
    execute format('alter table email_daily_log drop constraint %I', c.conname);
    raise notice 'dropped narrow unique key %', c.conname;
  end loop;
end $$;


-- ── 5. Index for the new per-user daily ceiling ─────────────────────────────
-- The gate now counts a user's sends for today before inserting.
-- idx_email_daily_log_user_date already covers (user_id, sent_date); this is
-- here so a fresh project that somehow lacks it still gets one.
create index if not exists idx_email_daily_log_user_date
  on email_daily_log(user_id, sent_date);


-- ── 6. Verify (read-only — run this after applying) ─────────────────────────
-- Expect: event_type present and NOT NULL, exactly one unique constraint, and
-- it should read UNIQUE (user_id, event_type, sent_date).
--
--   select column_name, data_type, is_nullable, column_default
--     from information_schema.columns
--    where table_schema = 'public' and table_name = 'email_daily_log'
--    order by ordinal_position;
--
--   select conname, pg_get_constraintdef(oid)
--     from pg_constraint
--    where conrelid = 'email_daily_log'::regclass and contype = 'u';
