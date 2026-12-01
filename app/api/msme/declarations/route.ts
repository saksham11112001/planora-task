// Firm-side edits to a period's declaration.
//
// Three things live here, all keyed on (vendor_id, period_end) rather than a
// declaration id, so the caller does not have to hold an id it never
// otherwise needs — and so the declaration is created if this is the first
// thing written for the period.
//
//  1. BUYER-SIDE FIELDS
//     Form MSME-1 asks the BUYER for two things the vendor cannot supply: the
//     reason payment is outstanding, and the date from which it has been. The
//     date is derived from the invoice ledger wherever one has been imported;
//     this is how both get filled in by hand when it has not.
//
//  2. RECORDING A DECLARATION THAT ARRIVED OUTSIDE THE FORM
//     Vendors routinely reply to the request by email — "here is our Udyam
//     certificate" — rather than opening the magic link. The firm then has
//     everything it needs for the return, but the row still reads `emailed`,
//     so the daily cron keeps chasing a vendor who already answered. There was
//     no way to stop that short of deleting the vendor, which would burn a
//     billing slot and destroy the audit trail.
//
//     Recording it marks the period answered, which stops the chase as a
//     consequence rather than as a special case, and stamps source='offline'
//     plus who keyed it in, so a transcription is never mistaken for the
//     vendor's own statement.
//
//  3. PAUSING THE CHASE WITHOUT AN ANSWER
//     Different case, deliberately kept separate: the vendor has promised to
//     send it later, or a partner is handling them by phone. Nothing is
//     declared, the status stays `emailed`, and the chase resumes the moment
//     it is un-paused.
import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser }              from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'
import { isValidPeriodEnd }         from '@/lib/msme/periods'
import { ensureDeclaration, syncVendorMirror } from '@/lib/msme/declarations'
import { buildDeclarationFields }   from '@/lib/msme/declarationInput'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const MAX_REASON = 500
const MAX_NOTE   = 500

/**
 * Only accept file URLs minted by the MSME upload endpoint.
 *
 * Identical to the check the vendor form applies. A free-text URL here would
 * let an authenticated user point a declaration at any address on the
 * internet, and that URL is then rendered and exported as the vendor's
 * certificate.
 */
const isInternalUrl = (u: unknown) =>
  u == null ||
  (typeof u === 'string' &&
    (u.startsWith('r2:msme/') || u.includes('/storage/v1/object/public/attachments/msme/')))

