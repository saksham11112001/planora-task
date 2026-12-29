// HMAC signature for one-click marketing unsubscribe links.
// Lives in lib/ (not the route file) because route files may only export handlers.
import crypto from 'node:crypto'
// `.ts` extension so bare Node can resolve this when the test runner loads
// the module directly -- the same reason lib/msme/slots.ts and 15 other
// files spell their sibling imports out. Next resolves it either way.
import { signingSecret, DEV_FALLBACK_SECRET } from './signingSecret.ts'

// Throws in production when EMAIL_ACTION_SECRET is unset. That stops the
// engagement-email job from building a batch, which is the safe direction: an
// unsubscribe link signed with a repo-committed key lets a stranger opt other
// people out, and a link that cannot be trusted is worse than a send we skip.
function secret() {
  return signingSecret('a marketing unsubscribe link')
}

function sigWith(key: string, userId: string): string {
  return crypto.createHmac('sha256', key).update(`mkt-unsub:${userId}`).digest('base64url')
}

export function marketingUnsubSig(userId: string): string {
  return sigWith(secret(), userId)
}

export function marketingUnsubUrl(userId: string): string {
  const app = process.env.NEXT_PUBLIC_APP_URL ?? 'https://upfloat.co'
  return `${app}/api/marketing/unsubscribe?u=${encodeURIComponent(userId)}&s=${marketingUnsubSig(userId)}`
}

/**
 * The same signature, made with the development secret committed in this repo.
 *
 * WHY THIS EXISTS
 *   The engagement engine shipped in July 2026 and ran weekly for five months
 *   with EMAIL_ACTION_SECRET unset in production, so every unsubscribe link in
 *   every one of those emails was signed with DEV_FALLBACK_SECRET. Setting a
 *   real secret -- which is the right thing to do and fixes a forgeable task
 *   action token -- makes all of them verify as tampered.
 *
 *   Unlike an action token, an unsubscribe link has NO expiry, so those links
 *   do not age out. They sit in five months of delivered mail, and a recipient
 *   who clicks Unsubscribe and is told the link is invalid reaches for "report
 *   spam" instead -- a verdict recorded against upfloat.co, the domain that
 *   also carries every client's vendor chases and task notifications. Since
 *   February 2024 Gmail and Yahoo both expect a working opt-out from bulk
 *   senders, so a dead one costs deliverability, not just goodwill.
 *
 * WHY IT IS SAFE HERE AND NOWHERE ELSE
 *   A forged signature on THIS route can do exactly one thing: opt somebody out
 *   of marketing email. It cannot opt anyone back in, cannot read anything, and
 *   the opt-out only happens on POST. Task, approval and compliance mail is
 *   explicitly unaffected -- the route's own confirmation page says so.
 *
 *   That is a different class of harm from a task action token, where the same
 *   fallback let a stranger approve or complete work AS a genuine assignee. So
 *   the grace applies to unsubscribe alone: actionToken.ts stays fail-closed,
 *   and this function is deliberately not exported to it.
 *
 * WHEN TO DELETE THIS
 *   Once no engagement email signed before the secret was set is still in
 *   anyone's inbox. verifyMarketingUnsubSig logs each legacy acceptance, so
 *   "the log has been quiet for months" is the signal, not a guess.
 */
export function marketingUnsubSigLegacy(userId: string): string {
  return sigWith(DEV_FALLBACK_SECRET, userId)
}

/** Which key signed a link: the configured one, the legacy one, or neither. */
export type UnsubSigSource = 'current' | 'legacy' | false

/** Constant-time compare on BYTES, not on string length.
 *
 *  The length is checked FIRST and separately because timingSafeEqual throws
 *  when the two byte lengths differ. The route used to compare `s.length` to
 *  the expected string length and then hand both buffers over, so a signature
 *  containing a multi-byte character passed the length check, failed inside
 *  timingSafeEqual, and turned a tampered link into a 500 instead of a clean
 *  refusal. */
function sigEquals(got: Buffer, expected: Buffer): boolean {
  if (got.length !== expected.length) return false
  return crypto.timingSafeEqual(got, expected)
}

/**
 * Verifies an unsubscribe signature against the configured secret first, then
 * the legacy one. Returns which matched so the caller can log the legacy path.
 *
 * Never throws. marketingUnsubSig() refuses to sign in production with the
 * secret unset, and that refusal must not reach the route: an unsubscribe that
 * answers 500 is the one outcome worse than one that answers 400.
 */
export function verifyMarketingUnsubSig(userId: string, sig: string): UnsubSigSource {
  if (!userId || !sig) return false
  const got = Buffer.from(sig)

  try {
    if (sigEquals(got, Buffer.from(marketingUnsubSig(userId)))) return 'current'
  } catch {
    // EMAIL_ACTION_SECRET unset in production. Nothing can be signed with the
    // current key, so every live link is a legacy one -- fall through.
  }

  if (sigEquals(got, Buffer.from(marketingUnsubSigLegacy(userId)))) return 'legacy'
  return false
}
