/**
 * A declaration now has two front doors: the vendor's magic-link form, and the
 * office keying in a certificate the vendor emailed. Both write the same
 * columns on the same row and feed the same statutory return.
 *
 * These tests pin the thing that matters: the two doors cannot drift apart on
 * what they accept, and a not-MSME declaration never keeps MSME details.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { buildDeclarationFields } from '../lib/msme/declarationInput.ts'

const NOW = '2026-09-30T00:00:00.000Z'

/** Narrow to the success branch, failing with the actual error if it is not. */
function fieldsOf(r: ReturnType<typeof buildDeclarationFields>) {
  assert.equal(r.ok, true, r.ok ? '' : `expected success, got: ${r.error}`)
  return (r as { ok: true; fields: Record<string, unknown> }).fields
}

describe('buildDeclarationFields — MSME path', () => {
  const valid = {
    udyam_number:       'UDYAM-MH-15-0012345',
    msme_category:      'micro',
    nature_of_business: 'trader',
  }

  test('accepts a well-formed declaration', () => {
    const f = fieldsOf(buildDeclarationFields(valid, NOW))
    assert.equal(f.status, 'submitted')
    assert.equal(f.is_not_msme, false)
    assert.equal(f.udyam_number, 'UDYAM-MH-15-0012345')
    assert.equal(f.submitted_at, NOW)
  })

  test('upper-cases and trims the Udyam number', () => {
    const f = fieldsOf(buildDeclarationFields(
      { ...valid, udyam_number: '  udyam-mh-15-0012345  ' }, NOW))
    assert.equal(f.udyam_number, 'UDYAM-MH-15-0012345')
  })

  test('rejects a malformed Udyam number', () => {
    for (const bad of ['UDYAM-M-15-0012345', 'UDYAM-MH-5-0012345', 'UDYAM-MH-15-001234', 'MH-15-0012345', '']) {
      const r = buildDeclarationFields({ ...valid, udyam_number: bad }, NOW)
      assert.equal(r.ok, false, `expected "${bad}" to be rejected`)
    }
  })

  test('rejects an unknown category or nature', () => {
    assert.equal(buildDeclarationFields({ ...valid, msme_category: 'large' }, NOW).ok, false)
    assert.equal(buildDeclarationFields({ ...valid, nature_of_business: 'farmer' }, NOW).ok, false)
    assert.equal(buildDeclarationFields({ ...valid, msme_category: undefined }, NOW).ok, false)
  })

  test('treats absent, null and empty amount as not stated — never as zero', () => {
    for (const v of [undefined, null, '']) {
      const f = fieldsOf(buildDeclarationFields({ ...valid, outstanding_amount: v }, NOW))
      assert.equal(f.outstanding_amount, null)
    }
  })

  test('keeps a genuine zero, which is not the same as unstated', () => {
    const f = fieldsOf(buildDeclarationFields({ ...valid, outstanding_amount: 0 }, NOW))
    assert.equal(f.outstanding_amount, 0)
  })

  test('accepts a numeric string, as an HTML form sends it', () => {
    const f = fieldsOf(buildDeclarationFields({ ...valid, outstanding_amount: '1500.50' }, NOW))
    assert.equal(f.outstanding_amount, 1500.5)
  })

  test('rejects a negative or non-numeric amount', () => {
    assert.equal(buildDeclarationFields({ ...valid, outstanding_amount: -1 }, NOW).ok, false)
    assert.equal(buildDeclarationFields({ ...valid, outstanding_amount: 'abc' }, NOW).ok, false)
    assert.equal(buildDeclarationFields({ ...valid, outstanding_amount: Infinity }, NOW).ok, false)
  })

  test('never sets consent — that belongs only to the path that captured it', () => {
    const f = fieldsOf(buildDeclarationFields(valid, NOW))
    assert.ok(!('consent_at' in f), 'consent_at must be added by the caller, not here')
  })
})

describe('buildDeclarationFields — not-MSME path', () => {
  test('requires a declarant name', () => {
    assert.equal(buildDeclarationFields({ is_not_msme: true }, NOW).ok, false)
    assert.equal(buildDeclarationFields({ is_not_msme: true, declarant_name: '   ' }, NOW).ok, false)
  })

  test('clears every MSME detail carry-forward may have pre-filled', () => {
    const f = fieldsOf(buildDeclarationFields({
      is_not_msme:        true,
      declarant_name:     'R. Mehta',
      // All of these arrive pre-filled from the previous half-year.
      udyam_number:       'UDYAM-MH-15-0012345',
      msme_category:      'micro',
      nature_of_business: 'trader',
      outstanding_amount: 5000,
      cert_url:           'r2:msme/old-cert.pdf',
    }, NOW))

    assert.equal(f.status, 'not_msme')
    assert.equal(f.is_not_msme, true)
    assert.equal(f.declarant_name, 'R. Mehta')
    // A non-MSME declaration carrying a Udyam registration is a contradiction.
    for (const k of ['udyam_number', 'pan', 'udyam_registered_on', 'msme_category',
                     'nature_of_business', 'outstanding_amount', 'cert_url', 'proof_url']) {
      assert.equal(f[k], null, `${k} must be cleared on a not-MSME declaration`)
    }
  })

  test('trims the declarant name', () => {
    const f = fieldsOf(buildDeclarationFields(
      { is_not_msme: true, declarant_name: '  R. Mehta  ' }, NOW))
    assert.equal(f.declarant_name, 'R. Mehta')
  })
})
