/**
 * One-click unsubscribe headers (RFC 8058).
 *
 * WHY THESE AND NOT JUST A LINK IN THE BODY
 * -----------------------------------------
 * A link in the footer is something the recipient has to find. These headers
 * are what the mailbox provider reads, and they are why Gmail and Outlook show
 * their own "Unsubscribe" button next to the sender name. Since February 2024
 * Gmail and Yahoo require them of bulk senders, and the alternative the
 * recipient reaches for is "report spam" — a verdict recorded against the
 * SENDING DOMAIN, where it then follows every other message the firm sends,
 * including the ones to vendors who were never bothered.
 *
 * WHY THE HTTPS CHECK IS NOT OPTIONAL
 * -----------------------------------
 * RFC 8058 ties the two headers together: List-Unsubscribe-Post is only
 * meaningful when List-Unsubscribe carries an HTTPS URI the provider can POST
 * to. Announcing one-click over plain http — which is what a local or
 * self-hosted APP_URL yields — advertises a capability that does not work, and
 * a provider that tries it and fails has learned something worse about the
 * domain than if nothing had been claimed. So http gets the RFC 2369 header
 * alone: still a real opt-out, just not a one-click one.
 *
 * HOW THE ENDPOINT HAS TO BEHAVE
 * ------------------------------
 * The provider POSTs `List-Unsubscribe=One-Click` with no cookies, no session
 * and no second step, so /api/msme/unsubscribe/[token] must act on POST alone
 * and ignore the body. It does. Note this is also why the opt-out could not
 * stay on GET: scanners follow links, and the one caller that must be obeyed
 * without confirmation is a POST.
 *
 * No imports, so the unit tests can load it directly.
 */

/** The header name a provider reads for the one-click POST. */
export const ONE_CLICK_POST_VALUE = 'List-Unsubscribe=One-Click'

/**
 * Headers for a message carrying `url` as its opt-out, or `{}` when there is
 * nothing usable to advertise.
 */
export function unsubscribeHeaders(
  url: string | null | undefined,
): Record<string, string> {
  if (typeof url !== 'string') return {}
  const trimmed = url.trim()
  if (!trimmed) return {}

  // Angle brackets are required by RFC 2369, and a URI containing one would
  // break the field it is written into rather than be escaped.
  if (trimmed.includes('<') || trimmed.includes('>')) return {}
  // A header value cannot span lines. A newline here would let the rest of a
  // crafted URL be read as additional headers.
  if (/[\r\n]/.test(trimmed)) return {}

  const isHttps = trimmed.toLowerCase().startsWith('https://');
  const isHttp  = trimmed.toLowerCase().startsWith('http://')
  if (!isHttps && !isHttp) return {}

  return {
    'List-Unsubscribe': `<${trimmed}>`,
    // Only alongside HTTPS — see the note above.
    ...(isHttps ? { 'List-Unsubscribe-Post': ONE_CLICK_POST_VALUE } : {}),
  }
}
