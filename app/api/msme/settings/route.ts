import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'
import { DEFAULT_EMAIL_SCHEDULE }   from '@/lib/msme/emailSchedule'
import { resolvePackEntitlement, financialYearOf } from '@/lib/msme/packs'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin', 'manager'].includes(mb.role)) {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  }

  const admin = createAdminClient()
  const { data } = await admin
    .from('org_feature_settings')
    .select('config')
    .eq('org_id', mb.org_id)
    .eq('feature_key', 'msme_email_schedule')
    .maybeSingle()

  const schedule = (data?.config?.days as number[] | undefined) ?? DEFAULT_EMAIL_SCHEDULE

  const { data: packRow } = await admin
    .from('org_feature_settings')
    .select('config')
    .eq('org_id', mb.org_id)
    .eq('feature_key', 'msme_pack')
    .maybeSingle()

  // Reported through the shared resolver so settings shows the tier the org can
  // actually use for the financial year in progress. Reading config.tier raw
  // would keep announcing "Professional" for a year that was never bought.
  const financialYear = financialYearOf(new Date().toISOString())
  const ent  = resolvePackEntitlement(packRow?.config as any, financialYear)
  const pack = {
    tier: ent.tier, vendor_limit: ent.vendorLimit,
    financial_year: ent.financialYear, ends_on: ent.endsOn, is_paid: ent.isPaid,
  }

  const [{ data: ccRow }, { data: contactRow }, { data: rateRow }] = await Promise.all([
    admin.from('org_feature_settings').select('config').eq('org_id', mb.org_id).eq('feature_key', 'msme_cc_email').maybeSingle(),
    admin.from('org_feature_settings').select('config').eq('org_id', mb.org_id).eq('feature_key', 'msme_contact_person').maybeSingle(),
    admin.from('org_feature_settings').select('config').eq('org_id', mb.org_id).eq('feature_key', 'msme_bank_rate').maybeSingle(),
  ])

  const cc_email: string | null = (ccRow?.config as { email?: string } | null)?.email ?? null
  const contact_person = (contactRow?.config as { name?: string; email?: string; phone?: string } | null) ?? null
  // RBI bank rate as a percent. Section 16 MSMED interest is three times this,
  // and the rate changes, so a firm sets the one in force for the year it is
  // computing. Null means "use the built-in default", which the exposure
  // report states explicitly rather than hiding.
  const bank_rate: number | null = (() => {
    const r = Number((rateRow?.config as { rate?: number } | null)?.rate)
    return Number.isFinite(r) && r > 0 ? r : null
  })()

  return NextResponse.json({ schedule, pack, cc_email, contact_person, bank_rate })
}

export async function PATCH(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin'].includes(mb.role)) {
    return NextResponse.json({ error: 'Only owner or admin can change email schedule' }, { status: 403 })
  }

  const body = await req.json()
  const { schedule, cc_email, contact_person, bank_rate } = body as {
    schedule?: number[]
    cc_email?: string | null
    contact_person?: { name: string; email: string; phone?: string } | null
    bank_rate?: number | null
  }

  const admin = createAdminClient()

  if (schedule !== undefined) {
    if (!Array.isArray(schedule) || schedule.length < 1 || schedule.length > 4) {
      return NextResponse.json({ error: 'Schedule must be an array of 1–4 day intervals (for 2–5 emails)' }, { status: 400 })
    }
    if (schedule.some(d => !Number.isInteger(d) || d < 1 || d > 365)) {
      return NextResponse.json({ error: 'Each value must be a whole number of days between 1 and 365' }, { status: 400 })
    }
    // Values are day offsets from the first email, so they must increase —
    // "day 14 then day 7" has no meaning. The reminder cron degrades a bad
    // stored schedule gracefully, but reject it here so it never gets stored.
    if (schedule.some((d, i) => i > 0 && d <= schedule[i - 1])) {
      return NextResponse.json({ error: 'Each reminder day must be later than the previous one (days are counted from the first email)' }, { status: 400 })
    }
    const { error } = await admin
      .from('org_feature_settings')
      .upsert(
        { org_id: mb.org_id, feature_key: 'msme_email_schedule', is_enabled: true, config: { days: schedule } },
        { onConflict: 'org_id,feature_key' }
      )
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (cc_email !== undefined) {
    if (cc_email !== null && cc_email !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cc_email)) {
      return NextResponse.json({ error: 'Invalid CC email address' }, { status: 400 })
    }
    const { error } = await admin
      .from('org_feature_settings')
      .upsert(
        { org_id: mb.org_id, feature_key: 'msme_cc_email', is_enabled: true, config: { email: cc_email ?? '' } },
        { onConflict: 'org_id,feature_key' }
      )
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (contact_person !== undefined) {
    if (contact_person !== null) {
      if (!contact_person.name?.trim()) return NextResponse.json({ error: 'Contact name is required' }, { status: 400 })
      if (!contact_person.email?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact_person.email))
        return NextResponse.json({ error: 'Valid contact email is required' }, { status: 400 })
    }
    const { error } = await admin
      .from('org_feature_settings')
      .upsert(
        { org_id: mb.org_id, feature_key: 'msme_contact_person', is_enabled: true, config: contact_person ?? {} },
        { onConflict: 'org_id,feature_key' }
      )
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (bank_rate !== undefined) {
    // Null clears it, falling back to the built-in default. A stored rate is
    // bounded well inside anything the RBI has ever set: section 16 trebles
    // it, so a fat-fingered 65 would treble into a 195% interest figure
    // appearing in a tax computation.
    if (bank_rate !== null) {
      const r = Number(bank_rate)
      if (!Number.isFinite(r) || r <= 0 || r > 25) {
        return NextResponse.json(
          { error: 'Bank rate must be a percentage between 0 and 25 (the RBI bank rate, not the trebled MSMED rate)' },
          { status: 400 },
        )
      }
    }
    const { error } = await admin
      .from('org_feature_settings')
      .upsert(
        { org_id: mb.org_id, feature_key: 'msme_bank_rate', is_enabled: true,
          config: bank_rate === null ? {} : { rate: Number(bank_rate) } },
        { onConflict: 'org_id,feature_key' }
      )
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ ok: true })
}
