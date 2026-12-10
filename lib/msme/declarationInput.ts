/**
 * What a valid MSME declaration looks like, in one place.
 *
 * A declaration can now arrive two ways: the vendor fills the magic-link form,
 * or the vendor emails their certificate and the firm keys it in. Both end up
 * in the same column on the same row and feed the same statutory return, so
 * they must agree on what is acceptable — a Udyam number the form rejects must
 * not be storable through the office path.
 *
 * This is deliberately a pure function with no database and no request object,
 * which is what lets it be tested directly.
 *
 * It returns the FIELDS COMMON to both paths. Each caller adds what only
 * applies to it:
 *   the vendor form  → consent_at, captured from a tick-box the vendor saw
 *   the offline path → source, recorded_by, offline_note
 */

/** Udyam Registration Number, e.g. UDYAM-MH-15-0012345. */
export const UDYAM_REGEX = /^UDYAM-[A-Z]{2}-\d{2}-\d{7}$/

/**
 * Upper bound on a declared balance: one lakh crore rupees.
 *
 * Not a business rule — a guard against a number that breaks the report it
 * feeds. The figure arrives from a text box on a form filled in by a third
 * party, and section43b's money() rounds with `value * 100`, which overflows
 * to Infinity well before Number does. Infinity then propagates through the
 * schedule total and `JSON.stringify` emits it as **null**, so one vendor
 * typing a long enough number empties the total for every other vendor in the
 * return — silently, and on a screen a CA reads before filing.
 *
 * Set where no real MSME supplier balance can reach, so it only ever catches
 * a slipped key or a paste into the wrong box.
 */
export const MAX_OUTSTANDING_AMOUNT = 1e12

export const MSME_CATEGORIES = ['micro', 'small', 'medium'] as const
export const BUSINESS_NATURES = ['manufacturer', 'service_provider', 'trader'] as const

export interface DeclarationInput {
  is_not_msme?:        unknown
  declarant_name?:     unknown
  udyam_number?:       unknown
  msme_category?:      unknown
  nature_of_business?: unknown
  outstanding_amount?: unknown
  cert_url?:           string | null
  proof_url?:          string | null
}

export type DeclarationResult =
  | { ok: true;  fields: Record<string, unknown> }
  | { ok: false; error: string }

/**
 * Validate one declaration and return the columns to write.
 *
 * `now` is passed in rather than read from the clock so a caller can stamp
 * every field of one submission with the same instant, and so tests are not
 * time-dependent.
 */
export function buildDeclarationFields(
  input: DeclarationInput,
  now: string,
): DeclarationResult {
  if (input.is_not_msme) {
    const name = typeof input.declarant_name === 'string' ? input.declarant_name.trim() : ''
    if (!name) return { ok: false, error: 'Please enter your name for the declaration' }

    return {
      ok: true,
      fields: {
        status:         'not_msme',
        is_not_msme:    true,
        declarant_name: name,
        declared_at:    now,
        submitted_at:   now,
        // Clear the MSME-only details that carry-forward pre-filled.
        //
        // A vendor who declared as an MSME last half-year arrives with their
        // Udyam number, category and certificate already copied in. If they
        // now declare they are NOT an MSME, leaving those behind would store,
        // and export, a non-MSME declaration carrying a Udyam registration —
        // a contradiction an auditor would rightly question.
        //
        // Nothing is lost: the previous period's declaration still holds them.
        udyam_number:        null,
        pan:                 null,
        udyam_registered_on: null,
        msme_category:       null,
        nature_of_business:  null,
        outstanding_amount:  null,
        cert_url:            null,
        proof_url:           null,
      },
    }
  }

  const udyamRaw = typeof input.udyam_number === 'string' ? input.udyam_number.trim() : ''
  if (!udyamRaw) return { ok: false, error: 'Udyam Registration Number is required' }

  const udyamClean = udyamRaw.toUpperCase()
  if (!UDYAM_REGEX.test(udyamClean)) {
    return {
      ok: false,
      error: 'Invalid Udyam number format. Expected: UDYAM-XX-00-0000000 (e.g. UDYAM-MH-15-0012345)',
    }
  }

  if (!MSME_CATEGORIES.includes(input.msme_category as never)) {
    return { ok: false, error: 'Please select an MSME category' }
  }
  if (!BUSINESS_NATURES.includes(input.nature_of_business as never)) {
    return { ok: false, error: 'Please select nature of business' }
  }

  // Optional. Absent, null and empty string all mean "not stated", which is
  // different from zero — a vendor may legitimately be owed nothing.
  const amtRaw = input.outstanding_amount
  let amount: number | null = null
  if (amtRaw !== undefined && amtRaw !== null && amtRaw !== '') {
    const n = Number(amtRaw)
    if (!Number.isFinite(n) || n < 0) {
      return { ok: false, error: 'Outstanding amount must be a non-negative number' }
    }
    if (n > MAX_OUTSTANDING_AMOUNT) {
      return { ok: false, error: 'Outstanding amount looks too large — please check the figure' }
    }
    amount = n
  }

  return {
    ok: true,
    fields: {
      status:             'submitted',
      is_not_msme:        false,
      udyam_number:       udyamClean,
      msme_category:      input.msme_category,
      nature_of_business: input.nature_of_business,
      outstanding_amount: amount,
      cert_url:           input.cert_url  ?? null,
      proof_url:          input.proof_url ?? null,
      submitted_at:       now,
    },
  }
}
