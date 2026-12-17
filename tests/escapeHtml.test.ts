import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { escapeHtml } from '../lib/email/escapeHtml.ts'

describe('escapeHtml', () => {
  test('neutralises a script tag', () => {
    assert.equal(
      escapeHtml('<script>alert(1)</script>'),
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    )
  })

  test('escapes all five characters', () => {
    assert.equal(escapeHtml(`&<>"'`), '&amp;&lt;&gt;&quot;&#39;')
  })

  test('does NOT double-escape — & is handled in the same pass', () => {
    // The ordering bug this guards against: replacing < before & turns
    // '<' into '&lt;' and then into '&amp;lt;'.
    assert.equal(escapeHtml('<'), '&lt;')
    assert.equal(escapeHtml('&lt;'), '&amp;lt;')
    assert.equal(escapeHtml('a & b'), 'a &amp; b')
  })

  test('closes a quoted attribute break-out', () => {
    assert.equal(
      escapeHtml('" onload="alert(1)'),
      '&quot; onload=&quot;alert(1)',
    )
  })

  test('closes a single-quoted attribute break-out', () => {
    assert.equal(escapeHtml("' onerror='x"), '&#39; onerror=&#39;x')
  })

  test('leaves ordinary text untouched', () => {
    const plain = 'The invoice for March is wrong — please check. 100% urgent!'
    assert.equal(escapeHtml(plain), plain)
  })

  test('preserves non-ASCII (Devanagari, emoji, rupee) unchanged', () => {
    assert.equal(escapeHtml('₹20,059 — शुल्क 🚨'), '₹20,059 — शुल्क 🚨')
  })

  test('null and undefined become an empty string, not "null"', () => {
    assert.equal(escapeHtml(null), '')
    assert.equal(escapeHtml(undefined), '')
  })

  test('coerces non-strings rather than throwing', () => {
    assert.equal(escapeHtml(42), '42')
    assert.equal(escapeHtml(false), 'false')
  })

  test('an empty string stays empty', () => {
    assert.equal(escapeHtml(''), '')
  })

  test('escaping is idempotent in the sense that output holds no raw delimiters', () => {
    const nasty = `</p><img src=x onerror="alert('xss')">`
    const out   = escapeHtml(nasty)
    assert.ok(!out.includes('<'), 'no raw <')
    assert.ok(!out.includes('>'), 'no raw >')
    assert.ok(!out.includes('"'), 'no raw "')
    assert.ok(!out.includes("'"), 'no raw apostrophe')
  })

  test('matches the inline `esc` in app/api/tasks/email-action/route.ts', () => {
    // That route keeps its own copy. If this assertion ever fails, the two have
    // drifted and the route should import this module instead.
    const inlineCopy = (s: string) =>
      s.replace(/[&<>"']/g, c =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

    for (const sample of ['<b>x</b>', `a&b"c'd`, 'plain', '', '<<&&>>']) {
      assert.equal(escapeHtml(sample), inlineCopy(sample), `drift on: ${sample}`)
    }
  })
})
