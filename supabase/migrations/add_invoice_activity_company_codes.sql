-- ── Invoice activity log ─────────────────────────────────────────────────────
create table if not exists invoice_activity (
  id          uuid        primary key default gen_random_uuid(),
  invoice_id  uuid        not null references invoices(id) on delete cascade,
  org_id      uuid        not null references organisations(id) on delete cascade,
  user_id     uuid        references users(id) on delete set null,
  user_name   text,
  action      text        not null,  -- 'created' | 'status_changed' | 'updated'
  meta        jsonb       not null default '{}',
  created_at  timestamptz not null default now()
);
create index if not exists invoice_activity_invoice_id_idx on invoice_activity(invoice_id);
-- RLS on, anon not granted. See the note on invoice_company_codes below, and
-- close_anon_grants_on_rls_disabled_tables.sql for existing databases.
alter table  invoice_activity enable row level security;
grant all on invoice_activity to authenticated, service_role;
drop policy if exists invoice_activity_org on invoice_activity;
create policy invoice_activity_org on invoice_activity
  for all using (org_id = public.user_org_id());

-- ── Group company codes ───────────────────────────────────────────────────────
create table if not exists invoice_company_codes (
  id          uuid        primary key default gen_random_uuid(),
  org_id      uuid        not null references organisations(id) on delete cascade,
  label       text        not null,
  group_name  text,
  gstin       text,
  pan         text,
  cin         text,
  address     text,
  is_default  boolean     not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists invoice_company_codes_org_id_idx on invoice_company_codes(org_id);
-- RLS on, and anon deliberately NOT granted. Both tables here used to disable
-- RLS and grant all to anon, which served every firm's invoice activity and
-- company codes to anyone holding the public anon key — and `grant all`
-- covers INSERT, UPDATE and DELETE, not just reads.
alter table  invoice_company_codes enable row level security;
grant all on invoice_company_codes to authenticated, service_role;
drop policy if exists invoice_company_codes_org on invoice_company_codes;
create policy invoice_company_codes_org on invoice_company_codes
  for all using (org_id = public.user_org_id());

notify pgrst, 'reload schema';
