-- ===========================================================================
-- MSME packs: rebuild the per-financial-year map from payment history
-- ===========================================================================
-- Run manually in the Supabase SQL editor. Idempotent — safe to run again,
-- and safe to run twice if you are not sure whether the first one finished.
--
-- WHY
-- ---
-- org_feature_settings.config for feature_key='msme_pack' used to hold ONE
-- pack: { tier, vendor_limit, paid_at, expires_at }. There was nowhere to put
-- a second year, so buying 2026-27 overwrote 2025-26 outright. A firm that had
-- paid for two years was left holding entitlement for one, with no record of
-- the other anywhere the application looked.
--
-- The payments themselves were never lost. msme_pack_payments has a row per
-- purchase with its tier, vendor_limit and paid_at — coupon grants included,
-- which are written there as gateway='free_coupon' — so the map can be
-- RECONSTRUCTED rather than written off. That is all this migration does.
--
-- The application does not depend on this having been run. lib/msme/packs.ts
-- still reads the legacy flat shape and treats it as covering the financial
-- year containing its paid_at, so the current year keeps working either way.
-- What this recovers is the OLDER years that the overwrite erased — which
-- matter because MSME-1 returns get filed late.
--
-- RUN IT AFTER DEPLOYING, NOT BEFORE
-- ----------------------------------
-- The previous code writes config by REPLACING the whole object. A purchase
-- made between this migration and the deploy would therefore wipe the map it
-- has just rebuilt. The new code merges into it instead. If that does happen,
-- running this again repairs it.
--
-- NO TEMPORARY TABLES
-- -------------------
-- An earlier version of this file staged its work in `create temporary table
-- ... on commit drop`. The Supabase SQL editor commits each statement on its
-- own, so the table was dropped the instant it was created and the next
-- statement failed with 42P01. The CTE chain below is therefore repeated in
-- both statements: each one has to stand alone.
--
-- THE ONE ASSUMPTION IT MAKES
-- ---------------------------
-- That the year a firm PAID in is the year it was buying. True for most
-- purchases and the only thing the data can tell us — msme_pack_payments has
-- no year column, because until now there was no such thing as buying a year.
--
-- It is wrong for a purchase made in January, February or March. Under the
-- old rolling term, paying in February bought twelve months running well into
-- the next financial year, and a firm doing that was usually buying the year
-- about to start. Those land one year early here.
--
-- They are easy to spot and easy to move: scripts/msme-diagnose-slots.sql
-- section 1 prints fy_start beside each payment, and section 6 moves a year.
-- Nothing is lost either way — a misfiled year is still entitlement, just
-- attached to the wrong twelve months.
--
-- WHAT IT WILL NOT DO
-- -------------------
--   * Overwrite a year the application has already written. Existing entries
--     in config->'years' win over anything reconstructed here.
--   * Touch the legacy flat keys. A pack granted by hand — straight into the
--     config, with no payment row — would be the only record of itself, and
--     deleting it to tidy up would destroy exactly the entitlement this
--     migration exists to preserve. lib/msme/packGrant.ts folds them into the
--     map on the org's next purchase instead.
--   * Count add-on slots. Those are recorded in the same table as
--     pack_tier='addon_25' and live in their own feature key, so this matches
--     'pack\_%' positively rather than trying to exclude them.
-- ===========================================================================


-- ── Statement 1 of 2: merge into orgs that already have a pack row ─────────
-- `reconstructed || existing` puts the EXISTING years on the right, and in
-- jsonb concatenation the right-hand side wins. So anything the application
-- has written is authoritative and this only fills the gaps.

