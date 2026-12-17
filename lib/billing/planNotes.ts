/**
 * Reading the plan a payment was actually FOR, out of a Razorpay order or
 * subscription.
 *
 * THE BUG THIS CLOSES
 * -------------------
 * /api/settings/billing/verify took `plan_tier` from the request body and
 * wrote it straight onto the org. The Razorpay signature it checks is
 * HMAC(order_id|payment_id) (or payment_id|subscription_id) — it proves that a
 * payment HAPPENED, not what it was for. So an owner could order `starter`
 * annual (₹9,588), pay it for real, then post the genuine order id, payment id
 * and signature back with `plan_tier: 'business'`. Every check passed and the
 * org was upgraded to the ₹47,988 tier.
 *
 * The intended tier was never actually missing: all three order-creation
 * branches in app/api/settings/billing/route.ts already stamp
 * `notes: { org_id, plan_tier, … }` onto the Razorpay object. Razorpay echoes
 * those notes back, and the browser never touches that copy — so it is the one
 * trustworthy statement of what was bought. The verify route simply never read
 * it back. This module does the reading.
 *
 * Same shape as the MSME pack flow, which already refuses a tier-swap by
 * comparing against a server-side record (app/api/msme/pay/route.ts, "Prevent
 * tier-swap attack"). This is that guard, for plans.
 *
 * Import-free on purpose, so it is testable under bare `node --test` without
 * the `@/` alias.
 */

/** The only tiers a paid plan may be set to. Mirrors PLAN_IDS in the billing route. */
export const VALID_PLAN_TIERS = ['starter', 'pro', 'business'] as const

export type PlanTier = (typeof VALID_PLAN_TIERS)[number]

export function isValidPlanTier(value: unknown): value is PlanTier {
  return typeof value === 'string' && (VALID_PLAN_TIERS as readonly string[]).includes(value)
}

export interface PlanNotes {
  orgId:    string
  planTier: PlanTier
}

/**
 * Pull `{ org_id, plan_tier }` out of a Razorpay order or subscription, as
 * returned by GET /v1/orders/:id or GET /v1/subscriptions/:id.
 *
 * Returns null when the entity carries no usable notes — an unparseable body,
 * a missing `notes` object, a blank org_id, or a plan_tier that is not one of
 * ours. Callers MUST treat null as "cannot confirm what was paid for" and
 * refuse, never as "fall back to what the client said" — falling back is the
 * bug this module exists to close.
 *
 * Razorpay note values are always strings over the wire; anything else means
 * we are not looking at an object we created.
 */
export function readPlanNotes(entity: unknown): PlanNotes | null {
  if (!entity || typeof entity !== 'object') return null

  const notes = (entity as { notes?: unknown }).notes
  if (!notes || typeof notes !== 'object') return null

  const rawOrgId   = (notes as { org_id?: unknown }).org_id
  const rawPlanTier = (notes as { plan_tier?: unknown }).plan_tier

  if (typeof rawOrgId !== 'string') return null
  const orgId = rawOrgId.trim()
  if (!orgId) return null

  if (!isValidPlanTier(rawPlanTier)) return null

  return { orgId, planTier: rawPlanTier }
}

/**
 * Which Razorpay endpoint holds the authoritative notes for this payment.
 * Subscriptions carry their notes on the subscription; one-time plan orders
 * (discounted first month, annual) carry them on the order.
 */
export function razorpayLookupUrl(ids: {
  orderId?: string | null
  subscriptionId?: string | null
}): string | null {
  if (ids.subscriptionId) {
    return `https://api.razorpay.com/v1/subscriptions/${encodeURIComponent(ids.subscriptionId)}`
  }
  if (ids.orderId) {
    return `https://api.razorpay.com/v1/orders/${encodeURIComponent(ids.orderId)}`
  }
  return null
}
