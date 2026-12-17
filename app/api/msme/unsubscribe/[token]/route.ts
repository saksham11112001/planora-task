// Public endpoint — vendor opts out of MSME chase emails.
// Identified by their form magic-link token.
//
// Does NOT check used_at: the form token may already be consumed, and someone
// who has filed their declaration is exactly who might want no more email.
//
// GET SHOWS, POST ACTS — AND THAT MATTERS HERE
// --------------------------------------------
// This used to opt the vendor out on GET. The link lives in an email, and
// links in email get fetched by things that are not the recipient: Outlook
// SafeLinks, corporate mail gateways, antivirus scanners and link previewers
// all follow URLs to check them. Every one of those would have silently
// unsubscribed the vendor before they had read the message.
//
// The firm would then see a vendor marked opted out, never be able to chase
// them again, and have no way to discover why — the vendor would say they
// never clicked anything, and they would be right.
//
// So GET only redirects to a confirmation page now, and the opt-out happens
// on POST, which no scanner issues.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient }         from '@/lib/supabase/admin'
import crypto                        from 'node:crypto'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://upfloat.co'

const OPT_OUT_REASON = 'Opted out — unsubscribed via email link'

async function lookup(rawToken: string) {
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
  const admin     = createAdminClient()

  const { data: tokenRow } = await admin
    .from('msme_tokens')
    .select('vendor_id, org_id')
    .eq('token_hash', tokenHash)
    .maybeSingle()
  if (!tokenRow) return null

  const { data: vendor } = await admin
    .from('msme_vendors')
    .select('id, vendor_name, email_bounced, bounce_reason')
    .eq('id', tokenRow.vendor_id)
    .maybeSingle()
  if (!vendor) return null

  return { admin, vendor }
}

/** Shows the confirmation page. Changes nothing. */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token: rawToken } = await params
  const found = await lookup(rawToken)

  if (!found) {
    return NextResponse.redirect(`${APP_URL}/msme/unsubscribed?status=invalid`)
  }

  const name = encodeURIComponent(found.vendor.vendor_name ?? '')

  // Already opted out — say so rather than asking them to confirm again.
  // A hard bounce also lands here, and telling that vendor "you are already
  // unsubscribed" is close enough to true: either way we are not emailing
  // them, and the distinction is the firm's business, not theirs.
  if (found.vendor.email_bounced) {
    return NextResponse.redirect(`${APP_URL}/msme/unsubscribed?status=ok&name=${name}`)
  }

  // The token travels in the query so the page can POST it back. It is the
  // same secret that was already in the emailed URL's path, so this exposes
  // nothing the recipient did not already hold.
  const t = encodeURIComponent(rawToken)
  return NextResponse.redirect(`${APP_URL}/msme/unsubscribed?status=confirm&name=${name}&token=${t}`)
}

/** Performs the opt-out. Only the confirmation page calls this. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token: rawToken } = await params
  const found = await lookup(rawToken)

  if (!found) {
    return NextResponse.json({ error: 'This unsubscribe link is no longer valid.' }, { status: 404 })
  }

  // Idempotent: confirming twice is a success, not an error.
  if (!found.vendor.email_bounced) {
    const { error } = await found.admin
      .from('msme_vendors')
      .update({ email_bounced: true, bounce_reason: OPT_OUT_REASON })
      .eq('id', found.vendor.id)
    if (error) {
      console.error('[msme/unsubscribe] opt-out failed:', error.message)
      return NextResponse.json(
        { error: 'We could not record that just now. Please try again, or reply to the email.' },
        { status: 500 },
      )
    }
  }

  return NextResponse.json({ ok: true, vendor_name: found.vendor.vendor_name ?? '' })
}