with paid as (
  select
    org_id,
    pack_tier,
    vendor_limit,
    paid_at,
    -- The Indian financial year starts on 1 April IST. Read in UTC, a payment
    -- made on the evening of 31 March lands in the wrong year.
    (case
       when extract(month from (paid_at at time zone 'Asia/Kolkata')) >= 4
         then extract(year  from (paid_at at time zone 'Asia/Kolkata'))
       else extract(year  from (paid_at at time zone 'Asia/Kolkata')) - 1
     end)::int as fy_start
  from msme_pack_payments
  where status     = 'paid'
    and paid_at   is not null
    and pack_tier like 'pack\_%'      -- packs only; 'addon_25' is not one
),
best as (
  -- One row per (org, year): the most generous pack paid for in it. Most
  -- generous rather than most recent, because a firm that paid for 250 and
  -- later added a smaller order for the same year bought 250 of entitlement.
  select distinct on (org_id, fy_start)
         org_id, fy_start, pack_tier, vendor_limit, paid_at
  from paid
  order by org_id, fy_start, vendor_limit desc, paid_at desc
),
rebuilt as (
  select
    org_id,
    jsonb_object_agg(
      -- '2026' + '-27'
      fy_start::text || '-' || lpad(((fy_start + 1) % 100)::text, 2, '0'),
      jsonb_build_object(
        'tier',         pack_tier,
        'vendor_limit', vendor_limit,
        'paid_at',      to_char(paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    ) as years
  from best
  group by org_id
)
update org_feature_settings s
   set config = jsonb_set(
         coalesce(s.config, '{}'::jsonb),
         '{years}',
         r.years || coalesce(s.config -> 'years', '{}'::jsonb),
         true
       )
  from rebuilt r
 where s.org_id      = r.org_id
   and s.feature_key = 'msme_pack';


-- ── Statement 2 of 2: create the row for orgs that have none ───────────────
-- A payment that went through while its config write did not would otherwise
-- stay invisible. Same CTE chain — see NO TEMPORARY TABLES above.

with paid as (
  select
    org_id,
    pack_tier,
    vendor_limit,
    paid_at,
    (case
       when extract(month from (paid_at at time zone 'Asia/Kolkata')) >= 4
         then extract(year  from (paid_at at time zone 'Asia/Kolkata'))
       else extract(year  from (paid_at at time zone 'Asia/Kolkata')) - 1
     end)::int as fy_start
  from msme_pack_payments
  where status     = 'paid'
    and paid_at   is not null
    and pack_tier like 'pack\_%'
),
best as (
  select distinct on (org_id, fy_start)
         org_id, fy_start, pack_tier, vendor_limit, paid_at
  from paid
  order by org_id, fy_start, vendor_limit desc, paid_at desc
),
rebuilt as (
  select
    org_id,
    jsonb_object_agg(
      fy_start::text || '-' || lpad(((fy_start + 1) % 100)::text, 2, '0'),
      jsonb_build_object(
        'tier',         pack_tier,
        'vendor_limit', vendor_limit,
        'paid_at',      to_char(paid_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
    ) as years
  from best
  group by org_id
)
insert into org_feature_settings (org_id, feature_key, is_enabled, config)
select r.org_id, 'msme_pack', true, jsonb_build_object('years', r.years)
from rebuilt r
where not exists (
  select 1 from org_feature_settings s
   where s.org_id = r.org_id and s.feature_key = 'msme_pack'
);


-- ===========================================================================
-- Verification — read-only, run these after the migration
-- ===========================================================================
-- What each org now holds, year by year:
--
--   select o.name,
--          y.key                             as financial_year,
--          y.value ->> 'tier'                as tier,
--          (y.value ->> 'vendor_limit')::int as vendor_limit,
--          y.value ->> 'paid_at'             as paid_at
--     from org_feature_settings s
--     join organisations o on o.id = s.org_id
--     cross join lateral jsonb_each(s.config -> 'years') y
--    where s.feature_key = 'msme_pack'
--    order by o.name, y.key;
--
-- Orgs still carrying only a legacy flat pack (no payment row to rebuild
-- from — granted by hand, so check each one by eye before doing anything):
--
--   select o.name, s.config
--     from org_feature_settings s
--     join organisations o on o.id = s.org_id
--    where s.feature_key = 'msme_pack'
--      and s.config -> 'years' is null;
--
-- For one firm, year by year, with usage: scripts/msme-diagnose-slots.sql
-- ===========================================================================
