-- ── App-wide activity log ────────────────────────────────────────────────────
create table if not exists activity_log (
  id           uuid        primary key default gen_random_uuid(),
  org_id       uuid        not null references organisations(id) on delete cascade,
  user_id      uuid        references users(id) on delete set null,
  user_name    text,
  action       text        not null,
  -- e.g. 'task.created' | 'task.completed' | 'task.status_changed'
  --      'invoice.created' | 'invoice.status_changed'
  entity_type  text        not null,  -- 'task' | 'invoice'
  entity_id    uuid,
  entity_name  text,
  meta         jsonb       not null default '{}',
  created_at   timestamptz not null default now()
);
create index if not exists activity_log_org_id_idx      on activity_log(org_id);
create index if not exists activity_log_created_at_idx  on activity_log(org_id, created_at desc);
-- RLS on, and anon deliberately NOT granted. This table used to disable RLS
-- and grant all to anon, which served every firm's task and invoice history —
-- who did what, and when — to anyone holding the public anon key. See
-- close_anon_grants_on_rls_disabled_tables.sql, which repairs databases where
-- the old version already ran.
alter table  activity_log enable row level security;
grant all on activity_log to authenticated, service_role;
drop policy if exists activity_log_org on activity_log;
create policy activity_log_org on activity_log
  for all using (org_id = public.user_org_id());

notify pgrst, 'reload schema';
