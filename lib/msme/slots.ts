/**
 * How many vendor slots an org has used in a financial year, and how many are
 * left.
 *
 * WHY THIS EXISTS
 * ---------------
 * Three places computed this independently and identically:
 *
 *   - the vendor list        (app/api/msme/vendors)        — the meter on screen
 *   - bulk send              (app/api/msme/bulk-shoot)     — the batch gate
 *   - single send            (app/api/msme/vendors/[id]/shoot-email)
 *
 * Two of the three are gates rather than displays, so drift between them does
 * not merely show a wrong number: it lets sends through, or blocks them. One
 * place, therefore.
 *
 * WHERE THE COUNT COMES FROM
 * --------------------------
 * msme_declarations, not msme_vendors. A declaration is one row per vendor per
 * half-year carrying that half-year's email_count, so "vendors emailed during
 * financial year X" is exactly: distinct vendor_id with email_count >= 1 across
 * the year's two periods. Exact, and it works for a year that has already
 * closed.
 *
 * msme_vendors.last_emailed_at cannot answer this. It holds only the most
 * recent send, which is enough to test a window ending now but says nothing
 * about a window that has closed — a vendor emailed in 2025-26 and again in
 * 2026-27 looks, from that column alone, like it was never emailed in 2025-26.
 * Late MSME-1 filing makes past years a real thing to ask about, so the
 * shortcut does not survive.
 *
 * The same read gives both the figure and the per-vendor answer: slotsUsed is
 * the size of countedVendorIds, and whether one vendor costs a slot is whether
 * it is in that set. They cannot disagree, because they are one query.
 *
 * Soft-deleted vendors still count. A send made this year was made, and
 * deleting the row afterwards does not hand the slot back — otherwise an
 * allowance could be recycled indefinitely.
 */
import {
  resolvePackEntitlement,
  type MsmePackConfig,
  type PackEntitlement,
} from './packs.ts'
import { periodsForFinancialYear } from './periods.ts'
import { fetchAllRows } from '../supabase/fetchAll.ts'

/** Service-role client. Callers have already resolved org_id and gated. */
type Admin = { from: (t: string) => any }

/**
 * Ceiling on declaration rows read for one year.
 *
 * Two periods times the 2000-vendor import cap is 4000, so this is five times
 * the largest firm the product admits. It exists because fetchAllRows needs a
 * bound, not because the number is expected to matter.
 */
const MAX_DECLARATION_ROWS = 20_000

export interface SlotUsage {
  entitlement:      PackEntitlement
  /** Distinct vendors emailed during this financial year. */
  slotsUsed:        number
  /** Never negative: an org over its allowance has none left, not a deficit. */
  slotsRemaining:   number
  /** The vendors that figure counts. Emailing one of these again is free. */
  countedVendorIds: Set<string>
}

export async function getSlotUsage(
  admin:         Admin,
  orgId:         string,
  financialYear: string,
): Promise<SlotUsage> {
  const periodEnds = periodsForFinancialYear(financialYear).map(p => p.periodEnd)

  const [{ data: packRow }, { data: addonRow }] = await Promise.all([
    admin.from('org_feature_settings').select('config')
      .eq('org_id', orgId).eq('feature_key', 'msme_pack').maybeSingle(),
    admin.from('org_feature_settings').select('config')
      .eq('org_id', orgId).eq('feature_key', 'msme_addon_slots').maybeSingle(),
  ])

  /* ADD-ON SLOTS ARE NOT YEAR-SCOPED, AND THE PACK NOW IS.
  
      msme_addon_slots holds one cumulative `extra_slots` number with no
      financial year attached. That was right when a pack was bought once and
      held forever — an add-on topped it up, permanently, and there was no
      year for it to belong to. Packs are now per financial year, so the two
      no longer line up: 25 add-on slots bought in one year are added to every
      later year's limit as well, for free.
  
      It cannot be reached today. handleAddon() in MsmeView has no caller — the
      add-on purchase UI was never built — so no org can hold extra_slots
      unless one is written by hand or by a direct API call, and the only
      person who can make that call is a paying owner or admin of the org.
      Nothing is leaking right now.
  
      It is left as it is on purpose, because the fix is a PRICING decision
      rather than a defect to patch: an add-on could reasonably be sold as
      permanent extra capacity, or as capacity for one year like the pack it
      extends. Whoever builds the purchase UI has to answer that first. If the
      answer is per-year, extra_slots needs the same `years` treatment
      MsmePackConfig got, and lib/msme/packGrant.ts is the model for it. */
  const entitlement = resolvePackEntitlement(
    packRow?.config as MsmePackConfig | null | undefined,
    financialYear,
    (addonRow?.config as { extra_slots?: number } | null | undefined)?.extra_slots ?? 0,
  )

  const countedVendorIds = new Set<string>()

  // An unparseable year has no periods, so there is nothing to count against
  // it. Returning the free allowance unspent is the safe reading — it cannot
  // silently widen what anyone is entitled to.
  if (periodEnds.length) {
    // Paged: PostgREST truncates at 1000 rows without saying so, and two
    // periods of a 500-vendor firm already pass that.
    const { data: rows, error, truncated } = await fetchAllRows<{ vendor_id: string }>(
      (from, to) => admin
        .from('msme_declarations')
        .select('vendor_id')
        .eq('org_id', orgId)
        .in('period_end', periodEnds)
        .gte('email_count', 1)
        // vendor_id is not unique across the two periods, so id breaks the tie
        // and keeps paging from repeating one row while dropping another.
        .order('vendor_id', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
      { maxRows: MAX_DECLARATION_ROWS },
    )

    if (error) {
      // Fails open, as all three call sites did before. Logged loudly, because
      // in this state the gate is not gating.
      console.error(
        '[msme/slots] could not count used slots, treating as none used:',
        (error as { message?: string }).message ?? String(error),
      )
    }
    if (truncated) {
      console.error(
        `[msme/slots] hit the ${MAX_DECLARATION_ROWS}-row ceiling for ${orgId} ${financialYear} —`,
        'the slot count is low and the gate is too generous',
      )
    }
    for (const r of rows) countedVendorIds.add(r.vendor_id)
  }

  const slotsUsed = countedVendorIds.size
  return {
    entitlement,
    slotsUsed,
    slotsRemaining: Math.max(0, entitlement.vendorLimit - slotsUsed),
    countedVendorIds,
  }
}
