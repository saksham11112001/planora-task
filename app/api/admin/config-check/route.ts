/**
 * Which deployment secrets are set — a glance, for super admins only.
 *
 * WHY THIS EXISTS
 *   EMAIL_ACTION_SECRET was missing in production for five months. Nothing in
 *   the product said so. It surfaced only when a guard shipped that refused to
 *   sign with the repo's committed fallback, and the weekly engagement job
 *   started emailing a stack trace every Tuesday.
 *
 *   That is the good case. Most of the variables below fail CLOSED and SILENT:
 *   the route answers 403 or 503, logs to a console nobody reads, and returns
 *   normally — so no `inngest/function.failed` fires and no alert is sent. A
 *   missing MSME_INTERNAL_SECRET stops every reminder after the first one and
 *   looks exactly like vendors ignoring their email.
 *
 *   One page that says "set / not set" turns that class of fault from a
 *   months-long mystery into a deploy-time check.
 *
 * WHAT IT NEVER RETURNS
 *   Values. Not truncated, not hashed, not a prefix. The response carries a
 *   name, a boolean, and prose about what breaks. `tooShort` is a boolean
 *   rather than a length, because an exact length is a small gift to anybody
 *   who should not have it. Add nothing here that could reconstruct a key.
 *
 *   NODE_ENV and VERCEL_ENV ARE echoed literally. They are not secrets, and
 *   knowing which environment answered is the first thing you want when a
 *   variable reads as missing.
 *
 * WHY EVERY READ IS SPELLED OUT
 *   `process.env.SOME_NAME` is written literally for each variable rather than
 *   looked up as `process.env[name]` from a list of strings. It is longer, and
 *   it is deliberate: Next replaces literal `process.env.X` references at build
 *   time, a dynamic lookup is not something you can grep for, and a config
 *   check that is itself wrong about what it read is worse than no check.
 *
 * NOT /api/health
 *   That route is public by design and returns no detail for exactly this
 *   reason. This one is gated on isSuperAdminEmail, the same gate as coupons,
 *   complaints and msme-stats.
 */
import { createClient }        from '@/lib/supabase/server'
import { NextResponse }        from 'next/server'
import { isSuperAdminEmail }   from '@/lib/utils/superAdmin'
import { MIN_SECRET_LENGTH }   from '@/lib/email/signingSecret'

export const dynamic = 'force-dynamic'   // never cache a configuration check

/**
 * required — the app cannot serve correctly without it; most of these throw.
 * silent   — fails closed with no alert. The dangerous ones.
 * optional — a feature is off or degraded, and that is a legitimate state.
 */
type Impact = 'required' | 'silent' | 'optional'

interface Check {
  name:      string
  impact:    Impact
  present:   boolean
  /** Plain English: what stops working when this is missing. */
  breaks:    string
  /** Only present where the code enforces or recommends a minimum length. */
  tooShort?: boolean
}

function check(
  name: string,
  raw: string | undefined,
  impact: Impact,
  breaks: string,
  minLength?: number,
): Check {
  // Trimmed, because a variable set to a space in a dashboard is not set. Most
  // guards in the codebase test truthiness, which " " passes and then fails
  // further in, somewhere less obvious.
  const value = (raw ?? '').trim()
  const out: Check = { name, impact, present: value.length > 0, breaks }
  if (minLength !== undefined && out.present) out.tooShort = value.length < minLength
  return out
}

