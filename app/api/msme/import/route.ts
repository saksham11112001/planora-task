// Bulk vendor import — accepts JSON array parsed client-side from Excel/CSV.
// Client uses the xlsx package to parse the file and sends rows as JSON.
import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'
import { fetchAllRows }             from '@/lib/supabase/fetchAll'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

interface ImportRow {
  vendor_name: string
  vendor_email: string
  gstin?: string
}

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin', 'manager'].includes(mb.role)) {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  }

  const { rows, client_id: rawClientId }: { rows: ImportRow[]; client_id?: string } = await req.json()

  if (!Array.isArray(rows) || rows.length === 0) {
    return NextResponse.json({ error: 'No rows provided' }, { status: 400 })
  }
  if (rows.length > 500) {
    return NextResponse.json({ error: 'Maximum 500 vendors per import' }, { status: 400 })
  }

  const admin = createAdminClient()

  // Which client company these suppliers belong to; null means firm level.
  const clientId: string | null =
    typeof rawClientId === 'string' && rawClientId && rawClientId !== 'all' && rawClientId !== 'none'
      ? rawClientId
      : null

  // Verified against this org before use — the id arrives in the request body.
  if (clientId) {
    const { data: client } = await admin
      .from('clients').select('id')
      .eq('id', clientId).eq('org_id', mb.org_id).maybeSingle()
    if (!client) return NextResponse.json({ error: 'Client not found' }, { status: 400 })
  }

  // Cap total vendor rows per org to 2000 (prevents runaway DB growth on free plans)
  const { count: totalVendors } = await admin
    .from('msme_vendors')
    .select('id', { count: 'exact', head: true })
    .eq('org_id', mb.org_id)
  const TOTAL_ROW_CAP = 2000
  if ((totalVendors ?? 0) + rows.length > TOTAL_ROW_CAP) {
    return NextResponse.json({
      error: `Import would exceed the ${TOTAL_ROW_CAP}-vendor storage limit. You currently have ${totalVendors ?? 0} vendors.`,
    }, { status: 422 })
  }

  // Existing emails, split by state. Treating soft-deleted rows as "already
  // exists" meant a vendor who had ever been removed could never be brought
  // back by import — the row was skipped every time with a reason that read
  // like a duplicate. Manual add already reactivates those; import now matches.
  //
  // Scoped to the same client as the import, matching the unique index. A
  // supplier already on client A's list is NOT a duplicate when imported for
  // client B — each company owes it a different amount and files its own
  // return, so each needs its own row.
  // PAGED. This read is the entire duplicate check, and PostgREST caps a
  // response at 1000 rows without saying so — against a 2000-vendor cap. An
  // org past a thousand would have had every vendor after the cut-off read as
  // new, so importing its own list back would insert a second row for each
  // one, or fail the whole batch on the unique index. Either way the firm
  // would be told its import was a duplicate problem it could not see.
  const { data: existingVendors, error: existingErr, truncated } = await fetchAllRows<{
    id: string; vendor_name: string | null; vendor_email: string; is_deleted: boolean
  }>(
    (from, to) => {
      const q = admin
        .from('msme_vendors')
        .select('id, vendor_name, vendor_email, is_deleted')
        .eq('org_id', mb.org_id)
        .order('id', { ascending: true })
        .range(from, to)
      return clientId ? q.eq('client_id', clientId) : q.is('client_id', null)
    },
    // Comfortably past the 2000-vendor cap, so the ceiling is never the thing
    // that stops us.
    { maxRows: 5_000 },
  )

  // Importing against a partial picture creates duplicates that are tedious to
  // unpick by hand, so refuse rather than guess.
  if (existingErr || truncated) {
    console.error('[msme/import] could not read the existing vendor list:', existingErr ?? 'row ceiling hit')
    return NextResponse.json({
      error: 'Could not check your existing vendors just now, so the import was not run. Please try again.',
    }, { status: 503 })
  }

  // Keyed on COMPANY + email, matching the unique index. One proprietor
  // commonly owns several supplier companies that share an address --
  // Discovery Alcobev Private Limited and Discovery Sales on the same gmail --
  // and those are different vendors, each owing a different amount and each
  // needing its own declaration. Keying on email alone silently skipped the
  // second company of every such pair, with a reason that read like a
  // duplicate.
  const key = (name: string, email: string) => `${email.toLowerCase()}\u0000${name.trim().toLowerCase()}`

  const existingKeys = new Set(
    (existingVendors ?? []).filter(v => !v.is_deleted).map(v => key(v.vendor_name ?? '', v.vendor_email)),
  )
  // company+email → id of a removed row that can simply be switched back on.
  const revivable = new Map<string, string>()
  for (const v of existingVendors ?? []) {
    const k = key(v.vendor_name ?? '', v.vendor_email)
    if (v.is_deleted && !existingKeys.has(k) && !revivable.has(k)) revivable.set(k, v.id)
  }

  const skipped: Array<{ row: number; name: string; reason: string }> = []
  const toInsert: Array<{ org_id: string; client_id: string | null; vendor_name: string; vendor_email: string; gstin: string | null; is_paid: boolean; payment_status: string; created_by: string }> = []
  // Rows matching a previously removed vendor — reactivated rather than inserted.
  const toRevive: Array<{ id: string; name: string; gstin: string | null; row: number }> = []

  for (let i = 0; i < rows.length; i++) {
    const row   = rows[i]
    const name  = row.vendor_name?.toString().trim()
    const email = row.vendor_email?.toString().trim().toLowerCase()
    const gstin = row.gstin?.toString().trim() || null

    if (!name)                         { skipped.push({ row: i + 1, name: name ?? '(blank)', reason: 'Name is missing' }); continue }
    if (!email || !EMAIL_RE.test(email)) { skipped.push({ row: i + 1, name, reason: 'Invalid or missing email' }); continue }
    const rowKey = key(name, email)
    if (existingKeys.has(rowKey))      { skipped.push({ row: i + 1, name, reason: clientId ? 'Already on this client\'s list' : 'This company already exists with this email' }); continue }

    existingKeys.add(rowKey) // prevent intra-batch duplicates

    // Previously removed — switch the existing row back on instead of inserting
    // a second one for the same address. Reuses its slot, exactly as the manual
    // add path does.
    const reviveId = revivable.get(rowKey)
    if (reviveId) { toRevive.push({ id: reviveId, name, gstin, row: i + 1 }); continue }

    toInsert.push({ org_id: mb.org_id, client_id: clientId, vendor_name: name, vendor_email: email, gstin, is_paid: true, payment_status: 'free', created_by: user.id })
  }

  // Reactivations run before the insert so a failure here cannot leave the
  // batch half-applied with duplicates already created.
  let revivedCount = 0
  for (const r of toRevive) {
    const { error } = await admin.from('msme_vendors')
      // email_count / last_emailed_at intentionally untouched — see the note in
      // the manual add path. They are the slot ledger; resetting them on
      // reactivation would hand a consumed slot back and let a pack be reused
      // indefinitely by deleting and re-importing the same addresses.
      .update({ vendor_name: r.name, gstin: r.gstin, is_deleted: false, status: 'pending' })
      .eq('id', r.id).eq('org_id', mb.org_id)
    if (!error) { revivedCount++; continue }
    // A failed reactivation used to vanish: not counted as imported, not
    // listed as skipped, so the vendor simply never appeared and the totals
    // did not add up to the number of rows submitted.
    console.error('[msme/import] could not reactivate vendor', r.id, error.message)
    skipped.push({ row: r.row, name: r.name, reason: 'Could not be restored — please try again' })
  }

  let insertedCount = 0
  if (toInsert.length > 0) {
    const { error } = await admin.from('msme_vendors').insert(toInsert)
    if (error) {
      // Bulk insert failed — surface as a single error rather than partial success
      return NextResponse.json({ error: `Import failed: ${error.message}` }, { status: 500 })
    }
    insertedCount = toInsert.length
  }

  return NextResponse.json({
    ok: true,
    // Reactivated rows count as imported from the user's point of view — the
    // vendor is back in their list either way.
    inserted: insertedCount + revivedCount,
    restored: revivedCount,
    skipped,
    paid_slots: 0,
  })
}
