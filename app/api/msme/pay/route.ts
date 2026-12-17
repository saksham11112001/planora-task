// MSME pack payment — creates a Razorpay order and verifies payment signature.
// On verification, upserts org_feature_settings with the pack config.

import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'
import {
  MSME_PACKS, getPackByTier, MSME_ADDON_PACKS,
  isValidFinancialYear, selectableFinancialYears,
} from '@/lib/msme/packs'
import { grantYearPack } from '@/lib/msme/packGrant'

/**
 * The financial year a purchase is for.
 *
 * Absent means the current one, so a bare API call still works. Anything
 * outside last/this/next year is refused rather than recorded: a pack filed
 * under '1999-00' would sit in the config for ever, entitling nobody.
 *
 * Client-supplied on both the order and the verify, and that is safe in a way
 * the tier is not. Tiers carry different prices, which is why there is a
 * tier-swap guard below; every year costs the same, so a mismatch between the
 * year ordered and the year verified cannot buy anything cheaply.
 */
function resolveFinancialYear(raw: unknown): string | null {
  const allowed = selectableFinancialYears(new Date().toISOString())
  if (raw === undefined || raw === null || raw === '') return allowed[1]
  return isValidFinancialYear(raw) && allowed.includes(raw) ? raw : null
}
import { sendInvoiceEmail }         from '@/lib/email/send'
import crypto                       from 'node:crypto'

const RZP_KEY_ID     = process.env.RAZORPAY_KEY_ID
const RZP_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET

