import { createAdminClient } from '@/lib/supabase/admin'
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import crypto                 from 'node:crypto'

export async function POST(request: NextRequest) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET ?? ''
  const body   = await request.text()
  const sig    = request.headers.get('x-razorpay-signature') ?? ''

  if (!secret) {
    console.error('[razorpay] RAZORPAY_WEBHOOK_SECRET not set')
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 })
  }

  // Verify signature (timing-safe — never use plain string compare on a MAC)
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex')
  const sigBuf   = Buffer.from(sig, 'hex')
  const expBuf   = Buffer.from(expected, 'hex')
  const sigValid = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)
  if (!sigValid) return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })

  let event: any
  try {
    event = JSON.parse(body)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const payload = event.payload
  const admin   = createAdminClient()

  const subId   = payload?.subscription?.entity?.id
  const custId  = payload?.subscription?.entity?.customer_id

  // Only subscription events belong here — MSME `order.paid` has its own route
  // at /api/msme/pay/webhook. Bailing out explicitly matters: without this, the
  // only thing keeping a `payment.captured` event out of the org update below
  // was that `custId` came out undefined and the lookup happened to match no
  // row. That is luck, not a guard.
  if (!custId || !subId) {
    return NextResponse.json({ received: true, skipped: event.event ?? 'unknown' })
  }

  // Find org by customer ID. plan_tier is selected because the branches below
  // must be able to LEAVE IT UNCHANGED, and the only way to leave a column
  // alone in an update is to write back what is already there.
  const { data: org } = await admin.from('organisations')
    .select('id, plan_tier').eq('razorpay_customer_id', custId).maybeSingle()

  if (org) {
    // Start from the org's CURRENT tier, never 'free'.
    //
    // THE BUG THIS CLOSES
    // -------------------
    // This was `let planTier = 'free'`, and only the activated/charged branches
    // ever assigned it. Two ways that stripped paying customers of their plan:
    //
    //   1. 'subscription.pending' — a card that momentarily failed — means
    //      "mark past_due, keep the plan". It never touched planTier, so the
    //      initial 'free' was written and the customer lost their tier over a
    //      temporary payment failure.
    //   2. The switch had no `default`, so ANY subscription event not listed
    //      ('subscription.updated', '.paused', '.resumed', '.halted',
    //      '.authenticated', '.completed') fell straight through and wrote
    //      free + active over a paying org.
    //
    // Downgrades now happen only where one is explicitly intended, and the
    // `default` below changes nothing at all.
    let planTier: string = org.plan_tier ?? 'free'
    let status   = 'active'

    switch (event.event) {
      case 'subscription.activated':
      case 'subscription.charged': {
        // Map Razorpay plan_id → our plan tier.
        // SAFETY: unknown plan IDs log a warning and keep existing tier rather
        // than silently upgrading the org to 'business'.
        const planId = payload?.subscription?.entity?.plan_id ?? ''
        if      (planId === process.env.RAZORPAY_STARTER_PLAN_ID)  planTier = 'starter'
        else if (planId === process.env.RAZORPAY_PRO_PLAN_ID)      planTier = 'pro'
        else if (planId === process.env.RAZORPAY_BUSINESS_PLAN_ID) planTier = 'business'
        else {
          // Unknown plan ID — keep current tier, log for investigation
          console.error('[razorpay] Unknown plan_id in webhook:', planId, '— not changing plan tier')
          // Still mark as active + update subscription_id, but don't change plan
          await admin.from('organisations').update({ status: 'active', subscription_id: subId }).eq('id', org.id)
          await admin.from('billing_events').insert({
            org_id: org.id, event_type: event.event, subscription_id: subId,
            payment_id: payload?.payment?.entity?.id ?? null,
            amount_paise: payload?.payment?.entity?.amount ?? null,
            status: 'unknown_plan_id',
            raw_payload: event,
          })
          return NextResponse.json({ received: true, warning: 'unknown_plan_id' })
        }
        status = 'active'; break
      }
      case 'subscription.cancelled':
      case 'subscription.expired':
        // The only intentional downgrade.
        planTier = 'free'; status = 'cancelled'; break
      case 'subscription.pending':
        // Payment failed for now. Keep the plan they are paying for and mark
        // only the status; the next subscription.charged sets it back to
        // 'active'.
        status = 'past_due'; break
      default:
        // An event this route does not model. Record it and change NOTHING —
        // writing a tier and a status we never derived is exactly how a paused
        // subscription used to become a free active org.
        //
        // '.halted' (Razorpay gives up after repeated failures) and
        // '.completed' (total_count exhausted) are the two most likely to want
        // real handling. Decide that deliberately, against the events actually
        // enabled in the Razorpay dashboard, rather than inheriting whatever
        // this function happened to do.
        console.warn('[razorpay] Unhandled subscription event — no change made:', event.event)
        await admin.from('billing_events').insert({
          org_id:          org.id,
          event_type:      event.event,
          subscription_id: subId,
          payment_id:      payload?.payment?.entity?.id ?? null,
          amount_paise:    payload?.payment?.entity?.amount ?? null,
          status:          'unhandled_event',
          raw_payload:     event,
        })
        return NextResponse.json({ received: true, skipped: event.event })
    }

    const { error: updateErr } = await admin
      .from('organisations')
      .update({ plan_tier: planTier, status, subscription_id: subId })
      .eq('id', org.id)

    if (updateErr) {
      // Return 500 so Razorpay retries the webhook
      console.error('[razorpay] Failed to update org plan:', updateErr.message)
      return NextResponse.json({ error: 'DB update failed' }, { status: 500 })
    }

    // Log billing event
    await admin.from('billing_events').insert({
      org_id:         org.id,
      event_type:     event.event,
      subscription_id:subId,
      payment_id:     payload?.payment?.entity?.id ?? null,
      amount_paise:   payload?.payment?.entity?.amount ?? null,
      status:         payload?.subscription?.entity?.status ?? null,
      raw_payload:    event,
    })
  }

  return NextResponse.json({ received: true })
}
