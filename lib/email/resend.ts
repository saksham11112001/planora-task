/**
 * Email sender — backed by Brevo (formerly Sendinblue) transactional API.
 * Exports the same `resend.emails.send` interface as before so no other
 * file needs to change.
 *
 * Required env var:
 *   BREVO_API_KEY  — from Brevo Dashboard → SMTP & API → API Keys
 *
 * Optional:
 *   FROM_EMAIL           — "Display Name <email@domain.com>"  (default below)
 *   MARKETING_FROM_EMAIL — sender for bulk promotional mail only (see below)
 *   DISABLE_EMAILS       — set to "true" to suppress all sends (useful in dev)
 */

import * as Sentry from '@sentry/nextjs'

export const FROM = process.env.FROM_EMAIL ?? 'upFloat <noreply@upfloat.co>'

/**
 * Sender for bulk promotional mail — the weekly engagement campaign.
 *
 * WHY THIS IS SEPARABLE
 * ---------------------
 * Spam complaints are recorded against the sending DOMAIN, and that reputation
 * is then applied to everything else the domain sends. Today marketing and
 * transactional mail leave from one address, so a run of complaints on a
 * promotional send would degrade delivery of the messages customers actually
 * pay for: the MSME vendor chases, task notifications, approval requests,
 * password resets.
 *
 * Those two kinds of mail want opposite things. Transactional mail must arrive
 * — it is part of the product working. Promotional mail is worth sending but
 * never worth risking the first kind for. Giving each its own identity is what
 * stops one spending the other's reputation.
 *
 * DEFAULTS TO FROM, DELIBERATELY
 * ------------------------------
 * Unset, this is exactly today's behaviour, so adding it changes nothing on its
 * own. Point it at a subdomain only once that subdomain has its own SPF, DKIM
 * and DMARC records published and has been warmed up — a brand-new sending
 * domain with no history starts with no reputation, and pushing the full weekly
 * volume through it on day one lands the lot in spam. Warm-up is a DNS and
 * volume exercise, not a code change, which is why this is an env var and not a
 * constant.
 *
 *   MARKETING_FROM_EMAIL="upFloat <hello@news.upfloat.co>"
 */
export const MARKETING_FROM = process.env.MARKETING_FROM_EMAIL ?? FROM

/** Ceiling on a single send. Generous for a transactional API, and finite. */
const SEND_TIMEOUT_MS = 15_000

/**
 * Report a delivery failure somewhere a human will actually see it.
 *
 * console.error alone reaches only the platform log, which is short-lived and
 * nobody tails. That is precisely how a single wrong digit in the SMTP port
 * silently stopped every outgoing email for days: signups, invites, digests,
 * reminders. Nothing alerted, because nothing was watching.
 *
 * Scoped to this one function on purpose. There are ~124 console.error sites in
 * the codebase and routing them all to Sentry would exhaust a free-tier quota
 * in noise. Email is the choke point every message passes through, and its
 * failures are invisible from inside the product.
 *
 * A no-op when Sentry is unconfigured, and never throws — a broken error
 * reporter must not break the thing it reports on.
 */
function reportSendFailure(reason: string, subject: string, level: 'error' | 'warning' = 'error') {
  try {
    Sentry.captureMessage(`[email] ${reason}`, {
      level,
      tags:  { subsystem: 'email', provider: 'brevo' },
      extra: { subject },
    })
  } catch { /* reporting must never take the send path down */ }
}

type SendPayload = {
  from: string
  to: string | string[]
  cc?: string | string[]
  /** Blind copy — recipients here are not visible to `to`/`cc`. */
  bcc?: string | string[]
  subject: string
  html?: string
  text?: string
  /** Real human address replies should go to. A valid Reply-To is a strong
   *  legitimacy signal for spam filters — and lets recipients actually reply. */
  replyTo?: string
  /** Extra headers merged over the defaults (e.g. List-Unsubscribe on invites). */
  headers?: Record<string, string>
}