// ── POST /api/msme/pay  { pack_tier }  → creates Razorpay order ───────────────
export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role, organisations(name)')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin'].includes(mb.role)) {
    return NextResponse.json({ error: 'Only owner/admin can initiate payments' }, { status: 403 })
  }

  const body = await req.json()
  const { pack_tier, addon_slots, coupon_code, financial_year } = body as {
    pack_tier?: string; addon_slots?: number; coupon_code?: string; financial_year?: string
  }

  const financialYear = resolveFinancialYear(financial_year)
  if (!financialYear) {
    return NextResponse.json({ error: 'Pick a financial year of last year, this year or next year' }, { status: 400 })
  }

  if (!RZP_KEY_ID || !RZP_KEY_SECRET) {
    return NextResponse.json({
      code: 'PAYMENT_NOT_CONFIGURED',
      message: 'Payment gateway is not yet configured. Contact support@upfloat.co to purchase a pack.',
    }, { status: 503 })
  }

  const orgId   = mb.org_id
  const orgName = (mb.organisations as any)?.name ?? 'Organisation'
  const basicAuth = Buffer.from(`${RZP_KEY_ID}:${RZP_KEY_SECRET}`).toString('base64')
  const admin   = createAdminClient()

  // Resolve coupon discount from DB (validates server-side)
  let discountPct   = 0
  let couponMonths  = 12   // months granted by a 100% coupon; 12 unless the coupon says otherwise
  if (coupon_code) {
    const { data: couponRow } = await admin
      .from('coupons')
      .select('id, discount_type, discount_percent, max_uses, uses_count, expires_at, is_active, one_time_use, plan_tier, duration_months')
      .eq('code', coupon_code.trim().toUpperCase())
      .eq('is_active', true)
      .maybeSingle()
    // plan_tier scopes a coupon to ONE pack. It was selected but never checked,
    // so a 100%-off code minted for the cheapest pack would have taken ₹29,999
    // off the Business pack just as happily. Any coupon carrying a plan_tier
    // now applies only to that exact tier — and never to an add-on order, which
    // has no pack_tier to match.
    const tierOk = !couponRow?.plan_tier || couponRow.plan_tier === pack_tier
    // 'free_plan' is 100% off the plan it names, for duration_months. Matches
    // /api/msme/coupon, which validates the code before this route charges for
    // it — the two must agree or a coupon accepted at the pricing modal would
    // be ignored at checkout and the buyer charged full price.
    const isFreePlan   = couponRow?.discount_type === 'free_plan'
    const effectivePct = isFreePlan ? 100 : couponRow?.discount_percent
    if (
      couponRow &&
      (isFreePlan || couponRow.discount_type === 'percent') &&
      effectivePct &&
      tierOk &&
      !(couponRow.expires_at && new Date(couponRow.expires_at) < new Date()) &&
      !(couponRow.max_uses != null && (couponRow.uses_count ?? 0) >= couponRow.max_uses)
    ) {
      /* One redemption per org — always, for a 100% coupon.

          The one_time_use flag was the whole control here, and leaving it as
          the whole control stopped being safe when packs became per-year. A
          redemption used to extend a rolling term, so redeeming twice bought
          nothing the first redemption had not already given. Now it buys a
          DIFFERENT FINANCIAL YEAR, so a reusable 100% code is worth one free
          year every time it is entered.

          An admin wanting to give a firm two years says so with
          duration_months, which grants consecutive years below. Nobody mints
          a free-pack code meaning "and again whenever they like", so this
          treats the flag as set rather than making the giveaway opt-out.

          Paid coupons are untouched: a percentage off still has money
          attached, and reusing one is a discount, not a gift. */
      const giveaway = effectivePct >= 100
      let alreadyUsed = false
      if (couponRow.one_time_use || giveaway) {
        const { data: ex } = await admin.from('coupon_redemptions').select('id').eq('coupon_id', couponRow.id).eq('org_id', orgId).maybeSingle()
        alreadyUsed = !!ex
      }
      if (!alreadyUsed) {
        discountPct  = effectivePct
        couponMonths = couponRow.duration_months ?? 12
      }
    }
  }

  // ── Add-on order ──────────────────────────────────────────────────────────
  if (addon_slots !== undefined) {
    const addonPack = MSME_ADDON_PACKS.find(a => a.slots === addon_slots)
    if (!addonPack) return NextResponse.json({ error: 'Invalid addon_slots value' }, { status: 400 })

    const basePaise      = addonPack.price_paise
    const chargeablePaise = Math.round(basePaise * 1.18 * (1 - discountPct / 100))

    const orderRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${basicAuth}` },
      body: JSON.stringify({
        amount:   chargeablePaise,
        currency: 'INR',
        receipt:  `msme_addon_${orgId.slice(0, 8)}_${addon_slots}_${Date.now()}`,
        notes:    { org_id: orgId, order_type: 'addon', addon_slots: String(addon_slots), org_name: orgName },
      }),
    })
    if (!orderRes.ok) {
      const errBody = await orderRes.json().catch(() => ({}))
      return NextResponse.json({ error: (errBody as any).error?.description ?? 'Order creation failed' }, { status: 500 })
    }
    const order = await orderRes.json()

    await admin.from('msme_pack_payments').upsert(
      {
        org_id:           orgId,
        pack_tier:        `addon_${addon_slots}`,
        vendor_limit:     addon_slots,
        // Store what Razorpay actually charges (GST + any coupon), matching the
        // pack flow. Storing the ex-GST base here made addon invoices and
        // partner commission disagree with the real payment.
        amount_paise:     chargeablePaise,
        gateway:          'razorpay',
        gateway_order_id: order.id,
        status:           'pending',
      },
      { onConflict: 'gateway_order_id' }
    )

    return NextResponse.json({
      gateway:    'razorpay',
      order_id:   order.id,
      amount:     chargeablePaise,
      key_id:     RZP_KEY_ID,
      order_type: 'addon',
      addon_slots,
      org_name:   orgName,
      email:      user.email ?? '',
    })
  }

  // ── Pack upgrade order ────────────────────────────────────────────────────
  if (!pack_tier) return NextResponse.json({ error: 'pack_tier required' }, { status: 400 })

  const pack = getPackByTier(pack_tier)
  if (pack.tier === 'free') {
    return NextResponse.json({ error: 'Free tier does not require payment' }, { status: 400 })
  }
  if (pack.tier === 'pack_enterprise') {
    return NextResponse.json({ error: 'Enterprise plans are not purchasable online. Contact support@upfloat.co.' }, { status: 400 })
  }

  const { price_paise: basePaise, label: packLabel, vendor_limit: vendorLimit } = pack
  const chargeablePaise = Math.round(basePaise * 1.18 * (1 - discountPct / 100))

  // ── 100% coupon → skip Razorpay, activate pack directly ──────────────────
  if (discountPct >= 100) {
    const paidAt = new Date().toISOString()

    // A coupon's duration_months becomes a number of CONSECUTIVE financial
    // years, rounded up, so a 24-month coupon still grants two years' worth.
    // Dropping the field and granting a single year would have quietly halved
    // every coupon written for longer than twelve months.
    //
    // Deliberately not clamped to selectableFinancialYears: that list bounds
    // what a buyer may PICK, so a typo cannot be recorded against 1999-00. A
    // grant the firm has already been promised is a different thing, and a
    // multi-year coupon has to be able to reach past next year to honour it.
    // Capped. duration_months is admin-entered free text as far as this code
    // is concerned, and an accidental 1200 would write a hundred years into
    // the org's config — every one of them a real entitlement nobody meant to
    // give. Three covers last year, this year and next, which is the whole
    // range a buyer can even select.
    const MAX_COUPON_YEARS = 3
    const yearsGranted = Math.min(MAX_COUPON_YEARS, Math.max(1, Math.ceil(couponMonths / 12)))
    const grantStart   = Number(financialYear.slice(0, 4))
    for (let i = 0; i < yearsGranted; i++) {
      const y  = grantStart + i
      const fy = `${y}-${String((y + 1) % 100).padStart(2, '0')}`
      await grantYearPack(admin, orgId, fy, { tier: pack_tier, vendor_limit: vendorLimit }, paidAt)
    }
    await admin.from('msme_pack_payments').insert({
      org_id: orgId, pack_tier, vendor_limit: vendorLimit,
      amount_paise: 0, gateway: 'free_coupon', status: 'paid', paid_at: paidAt,
    })
    // Record coupon redemption
    if (coupon_code) {
      const { data: couponRow } = await admin.from('coupons').select('id, uses_count')
        .eq('code', coupon_code.trim().toUpperCase()).maybeSingle()
      if (couponRow) {
        await admin.from('coupon_redemptions').upsert(
          { coupon_id: couponRow.id, org_id: orgId },
          { onConflict: 'coupon_id,org_id' }
        )
        await admin.from('coupons').update({ uses_count: (couponRow.uses_count ?? 0) + 1 }).eq('id', couponRow.id)
      }
    }
    return NextResponse.json({ free_grant: true, pack_tier, vendor_limit: vendorLimit })
  }

  const orderRes  = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Basic ${basicAuth}` },
    body: JSON.stringify({
      amount:   chargeablePaise,
      currency: 'INR',
      receipt:  `msme_${orgId.slice(0, 8)}_${pack_tier}_${Date.now()}`,
      // financial_year rides on the order so the webhook knows which year was
      // bought without having to trust anything the browser sends it.
      notes:    { org_id: orgId, pack_tier, org_name: orgName, financial_year: financialYear, ...(coupon_code && discountPct > 0 ? { coupon_code: coupon_code.trim().toUpperCase() } : {}) },
    }),
  })
  if (!orderRes.ok) {
    const errBody = await orderRes.json().catch(() => ({}))
    return NextResponse.json({ error: (errBody as any).error?.description ?? 'Order creation failed' }, { status: 500 })
  }
  const order = await orderRes.json()

  await admin.from('msme_pack_payments').upsert(
    {
      org_id:           orgId,
      pack_tier,
      vendor_limit:     vendorLimit,
      amount_paise:     chargeablePaise,  // actual charged amount (includes GST + coupon discount)
      gateway:          'razorpay',
      gateway_order_id: order.id,
      status:           'pending',
    },
    { onConflict: 'gateway_order_id' }
  )

  return NextResponse.json({
    gateway:  'razorpay',
    order_id: order.id,
    amount:   chargeablePaise,
    key_id:   RZP_KEY_ID,
    pack_tier,
    org_name: orgName,
    email:    user.email ?? '',
  })
}

