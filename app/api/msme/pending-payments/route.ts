// Unfinished MSME pack checkouts for the current org.
//
// A row is written with status 'pending' the moment a Razorpay order is
// created, and the webhook flips it to 'paid'. Close the tab at the payment
// screen and the row stays pending for ever — which is exactly the abandoned
// checkout worth recovering, and until now nothing anywhere mentioned it.
import { NextRequest, NextResponse } from 'next/server'
import { createClient }              from '@/lib/supabase/server'
import { getAuthUser }               from '@/lib/supabase/authUser'
import { createAdminClient }         from '@/lib/supabase/admin'
import { getApiOrgMembership }       from '@/lib/supabase/apiActiveOrg'
import { resolvePackEntitlement, financialYearOf } from '@/lib/msme/packs'
import { dbError }                   from '@/lib/api-error'

/**
 * How recent a pending row has to be to be worth mentioning.
 *
 * A gateway order does not stay payable for ever, and an attempt abandoned
 * weeks ago is a decision, not an oversight. Nagging about it trains people to
 * ignore the toast — which would cost us the nudges that ARE timely.
 */
const ACTIONABLE_DAYS = 14

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ pending: [] })

  // Billing is an owner/admin concern. Telling a member their firm has an
  // unfinished payment is noise they cannot act on.
  if (!['owner', 'admin'].includes(mb.role)) return NextResponse.json({ pending: [] })

  const admin  = createAdminClient()
  const cutoff = new Date(Date.now() - ACTIONABLE_DAYS * 86400_000).toISOString()

  const { data, error } = await admin
    .from('msme_pack_payments')
    .select('id, pack_tier, vendor_limit, amount_paise, created_at')
    .eq('org_id', mb.org_id)
    .eq('status', 'pending')
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(20)

  if (error) return NextResponse.json(dbError(error, 'pending payments'), { status: 500 })

  const rows = data ?? []
  if (!rows.length) return NextResponse.json({ pending: [] })

  // The pack the org actually holds, so a checkout they abandoned and then
  // completed another way — a second attempt, a coupon, a manual grant — is
  // not presented as still owing.
  const { data: packRow } = await admin
    .from('org_feature_settings')
    .select('config')
    .eq('org_id', mb.org_id)
    .eq('feature_key', 'msme_pack')
    .maybeSingle()

  const pending = rows.filter(r => {
    // Add-on slot purchases are separate from the pack: holding a pack says
    // nothing about whether extra slots were ever paid for, so they are never
    // suppressed on entitlement.
    if (String(r.pack_tier).startsWith('addon_')) return true

    // A pack purchase is stale once that financial year is already paid for.
    const fy = financialYearOf(r.created_at)
    return !resolvePackEntitlement(packRow?.config as never, fy).isPaid
  })

  return NextResponse.json({
    pending: pending.map(r => ({
      id:           r.id,
      pack_tier:    r.pack_tier,
      vendor_limit: r.vendor_limit,
      amount_paise: r.amount_paise,
      created_at:   r.created_at,
      is_addon:     String(r.pack_tier).startsWith('addon_'),
    })),
  })
}
