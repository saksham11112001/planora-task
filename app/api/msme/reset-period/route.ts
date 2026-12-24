// Resetting a reporting cycle.
//
// WHY THIS EXISTS
// ---------------
// A half-year's declarations can be collected against the wrong premise. The
// case this was built for: vendors answered a form that arrived pre-filled
// with the PREVIOUS period's MSME status, so 32 of them confirmed a stale
// answer in a single afternoon. The form no longer pre-answers, but the
// declarations it produced are still sitting there, and they are not safe to
// file -- the vendor confirmed a value rather than declaring one.
//
// Until now the only way out was hand-run SQL against production, which is
// both error-prone (two orgs in this database share a name) and unavailable
// to the people who actually notice the problem.
//
// WHY IT IS NOT PART OF THE VENDOR IMPORT
// ---------------------------------------
// The obvious place to put "start fresh" is the import, since that is what a
// firm runs at the start of a year. It is the wrong place. Import is run
// casually and often -- to add six new suppliers to a list of 174 -- and
// making it destructive means one re-import during a live collection silently
// erases every answer received so far. Resetting is rare and deliberate, so
// it gets its own deliberate action.
//
// WHAT IT DELETES, AND WHAT SURVIVES
// ----------------------------------
// Only `msme_declarations` rows for ONE org and ONE period_end. Nothing has a
// foreign key onto that table, so the deletion cannot cascade:
//
//   msme_email_log      survives -- it keys on vendor_id, so the audit trail
//                       of what was actually sent is preserved even though
//                       the per-period email_count (which lives on the
//                       declaration) goes back to zero
//   msme_vendors        untouched -- no vendor is removed and no billing slot
//                       is destroyed; the status/category columns there are a
//                       recomputable mirror and the list overlays the
//                       declaration over them anyway
//   other periods       untouched -- the filter is an equality on period_end
//
// A vendor re-asked after a reset keeps their IDENTITY (Udyam number, PAN,
// registration date, nature of business, certificate), because
// ensureDeclarations carries those forward from the prior period. Only what
// the vendor is asked to declare comes back blank. That is the point.
import { NextRequest, NextResponse } from 'next/server'
import { createClient }        from '@/lib/supabase/server'
import { getAuthUser }         from '@/lib/supabase/authUser'
import { createAdminClient }   from '@/lib/supabase/admin'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { isValidPeriodEnd, describePeriod } from '@/lib/msme/periods'

const CAN_RESET = ['owner', 'admin', 'manager']

/**
 * How many declarations a reset would remove.
 *
 * The page cannot work this out for itself. Its vendor list excludes removed
 * vendors, but their declarations are real rows and would be deleted too --
 * on the cycle this was written against, 17 of 66. Showing the firm a number
 * smaller than the one that will actually go is exactly the surprise a
 * confirmation dialog exists to prevent.
 */
export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })

  const periodEnd = req.nextUrl.searchParams.get('period_end')
  if (!isValidPeriodEnd(periodEnd)) {
    return NextResponse.json({ error: 'period_end must be a reporting period end' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { count, error } = await admin
    .from('msme_declarations')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', mb.org_id)
    .eq('period_end', periodEnd)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const period = describePeriod(periodEnd)
  return NextResponse.json({
    count: count ?? 0,
    period_end: periodEnd,
    range_label: period.rangeLabel,
    label: period.label,
  })
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!CAN_RESET.includes(mb.role)) {
    return NextResponse.json({ error: 'Only managers and above can reset a cycle' }, { status: 403 })
  }

  const body      = await req.json().catch(() => null)
  const periodEnd = body?.period_end
  const expected  = body?.expected_count

  if (!isValidPeriodEnd(periodEnd)) {
    return NextResponse.json({ error: 'period_end must be a reporting period end' }, { status: 400 })
  }
  // The count the firm was shown when it confirmed. Re-checked below so a
  // reset agreed to against "54 records" cannot quietly remove a different
  // set -- someone else's submission arriving between the dialog opening and
  // the button being pressed turns this into a refusal, not a surprise.
  if (!Number.isInteger(expected) || expected < 0) {
    return NextResponse.json({ error: 'expected_count must be a whole number' }, { status: 400 })
  }

  const admin = createAdminClient()

  const { count, error: countErr } = await admin
    .from('msme_declarations')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', mb.org_id)
    .eq('period_end', periodEnd)

  if (countErr) return NextResponse.json({ error: countErr.message }, { status: 500 })

  const actual = count ?? 0
  if (actual !== expected) {
    return NextResponse.json({
      error: `This cycle now holds ${actual} records, not the ${expected} you confirmed. Reload the page and try again.`,
      actual,
    }, { status: 409 })
  }

  if (actual === 0) {
    return NextResponse.json({ ok: true, deleted: 0, period_end: periodEnd })
  }

  const { error: delErr } = await admin
    .from('msme_declarations')
    .delete()
    .eq('org_id', mb.org_id)
    .eq('period_end', periodEnd)

  if (delErr) return NextResponse.json({ error: delErr.message }, { status: 500 })

  // Deliberately loud. This is the one action in the module that destroys a
  // firm's own collected data, and the row-level audit trail for it lives in
  // msme_email_log rather than anywhere that records the reset itself.
  console.warn('[msme/reset-period] cycle reset', {
    org: mb.org_id, by: user.id, period_end: periodEnd, deleted: actual,
  })

  return NextResponse.json({
    ok: true,
    deleted: actual,
    period_end: periodEnd,
    range_label: describePeriod(periodEnd).rangeLabel,
  })
}
