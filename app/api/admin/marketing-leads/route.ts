// Super-admin view of marketing leads captured on the public landing page.
//
// Separate from /api/admin/msme-stats: that route answers "how is the product
// doing", this one answers "who asked to hear from us". Mixing them would make
// a heavy cross-org stats query a dependency of reading the inbox.
import { NextResponse }      from 'next/server'
import type { NextRequest }  from 'next/server'
import { createClient }      from '@/lib/supabase/server'
import { getAuthUser }       from '@/lib/supabase/authUser'
import { createAdminClient } from '@/lib/supabase/admin'
import { isSuperAdminEmail } from '@/lib/utils/superAdmin'
import { fetchAllRows }      from '@/lib/supabase/fetchAll'
import { dbError }           from '@/lib/api-error'

/** The only statuses a reviewer may set. An unrecognised value is refused
 *  rather than written, so the column cannot drift into free text. */
const STATUSES = ['new', 'contacted', 'converted', 'junk'] as const
type Status = typeof STATUSES[number]
const isStatus = (v: unknown): v is Status =>
  typeof v === 'string' && (STATUSES as readonly string[]).includes(v)

const SELECT = `
  id, email, name, firm_name, phone, source,
  utm_source, utm_medium, utm_campaign, landing_path,
  consent, consent_at, status, notes, created_at, updated_at
`

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user || !isSuperAdminEmail(user.email)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const admin = createAdminClient()
  const status = req.nextUrl.searchParams.get('status')

  // Paged, because this list only grows and a silent 1000-row cap would make
  // the oldest leads quietly unreachable.
  const { data, error, truncated } = await fetchAllRows<Record<string, unknown>>(
    (from, to) => {
      let q = admin.from('marketing_leads').select(SELECT)
      if (isStatus(status)) q = q.eq('status', status)
      return q.order('created_at', { ascending: false }).order('id', { ascending: false }).range(from, to)
    },
    { maxRows: 50_000 },
  )
  if (error) return NextResponse.json(dbError(error, 'marketing leads'), { status: 500 })

  const leads = data ?? []
  const counts: Record<string, number> = { new: 0, contacted: 0, converted: 0, junk: 0 }
  for (const l of leads) {
    const s = String(l.status ?? 'new')
    if (s in counts) counts[s]++
  }

  return NextResponse.json({ leads, counts, total: leads.length, truncated })
}

/** Update a lead's status or notes. Nothing else is writable here — not the
 *  address, not the consent flag, not when consent was given. */
export async function PATCH(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user || !isSuperAdminEmail(user.email)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  let body: Record<string, unknown>
  try { body = await req.json() } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  }

  const id = typeof body.id === 'string' ? body.id.trim() : ''
  if (!id) return NextResponse.json({ error: 'Lead id required.' }, { status: 400 })

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (body.status !== undefined) {
    if (!isStatus(body.status)) {
      return NextResponse.json(
        { error: `Status must be one of: ${STATUSES.join(', ')}` }, { status: 400 },
      )
    }
    patch.status = body.status
  }
  if (body.notes !== undefined) {
    patch.notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : null
  }

  // Nothing but updated_at means nothing was actually asked for.
  if (Object.keys(patch).length === 1) {
    return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 })
  }

  const admin = createAdminClient()
  const { error } = await admin.from('marketing_leads').update(patch).eq('id', id)
  if (error) return NextResponse.json(dbError(error, 'marketing lead update'), { status: 500 })

  return NextResponse.json({ ok: true })
}
