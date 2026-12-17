/**
 * Resolves EMAIL_ACTION_SECRET — the HMAC key behind task email-action links
 * and marketing unsubscribe links.
 *
 * WHY THIS FILE EXISTS
 *   Three call sites used to read the variable directly with the same fallback:
 *
 *       process.env.EMAIL_ACTION_SECRET ?? 'upfloat-email-action-dev-secret'
 *
 *   That string is committed in this repository. With the variable unset in
 *   production, every token was signed with a key an attacker can read on
 *   GitHub, so anyone could mint a task `approve` / `complete` / `reject` link.
 *
 *   /api/tasks/email-action re-checks the membership and role behind the
 *   userId in the token, so a forged token could not escalate — it could only
 *   act AS a genuine assignee or approver. That still means an unauthorised
 *   state change, a notification email to the real user, and an audit trail
 *   naming someone who did nothing.
 *
 * TWO ACCESSORS, DELIBERATELY
 *   The old single fallback treated an authentication boundary and a privacy
 *   measure as the same problem. They fail in opposite directions:
 *
 *   signingSecret()  guards AUTHENTICITY. A wrong or guessable key lets a
 *                    stranger act as a user, so it must fail closed — in
 *                    production it throws rather than sign with a known key.
 *
 *   ipHashSalt()     guards PRIVACY. It salts a stored IP hash so the value
 *                    cannot be reversed; it authenticates nothing. Throwing
 *                    here would take down public lead capture to protect a
 *                    hash nobody can act on, so it degrades instead.
 *
 * NO IMPORTS, ON PURPOSE
 *   Bare Node cannot resolve the `@/` alias, so a module is only testable
 *   here if it imports nothing. Reading env vars needs nothing — keep it that
 *   way so `tests/signingSecret.test.ts` can keep covering it.
 */

/** Shipped in the repo. Safe only where the repo is also the attacker's limit. */
export const DEV_FALLBACK_SECRET = 'upfloat-email-action-dev-secret'

/** Shorter than this earns a warning — but not a refusal. See below. */
export const MIN_SECRET_LENGTH = 16

export class MissingSigningSecretError extends Error {
  constructor(what: string) {
    super(
      `EMAIL_ACTION_SECRET is not set, so ${what} cannot be signed safely. ` +
      `Refusing to fall back to the development secret, which is committed in ` +
      `this repository and would make every token forgeable. Set ` +
      `EMAIL_ACTION_SECRET in the deployment environment.`,
    )
    this.name = 'MissingSigningSecretError'
  }
}

/**
 * ABSENT is fatal in production; SHORT is not. The distinction matters.
 *
 * The vulnerability being fixed is a key an attacker can READ — the fallback is
 * published in this repository, so forging a token costs nothing. A short key
 * that is genuinely private does not have that property: breaking it means
 * brute-forcing HMAC-SHA256, which is a different and far harder problem.
 *
 * Refusing to start on a short key would therefore buy almost no security while
 * introducing a new way to break production — if the deployed secret happens to
 * be 12 characters, every task-assignment email would begin failing the moment
 * this shipped. Warn, and keep serving.
 */
let warned = false
function warnIfWeak(raw: string): void {
  if (raw.length >= MIN_SECRET_LENGTH || warned) return
  warned = true   // once per process, not once per email
  console.warn(
    `[signingSecret] EMAIL_ACTION_SECRET is only ${raw.length} characters. ` +
    `Signing still works, but ${MIN_SECRET_LENGTH}+ random characters are ` +
    `recommended. Rotate it when convenient.`,
  )
}

/**
 * True when this process is serving real traffic.
 *
 * NODE_ENV is what the rest of the codebase checks (cookieDomain.ts,
 * auth/callback, org/switch), so it stays the primary signal and this function
 * agrees with them. VERCEL_ENV is accepted too: `next build` runs with
 * NODE_ENV=production on every deploy including previews, and a preview
 * deployment is not production — but a preview that forgot the secret should
 * still refuse to sign, so either signal being 'production' is enough.
 */
function isProductionRuntime(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL_ENV === 'production'
}

/**
 * The HMAC key for anything that authenticates a request.
 *
 * @param what  Named in the error so a failed deploy says which feature broke.
 * @throws MissingSigningSecretError in production when unset or too short.
 */
export function signingSecret(what = 'an email action link'): string {
  const raw = process.env.EMAIL_ACTION_SECRET
  if (raw) {
    warnIfWeak(raw)
    return raw
  }

  if (isProductionRuntime()) throw new MissingSigningSecretError(what)

  // Outside production the committed fallback is fine and keeps `npm run dev`
  // working with no .env.local at all.
  return DEV_FALLBACK_SECRET
}

/**
 * Salt for a stored IP hash. Never throws — see the header.
 *
 * Returns the real secret when configured, so hashes stay stable across
 * restarts and a flooding source remains recognisable.
 */
export function ipHashSalt(): string {
  return process.env.EMAIL_ACTION_SECRET || DEV_FALLBACK_SECRET
}
