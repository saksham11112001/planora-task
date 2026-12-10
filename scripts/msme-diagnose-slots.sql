-- ===========================================================================
-- MSME slots: diagnose one firm's entitlement, year by year
-- ===========================================================================
-- Read-only. Nothing here writes. Run the sections ONE AT A TIME in the
-- Supabase SQL editor and replace the firm name in each.
--
-- Written for the firm that reported "still 66/250 after buying 2026-27".
-- Run sections 1-3 BEFORE msme_pack_financial_years.sql and 1-4 after, so you
-- can see what the migration recovered rather than taking it on trust.
-- ===========================================================================


-- ── 1. Payment history, with the financial year each payment falls in ──────
-- This is the record the overwrite never touched, and what the migration
-- rebuilds from. Expect one row per purchase, including coupon grants
-- (gateway = 'free_coupon', amount_paise = 0).

select
  o.name,
  mp.paid_at,
  (case
     when extract(month from (mp.paid_at at time zone 'Asia/Kolkata')) >= 4
       then extract(year  from (mp.paid_at at time zone 'Asia/Kolkata'))
     else extract(year  from (mp.paid_at at time zone 'Asia/Kolkata')) - 1
   end)::int                        as fy_start,
  mp.pack_tier,
  mp.vendor_limit,
  mp.gateway,
  mp.amount_paise,
  mp.status
from msme_pack_payments mp
join organisations o on o.id = mp.org_id
where o.name ilike '%FIRM NAME%'
order by mp.paid_at;


-- ── 2. What the config holds right now ─────────────────────────────────────
-- Before the migration this is usually a single flat pack — tier,
-- vendor_limit, paid_at, expires_at — and that is the bug: there was nowhere
-- to put a second year, so the newest purchase overwrote the previous one.
-- After the migration there should be a 'years' key with an entry per year.

select
  o.name,
  s.config
from org_feature_settings s
join organisations o on o.id = s.org_id
where s.feature_key = 'msme_pack'
  and o.name ilike '%FIRM NAME%';


-- ── 3. Slots actually used, per financial year ─────────────────────────────
-- Counted the way the application now counts: distinct vendors with at least
-- one email in either half-year of the financial year. period_end identifies
-- the half-year, so a 30-09-2026 chase belongs to 2026-27 whenever the emails
-- were sent.
--
-- If a year reads LOWER than you expect, check it against section 5: sends
-- made before msme_declarations existed have no row here.

select
  o.name,
  (case
     when extract(month from d.period_end) = 9
       then extract(year from d.period_end)
     else extract(year from d.period_end) - 1
   end)::int                        as fy_start,
  count(distinct d.vendor_id)       as slots_used,
  min(d.period_end)                 as first_half,
  max(d.period_end)                 as last_half
from msme_declarations d
join organisations o on o.id = d.org_id
where o.name ilike '%FIRM NAME%'
  and d.email_count >= 1
group by o.name, 2
order by 2;


-- ── 4. The answer: what the meter will read, year by year ──────────────────
-- Entitlement from payment history, usage from declarations — the same two
-- sources lib/msme/slots.ts uses. "slots_used / vendor_limit" is what the
-- firm sees on screen when it selects a period in that year.
--
-- Entitlement here comes from PAYMENTS. That makes this the right query for
-- "what will the backfill rebuild?", and the WRONG one for "did my fix
-- work?" — the app enforces the CONFIG, and sections 6 and 7 write the
-- config without touching payments. Run section 9 after any remediation; a
-- year granted by hand shows as 'free allowance' here for ever.
--
-- The reported bug looks like this before the fix:
--     2025-26   pack_250   66 / 250
--     2026-27   pack_250   66 / 250      <- wrong, should be 0
-- and like this after:
--     2025-26   pack_250   66 / 250
--     2026-27   pack_250    0 / 250

