-- ============================================================================
-- Close four tables that are readable by anyone holding the public anon key
-- ============================================================================
--
-- THE PROBLEM
--   Four tables were created with BOTH of these lines:
--
--       alter table <t> disable row level security;
--       grant all on <t> to authenticated, anon, service_role;
--
--   Row level security is what scopes a row to an organisation. With it off
--   and `anon` granted, PostgREST will serve the whole table to anyone who
--   presents the anon key — and that key is NEXT_PUBLIC_SUPABASE_ANON_KEY,
--   which ships to every browser that loads the site. It is not a secret and
--   was never meant to be one.
--
--   `grant all` is not read-only either. It includes INSERT, UPDATE and
--   DELETE.
--
--   Affected, and what leaks:
--     activity_log          every firm's task and invoice change history,
--                           including who did what and when
--     client_groups         every firm's client groupings
--     invoice_activity      every firm's invoice activity
--     invoice_company_codes every firm's company codes
--
--   No later migration ever re-enabled RLS on any of them.
--
-- WHY THE FIX IS SAFE
--   Every code path that touches these four tables uses the service-role
--   client and already filters by org_id:
--     activity_log          app/(app)/activity/page.tsx, app/api/activity,
--                           app/api/tasks*, app/api/invoices*
--     client_groups         ClientsFetcher.tsx, InvoicesFetcher.tsx
--     invoice_company_codes InvoicesFetcher.tsx
--     invoice_activity      no reader at all
--   service_role bypasses RLS entirely, so turning RLS on changes nothing
--   about how the application behaves. Nothing in the browser queries these
--   tables directly.
--
-- WHAT THIS DOES
--   anon loses access outright — it has no legitimate use for any of these.
--   authenticated keeps access but gains RLS, so a signed-in user can only
--   ever reach their own organisation's rows. That is defence in depth for a
--   future code path, not something the app relies on today.
--
--   Safe to run more than once.
--
-- AFTER RUNNING, VERIFY
--   select relname, relrowsecurity from pg_class
--    where relname in ('activity_log','client_groups',
--                      'invoice_activity','invoice_company_codes');
--   -- relrowsecurity must be true for all four.
-- ============================================================================

-- ── activity_log ────────────────────────────────────────────────────────────
revoke all on activity_log from anon;
alter table activity_log enable row level security;
drop policy if exists activity_log_org on activity_log;
create policy activity_log_org on activity_log
  for all using (org_id = public.user_org_id());

-- ── client_groups ───────────────────────────────────────────────────────────
revoke all on client_groups from anon;
alter table client_groups enable row level security;
drop policy if exists client_groups_org on client_groups;
create policy client_groups_org on client_groups
  for all using (org_id = public.user_org_id());

-- ── invoice_activity ────────────────────────────────────────────────────────
revoke all on invoice_activity from anon;
alter table invoice_activity enable row level security;
drop policy if exists invoice_activity_org on invoice_activity;
create policy invoice_activity_org on invoice_activity
  for all using (org_id = public.user_org_id());

-- ── invoice_company_codes ───────────────────────────────────────────────────
revoke all on invoice_company_codes from anon;
alter table invoice_company_codes enable row level security;
drop policy if exists invoice_company_codes_org on invoice_company_codes;
create policy invoice_company_codes_org on invoice_company_codes
  for all using (org_id = public.user_org_id());

notify pgrst, 'reload schema';
