-- ===========================================================================
-- MSME packs: rebuild the per-financial-year map from payment history
-- ===========================================================================
-- Run manually in the Supabase SQL editor. Idempotent — safe to run again.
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
-- purchase with its tier, vendor_limit and paid_at, so the map can be
-- RECONSTRUCTED rather than written off. That is all this migration does.
--
-- The application does not depend on this having been run. lib/msme/packs.ts
-- still reads the legacy flat shape and treats it as covering the financial
-- year containing its paid_at, so the current year keeps working either way.
-- What this recovers is the OLDER years that the overwrite erased — which
-- matter because MSME-1 returns get filed late.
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

begin;

-- One row per (org, financial year): the most generous pack paid for in it.
-- Most generous rather than most recent, because a firm that paid for 250 and
-- later added a smaller order for the same year bought 250 of entitlement.
create temporary table _msme_fy_packs on commit drop as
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
  where status   = 'paid'
    and paid_at is not null
    and pack_tier like 'pack\_%'      -- packs only; 'addon_25' is not one
)
select distinct on (org_id, fy_start)
       org_id,
       fy_start,
       pack_tier,
       vendor_limit,
       paid_at
from paid
order by org_id, fy_start, vendor_limit desc, paid_at desc;

-- The map, per org.
create temporary table _msme_fy_config on commit drop as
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
from _msme_fy_packs
group by org_id;

-- Merge into orgs that already have a pack row.
-- `reconstructed || existing` puts the EXISTING years on the right, and in
-- jsonb concatenation the right-hand side wins. So anything the application
-- has written is authoritative and this only fills the gaps.
update org_feature_settings s
   set config = jsonb_set(
         coalesce(s.config, '{}'::jsonb),
         '{years}',
         c.years || coalesce(s.config -> 'years', '{}'::jsonb),
         true
       )
  from _msme_fy_config c
 where s.org_id      = c.org_id
   and s.feature_key = 'msme_pack';

-- And create the row for any org whose payments went through but whose config
-- write did not. Without this their purchases stay invisible.
insert into org_feature_settings (org_id, feature_key, is_enabled, config)
select c.org_id, 'msme_pack', true, jsonb_build_object('years', c.years)
from _msme_fy_config c
where not exists (
  select 1 from org_feature_settings s
   where s.org_id = c.org_id and s.feature_key = 'msme_pack'
);

commit;

-- ===========================================================================
-- Verification — read-only, run these after the migration
-- ===========================================================================
-- What each org now holds, year by year:
--
--   select o.name,
--          y.key                          as financial_year,
--          y.value ->> 'tier'             as tier,
--          (y.value ->> 'vendor_limit')::int as vendor_limit,
--          y.value ->> 'paid_at'          as paid_at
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
-- Slots used in a financial year, which is what the meter now shows
-- (replace the org id and the two period ends):
--
--   select count(distinct vendor_id)
--     from msme_declarations
--    where org_id = '<org-uuid>'
--      and period_end in ('2026-09-30', '2027-03-31')
--      and email_count >= 1;
-- ===========================================================================