with target as (
  select id, name from organisations where name ilike '%FIRM NAME%'
),
spans as (
  select
    t.id                                                          as org_id,
    t.name,
    y                                                             as fy_start,
    y::text || '-' || lpad(((y + 1) % 100)::text, 2, '0')         as financial_year,
    make_date(y, 9, 30)                                           as h1,
    make_date(y + 1, 3, 31)                                       as h2
  from target t
  cross join generate_series(
    extract(year from now() at time zone 'Asia/Kolkata')::int - 2,
    extract(year from now() at time zone 'Asia/Kolkata')::int + 1
  ) as g(y)
)
select
  s.name,
  s.financial_year,
  coalesce(p.pack_tier, 'free')      as tier,
  coalesce(p.vendor_limit, 5)        as vendor_limit,
  (
    select count(distinct d.vendor_id)
    from msme_declarations d
    where d.org_id      = s.org_id
      and d.period_end in (s.h1, s.h2)
      and d.email_count >= 1
  )                                  as slots_used,
  case when p.pack_tier is null then 'free allowance' else 'paid' end as basis
from spans s
left join lateral (
  -- The most generous pack paid for in that year. Mirrors the migration's
  -- own tie-break exactly: vendor_limit first, then the latest payment.
  select mp.pack_tier, mp.vendor_limit
  from msme_pack_payments mp
  where mp.org_id    = s.org_id
    and mp.status    = 'paid'
    and mp.paid_at  is not null
    and mp.pack_tier like 'pack\_%'        -- packs only; 'addon_25' is not one
    and (case
           when extract(month from (mp.paid_at at time zone 'Asia/Kolkata')) >= 4
             then extract(year  from (mp.paid_at at time zone 'Asia/Kolkata'))
           else extract(year  from (mp.paid_at at time zone 'Asia/Kolkata')) - 1
         end)::int = s.fy_start
  order by mp.vendor_limit desc, mp.paid_at desc
  limit 1
) p on true
order by s.financial_year;


-- ── 5. Sanity check: vendors emailed but with no declaration row ───────────
-- msme_declarations is where the per-year count comes from, and it was added
-- after the module shipped. Any vendor emailed before it existed has an
-- email_count on msme_vendors but no declaration, so it will not appear in
-- section 3 or 4.
--
-- A non-zero number here is not broken data: it means the oldest sends are
-- uncounted, which errs in the firm's favour. Worth knowing before you quote
-- a figure back to them.

select
  o.name,
  count(*) filter (where v.email_count > 0)                        as vendors_emailed_ever,
  count(*) filter (where v.email_count > 0 and d.vendor_id is null) as emailed_without_declaration
from msme_vendors v
join organisations o on o.id = v.org_id
left join lateral (
  select 1 as vendor_id from msme_declarations d2
   where d2.vendor_id = v.id and d2.email_count >= 1 limit 1
) d on true
where o.name ilike '%FIRM NAME%'
group by o.name;


-- ===========================================================================
-- 6. REMEDIATION — grant one financial year by hand
-- ===========================================================================
-- This section WRITES. It is commented out. Read sections 1 and 2 first.
--
-- WHEN YOU NEED IT
-- ----------------
-- msme_pack_financial_years.sql rebuilds entitlement from msme_pack_payments.
-- It reports success even when it matches nothing, because "no paid pack
-- rows" is not an error — so a migration that ran cleanly and changed nothing
-- looks exactly like one that worked.
--
-- Use this when section 2 shows no 'years' entry for a year the firm really
-- did pay for, and section 1 explains why the migration could not find it:
--
--   * no row at all for that year   — the pack was granted by hand, straight
--                                     into the config, so there was never a
--                                     payment to rebuild from
--   * status is 'pending'           — the order was created but the webhook
--                                     never marked it paid
--   * paid_at is null               — same cause; paid_at is written by the
--                                     webhook or the client-side verify
--
-- For the middle two, prefer fixing the payment row and re-running the
-- migration, so the history and the entitlement agree:
--
--   update msme_pack_payments
--      set status = 'paid', paid_at = '2025-07-01T00:00:00Z'
--    where id = '<payment-uuid>';
--
-- Only use the direct grant below when there is genuinely no payment to fix.
--
-- EDIT ALL FOUR: the firm name, the year, the tier and the limit. Tier and
-- limit must agree — the limit is what gets enforced, the tier is only what
-- gets displayed, so a mismatch shows one plan and gives another.
--   pack_25 = 25 · pack_100 = 100 · pack_250 = 250 · pack_500 = 500
--
-- update org_feature_settings s
--    set config = jsonb_set(
--          coalesce(s.config, '{}'::jsonb),
--          '{years}',
--          coalesce(s.config -> 'years', '{}'::jsonb)
--            || jsonb_build_object(
--                 '2025-26',                       -- the financial year
--                 jsonb_build_object(
--                   'tier',         'pack_250',    -- displayed
--                   'vendor_limit', 250,           -- enforced
--                   'paid_at',      '2025-07-01T00:00:00.000Z'
--                 )
--               ),
--          true
--        )
--   from organisations o
--  where o.id = s.org_id
--    and s.feature_key = 'msme_pack'
--    and o.name ilike '%FIRM NAME%';
--
-- Note the order: existing years on the LEFT, the new one on the RIGHT, so
-- this one wins for its year and every other year is left alone. The
-- migration deliberately concatenates the other way round, because there the
-- application's own writes outrank anything reconstructed.
--
-- Then re-run section 4. Nothing needs redeploying — the next page load reads
-- the config fresh.
-- ===========================================================================


