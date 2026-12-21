import { createClient }      from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }  from '@/lib/supabase/admin'
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import { dbError }            from '@/lib/api-error'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { planCharge, getCountry } from '@/lib/locale/countries'

const PLAN_IDS: Record<string, string> = {
  starter:  process.env.RAZORPAY_STARTER_PLAN_ID  ?? '',
  pro:      process.env.RAZORPAY_PRO_PLAN_ID       ?? '',
  business: process.env.RAZORPAY_BUSINESS_PLAN_ID  ?? '',
}

// Prices used to live here as a fixed INR table while the billing page read
// its own per-country table from lib/locale/countries.ts. The two never
// agreed outside India: the page quoted an Australian firm A$115/mo and this
// route charged ₹2,499 + 18%. Both now read planCharge(), which reproduces
// every Indian amount to the paisa — pinned in tests/planCharge.test.ts.

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  const mb = await getApiOrgMembership(supabase, user.id, request, 'org_id, role, organisations(name, razorpay_customer_id, plan_tier)')
  if (!mb || !['owner','admin'].includes(mb.role)) return NextResponse.json({ error: 'Admins only' }, { status: 403 })

  const { plan_tier, billing_cycle, coupon_code } = await request.json()
  const cycle: 'monthly' | 'annual' = billing_cycle === 'annual' ? 'annual' : 'monthly'

  // ── What this org is charged, and in what ────────────────────────────────
  // Read before the coupon rules below, which depend on the currency.
  // PLAN_IDS is checked further down, in the one branch that needs it: those
  // are Razorpay Plan objects denominated in INR, and a non-Indian org never
  // reaches them.
  const priceDb = createAdminClient()
  const { data: orgLocaleRow } = await priceDb.from('org_settings')
    .select('locale').eq('org_id', mb.org_id).maybeSingle()
  const orgCountry = getCountry((orgLocaleRow as any)?.locale?.country).code

  const charge = planCharge(orgCountry, plan_tier, cycle)
  if (!charge) return NextResponse.json({ error: 'Invalid plan' }, { status: 400 })
  const planLabel = plan_tier.charAt(0).toUpperCase() + plan_tier.slice(1)

  const org       = mb.organisations as any
  const keyId     = process.env.RAZORPAY_KEY_ID    ?? ''
  const keySecret = process.env.RAZORPAY_KEY_SECRET ?? ''
  const auth      = Buffer.from(`${keyId}:${keySecret}`).toString('base64')

  // ── Validate discount coupon if provided ────────────────────────────────────
  let discountCoupon: {
    id: string; code: string; discount_type: string
    discount_percent?: number | null; discount_inr?: number | null
    uses_count: number; max_uses?: number | null
  } | null = null

  if (coupon_code) {
    const admin = createAdminClient()
    const { data: c } = await admin
      .from('coupons')
      .select('id, code, discount_type, discount_percent, discount_inr, uses_count, max_uses, expires_at, is_active')
      .eq('code', (coupon_code as string).trim().toUpperCase())
      .eq('is_active', true)
      .maybeSingle()

    if (!c) return NextResponse.json({ error: 'Invalid or expired coupon code' }, { status: 400 })
    if (c.expires_at && new Date(c.expires_at) < new Date())
      return NextResponse.json({ error: 'Coupon has expired' }, { status: 400 })
    if (c.max_uses != null && c.uses_count >= c.max_uses)
      return NextResponse.json({ error: 'Coupon has reached its usage limit' }, { status: 400 })

    // Confirm org hasn't already used it
    const { data: existing } = await admin
      .from('coupon_redemptions')
      .select('id')
      .eq('coupon_id', c.id)
      .eq('org_id', mb.org_id)
      .maybeSingle()
    if (existing) return NextResponse.json({ error: 'Your organisation has already used this coupon' }, { status: 400 })

    // A fixed-rupee coupon has no meaning on an AUD invoice, and treating
    // discount_inr as "500 of whatever currency this is" would be a
    // four-figure mistake made silently. Percentage coupons travel fine.
    if (c.discount_type === 'fixed_inr' && charge.currency !== 'INR') {
      return NextResponse.json({
        error: `Coupon ${c.code} is a rupee discount and cannot be applied to a ${charge.currency} subscription. Please ask support for a percentage coupon.`,
      }, { status: 400 })
    }

    if (c.discount_type === 'percent' || c.discount_type === 'fixed_inr') {
      discountCoupon = c
    }
  }

  try {
    // ── Create or reuse Razorpay customer ──────────────────────────────────────
    const admin = createAdminClient()
    let customerId = org?.razorpay_customer_id
    if (!customerId) {
      const custRes = await fetch('https://api.razorpay.com/v1/customers', {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: org?.name ?? 'Customer', email: user.email, fail_existing: 0 }),
      })
      const cust = await custRes.json()
      if (cust.id) {
        customerId = cust.id
        await admin.from('organisations').update({ razorpay_customer_id: customerId }).eq('id', mb.org_id)
      } else {
        const desc: string = cust?.error?.description ?? ''
        // "Customer already exists" — proceed without storing; order creation doesn't need customer ID
        if (!desc.toLowerCase().includes('already exists')) {
          console.error('[billing] Razorpay customer creation failed. HTTP status:', custRes.status, 'Response:', JSON.stringify(cust))
          const isAuth = custRes.status === 401 || desc.toLowerCase().includes('auth') || desc.toLowerCase().includes('key')
          return NextResponse.json({
            error: isAuth
              ? 'Payment gateway authentication failed. Please check Razorpay API keys in environment variables.'
              : 'Payment setup failed. Please try again or contact support.',
          }, { status: 502 })
        }
      }
    }

    // ── Discounted first-month order ───────────────────────────────────────────
    // When a percent/fixed_inr coupon is applied, charge the discounted amount
    // as a one-time order. Regular subscription billing starts from month 2.
    if (discountCoupon) {
      // One discounted MONTH, whichever cycle was picked — unchanged.
      const monthly   = planCharge(orgCountry, plan_tier, 'monthly')!
      const baseMinor = monthly.baseMinor
      let discountedMinor = baseMinor
      if (discountCoupon.discount_type === 'percent' && discountCoupon.discount_percent) {
        discountedMinor = Math.round(baseMinor * (1 - discountCoupon.discount_percent / 100))
      } else if (discountCoupon.discount_type === 'fixed_inr' && discountCoupon.discount_inr) {
        // Guarded above: this branch is only reachable when currency is INR.
        discountedMinor = Math.max(100, baseMinor - discountCoupon.discount_inr * 100)
      }
      // Tax-inclusive on the gateway; the UI shows the base price. taxRate is
      // 0 outside India, so this is the plain discounted amount there.
      const chargeableMinor = Math.round(discountedMinor * (1 + monthly.taxRate))

      const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount:   chargeableMinor,
          currency: monthly.currency,
          receipt:  `disc_${mb.org_id.slice(0, 8)}_${plan_tier}_${Date.now()}`,
          notes: {
            org_id:        mb.org_id,
            plan_tier,
            // Stamped so verify sizes the access window off the order rather
            // than off the request body — same reason plan_tier is here.
            billing_cycle: 'monthly',
            coupon_code:   discountCoupon.code,
            type:          'discounted_first_month',
          },
        }),
      })
      const order = await orderRes.json()
      if (!order.id) {
        console.error('[billing] Razorpay discounted order creation failed:', JSON.stringify(order))
        return NextResponse.json({ error: 'Payment session could not be created. Please try again.' }, { status: 502 })
      }

      return NextResponse.json({
        type:             'discounted_order',
        order_id:         order.id,
        amount:           chargeableMinor,
        original_amount:  baseMinor,
        currency:         monthly.currency,
        billing_cycle:    'monthly',
        autopay:          false,
        description:      `${planLabel} Plan — First month (discounted)`,
        key_id:           keyId,
        plan_tier,
        coupon_code:      discountCoupon.code,
        org_name:         org?.name ?? '',
        email:            user.email ?? '',
      })
    }

    // ── Annual: one-time order for full year ──────────────────────────────────
    if (cycle === 'annual') {
      const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount:   charge.amountMinor,
          currency: charge.currency,
          receipt:  `plan_${mb.org_id.slice(0, 8)}_${plan_tier}_annual_${Date.now()}`,
          notes: { org_id: mb.org_id, plan_tier, billing_cycle: 'annual', type: 'plan_upgrade' },
        }),
      })
      const order = await orderRes.json()
      if (!order.id) {
        console.error('[billing] Razorpay annual order creation failed:', JSON.stringify(order))
        return NextResponse.json({ error: 'Payment session could not be created. Please try again.' }, { status: 502 })
      }

      return NextResponse.json({
        type:          'discounted_order',
        order_id:      order.id,
        amount:        charge.amountMinor,
        currency:      charge.currency,
        billing_cycle: 'annual',
        autopay:       false,
        description:   `${planLabel} Plan — 12 months`,
        key_id:        keyId,
        plan_tier,
        org_name:      org?.name ?? '',
        email:         user.email ?? '',
      })
    }

    // ── Monthly, outside India: a one-time 30-day order ──────────────────
    //
    // Razorpay subscriptions bill against Plan objects, and ours were created
    // in INR — an AUD subscription cannot be raised against an INR plan. The
    // mandate rails underneath (e-mandate, UPI autopay, card-on-file) are
    // Indian too, so an overseas card could not hold the mandate even if the
    // plan matched. A plain order charges the right amount in the right
    // currency and works today; the cost is autopay, so the customer renews
    // from this page each month and verify grants 30 days at a time.
    //
    // Giving them autopay means creating one Razorpay Plan per currency and
    // wiring those ids in alongside PLAN_IDS. Until that exists, saying so
    // honestly beats a subscription call that fails at checkout.
    if (charge.currency !== 'INR') {
      const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount:   charge.amountMinor,
          currency: charge.currency,
          receipt:  `plan_${mb.org_id.slice(0, 8)}_${plan_tier}_monthly_${Date.now()}`,
          notes: { org_id: mb.org_id, plan_tier, billing_cycle: 'monthly', type: 'plan_upgrade' },
        }),
      })
      const order = await orderRes.json()
      if (!order.id) {
        console.error('[billing] Razorpay monthly order creation failed:', JSON.stringify(order))
        return NextResponse.json({ error: 'Payment session could not be created. Please try again.' }, { status: 502 })
      }

      return NextResponse.json({
        type:          'discounted_order',   // the client's one-time-order branch
        order_id:      order.id,
        amount:        charge.amountMinor,
        currency:      charge.currency,
        billing_cycle: 'monthly',
        autopay:       false,
        description:   `${planLabel} Plan — 1 month`,
        key_id:        keyId,
        plan_tier,
        org_name:      org?.name ?? '',
        email:         user.email ?? '',
      })
    }

    // ── Monthly, India: Razorpay Subscription (autopay) ───────────────────
    const planId = PLAN_IDS[plan_tier]
    if (!planId) return NextResponse.json({ error: 'Invalid plan' }, { status: 400 })

    const subBody: Record<string, any> = {
      plan_id:         planId,
      quantity:        1,
      total_count:     120,  // 10-year rolling window; effectively perpetual
      customer_notify: 1,
      notes:           { org_id: mb.org_id, plan_tier },
    }
    if (customerId) subBody.customer_id = customerId

    const subRes = await fetch('https://api.razorpay.com/v1/subscriptions', {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(subBody),
    })
    const sub = await subRes.json()
    if (!sub.id) {
      console.error('[billing] Razorpay subscription creation failed:', JSON.stringify(sub))
      return NextResponse.json({ error: 'Payment session could not be created. Please try again.' }, { status: 502 })
    }

    return NextResponse.json({
      type:            'subscription',
      subscription_id: sub.id,
      currency:        charge.currency,
      amount:          charge.amountMinor,
      billing_cycle:   'monthly',
      autopay:         true,
      description:     `${planLabel} Plan — Monthly`,
      key_id:          keyId,
      plan_tier,
      org_name:        org?.name ?? '',
      email:           user.email ?? '',
    })
  } catch (err: any) {
    return NextResponse.json(dbError(err, 'settings/billing'), { status: 500 })
  }
}
