/**
 * Validation and normalisation for public lead capture.
 *
 * Imports nothing, so the rules an anonymous caller is held to can be tested
 * without a Supabase client or a Next request — the same reason
 * lib/msme/declarationInput.ts is separate from its route.
 */

/** Stricter than the RFC on purpose: the address has to be mailable, and
 *  anything exotic enough to fail this is far more likely a typo or an
 *  injection attempt than an address a CA firm actually uses. */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i

/** Upper bounds, so a public endpoint cannot be used to write large rows.
 *  Values are TRIMMED to these rather than rejected — a long firm name is a
 *  real lead with a long firm name, and losing it over a character count is
 *  the worse outcome. */
export const LIMITS = {
  email: 254, name: 120, firm_name: 160, phone: 32, utm: 80, path: 200, ua: 300,
} as const

/** Trim, bound, and treat blank as absent. Anything not a string is absent —
 *  a caller sending `{name: {...}}` gets null, not an object written to a
 *  text column. */
export function str(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t ? t.slice(0, max) : null
}

/** Normalises an address for storage: trimmed, bounded, lowercased.
 *
 *  Lowercasing is required, not cosmetic. The unique index is on the email
 *  COLUMN (an index over lower(email) is not addressable by PostgREST's
 *  on_conflict parameter), so without this, two cases of one address become
 *  two leads and the list needs deduplicating by hand. */
export function normaliseEmail(v: unknown): string | null {
  const t = str(v, LIMITS.email)
  return t ? t.toLowerCase() : null
}

export function isValidEmail(v: unknown): v is string {
  const e = normaliseEmail(v)
  return !!e && EMAIL_RE.test(e)
}