function parseAddress(addr: string): { email: string; name?: string } {
  // Accepts "Display Name <email@example.com>" or plain "email@example.com"
  const match = addr.match(/^(.+?)\s*<(.+?)>$/)
  if (match) return { name: match[1].trim(), email: match[2].trim() }
  return { email: addr.trim() }
}

function toList(val: string | string[]): { email: string; name?: string }[] {
  const arr = Array.isArray(val) ? val : [val]
  return arr.map(parseAddress)
}

async function brevoSend(payload: SendPayload): Promise<{ data: null; error: string | null }> {
  const apiKey = process.env.BREVO_API_KEY
  if (!apiKey) {
    console.error('[email] BREVO_API_KEY is not set — email not sent:', payload.subject)
    reportSendFailure('BREVO_API_KEY is not set — no email can be sent at all', payload.subject)
    return { data: null, error: 'BREVO_API_KEY not configured' }
  }

  const body: Record<string, unknown> = {
    sender:  parseAddress(payload.from),
    to:      toList(payload.to),
    subject: payload.subject,
    // Mark as transactional so Brevo routes through the transactional pipeline
    // and suppresses the List-Unsubscribe / Precedence:bulk headers that
    // cause iPhone Mail to show the "mailing list" badge and hurt deliverability.
    headers: {
      'X-Mailer':   'upFloat',
      'Precedence': 'normal',
      ...(payload.headers ?? {}),
    },
  }
  if (payload.html)    body.htmlContent = payload.html
  if (payload.text)    body.textContent = payload.text
  if (payload.cc)      body.cc = toList(payload.cc)
  // Brevo rejects an empty cc/bcc array, so only attach when non-empty.
  if (payload.bcc) {
    const bccList = toList(payload.bcc)
    if (bccList.length > 0) body.bcc = bccList
  }
  if (payload.replyTo) body.replyTo = parseAddress(payload.replyTo)

  // Bounded, like every other outbound call. Without this a slow Brevo blocks
  // its caller indefinitely, and the callers are loops: the digest job sends
  // sequentially, so ONE hung request stalls the whole run. Its own time budget
  // is checked between sends and cannot interrupt a send already in flight, so
  // this is what actually enforces it.
  let res: Response
  try {
    res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method:  'POST',
      headers: {
        'api-key':      apiKey,
        'Content-Type': 'application/json',
        'Accept':       'application/json',
      },
      body:   JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  } catch (err) {
    // Returned, not thrown — every caller checks `error` and none of them are
    // wrapped in try/catch for this. Throwing here would abort whole batches.
    const msg = (err as Error)?.name === 'TimeoutError'
      ? `Brevo did not respond within ${SEND_TIMEOUT_MS / 1000}s`
      : `Brevo request failed: ${(err as Error)?.message ?? String(err)}`
    console.error('[email]', msg, '—', payload.subject)
    reportSendFailure(msg, payload.subject)
    return { data: null, error: msg }
  }

  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    // 402 is Brevo's "daily sending limit reached". On the free plan that is 300
    // a day, and it arrives as an ordinary rejection that only reaches a log —
    // which is how a fortnight of undelivered mail can go unnoticed.
    const quotaHit = res.status === 402
    const hint = quotaHit ? ' — DAILY SENDING QUOTA EXHAUSTED' : ''
    console.error(`[email] Brevo send failed (${res.status})${hint}:`, text)
    reportSendFailure(
      quotaHit
        ? 'Brevo daily sending quota exhausted — every further email today will be dropped'
        : `Brevo rejected the send (${res.status}): ${text}`,
      payload.subject,
    )
    return { data: null, error: text }
  }

  return { data: null, error: null }
}

// Proxy that short-circuits all sends when DISABLE_EMAILS=true.
// Same shape as the old resend proxy so all callers are unaffected.
export const resend = {
  emails: {
    send: (payload: SendPayload) => {
      if (process.env.DISABLE_EMAILS === 'true') {
        console.log('[email] DISABLE_EMAILS=true — suppressed:', payload.subject)
        return Promise.resolve({ data: null, error: null })
      }
      return brevoSend(payload)
    },
  },
}