export async function PATCH(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin', 'manager'].includes(mb.role)) {
    return NextResponse.json({ error: 'Only managers and above can edit a declaration' }, { status: 403 })
  }

  const body = await req.json().catch(() => null)
  const vendorId  = body?.vendor_id
  const periodEnd = body?.period_end

  if (typeof vendorId !== 'string' || !vendorId) {
    return NextResponse.json({ error: 'vendor_id required' }, { status: 400 })
  }
  if (!isValidPeriodEnd(periodEnd)) {
    return NextResponse.json({ error: 'period_end must be a reporting period end (31 March or 30 September)' }, { status: 400 })
  }

  const admin = createAdminClient()

  // The vendor must belong to THIS org. Without it the vendor id from the
  // request body would reach a declaration in someone else's org.
  const { data: vendor } = await admin
    .from('msme_vendors')
    .select('id')
    .eq('id', vendorId)
    .eq('org_id', mb.org_id)
    .maybeSingle()
  if (!vendor) return NextResponse.json({ error: 'Vendor not found' }, { status: 404 })

  const patch: Record<string, unknown> = {}

  if ('delay_reason' in (body ?? {})) {
    const raw = body.delay_reason
    if (raw !== null && typeof raw !== 'string') {
      return NextResponse.json({ error: 'delay_reason must be text or null' }, { status: 400 })
    }
    const text = raw === null ? null : raw.trim().slice(0, MAX_REASON)
    patch.delay_reason = text || null
  }

  if ('due_from_date' in (body ?? {})) {
    const raw = body.due_from_date
    if (raw !== null && !(typeof raw === 'string' && ISO_DATE.test(raw))) {
      return NextResponse.json({ error: 'due_from_date must be YYYY-MM-DD or null' }, { status: 400 })
    }
    patch.due_from_date = raw || null
  }

  // ── Pause or resume the chase, without declaring anything ────────────────
  // The status deliberately stays whatever it was. Pausing is not answering.
  if ('reminders_stopped' in (body ?? {})) {
    const stop = body.reminders_stopped
    if (typeof stop !== 'boolean') {
      return NextResponse.json({ error: 'reminders_stopped must be true or false' }, { status: 400 })
    }
    if (stop) {
      const raw = typeof body.reminders_stopped_reason === 'string' ? body.reminders_stopped_reason : ''
      patch.reminders_stopped_at     = new Date().toISOString()
      patch.reminders_stopped_by     = user.id
      patch.reminders_stopped_reason = raw.trim().slice(0, MAX_REASON) || null
    } else {
      // Cleared together. A stale "stopped by" on a running chase would be
      // read as still paused by anyone looking at the row.
      patch.reminders_stopped_at     = null
      patch.reminders_stopped_by     = null
      patch.reminders_stopped_reason = null
    }
  }

  // ── Record a declaration that arrived by email or on paper ───────────────
  let recordedOffline = false
  if (body?.record_offline) {
    const d = body.record_offline

    if (!isInternalUrl(d?.cert_url) || !isInternalUrl(d?.proof_url)) {
      return NextResponse.json({ error: 'Invalid file URL' }, { status: 400 })
    }

    // Same validator the vendor form uses, so the two front doors cannot
    // disagree about what a valid declaration is.
    const built = buildDeclarationFields({
      is_not_msme:        d?.is_not_msme,
      declarant_name:     d?.declarant_name,
      udyam_number:       d?.udyam_number,
      msme_category:      d?.msme_category,
      nature_of_business: d?.nature_of_business,
      outstanding_amount: d?.outstanding_amount,
      cert_url:           d?.cert_url ?? null,
      proof_url:          d?.proof_url ?? null,
    }, new Date().toISOString())
    if (!built.ok) return NextResponse.json({ error: built.error }, { status: 400 })

    const note = typeof d?.note === 'string' ? d.note.trim().slice(0, MAX_NOTE) : ''

    Object.assign(patch, built.fields, {
      source:       'offline',
      recorded_by:  user.id,
      offline_note: note || null,
      // consent_at is deliberately NOT set. It records a DPDP tick-box the
      // vendor themselves saw, and nobody can tick that on a vendor's behalf.
      // `source` and `offline_note` carry the provenance instead.
      //
      // Answering ends any pause: leaving one set would silently suppress the
      // NEXT half-year's chase, which is a different period entirely.
      reminders_stopped_at:     null,
      reminders_stopped_by:     null,
      reminders_stopped_reason: null,
    })
    recordedOffline = true
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
  }

  // Created if absent: a firm may fill the delay reason for a vendor whose
  // cycle has not been opened yet, and refusing that would be an odd place to
  // stop them.
  const declaration = await ensureDeclaration(admin, {
    orgId: mb.org_id, vendorId, periodEnd,
  })
  if (!declaration) {
    return NextResponse.json({ error: 'Could not open a declaration for this period' }, { status: 500 })
  }

  const { error } = await admin
    .from('msme_declarations')
    .update(patch)
    .eq('id', declaration.id)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // The mirror is only needed when a declaration was actually recorded.
  //
  // delay_reason, due_from_date and the pause fields are not mirrored onto the
  // vendor row because they do not exist there — they are the buyer's own
  // words about one period. An offline declaration DOES change status and the
  // declared details, which the vendors list reads from the vendor row, so
  // that row has to be re-synced or the list would still show the vendor as
  // outstanding.
  if (recordedOffline) await syncVendorMirror(admin, vendorId)

  return NextResponse.json({ ok: true, recorded_offline: recordedOffline })
}
