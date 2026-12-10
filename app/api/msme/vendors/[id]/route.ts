import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin', 'manager'].includes(mb.role)) {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  }

  const admin = createAdminClient()

  // email_bounced / vendor_email are read so a WRONG address can be corrected
  // after sending — see the guard below.
  const { data: vendor } = await admin
    .from('msme_vendors')
    .select('email_count, email_bounced, bounce_reason, vendor_email')
    .eq('id', id)
    .eq('org_id', mb.org_id)
    .maybeSingle()

  if (!vendor) return NextResponse.json({ error: 'Vendor not found' }, { status: 404 })

  const body = await req.json()

  const newEmail = typeof body.vendor_email === 'string'
    ? body.vendor_email.trim().toLowerCase()
    : null
  const emailChanges = newEmail !== null && newEmail !== vendor.vendor_email

  if (body.vendor_email !== undefined) {
    // The address is frozen once mail has gone out, so one paid vendor slot
    // cannot be recycled across a succession of different vendors.
    //
    // A BOUNCED vendor is the exception, and it is the whole point of the
    // "fix the address and re-send" flow. Without this, that flow could never
    // work: a vendor only reaches the bounce list by having been emailed, so
    // email_count was always > 0 and the correction was always refused with
    // "Email cannot be changed after the first email has been sent" — the
    // screen told the firm to do something the API forbade.
    //
    // Slots are unaffected: a slot is a vendor with at least one chase
    // recorded against a declaration in the financial year (lib/msme/slots.ts),
    // and correcting an address changes no declaration.
    if (vendor.email_count > 0 && !vendor.email_bounced) {
      return NextResponse.json({ error: 'Email cannot be changed after the first email has been sent' }, { status: 422 })
    }
    // Validated on the NORMALISED address, which is what gets stored. Testing
    // the raw value rejected anything with surrounding whitespace — so an
    // address pasted out of a spreadsheet or an email client, which is how
    // most of them arrive, came back "Invalid email address" while the very
    // same characters would have been trimmed and saved happily.
    if (!newEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return NextResponse.json({ error: 'Invalid email address' }, { status: 400 })
    }
  }

  const allowed: Record<string, unknown> = {}
  if (body.vendor_email != null && body.vendor_email !== '') allowed.vendor_email = newEmail

  // Correcting the address lifts the block, because the block belongs to the
  // OLD address: the new one is a different recipient who has not bounced and
  // has not opted out.
  //
  // Strictly only when the address actually CHANGES. Clearing it on a re-save
  // of the same address would turn this into a one-click way to undo someone's
  // unsubscribe, which must not exist.
  if (emailChanges && vendor.email_bounced) {
    allowed.email_bounced = false
    allowed.bounce_reason = null
  }
  if (body.vendor_name)  allowed.vendor_name  = body.vendor_name.trim()
  if (body.gstin !== undefined) allowed.gstin = body.gstin?.trim() || null
  if (body.pan !== undefined) allowed.pan = body.pan?.trim().toUpperCase() || null
  if (body.udyam_registered_on !== undefined) {
    if (body.udyam_registered_on && !/^\d{4}-\d{2}-\d{2}$/.test(body.udyam_registered_on)) {
      return NextResponse.json({ error: 'udyam_registered_on must be in YYYY-MM-DD format' }, { status: 400 })
    }
    allowed.udyam_registered_on = body.udyam_registered_on || null
  }

  if (Object.keys(allowed).length === 0) {
    return NextResponse.json({ error: 'No valid fields to update' }, { status: 400 })
  }

  const { error } = await admin
    .from('msme_vendors')
    .update(allowed)
    .eq('id', id)
    .eq('org_id', mb.org_id)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin'].includes(mb.role)) {
    return NextResponse.json({ error: 'Only owner/admin can remove vendors' }, { status: 403 })
  }

  const admin = createAdminClient()

  // Resolve the address first, then soft-delete EVERY row in this org holding
  // it — not just the id that was clicked.
  //
  // The email is the vendor's identity here: it is what the slot accounting
  // counts, what the re-add path looks for, and what the unique index
  // constrains. But that index is partial (`WHERE is_deleted = false`), so
  // nothing has ever prevented an org accumulating more than one row for the
  // same address. When that happened, deleting the row on screen left a
  // sibling active, and re-adding the vendor was refused with "a vendor with
  // this email already exists" — the address looked permanently burnt.
  //
  // Slots are unaffected. A slot is a vendor with a chase recorded against a
  // declaration in the financial year (lib/msme/slots.ts), and declarations
  // are not filtered by is_deleted — so removing a vendor does not hand back
  // an allowance that was already spent on emailing them.
  const { data: target } = await admin
    .from('msme_vendors')
    .select('vendor_email')
    .eq('id', id)
    .eq('org_id', mb.org_id)
    .maybeSingle()

  if (!target) return NextResponse.json({ error: 'Vendor not found' }, { status: 404 })

  const { data: removed, error } = await admin
    .from('msme_vendors')
    .update({ is_deleted: true })
    .eq('org_id', mb.org_id)
    .eq('vendor_email', target.vendor_email)
    .eq('is_deleted', false)
    .select('id')

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true, removed: removed?.length ?? 0 })
}
