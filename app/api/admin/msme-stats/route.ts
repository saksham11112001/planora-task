import { createClient }      from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { NextResponse }      from 'next/server'
import { isSuperAdminEmail } from '@/lib/utils/superAdmin'
import { fetchAllRows }      from '@/lib/supabase/fetchAll'
import { financialYearOf, resolvePackEntitlement } from '@/lib/msme/packs'
import type { MsmePackConfig } from '@/lib/msme/packs'


export async function GET() {
  const sb = await createClient()
  const { data: { user } } = await sb.auth.getUser()
  if (!user || !isSuperAdminEmail(user.email)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const admin = createAdminClient()

  // This whole route reads ACROSS EVERY ORG, which is the one place where
  // PostgREST's unannounced 1000-row cap bites immediately: the cap is not per
  // firm here, it is for the business. Unpaged, the first thousand vendor rows
  // in the table decided which firms appeared on this dashboard at all, and
  // what every count said about them. Paged, and a short read is reported
  // rather than rendered as fact — a wrong number here is one the business is
  // run on.
  const { data: orgRows, error: orgErr, truncated: orgTrunc } = await fetchAllRows<{ org_id: string }>(
    (from, to) => admin
      .from('msme_vendors')
      .select('org_id')
      .eq('is_deleted', false)
      .order('org_id', { ascending: true })
      .range(from, to),
    { maxRows: 100_000 },
  )

  const orgIds = [...new Set((orgRows ?? []).map(r => r.org_id))]

  // Org names
  const { data: orgData } = orgIds.length
    ? await admin.from('organisations').select('id, name').in('id', orgIds)
    : { data: [] }

  const orgNameMap: Record<string, string> = {}
  for (const o of orgData ?? []) orgNameMap[o.id] = o.name

  // Pack tiers per org
  const { data: packRows, error: packErr, truncated: packTrunc } = await fetchAllRows<{
    org_id: string; config: MsmePackConfig | null
  }>(
    (from, to) => admin
      .from('org_feature_settings')
      .select('org_id, config')
      .eq('feature_key', 'msme_pack')
      .order('org_id', { ascending: true })
      .range(from, to),
    { maxRows: 100_000 },
  )

  // Resolved through resolvePackEntitlement, NOT by reading config.tier.
  //
  // Packs are held per financial year under config.years, and this route still
  // read the old flat shape — so after the year model landed every org here
  // resolved to tier 'free' with a limit of 5, and the dashboard reported zero
  // paying customers while invoices were being raised. resolvePackEntitlement
  // is the one place that understands both shapes, including a legacy flat
  // pack mapped by its paid_at, so there is no second answer to drift.
  //
  // The year asked about is the CURRENT one, because "what is this firm on
  // today" is the question this screen exists to answer. years_held carries
  // the rest, so a firm that has bought next year, or is still owed last
  // year, is visible rather than flattened.
  const financialYear = financialYearOf(new Date().toISOString())
  const packByOrg: Record<string, {
    tier: string; vendor_limit: number; paid_at: string | null; years_held: string[]
  }> = {}
  for (const p of packRows ?? []) {
    const cfg = (p.config ?? {}) as MsmePackConfig
    const ent = resolvePackEntitlement(cfg, financialYear)
    packByOrg[p.org_id] = {
      tier:         ent.tier,
      vendor_limit: ent.vendorLimit,
      paid_at:      cfg.years?.[financialYear]?.paid_at ?? cfg.paid_at ?? null,
      years_held:   Object.keys(cfg.years ?? {}).sort(),
    }
  }

  // Vendor counts and status breakdown per org
  const { data: vendorRows, error: vendorErr, truncated: vendorTrunc } = await fetchAllRows<{
    org_id: string; status: string; is_deleted: boolean
  }>(
    (from, to) => admin
      .from('msme_vendors')
      .select('org_id, status, is_deleted')
      .order('org_id', { ascending: true })
      .range(from, to),
    { maxRows: 100_000 },
  )

  const perOrg: Record<string, { total: number; deleted: number; statusMap: Record<string, number> }> = {}
  for (const v of vendorRows ?? []) {
    if (!perOrg[v.org_id]) perOrg[v.org_id] = { total: 0, deleted: 0, statusMap: {} }
    if (v.is_deleted) { perOrg[v.org_id].deleted++; continue }
    perOrg[v.org_id].total++
    perOrg[v.org_id].statusMap[v.status] = (perOrg[v.org_id].statusMap[v.status] ?? 0) + 1
  }

  // Said out loud. Every figure below is a sum over the reads above, so a
  // failed or capped read does not produce a slightly-off dashboard, it
  // produces a confidently wrong one.
  const incomplete = !!(orgErr || packErr || vendorErr || orgTrunc || packTrunc || vendorTrunc)
  if (incomplete) {
    console.error('[admin/msme-stats] incomplete read',
      { orgErr, packErr, vendorErr, orgTrunc, packTrunc, vendorTrunc })
  }

  // Build per-org summary
  const allOrgIds = [...new Set([...orgIds, ...Object.keys(packByOrg)])]
  const orgs = allOrgIds.map(id => {
    const pack  = packByOrg[id] ?? { tier: 'free', vendor_limit: 5, paid_at: null, years_held: [] }
    const usage = perOrg[id] ?? { total: 0, deleted: 0, statusMap: {} }
    return {
      org_id:       id,
      org_name:     orgNameMap[id] ?? '(unknown)',
      pack_tier:    pack.tier,
      vendor_limit: pack.vendor_limit,
      paid_at:      pack.paid_at,
      years_held:   pack.years_held,
      vendor_count: usage.total,
      deleted_count: usage.deleted,
      status_breakdown: usage.statusMap,
    }
  }).sort((a, b) => b.vendor_count - a.vendor_count)

  // Global summary
  const tierCounts: Record<string, number> = {}
  let totalVendors = 0
  let totalPaidOrgs = 0
  const globalStatus: Record<string, number> = {}

  for (const o of orgs) {
    tierCounts[o.pack_tier] = (tierCounts[o.pack_tier] ?? 0) + 1
    totalVendors += o.vendor_count
    if (o.pack_tier !== 'free') totalPaidOrgs++
    for (const [s, c] of Object.entries(o.status_breakdown)) {
      globalStatus[s] = (globalStatus[s] ?? 0) + c
    }
  }

  return NextResponse.json({
    // The caller is told when the numbers are not to be trusted.
    incomplete,
    financial_year: financialYear,
    summary: {
      total_orgs:     orgs.length,
      paid_orgs:      totalPaidOrgs,
      free_orgs:      orgs.length - totalPaidOrgs,
      total_vendors:  totalVendors,
      tier_counts:    tierCounts,
      vendor_status:  globalStatus,
    },
    orgs,
  })
}