-- ===========================================================================
-- 7. REMEDIATION — move a year that was filed one year early
-- ===========================================================================
-- This section WRITES. It is commented out.
--
-- WHEN YOU NEED IT
-- ----------------
-- The migration reads the financial year off each payment's paid_at, because
-- msme_pack_payments has no year column — until packs were sold by year there
-- was nothing to record. So a pack paid for in January, February or March
-- lands one year early: under the old rolling term, paying in February bought
-- twelve months reaching well into the next financial year, and the firm was
-- usually buying the year about to start.
--
-- Section 1 shows this directly. A payment dated 2025-02-xx prints
-- fy_start = 2024, so the entitlement went to 2024-25 and the year the firm
-- thinks it bought — 2025-26 — reads as free.
--
-- Check before moving: a firm genuinely active in 2024-25 may have been
-- entitled to that year too. Section 3 answers it — if 2024-25 shows vendors
-- emailed, the pack belongs where it is and the later year needs its own
-- grant from section 6 instead of this move.
--
-- EDIT the firm name and both years. The old entry is deleted and the new one
-- written in a single statement, so the entitlement is never in two places.
--
-- update org_feature_settings s
--    set config = jsonb_set(
--          coalesce(s.config, '{}'::jsonb),
--          '{years}',
--          (coalesce(s.config -> 'years', '{}'::jsonb) - '2024-25')   -- from
--            || jsonb_build_object(
--                 '2025-26',                                          -- to
--                 coalesce(s.config -> 'years' -> '2024-25', '{}'::jsonb)
--               ),
--          true
--        )
--   from organisations o
--  where o.id = s.org_id
--    and s.feature_key = 'msme_pack'
--    and o.name ilike '%FIRM NAME%'
--    and s.config -> 'years' -> '2024-25' is not null;   -- no-op if absent
--
-- The tier, limit and paid_at carry across untouched — this moves the entry,
-- it does not rewrite it. paid_at stays the real payment date, which is what
-- you want: it is a record of when money changed hands, not of which year it
-- bought.
--
-- The last condition makes it safe to run twice: once the entry has moved
-- there is nothing to match, so a second run changes nothing rather than
-- overwriting the destination with an empty object.
--
-- Then re-run section 4.
-- ===========================================================================


-- ===========================================================================
-- 8. SWEEP — every firm left short, across all orgs
-- ===========================================================================
-- Read-only. Run this once after the backfill, rather than waiting for each
-- firm to complain.
--
-- Lists every (org, financial year) where more vendors were emailed than that
-- year is entitled to. Add-on slots are included, so a firm that bought extra
-- capacity is not reported as over when it is not.
--
-- READ THE tier COLUMN — it separates two very different situations:
--
--   tier = 'free'      No pack for that year. Usually a firm onboarded under
--                      the old rolling term, where one grant stretched across
--                      two financial years. Nothing was taken from them; the
--                      grant simply maps to the year it was paid in. Decide
--                      whether the year they worked should be granted too —
--                      section 6 — and check section 1 first to see what they
--                      actually bought.
--
--   tier = 'pack_...'  Genuinely over a pack they hold for that year. Not a
--                      consequence of the model change. Leave it; this is the
--                      limit doing its job.
--
-- Years run from 2023-24 to the one in progress.

