import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })

  const code = req.nextUrl.searchParams.get('code')?.trim().toUpperCase()
  if (!code) return NextResponse.json({ error: 'code param required' }, { status: 400 })

  const admin = createAdminClient()

  const { data: coupon } = await admin
    .from('coupons')
    .select('id, code, discount_type, discount_percent, plan_tier, max_uses, uses_count, expires_at, is_active, one_time_use, msme_only')
    .eq('code', code)
    .eq('is_active', true)
    .maybeSingle()

  if (!coupon) return NextResponse.json({ error: 'Invalid or expired coupon code' }, { status: 404 })

  // Check expiry
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return NextResponse.json({ error: 'This coupon has expired' }, { status: 410 })
  }

  // Check max uses
  if (coupon.max_uses != null && (coupon.uses_count ?? 0) >= coupon.max_uses) {
    return NextResponse.json({ error: 'This coupon has reached its usage limit' }, { status: 410 })
  }

  // A 'free_plan' coupon means "this plan, free, for duration_months" — which
  // is exactly the sponsored / paid-me-directly case, and the option an admin
  // naturally reaches for when creating one. It used to be rejected outright
  // here, so a correctly-created coupon read as invalid with no hint that the
  // fix was to rebuild it as a 100% percent coupon. Treat it as 100% off the
  // plan it names; the schema already guarantees free_plan carries a plan_tier.
  const isFreePlan = coupon.discount_type === 'free_plan'
  const percent    = isFreePlan ? 100 : coupon.discount_percent

  if (!percent) {
    return NextResponse.json({
      error: 'This coupon type cannot be used for MSME packs. Use a "Free plan" or percentage coupon.',
    }, { status: 422 })
  }

  // One redemption per org: on the one_time_use flag, and ALWAYS for a 100%
  // coupon. This must be the same rule /api/msme/pay applies — see the long
  // note there for why a giveaway counts as one-time whatever the flag says.
  //
  // It is checked AFTER the percentage is settled, because the rule depends on
  // it. The previous order could not express that, which is the reason the
  // check has moved rather than just grown a condition.
  //
  // The two routes agreeing is the whole point of this endpoint: it exists so
  // the buyer learns a code is unusable at the pricing modal, instead of being
  // told "100% off" and then refused — or charged in full — at checkout.
  if (coupon.one_time_use || percent >= 100) {
    const { data: existing } = await admin
      .from('coupon_redemptions')
      .select('id')
      .eq('coupon_id', coupon.id)
      .eq('org_id', mb.org_id)
      .maybeSingle()
    if (existing) return NextResponse.json({ error: 'Your organisation has already used this coupon' }, { status: 409 })
  }

  return NextResponse.json({
    code:             coupon.code,
    discount_percent: percent,
    plan_tier:        coupon.plan_tier ?? null,
    valid:            true,
  })
}
