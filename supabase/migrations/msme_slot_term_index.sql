-- ============================================================================
-- Index for per-term MSME slot counting. Idempotent, additive, no data change.
-- ============================================================================
--
-- Slot usage used to be "vendors for this org with email_count > 0", served by
-- msme_vendors_org_email_count_idx. Packs are an annual subscription, so usage
-- is now counted within the current term instead:
--
--   count(*) from msme_vendors where org_id = ? and last_emailed_at >= ?
--
-- which that index does not cover. Three call sites run this query — the
-- vendor list, the bulk send gate and the single send gate — so it is on the
-- path of every MSME page load and every send.
--
-- NOT required for correctness. Without it the count is a filtered scan of one
-- org's vendors, which is fine at a few hundred rows and merely wasteful at a
-- few thousand. The old index is deliberately left in place: the free tier and
-- expired packs still count by email_count.
-- ============================================================================

create index if not exists msme_vendors_org_last_emailed_idx
  on msme_vendors (org_id, last_emailed_at);
