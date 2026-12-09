/**
 * How many vendor slots an org has used, and how many are left.
 *
 * WHY THIS EXISTS
 * ---------------
 * Three places computed this independently and identically:
 *
 *   - the vendor list        (app/api/msme/vendors)        — the meter the UI shows
 *   - bulk send              (app/api/msme/bulk-shoot)     — the batch gate
 *   - single send            (app/api/msme/vendors/[id]/shoot-email)
 *
 * All three ran the same query — vendors for this org with `email_count > 0`
 * — which counted slots over the org's whole LIFETIME. Packs, meanwhile, had
 * become an annual subscription. So renewing bought twelve more months of
 * access and not one new slot: a firm that had emailed 66 vendors still read
 * 66/250 the day after paying for a fresh year, and the meter kept climbing
 * across renewals until it hit the limit and sending stopped permanently.
 *
 * Scoping that query to the term is the fix, and it has to be done in one
 * place. Three copies of a billing rule drift, and two of these three are
 * gates rather than displays — so drift does not merely show the wrong
 * number, it lets sends through or blocks them.
 *
 * HOW THE TERM IS COUNTED
 * -----------------------
 * `last_emailed_at >= termStart` is exactly "emailed at least once during the
 * current term": all three send paths write `last_emailed_at` whenever they
 * write `email_count`, and the most recent send is inside the window
 * precisely when at least one send is. No need to read msme_email_log and
 * count distinct vendors.
 *
 * Soft-deleted vendors are deliberately still counted, as they always were. A
 * send made this term was made, and deleting the row afterwards does not give
 * the slot back — otherwise the allowance could be recycled indefinitely.
 *
 * On the free tier and on an expired pack `termStart` is null and the count
 * falls back to all time, which is the behaviour every caller had before.
 */
import {
  resolvePackEntitlement,
  type MsmePackConfig,
  type PackEntitlement,
} from './packs.ts'

/** Service-role client. Callers have already resolved org_id and gated. */
type Admin = { from: (t: string) => any }

export interface SlotUsage {
  entitlement:    PackEntitlement
  /** Vendors emailed within the current term (all time, if there is no term). */
  slotsUsed:      number
  /** Never negative: an org over its allowance has none left, not a deficit. */
  slotsRemaining: number
}

export async function getSlotUsage(admin: Admin, orgId: string): Promise<SlotUsage> {
  const [{ data: packRow }, { data: addonRow }] = await Promise.all([
    admin.from('org_feature_settings').select('config')
      .eq('org_id', orgId).eq('feature_key', 'msme_pack').maybeSingle(),
    admin.from('org_feature_settings').select('config')
      .eq('org_id', orgId).eq('feature_key', 'msme_addon_slots').maybeSingle(),
  ])

  const entitlement = resolvePackEntitlement(
    packRow?.config as MsmePackConfig | null | undefined,
    (addonRow?.config as { extra_slots?: number } | null | undefined)?.extra_slots ?? 0,
  )

  // A second round trip, not part of the batch above: the window cannot scope
  // the count until the pack has been read.
  const base = admin.from('msme_vendors')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', orgId)

  const { count, error } = await (
    entitlement.termStart
      ? base.gte('last_emailed_at', entitlement.termStart)
      : base.gt('email_count', 0)
  )

  if (error) {
    // Fails open, exactly as the three call sites did before (`?? 0`). Logged
    // rather than thrown so one unreadable count does not fail a whole bulk
    // send — but logged loudly, because in this state the gate is not gating.
    console.error('[msme/slots] could not count used slots, treating as 0:', error.message)
  }

  const slotsUsed = count ?? 0
  return {
    entitlement,
    slotsUsed,
    slotsRemaining: Math.max(0, entitlement.vendorLimit - slotsUsed),
  }
}