// ── PUT /api/msme/pay  { pack_tier, razorpay_order_id, razorpay_payment_id, razorpay_signature }
//     Verify Razorpay signature → activate pack ───────────────────────────────
export async function PUT(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })

  const { pack_tier, addon_slots, razorpay_order_id, razorpay_payment_id, razorpay_signature, financial_year } = await req.json()

  const financialYear = resolveFinancialYear(financial_year)
  if (!financialYear) {
    return NextResponse.json({ error: 'Pick a financial year of last year, this year or next year' }, { status: 400 })
  }

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
  }
  if (!pack_tier && addon_slots === undefined) {
    return NextResponse.json({ error: 'pack_tier or addon_slots required' }, { status: 400 })
  }
  if (!RZP_KEY_SECRET) {
    return NextResponse.json({ error: 'Payment gateway not configured' }, { status: 503 })
  }

  // Verify Razorpay signature
  const expectedSig = crypto
    .createHmac('sha256', RZP_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex')

  const sigBuf = Buffer.from(razorpay_signature, 'hex')
  const expBuf = Buffer.from(expectedSig, 'hex')
  const sigValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)
  if (!sigValid) {
    return NextResponse.json({ error: 'Payment verification failed — invalid signature' }, { status: 400 })
  }

  const paidAt = new Date().toISOString()
  const admin  = createAdminClient()

  // ── Add-on verification ───────────────────────────────────────────────────
  if (addon_slots !== undefined) {
    // Verify the order belongs to this org and wasn't already processed
    const { data: addonPayment } = await admin
      .from('msme_pack_payments')
      .select('id, org_id, status, amount_paise, pack_tier')
      .eq('gateway_order_id', razorpay_order_id)
      .maybeSingle()
    if (!addonPayment) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 })
    }
    if (addonPayment.org_id !== mb.org_id) {
      return NextResponse.json({ error: 'Order does not belong to your organisation' }, { status: 403 })
    }
    // Prevent tier-swap: verify the order was actually for this addon size
    if (addonPayment.pack_tier !== `addon_${addon_slots}`) {
      return NextResponse.json({ error: 'Addon slots do not match the original order' }, { status: 400 })
    }
    // Idempotency: already processed
    if (addonPayment.status === 'paid') {
      const { data: existingSlots } = await admin
        .from('org_feature_settings').select('config')
        .eq('org_id', mb.org_id).eq('feature_key', 'msme_addon_slots').maybeSingle()
      const extra: number = (existingSlots?.config as any)?.extra_slots ?? 0
      return NextResponse.json({ ok: true, addon_slots_added: addon_slots, extra_slots: extra })
    }

    const { data: existing } = await admin
      .from('org_feature_settings').select('config')
      .eq('org_id', mb.org_id).eq('feature_key', 'msme_addon_slots').maybeSingle()
    const currentExtra: number = (existing?.config as any)?.extra_slots ?? 0
    await admin.from('org_feature_settings').upsert(
      { org_id: mb.org_id, feature_key: 'msme_addon_slots', is_enabled: true, config: { extra_slots: currentExtra + addon_slots } },
      { onConflict: 'org_id,feature_key' }
    )
    await admin.from('msme_pack_payments').upsert(
      {
        org_id:             mb.org_id,
        pack_tier:          `addon_${addon_slots}`,
        vendor_limit:       addon_slots,
        amount_paise:       addonPayment.amount_paise ?? 0,
        gateway:            'razorpay',
        gateway_order_id:   razorpay_order_id,
        gateway_payment_id: razorpay_payment_id,
        status:             'paid',
        paid_at:            paidAt,
      },
      { onConflict: 'gateway_order_id' }
    )
    return NextResponse.json({ ok: true, addon_slots_added: addon_slots, extra_slots: currentExtra + addon_slots })
  }

  // ── Pack upgrade verification ─────────────────────────────────────────────
  const pack = getPackByTier(pack_tier)
  if (pack.tier === 'free') {
    return NextResponse.json({ error: 'Cannot downgrade to free tier via payment verification' }, { status: 400 })
  }
  if (pack.tier === 'pack_enterprise') {
    return NextResponse.json({ error: 'Enterprise plans are not purchasable online' }, { status: 400 })
  }

  // Verify the order belongs to this org (prevents cross-org replay)
  const { data: packPayment } = await admin
    .from('msme_pack_payments')
    .select('id, org_id, status, amount_paise, pack_tier')
    .eq('gateway_order_id', razorpay_order_id)
    .maybeSingle()
  if (!packPayment) {
    return NextResponse.json({ error: 'Order not found' }, { status: 404 })
  }
  if (packPayment.org_id !== mb.org_id) {
    return NextResponse.json({ error: 'Order does not belong to your organisation' }, { status: 403 })
  }
  // Prevent tier-swap attack: verify request pack_tier matches what was actually ordered
  if (packPayment.pack_tier !== pack_tier) {
    return NextResponse.json({ error: 'Pack tier does not match the original order' }, { status: 400 })
  }

  // Idempotency: if this payment was already processed, return success without re-activating
  const { data: alreadyPaid } = await admin
    .from('msme_pack_payments')
    .select('id')
    .eq('gateway_payment_id', razorpay_payment_id)
    .eq('status', 'paid')
    .maybeSingle()
  if (alreadyPaid) return NextResponse.json({ ok: true, pack_tier, vendor_limit: pack.vendor_limit })

  await grantYearPack(
    admin, mb.org_id, financialYear,
    { tier: pack_tier, vendor_limit: pack.vendor_limit }, paidAt,
  )

  await admin.from('msme_pack_payments').upsert(
    {
      org_id:             mb.org_id,
      pack_tier,
      vendor_limit:       pack.vendor_limit,
      // What Razorpay ACTUALLY charged — read back from the pending row this
      // order created (base + 18% GST, less any coupon). Writing
      // pack.price_paise here instead overwrote that with the ex-GST list
      // price, so the stored figure disagreed with the money collected AND
      // with the webhook, which writes the real payment amount — whichever of
      // the two landed last won. Partner commission is derived from this
      // column, so the discrepancy was payable. Matches the add-on path above,
      // which was already fixed for exactly this reason.
      amount_paise:       packPayment.amount_paise ?? Math.round(pack.price_paise * 1.18),
      gateway:            'razorpay',
      gateway_order_id:   razorpay_order_id,
      gateway_payment_id: razorpay_payment_id,
      status:             'paid',
      paid_at:            paidAt,
    },
    { onConflict: 'gateway_order_id' }
  )

  // Send tax invoice email (best-effort)
  try {
    const [{ data: gstRow }, { data: orgRow }] = await Promise.all([
      admin.from('org_feature_settings').select('config')
        .eq('org_id', mb.org_id).eq('feature_key', 'billing_gst').maybeSingle(),
      admin.from('organisations').select('name').eq('id', mb.org_id).maybeSingle(),
    ])
    const gstDetails    = gstRow?.config as any ?? null
    const orgName       = orgRow?.name ?? ''
    // Use the actual amount_paise from the order record (includes coupon discount + GST)
    const actualAmountPaise = packPayment.amount_paise ?? Math.round(pack.price_paise * 1.18)
    const invoiceNum    = `INV-${new Date().toISOString().slice(0,10).replace(/-/g,'')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`

    await sendInvoiceEmail({
      invoiceNumber:   invoiceNum,
      invoiceDate:     new Date().toISOString().slice(0, 10),
      customerEmail:   user.email!,
      orgName,
      gstDetails,
      itemDescription: `MSME Tracker — ${pack.label} Pack (${pack.vendor_limit} vendors)`,
      amountPaise:     actualAmountPaise,
      paymentId:       razorpay_payment_id,
    })
  } catch { /* never block payment success */ }

  return NextResponse.json({ ok: true, pack_tier, vendor_limit: pack.vendor_limit })
}
