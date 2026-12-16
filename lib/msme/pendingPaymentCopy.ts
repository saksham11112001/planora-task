/**
 * Wording for the abandoned-checkout nudge.
 *
 * Imports nothing, so the money formatting and the copy can be tested without
 * React or a router — the amounts here are shown to a paying customer and a
 * wrong figure in a payment prompt is worse than no prompt at all.
 */

export interface PendingPayment {
  pack_tier:    string
  vendor_limit: number
  amount_paise: number
  is_addon:     boolean
}

export const TIER_NAME: Record<string, string> = {
  pack_25:         'Starter',
  pack_100:        'Growth',
  pack_250:        'Professional',
  pack_500:        'Business',
  pack_enterprise: 'Enterprise',
}

/** Paise to a readable rupee figure with Indian digit grouping (1,00,000).
 *
 *  Rounded to whole rupees: the paise on a GST-inclusive pack price are noise
 *  in a one-line prompt, and "₹20,059" reads as a price where "₹20,058.82"
 *  reads as a calculation. */
export function rupees(paise: number): string {
  // Guards a NaN or an Infinity from reaching the screen as "₹NaN". A missing
  // amount is better shown as nothing than as a broken number.
  if (!Number.isFinite(paise)) return '₹—'
  return '₹' + Math.round(paise / 100).toLocaleString('en-IN')
}

/** One line describing what was left unpaid. */
export function describePending(p: PendingPayment): string {
  if (p.is_addon) {
    return `${p.vendor_limit} extra vendor slots, ${rupees(p.amount_paise)} — still sitting in your basket.`
  }
  const name = TIER_NAME[p.pack_tier] ?? p.pack_tier
  return `Your ${name} pack (${p.vendor_limit} vendors) is one step from done — ${rupees(p.amount_paise)} unpaid.`
}

/** Suffix when more than one checkout was abandoned. */
export function moreSuffix(count: number): string {
  return count > 1 ? ` (+${count - 1} more unfinished)` : ''
}

/** The one worth finishing: most money attached. Does not mutate the input. */
export function mostValuable<T extends { amount_paise: number }>(list: readonly T[]): T | undefined {
  return [...list].sort((a, b) => b.amount_paise - a.amount_paise)[0]
}
