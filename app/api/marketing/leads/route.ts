// Public lead capture for the MSME landing page.
//
// This is the only unauthenticated WRITE path we expose to anonymous visitors,
// so every field is bounded and validated here rather than trusted. The shape
// is deliberately narrow: an address, an optional name/firm/phone, and the
// campaign that delivered them. Nothing a caller sends chooses a status, an
// org, or a converted user.
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import { createAdminClient }  from '@/lib/supabase/admin'
import { checkRateLimit }     from '@/lib/utils/rateLimit'
import { dbError }            from '@/lib/api-error'
import { str, LIMITS, normaliseEmail, isValidEmail } from '@/lib/marketing/leadInput'
import { ipHashSalt }         from '@/lib/email/signingSecret'
import crypto                 from 'node:crypto'

const MAX_PER_HOUR = 5
const WINDOW_MS    = 60 * 60 * 1000

/** Salted hash of the caller's IP.
 *
 *  Stored instead of the address itself: enough to see one source flooding the
 *  form, impossible to read back into an IP. Salted because unsalted IPv4
 *  hashes are trivially reversible — the whole space is four billion entries. */
function hashIp(ip: string): string {
  // ipHashSalt(), not signingSecret(): this salt authenticates nothing, so a
  // missing secret must not 500 a public form. See lib/email/signingSecret.ts.
  return crypto.createHmac('sha256', ipHashSalt()).update(`lead-ip:${ip}`).digest('base64url').slice(0, 22)
}

function clientIp(req: NextRequest): string {
  const fwd = req.headers.get('x-forwarded-for')
  // Left-most entry is the original client; the rest are proxies.
  return fwd?.split(',')[0]?.trim() || req.headers.get('x-real-ip')?.trim() || 'unknown'
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 })
  }

  // Honeypot. A field hidden from humans by CSS that bots fill in anyway.
  // Answer 200 rather than 400: telling a bot it was detected invites a retry
  // without the field, whereas a success it cannot verify ends the attempt.
  if (str(body.website, 100)) return NextResponse.json({ ok: true })

  // Normalised (trimmed, bounded, lowercased) before anything else touches it:
  // the unique index is on the email column, so two cases of one address would
  // otherwise become two leads.
  const email = normaliseEmail(body.email)
  if (!isValidEmail(email)) {
    return NextResponse.json({ error: 'Please enter a valid email address.' }, { status: 400 })
  }

  // Consent is required, not defaulted. These addresses will be emailed
  // marketing, and under the DPDP Act that needs demonstrable consent — so a
  // row without it is refused at the door rather than stored and filtered out
  // later by whoever remembers to.
  if (body.consent !== true) {
    return NextResponse.json(
      { error: 'Please tick the consent box so we know we may email you.' },
      { status: 400 },
    )
  }

  const ip = clientIp(req)
  const rl = await checkRateLimit(hashIp(ip), 'marketing-lead', MAX_PER_HOUR, WINDOW_MS)
  if (!rl.allowed) {
    return NextResponse.json(
      { error: 'Too many submissions. Please try again later.' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil((rl.resetAt - Date.now()) / 1000)) } },
    )
  }

  const now = new Date().toISOString()
  const admin = createAdminClient()

  // Upsert on the unique lower(email) index: a second submission updates the
  // existing row rather than creating a twin, so the list never needs manual
  // deduplication before a send.
  //
  // Only the fields a visitor legitimately supplies are written. status,
  // converted_user_id and notes are absent by construction, so a caller cannot
  // mark themselves converted or inject reviewer notes.
  const { error } = await admin
    .from('marketing_leads')
    .upsert({
      email,
      name:         str(body.name,      LIMITS.name),
      firm_name:    str(body.firm_name, LIMITS.firm_name),
      phone:        str(body.phone,     LIMITS.phone),
      source:       str(body.source,    LIMITS.utm) ?? 'msme_landing',
      utm_source:   str(body.utm_source,   LIMITS.utm),
      utm_medium:   str(body.utm_medium,   LIMITS.utm),
      utm_campaign: str(body.utm_campaign, LIMITS.utm),
      landing_path: str(body.landing_path, LIMITS.path),
      consent:      true,
      consent_at:   now,
      ip_hash:      hashIp(ip),
      user_agent:   str(req.headers.get('user-agent'), LIMITS.ua),
      updated_at:   now,
    }, { onConflict: 'email', ignoreDuplicates: false })

  if (error) return NextResponse.json(dbError(error, 'marketing lead capture'), { status: 500 })

  // Same answer whether the address was new or already on the list. A
  // different response for each would turn this into an oracle for checking
  // who has signed up.
  return NextResponse.json({ ok: true })
}
