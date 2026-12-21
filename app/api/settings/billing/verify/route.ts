// POST /api/settings/billing/verify
// Called after a discounted first-month Razorpay order is paid.
// Verifies signature → activates plan → records coupon redemption.

import { createClient }       from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }  from '@/lib/supabase/admin'
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import { createHmac }         from 'node:crypto'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { sendInvoiceEmail }   from '@/lib/email/send'
import { readPlanNotes, readPaidAmount, razorpayLookupUrl } from '@/lib/billing/planNotes'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb || !['owner', 'admin'].includes(mb.role))
    return NextResponse.json({ error: 'Admins only' }, { status: 403 })

  const {
    razorpay_order_id, razorpay_payment_id, razorpay_signature,
    razorpay_subscription_id,
    plan_tier, coupon_code, billing_cycle,
    amount_paise,
  } = await req.json()

  if (!razorpay_payment_id || !razorpay_signature || !plan_tier)
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })

  const isSubscription = !!razorpay_subscription_id

  if (!isSubscription && !razorpay_order_id)
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })

  // Verify Razorpay HMAC signature
  // Subscription: HMAC(payment_id|subscription_id)  Order: HMAC(order_id|payment_id)
  const keySecret = process.env.RAZORPAY_KEY_SECRET ?? ''
  const sigPayload = isSubscription
    ? `${razorpay_payment_id}|${razorpay_subscription_id}`
    : `${razorpay_order_id}|${razorpay_payment_id}`
  const expected  = createHmac('sha256', keySecret)
    .update(sigPayload)
    .digest('hex')
  if (expected !== razorpay_signature)
    return NextResponse.json({ error: 'Invalid payment signature' }, { status: 400 })

  const admin = createAdminClient()

  // ── What this payment was ACTUALLY for ─────────────────────────────────────
  // The signature above proves a payment happened. It says nothing about which
  // plan that payment bought, so `plan_tier` from the request body is not
  // evidence of anything — paying for starter and posting back 'business' used
  // to upgrade the org outright. Read the tier back out of the Razorpay
  // object's notes instead: we stamped it there at order-creation time and the
  // browser never touches that copy. See lib/billing/planNotes.ts.
  const lookupUrl = razorpayLookupUrl({
    orderId:        razorpay_order_id,
    subscriptionId: razorpay_subscription_id,
  })
  if (!lookupUrl)
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })

  const rzpAuth = Buffer.from(
    `${process.env.RAZORPAY_KEY_ID ?? ''}:${keySecret}`,
  ).toString('base64')

  // Retried once: a transient blip reaching Razorpay must not be the reason a
  // genuine payment goes unverified. If it still fails we refuse rather than
  // falling back to the client's claim — falling back IS the bug. The payment
  // is captured either way, and the log line below carries everything needed to
  // activate it by hand.
  let entity: unknown = null
  for (let attempt = 0; attempt < 2 && entity === null; attempt++) {
    try {
      const res = await fetch(lookupUrl, { headers: { Authorization: `Basic ${rzpAuth}` } })
      if (res.ok) entity = await res.json()
    } catch { /* fall through to the retry, then to the refusal below */ }
  }

  const paidFor = readPlanNotes(entity)
  if (!paidFor) {
    console.error('[billing/verify] could not confirm what this payment bought — plan NOT activated', {
      payment_id:      razorpay_payment_id,
      order_id:        razorpay_order_id ?? null,
      subscription_id: razorpay_subscription_id ?? null,
      org_id:          mb.org_id,
    })
    return NextResponse.json({
      error: 'Your payment went through, but we could not confirm which plan it was for, so we have not activated it yet. Please contact support@upfloat.co — you will not be charged again.',
    }, { status: 502 })
  }

  // Cross-org replay: a real signature from another org's order must not
  // upgrade this one. The route never checked this before either.
  if (paidFor.orgId !== mb.org_id)
    return NextResponse.json({ error: 'This payment belongs to a different organisation' }, { status: 403 })

  // Authoritative from here down — every write and the invoice use planTier,
  // never the request body. A mismatch means the browser sent something other
  // than what it ordered, which is worth knowing about, but the payment is real
  // so we activate what was actually bought rather than rejecting it.
  const planTier = paidFor.planTier
  if (plan_tier !== planTier) {
    console.warn('[billing/verify] client plan_tier did not match the order', {
      claimed: plan_tier, actual: planTier,
      payment_id: razorpay_payment_id, org_id: mb.org_id,
    })
  }

  // Idempotency: if this payment_id was already processed, return success without re-activating
  const { data: existing } = await admin
    .from('billing_events')
    .select('id')
    .eq('payment_id', razorpay_payment_id)
    .maybeSingle()
  if (existing) return NextResponse.json({ success: true, plan_tier: planTier })

  // How long this buys, taken from the ORDER rather than the request body.
  // The body was the only source before, which is the plan-tier hole in
  // another shape: pay for one month, post back billing_cycle:'annual', get
  // 365 days. Orders raised from now on carry the cycle in their notes; an
  // order already in flight when this deployed carries nothing, so those fall
  // back to the claim and say so in the log.
  const paidCycle = paidFor.billingCycle
  if (!isSubscription && paidCycle === null) {
    console.warn('[billing/verify] order carries no billing_cycle — trusting the client', {
      claimed: billing_cycle, payment_id: razorpay_payment_id, org_id: mb.org_id,
    })
  } else if (!isSubscription && paidCycle !== billing_cycle) {
    console.warn('[billing/verify] client billing_cycle did not match the order', {
      claimed: billing_cycle, actual: paidCycle,
      payment_id: razorpay_payment_id, org_id: mb.org_id,
    })
  }
  const effectiveCycle = paidCycle ?? billing_cycle

  // Access duration: subscriptions are perpetual (managed via webhook); one-time orders get 365 or 30 days
  const orgUpdate: Record<string, any> = { plan_tier: planTier, status: 'active' }
  if (isSubscription) {
    orgUpdate.subscription_id = razorpay_subscription_id
    // trial_ends_at is intentionally not set for subscriptions — webhook handles renewal
  } else {
    const daysAccess = effectiveCycle === 'annual' ? 365 : 30
    orgUpdate.trial_ends_at = new Date(Date.now() + daysAccess * 24 * 60 * 60 * 1000).toISOString()
  }
  await admin.from('organisations').update(orgUpdate).eq('id', mb.org_id)

  // Log billing event
  await admin.from('billing_events').insert({
    org_id:      mb.org_id,
    event_type:  isSubscription ? 'subscription.first_payment' : 'discounted_order.paid',
    payment_id:  razorpay_payment_id,
    status:      'paid',
    raw_payload: isSubscription
      ? { subscription_id: razorpay_subscription_id, plan_tier: planTier }
      : { order_id: razorpay_order_id, plan_tier: planTier, coupon_code },
  })

  // Record coupon redemption if a discount coupon was used
  if (coupon_code) {
    const { data: coupon } = await admin
      .from('coupons')
      .select('id, uses_count, max_uses')
      .eq('code', (coupon_code as string).toUpperCase())
      .maybeSingle()

    if (coupon) {
      // Atomic increment: optimistic lock prevents race condition if two payments
      // somehow complete simultaneously for the same coupon.
      await admin.from('coupons')
        .update({ uses_count: (coupon.uses_count ?? 0) + 1 })
        .eq('id', coupon.id)
        .eq('uses_count', coupon.uses_count)

      // DB unique constraint on (coupon_id, org_id) handles duplicate prevention
      await admin.from('coupon_redemptions').insert({
        coupon_id: coupon.id,
        org_id:    mb.org_id,
      }).select().maybeSingle() // ignore duplicate errors gracefully
    }
  }

  // Send tax invoice email (best-effort — never block payment success)
  try {
    const [{ data: gstRow }, { data: orgRow }, { data: localeRow }] = await Promise.all([
      admin.from('org_feature_settings').select('config')
        .eq('org_id', mb.org_id).eq('feature_key', 'billing_gst').maybeSingle(),
      admin.from('organisations').select('name').eq('id', mb.org_id).maybeSingle(),
      admin.from('org_settings').select('locale').eq('org_id', mb.org_id).maybeSingle(),
    ])
    const gstDetails = gstRow?.config as any ?? null
    const orgName    = orgRow?.name ?? ''
    const country    = (localeRow as any)?.locale?.country ?? 'IN'
    const planLabel  = `upFloat ${planTier.charAt(0).toUpperCase() + planTier.slice(1)} Plan`
    const cycle      = isSubscription ? 'Monthly (autopay)' : effectiveCycle === 'annual' ? 'Annual' : 'Monthly'

    // What Razorpay recorded, not what the page posted. The invoice is a
    // financial record and it was being built from a number the browser
    // supplied. Subscriptions carry no amount, so those still fall back.
    const paid = readPaidAmount(entity)
    const invoiceNum = `INV-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${Math.random().toString(36).slice(2,8).toUpperCase()}`

    await sendInvoiceEmail({
      invoiceNumber:   invoiceNum,
      invoiceDate:     new Date().toISOString().slice(0, 10),
      customerEmail:   user.email!,
      orgName,
      gstDetails,
      itemDescription: `${planLabel} — ${cycle}`,
      amountPaise:     paid?.amountMinor ?? amount_paise ?? 0,
      countryCode:     country,
      paymentId:       razorpay_payment_id,
    })
  } catch { /* invoice failure must never block the payment success response */ }

  return NextResponse.json({ success: true, plan_tier: planTier })
}
