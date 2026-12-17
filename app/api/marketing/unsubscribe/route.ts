// Unsubscribe from engagement / marketing email.
// Link format: /api/marketing/unsubscribe?u=<userId>&s=<hmac(userId)>
// HMAC-signed so nobody can unsubscribe someone else by guessing IDs.
//
// GET SHOWS, POST ACTS
// --------------------
// This used to opt the user out on GET, while calling itself "one-click
// unsubscribe". Links in email are fetched by things that are not the
// recipient — Outlook SafeLinks, corporate mail gateways, antivirus scanners,
// preview fetchers — and every one of those would have unsubscribed the user
// before they had read the message. They would then stop receiving mail they
// never opted out of, and nothing would say why.
//
// So GET renders a confirmation page whose button POSTs back, and the opt-out
// happens on POST, which no scanner issues.
//
// RFC 8058 ONE-CLICK
// ------------------
// POST is also what a mailbox provider sends for its own Unsubscribe button:
// `List-Unsubscribe=One-Click` as form data, to this exact URI, with no
// cookies and no second step. The body is ignored and `u` / `s` are read from
// the query string, which the provider preserves — so the provider's button
// and the human's button land on the same handler. That is why the headers in
// lib/email/unsubscribeHeaders.ts can be attached to marketing mail at all:
// advertising one-click against a GET-only route would promise a capability
// that answers 405.
import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient }         from '@/lib/supabase/admin'
import { marketingUnsubSig }         from '@/lib/email/marketingToken'
import crypto                        from 'node:crypto'

const HTML = { 'Content-Type': 'text/html; charset=utf-8' } as const

/** Constant-time check on BYTES, not string length.
 *
 *  The length guard used to compare `s.length` to the expected string length
 *  and then hand both to timingSafeEqual, which throws when the byte lengths
 *  differ — so a multi-byte character made a tampered link a 500 instead of a
 *  clean refusal. */
function signatureOk(u: string, s: string): boolean {
  if (!u || !s) return false
  const got      = Buffer.from(s)
  const expected = Buffer.from(marketingUnsubSig(u))
  if (got.length !== expected.length) return false
  return crypto.timingSafeEqual(got, expected)
}

/** Renders the confirmation page. Changes nothing. */
export async function GET(req: NextRequest) {
  const u = req.nextUrl.searchParams.get('u') ?? ''
  const s = req.nextUrl.searchParams.get('s') ?? ''

  if (!signatureOk(u, s)) {
    return new NextResponse(
      page('Invalid link', 'This unsubscribe link is invalid or has been tampered with.'),
      { status: 400, headers: HTML },
    )
  }

  // Already opted out — say so instead of asking them to confirm again.
  const admin = createAdminClient()
  const { data: user } = await admin
    .from('users').select('marketing_opt_out').eq('id', u).maybeSingle()

  if (user?.marketing_opt_out) {
    return new NextResponse(page('You\'re already unsubscribed', DONE_MSG), { headers: HTML })
  }

  return new NextResponse(confirmPage(req.nextUrl.search), { headers: HTML })
}

/** Performs the opt-out. The confirmation button and a provider's one-click
 *  Unsubscribe both arrive here. */
export async function POST(req: NextRequest) {
  const u = req.nextUrl.searchParams.get('u') ?? ''
  const s = req.nextUrl.searchParams.get('s') ?? ''

  if (!signatureOk(u, s)) {
    return new NextResponse(
      page('Invalid link', 'This unsubscribe link is invalid or has been tampered with.'),
      { status: 400, headers: HTML },
    )
  }

  const admin = createAdminClient()
  const { error } = await admin
    .from('users').update({ marketing_opt_out: true }).eq('id', u)

  // Checked, not assumed. A failed write here means the next send still goes
  // out, to someone who has been told it will not — which is the one outcome
  // an unsubscribe must never produce silently.
  if (error) {
    console.error('[marketing/unsubscribe] opt-out failed for user', u, error.message)
    return new NextResponse(
      page('Something went wrong', 'We could not record that just now. Please try the link again, or reply to any of our emails and we will remove you by hand.'),
      { status: 500, headers: HTML },
    )
  }

  return new NextResponse(page('You\'re unsubscribed', DONE_MSG), { headers: HTML })
}

const DONE_MSG =
  'You will no longer receive tips and insights emails from upFloat. ' +
  'Task, approval and compliance notifications are unaffected.'

function shell(inner: string, title: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
  <div style="text-align:center;max-width:430px;padding:0 24px">${inner}</div>
</body></html>`
}

function page(title: string, msg: string): string {
  return shell(`
    <div style="font-size:44px;margin-bottom:14px">📭</div>
    <h1 style="font-size:20px;font-weight:800;color:#0f172a;margin:0 0 8px">${title}</h1>
    <p style="font-size:14px;color:#64748b;line-height:1.6;margin:0">${msg}</p>`, title)
}

/** The confirmation step. A plain form, so it works with no JavaScript and
 *  posts to the same URL the link already carried. */
function confirmPage(search: string): string {
  // `search` comes from nextUrl and is re-emitted into an attribute, so the
  // quote characters that could break out of it are escaped. The values are
  // a UUID and a hex HMAC in every legitimate case.
  const action = search.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return shell(`
    <div style="font-size:44px;margin-bottom:14px">📭</div>
    <h1 style="font-size:20px;font-weight:800;color:#0f172a;margin:0 0 8px">Unsubscribe from upFloat tips?</h1>
    <p style="font-size:14px;color:#64748b;line-height:1.6;margin:0 0 20px">
      You will stop receiving tips and insights emails. Task, approval and
      compliance notifications are unaffected.
    </p>
    <form method="POST" action="${action}" style="margin:0">
      <button type="submit" style="background:#0d9488;border:none;color:#fff;border-radius:8px;padding:11px 22px;font-size:14px;font-weight:700;cursor:pointer">
        Yes, unsubscribe me
      </button>
    </form>
    <p style="font-size:12px;color:#94a3b8;margin:16px 0 0">Nothing has changed yet.</p>`,
    'Unsubscribe from upFloat tips?')
}
