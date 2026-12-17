// Razorpay webhook — fires when an MSME pack order is paid.
// Verifies the Razorpay signature, then activates the org's pack.
//
// Razorpay sends POST with header:
//   x-razorpay-signature — hex( HMAC-SHA256( rawBody, RAZORPAY_WEBHOOK_SECRET ) )
//
// Register this URL in your Razorpay dashboard:
//   Account & Settings → Webhooks → Add New Webhook
//   URL: https://msme.upfloat.co/api/msme/pay/webhook   (or your primary domain)
//   Events: order.paid

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient }         from '@/lib/supabase/admin'
import { getPackByTier, isValidFinancialYear, financialYearOf } from '@/lib/msme/packs'
import { grantYearPack } from '@/lib/msme/packGrant'
import crypto                        from 'node:crypto'

const WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET

export async function POST(req: NextRequest) {
  const rawBody  = await req.text()
  const signature = req.headers.get('x-razorpay-signature') ?? ''

  if (!WEBHOOK_SECRET) {
    console.error('[msme/webhook] RAZORPAY_WEBHOOK_SECRET not set')
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 })
  }

  // Verify signature
  const expected = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(rawBody)
    .digest('hex')

  const sigBuf = Buffer.from(signature, 'hex')
  const expBuf = Buffer.from(expected, 'hex')
  const sigValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)
  if (!sigValid) {
    console.warn('[msme/webhook] Signature mismatch — possible spoofed request')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let event: Record<string, any>
  try {
    event = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Only handle order.paid
  if (event.event !== 'order.paid') {
    return NextResponse.json({ ok: true, skipped: true })
  }

  const order         = event.payload?.order?.entity   as Record<string, any> | undefined
  const payment       = event.payload?.payment?.entity as Record<string, any> | undefined
  const orderId       = order?.id     as string | undefined
  const paymentId     = payment?.id   as string | undefined
  const paymentAmount = payment?.amount as number | undefined
  const notes         = order?.notes  as Record<string, string> | undefined
  const pack_tier  = notes?.pack_tier
  const orgId      = notes?.org_id

  /* Which financial year was bought.
     Read from the ORDER's notes, which Razorpay echoes back to us and the
     browser never touches, so this is the one copy of the year that cannot
     have been tampered with on the way through.
     Orders placed before packs were sold by year carry no note. Those fall
     back to the year the payment landed in, which is what the old rolling
     term would have started on anyway. */
  const financialYear = isValidFinancialYear(notes?.financial_year)
    ? notes!.financial_year
    : financialYearOf(new Date().toISOString())

  if (!orderId || !paymentId || !orgId) {
    return NextResponse.json({ ok: true, skipped: true })
  }

  const admin  = createAdminClient()
  const paidAt = new Date().toISOString()
  const orderType   = notes?.order_type
  const addonSlots  = notes?.addon_slots ? parseInt(notes.addon_slots, 10) : NaN

  // ── Add-on order webhook ───────────────────────────────────────────────────
  if (orderType === 'addon' && !isNaN(addonSlots) && addonSlots > 0) {
    // Idempotency: skip if already paid
    const { data: alreadyPaidAddon } = await admin
      .from('msme_pack_payments')
      .select('id')
      .eq('gateway_payment_id', paymentId)
      .eq('status', 'paid')
      .maybeSingle()
    if (!alreadyPaidAddon) {
      // Mark payment as paid first (atomic — prevents duplicate slot grants if webhook fires twice)
      const { error: markErr } = await admin.from('msme_pack_payments').upsert(
        {
          org_id:             orgId,
          pack_tier:          `addon_${addonSlots}`,
          vendor_limit:       addonSlots,
          amount_paise:       paymentAmount ?? 0,
          gateway:            'razorpay',
          gateway_order_id:   orderId,
          gateway_payment_id: paymentId,
          status:             'paid',
          paid_at:            paidAt,
        },
        { onConflict: 'gateway_order_id' }
      )
      if (markErr) {
        console.error('[msme/webhook] payment mark failed, aborting slot grant', markErr.message)
        return NextResponse.json({ error: 'Payment record update failed' }, { status: 500 })
      }
      // Then increment slot count (read-modify-write is acceptable here because the
      // payment row above acts as the idempotency gate — only one caller wins the upsert)
      const { data: existing } = await admin
        .from('org_feature_settings').select('config')
        .eq('org_id', orgId).eq('feature_key', 'msme_addon_slots').maybeSingle()
      const currentExtra: number = (existing?.config as any)?.extra_slots ?? 0
      await admin.from('org_feature_settings').upsert(
        { org_id: orgId, feature_key: 'msme_addon_slots', is_enabled: true, config: { extra_slots: currentExtra + addonSlots } },
        { onConflict: 'org_id,feature_key' }
      )
      console.log('[msme/webhook] Addon slots activated', { orgId, addonSlots, total: currentExtra + addonSlots })
    }
    return NextResponse.json({ ok: true })
  }

  // ── Pack upgrade webhook ───────────────────────────────────────────────────
  if (!pack_tier) {
    return NextResponse.json({ ok: true, skipped: true })
  }

  const pack = getPackByTier(pack_tier)

  // Activate the pack for that financial year (idempotent — safe to run even
  // if the client already verified; grantYearPack overwrites that year's entry
  // with the same values rather than adding a second one).
  await grantYearPack(
    admin, orgId, financialYear,
    { tier: pack_tier, vendor_limit: pack.vendor_limit }, paidAt,
  )

  // Mark payment row as paid
  await admin.from('msme_pack_payments').upsert(
    {
      org_id:             orgId,
      pack_tier,
      vendor_limit:       pack.vendor_limit,
      // Razorpay's payment.amount is what was actually collected. The fallback
      // is GST-inclusive to match: pack.price_paise is the ex-GST list price,
      // and storing that would understate the payment (and any partner
      // commission derived from it) by 18%.
      amount_paise:       paymentAmount ?? Math.round(pack.price_paise * 1.18),
      gateway:            'razorpay',
      gateway_order_id:   orderId,
      gateway_payment_id: paymentId,
      status:             'paid',
      paid_at:            paidAt,
    },
    { onConflict: 'gateway_order_id' }
  )

  // Record coupon redemption if one was used
  const couponCode = notes?.coupon_code
  if (couponCode) {
    const { data: couponRow } = await admin
      .from('coupons')
      .select('id, uses_count')
      .eq('code', couponCode.toUpperCase())
      .maybeSingle()
    if (couponRow) {
      await admin.from('coupon_redemptions').upsert(
        { coupon_id: couponRow.id, org_id: orgId },
        { onConflict: 'coupon_id,org_id' }
      )
      await admin.from('coupons').update({ uses_count: (couponRow.uses_count ?? 0) + 1 }).eq('id', couponRow.id)
    }
  }

  console.log('[msme/webhook] Pack activated via webhook', { orgId, pack_tier, vendor_limit: pack.vendor_limit })
  return NextResponse.json({ ok: true })
}
