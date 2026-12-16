// Validation rules for the public lead-capture endpoint — the only
// unauthenticated write path anonymous visitors can reach.
import { test, describe } from 'node:test'
import assert             from 'node:assert/strict'
import { str, LIMITS, normaliseEmail, isValidEmail, EMAIL_RE }
  from '../lib/marketing/leadInput.ts'

describe('str', () => {
  test('trims and keeps real values', () => {
    assert.equal(str('  Sharma & Co  ', 100), 'Sharma & Co')
  })

  test('blank and whitespace-only become absent, not empty strings', () => {
    assert.equal(str('', 100), null)
    assert.equal(str('   ', 100), null)
  })

  test('non-strings are absent rather than coerced', () => {
    // A caller sending {name: {}} must not write "[object Object]" to a column.
    for (const v of [undefined, null, 42, true, {}, [], () => {}]) {
      assert.equal(str(v, 100), null, `${typeof v}`)
    }
  })

  test('over-long values are trimmed, not rejected', () => {
    // A long firm name is a real lead, not an attack. Losing it would be worse
    // than storing a truncated name.
    const out = str('x'.repeat(500), 160)
    assert.equal(out?.length, 160)
  })

  test('trimming happens before the length cap', () => {
    assert.equal(str('  ' + 'a'.repeat(10) + '  ', 10), 'a'.repeat(10))
  })
})

describe('normaliseEmail', () => {
  test('lowercases, because the unique index is on the column', () => {
    // Without this, Partner@Firm.CO and partner@firm.co become two leads.
    assert.equal(normaliseEmail('Partner@Firm.CO'), 'partner@firm.co')
  })

  test('trims surrounding whitespace from a pasted address', () => {
    assert.equal(normaliseEmail('  ca@sng.co \n'), 'ca@sng.co')
  })

  test('absent input stays absent', () => {
    assert.equal(normaliseEmail(undefined), null)
    assert.equal(normaliseEmail(''), null)
    assert.equal(normaliseEmail({}), null)
  })

  test('is idempotent', () => {
    const once = normaliseEmail('CA@SNG.CO')
    assert.equal(normaliseEmail(once), once)
  })
})

describe('isValidEmail', () => {
  test('accepts the addresses a CA firm actually uses', () => {
    for (const e of [
      'ca@sng.co', 'partner.name@firm.co.in', 'info+msme@upfloat.co',
      'a@b.io', 'FIRM@EXAMPLE.COM',
    ]) assert.ok(isValidEmail(e), e)
  })

  test('refuses addresses that are not mailable', () => {
    for (const e of [
      '', 'notanemail', 'no@tld', 'no@tld.', '@firm.co', 'spaces in@firm.co',
      'two@@firm.co', 'trailing@firm.co.', 'a@b.c',
    ]) assert.ok(!isValidEmail(e), e)
  })

  test('refuses a header-injection attempt', () => {
    // A newline in an address is how a naive sender gets extra headers.
    assert.ok(!isValidEmail('victim@firm.co\nBcc: everyone@else.co'))
    assert.ok(!isValidEmail('victim@firm.co\r\nSubject: hijacked'))
  })

  test('refuses non-strings', () => {
    for (const v of [undefined, null, 42, {}, []]) assert.ok(!isValidEmail(v))
  })

  test('validates the NORMALISED form, so case never decides validity', () => {
    assert.equal(isValidEmail('CA@SNG.CO'), isValidEmail('ca@sng.co'))
  })

  test('an address at the length cap is still judged on content', () => {
    // 254 is the cap; the truncation must not itself create a valid-looking
    // address out of an invalid one.
    const long = 'a'.repeat(300) + '@firm.co'
    assert.equal(normaliseEmail(long)?.length, LIMITS.email)
    assert.ok(!isValidEmail(long), 'truncation invented a valid address')
  })
})

describe('EMAIL_RE', () => {
  test('is anchored at both ends', () => {
    // An unanchored pattern would accept anything containing an address.
    assert.ok(!EMAIL_RE.test('prefix ca@sng.co suffix'))
    assert.ok(EMAIL_RE.test('ca@sng.co'))
  })

  test('carries no global flag, so repeated tests do not alternate', () => {
    // A /g regex reused with .test() toggles via lastIndex — a classic bug
    // that would make every second submission fail.
    assert.ok(!EMAIL_RE.global)
    for (let i = 0; i < 4; i++) assert.ok(EMAIL_RE.test('ca@sng.co'), `call ${i}`)
  })
})
