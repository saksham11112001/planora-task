/**
 * Is this file URL one our own upload endpoint produced?
 *
 * Both front doors for a declaration accept cert_url and proof_url from the
 * request body — the vendor form (app/api/msme/submit/[token]) and the firm
 * recording one that arrived by email (app/api/msme/declarations). Whatever
 * they store is later rendered to the firm as the vendor's certificate, so an
 * arbitrary URL getting in is a link the firm will click, believing it came
 * from their vendor.
 *
 * THE HOLE THIS CLOSES
 * --------------------
 * Both routes carried the same check, and it tested the Supabase form with
 * `includes()`:
 *
 *     u.includes('/storage/v1/object/public/attachments/msme/')
 *
 * A substring match is not an origin check. This passes:
 *
 *     https://evil.example/x?=/storage/v1/object/public/attachments/msme/a.pdf
 *
 * so a vendor holding a valid magic link could store any URL they liked and
 * have the firm open it — phishing, or simply logging when and from where the
 * firm looked. The http(s) form has to be anchored to our own origin.
 *
 * WHY r2: IS LEFT AS A PREFIX CHECK
 * ---------------------------------
 * An `r2:` value is not a URL. It is a key resolved against our own bucket by
 * r2SignedUrl, so it cannot address anything outside it however it is spelled
 * — the external-link problem simply does not arise. Tightening it further to
 * the uploading vendor's own folder would also reject certificates stored
 * under any earlier key shape, which is a real regression against a risk that
 * requires guessing `msme/<uuid>/<uuid>/<13-digit-timestamp>.pdf`.
 */

/** Where upload/[token] puts a file: msme/<org>/<vendor>/<timestamp>.<ext> */
export const MSME_KEY_PREFIX = 'msme/'

/** Supabase Storage's public path for the bucket these files live in. */
const PUBLIC_PATH = '/storage/v1/object/public/attachments/'

/**
 * `null` and `undefined` pass: a declaration with no certificate is normal,
 * and this is a format check, not a presence check.
 *
 * Anything that is neither absent nor a string fails — a caller sending an
 * object or a number is not describing a file we wrote.
 */
export function isMsmeStorageUrl(
  u:           unknown,
  supabaseUrl: string | undefined = process.env.NEXT_PUBLIC_SUPABASE_URL,
): boolean {
  if (u === null || u === undefined) return true
  if (typeof u !== 'string') return false

  // A key into our own bucket. Cannot point anywhere else.
  if (u.startsWith(`r2:${MSME_KEY_PREFIX}`)) return true

  // A public Supabase URL, anchored to our project's origin.
  const base = (supabaseUrl ?? '').replace(/\/+$/, '')
  // No configured origin means nothing can be proven about an http URL, and
  // guessing would re-open the hole. Refuse rather than wave it through.
  if (!base) return false

  return u.startsWith(`${base}${PUBLIC_PATH}${MSME_KEY_PREFIX}`)
}
