// Generates a short-lived signed URL for a document a vendor uploaded.
// Handles both R2-stored files (r2:key) and public Supabase Storage URLs.
//
// ?doc=cert  (default) the Udyam certificate
// ?doc=proof            the supporting document for the declared balance
//
// The proof had no way to be read at all. Vendors could upload one — the form
// offers it, the upload route stores it under proof_url, and the submit route
// validates it — but nothing ever served it and no screen showed it, so every
// proof ever uploaded sat in the bucket unseen. It is the evidence behind the
// outstanding figure that goes on the return, which makes it the one document
// a reviewer would most want to open.
import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'
import { r2SignedUrl, R2_CONFIGURED } from '@/lib/storage/r2'

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })

  // Anything other than an explicit 'proof' is the certificate, so an older
  // client that sends no parameter keeps its existing behaviour exactly.
  const doc    = req.nextUrl.searchParams.get('doc') === 'proof' ? 'proof' : 'cert'
  const column = doc === 'proof' ? 'proof_url' : 'cert_url'

  const admin = createAdminClient()
  const { data: vendor } = await admin
    .from('msme_vendors')
    .select('id, vendor_name, cert_url, proof_url, org_id')
    .eq('id', id)
    .eq('org_id', mb.org_id)
    .maybeSingle()

  if (!vendor) return NextResponse.json({ error: 'Vendor not found' }, { status: 404 })

  const stored = (vendor as Record<string, unknown>)[column] as string | null
  if (!stored) {
    return NextResponse.json(
      { error: doc === 'proof' ? 'No supporting document uploaded' : 'No certificate uploaded' },
      { status: 404 },
    )
  }

  const certUrl = stored

  if (certUrl.startsWith('r2:')) {
    if (!R2_CONFIGURED) {
      return NextResponse.json({ error: 'Storage not configured' }, { status: 503 })
    }
    const key       = certUrl.slice(3)  // strip "r2:" prefix
    const signedUrl = await r2SignedUrl(key, 900)  // 15-min expiry, no Content-Disposition → inline viewing
    return NextResponse.json({ url: signedUrl })
  }

  // Public Supabase URL — return directly
  return NextResponse.json({ url: certUrl })
}