export async function GET() {
  const sb = await createClient()
  const { data: { user } } = await sb.auth.getUser()
  if (!user || !isSuperAdminEmail(user.email)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const checks: Check[] = [
    // ── Required ──────────────────────────────────────────────────────────
    check('NEXT_PUBLIC_SUPABASE_URL', process.env.NEXT_PUBLIC_SUPABASE_URL, 'required',
      'Everything. Every Supabase client throws on construction.'),
    check('NEXT_PUBLIC_SUPABASE_ANON_KEY', process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, 'required',
      'All browser-side auth and queries.'),
    check('SUPABASE_SERVICE_ROLE_KEY', process.env.SUPABASE_SERVICE_ROLE_KEY, 'required',
      'Every admin-client read and write — invoices, org provisioning, all cron jobs.'),
    check('EMAIL_ACTION_SECRET', process.env.EMAIL_ACTION_SECRET, 'required',
      'Signing refuses in production: the weekly engagement job throws, and task-assignment '
      + 'and approval emails fail entirely (not just their buttons) wherever immediate '
      + 'notifications are on. Unsubscribe links already sent still work — see '
      + 'lib/email/marketingToken.ts.',
      MIN_SECRET_LENGTH),
    check('BREVO_API_KEY', process.env.BREVO_API_KEY, 'required',
      'Every outbound email. Reported through reportSendFailure, so this one does alert.'),

    // ── Silent: fails closed, nothing alerts ──────────────────────────────
    check('MSME_INTERNAL_SECRET', process.env.MSME_INTERNAL_SECRET, 'silent',
      'MSME reminders 2 to 5. The token mint answers 403, the job logs and returns false '
      + 'without throwing, so no failure alert is ever raised. First sends still work, '
      + 'which makes this look like vendors ignoring their email.'),
    check('BREVO_WEBHOOK_SECRET', process.env.BREVO_WEBHOOK_SECRET, 'silent',
      'Bounce tracking. Brevo gets 503 and email_bounced is never set, so the app keeps '
      + 'chasing addresses that are already dead.'),
    check('RAZORPAY_WEBHOOK_SECRET', process.env.RAZORPAY_WEBHOOK_SECRET, 'silent',
      'Both payment webhooks answer 503 — subscriptions and MSME pack grants are never '
      + 'recorded, though the customer has paid.'),
    check('NOTICE_INGEST_SECRET', process.env.NOTICE_INGEST_SECRET, 'silent',
      'Notice ingestion answers 503.'),
    check('CRON_SECRET', process.env.CRON_SECRET, 'silent',
      'The 30-day trash purge answers 403, so archived tasks accumulate for ever.'),
    check('SUPER_ADMIN_EMAIL', process.env.SUPER_ADMIN_EMAIL, 'silent',
      'Every super-admin screen, AND the background-job failure alert — which is what '
      + 'would otherwise tell you about any of the above. If you can read this page, '
      + 'it is set.'),
    check('INNGEST_EVENT_KEY', process.env.INNGEST_EVENT_KEY, 'silent',
      'Sending events to Inngest. Notifications queue and nothing dispatches them.'),
    check('INNGEST_SIGNING_KEY', process.env.INNGEST_SIGNING_KEY, 'silent',
      'Inngest cannot authenticate its callbacks, so no scheduled job runs.'),

    // ── Optional: a feature is simply off ─────────────────────────────────
    check('NEXT_PUBLIC_APP_URL', process.env.NEXT_PUBLIC_APP_URL, 'optional',
      'Falls back to https://upfloat.co. Wrong only on a deployment served elsewhere, '
      + 'where every link in every email would point at production.'),
    check('FROM_EMAIL', process.env.FROM_EMAIL, 'optional', 'Sender address falls back to a default.'),
    check('MARKETING_FROM_EMAIL', process.env.MARKETING_FROM_EMAIL, 'optional',
      'Promotional mail shares the transactional sender, so campaign complaints are '
      + 'charged against the reputation the vendor chases depend on.'),
    check('DISABLE_EMAILS', process.env.DISABLE_EMAILS, 'optional',
      'Kill switch. Set to "true" it suppresses ALL sends — check this first if mail has '
      + 'gone quiet everywhere.'),
    check('ENGAGEMENT_CADENCE_WEEKS', process.env.ENGAGEMENT_CADENCE_WEEKS, 'optional',
      'Defaults to 1 (weekly). Set 2 for biweekly.'),
    check('GHOST_ADMIN_USER_ID', process.env.GHOST_ADMIN_USER_ID, 'optional',
      'Cross-org support access. Unset means nobody is a ghost admin, which is the safe side.'),
    check('UPSTASH_REDIS_REST_URL', process.env.UPSTASH_REDIS_REST_URL, 'optional',
      'Rate limiting falls back to in-memory, which is per-instance and resets on every '
      + 'cold start — so the published limits are not actually enforced.'),
    check('UPSTASH_REDIS_REST_TOKEN', process.env.UPSTASH_REDIS_REST_TOKEN, 'optional',
      'Same as the URL above; both are needed before Redis is used at all.'),
    check('RAZORPAY_KEY_ID', process.env.RAZORPAY_KEY_ID, 'optional', 'Taking payments.'),
    check('RAZORPAY_KEY_SECRET', process.env.RAZORPAY_KEY_SECRET, 'optional', 'Taking payments.'),
    check('RAZORPAY_STARTER_PLAN_ID', process.env.RAZORPAY_STARTER_PLAN_ID, 'optional', 'Starter subscriptions.'),
    check('RAZORPAY_PRO_PLAN_ID', process.env.RAZORPAY_PRO_PLAN_ID, 'optional', 'Pro subscriptions.'),
    check('RAZORPAY_BUSINESS_PLAN_ID', process.env.RAZORPAY_BUSINESS_PLAN_ID, 'optional', 'Business subscriptions.'),
    check('R2_ACCOUNT_ID', process.env.R2_ACCOUNT_ID, 'optional',
      'Uploads fall back to Supabase Storage, which works but is billed for egress.'),
    check('R2_ACCESS_KEY_ID', process.env.R2_ACCESS_KEY_ID, 'optional', 'As R2_ACCOUNT_ID.'),
    check('R2_SECRET_ACCESS_KEY', process.env.R2_SECRET_ACCESS_KEY, 'optional', 'As R2_ACCOUNT_ID.'),
    check('R2_BUCKET_NAME', process.env.R2_BUCKET_NAME, 'optional', 'As R2_ACCOUNT_ID.'),
    check('OPENAI_API_KEY', process.env.OPENAI_API_KEY, 'optional', 'The assistant and any AI feature.'),
    check('OPENAI_MODEL', process.env.OPENAI_MODEL, 'optional', 'Falls back to a default model.'),
    check('OPENAI_MODEL_FAST', process.env.OPENAI_MODEL_FAST, 'optional', 'Falls back to a default model.'),
    check('MSG91_AUTH_KEY', process.env.MSG91_AUTH_KEY, 'optional', 'WhatsApp notifications.'),
    check('MSG91_WHATSAPP_SENDER_ID', process.env.MSG91_WHATSAPP_SENDER_ID, 'optional', 'WhatsApp notifications.'),
    check('GSTIN_API_KEY', process.env.GSTIN_API_KEY, 'optional', 'GSTIN lookup; entry falls back to manual.'),
    check('NEXT_PUBLIC_POSTHOG_KEY', process.env.NEXT_PUBLIC_POSTHOG_KEY, 'optional', 'Product analytics.'),
    check('NEXT_PUBLIC_POSTHOG_HOST', process.env.NEXT_PUBLIC_POSTHOG_HOST, 'optional', 'Product analytics.'),
    check('NEXT_PUBLIC_SENTRY_DSN', process.env.NEXT_PUBLIC_SENTRY_DSN, 'optional', 'Error reporting.'),
    check('NEXT_PUBLIC_MSME_URL', process.env.NEXT_PUBLIC_MSME_URL, 'optional', 'MSME standalone links.'),
    check('BOOKING_URL', process.env.BOOKING_URL, 'optional', 'The demo-booking link.'),
    check('SELLER_LEGAL_NAME', process.env.SELLER_LEGAL_NAME, 'optional', 'Invoice seller details.'),
    check('SELLER_GSTIN', process.env.SELLER_GSTIN, 'optional', 'Invoice seller details.'),
    check('SELLER_ADDRESS', process.env.SELLER_ADDRESS, 'optional', 'Invoice seller details.'),
  ]

  const missing = (impact: Impact) =>
    checks.filter(c => c.impact === impact && !c.present).map(c => c.name)

  return NextResponse.json({
    // Which deployment answered. Not secret, and the first thing you need when
    // a variable reads as missing on a box you did not mean to be looking at.
    environment: {
      NODE_ENV:   process.env.NODE_ENV   ?? null,
      VERCEL_ENV: process.env.VERCEL_ENV ?? null,
    },
    summary: {
      missingRequired: missing('required'),
      missingSilent:   missing('silent'),
      missingOptional: missing('optional'),
      // Short is never fatal — see signingSecret.ts for why absent and short
      // are treated as different problems.
      tooShort: checks.filter(c => c.tooShort).map(c => c.name),
    },
    checks,
  }, { headers: { 'Cache-Control': 'no-store' } })
}