with spans as (
  select
    o.id                                                            as org_id,
    o.name,
    g.y                                                             as fy_start,
    g.y::text || '-' || lpad(((g.y + 1) % 100)::text, 2, '0')       as financial_year,
    make_date(g.y, 9, 30)                                           as h1,
    make_date(g.y + 1, 3, 31)                                       as h2
  from organisations o
  cross join generate_series(
    2023,
    extract(year from now() at time zone 'Asia/Kolkata')::int
  ) as g(y)
),
scored as (
  select
    s.name,
    s.financial_year,
    coalesce(pack.config -> 'years' -> s.financial_year ->> 'tier', 'free')          as tier,
    coalesce((pack.config -> 'years' -> s.financial_year ->> 'vendor_limit')::int, 5)
      + coalesce((addon.config ->> 'extra_slots')::int, 0)                           as vendor_limit,
    (
      select count(distinct d.vendor_id)
      from msme_declarations d
      where d.org_id      = s.org_id
        and d.period_end in (s.h1, s.h2)
        and d.email_count >= 1
    )                                                                                as slots_used
  from spans s
  left join org_feature_settings pack
    on pack.org_id = s.org_id and pack.feature_key = 'msme_pack'
  left join org_feature_settings addon
    on addon.org_id = s.org_id and addon.feature_key = 'msme_addon_slots'
)
select
  name,
  financial_year,
  tier,
  vendor_limit,
  slots_used,
  slots_used - vendor_limit as over_by
from scored
where slots_used > vendor_limit
order by over_by desc, name, financial_year;


-- ===========================================================================
-- 9. What the app ACTUALLY enforces, for one firm
-- ===========================================================================
-- Read-only. This is the check to run after section 6 or 7, and the one to
-- trust when the two disagree.
--
-- Section 4 reconstructs entitlement from payment history, which answers a
-- different question: what the backfill would rebuild. The application reads
-- org_feature_settings.config, so that is what this reads. A year granted by
-- hand exists here and nowhere else.
--
-- Same shape as lib/msme/slots.ts: the year's pack from config -> 'years',
-- plus add-on slots, against distinct vendors emailed in the year's two
-- half-years. These are the numbers that appear on screen.
--
-- Replace the firm name.

with spans as (
  select
    o.id                                                            as org_id,
    o.name,
    g.y::text || '-' || lpad(((g.y + 1) % 100)::text, 2, '0')       as financial_year,
    make_date(g.y, 9, 30)                                           as h1,
    make_date(g.y + 1, 3, 31)                                       as h2
  from organisations o
  cross join generate_series(
    extract(year from now() at time zone 'Asia/Kolkata')::int - 2,
    extract(year from now() at time zone 'Asia/Kolkata')::int + 1
  ) as g(y)
  where o.name ilike '%FIRM NAME%'
)
select
  s.name,
  s.financial_year,
  coalesce(pack.config -> 'years' -> s.financial_year ->> 'tier', 'free')           as tier,
  coalesce((pack.config -> 'years' -> s.financial_year ->> 'vendor_limit')::int, 5)
    + coalesce((addon.config ->> 'extra_slots')::int, 0)                            as vendor_limit,
  (
    select count(distinct d.vendor_id)
    from msme_declarations d
    where d.org_id      = s.org_id
      and d.period_end in (s.h1, s.h2)
      and d.email_count >= 1
  )                                                                                 as slots_used,
  pack.config -> 'years' -> s.financial_year ->> 'paid_at'                          as granted_at
from spans s
left join org_feature_settings pack
  on pack.org_id = s.org_id and pack.feature_key = 'msme_pack'
left join org_feature_settings addon
  on addon.org_id = s.org_id and addon.feature_key = 'msme_addon_slots'
order by s.name, s.financial_year;
