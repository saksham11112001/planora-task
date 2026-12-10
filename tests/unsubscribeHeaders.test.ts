import { test } from 'node:test'
import assert from 'node:assert/strict'
import { unsubscribeHeaders, ONE_CLICK_POST_VALUE } from '../lib/email/unsubscribeHeaders.ts'

/* These headers are what Gmail and Outlook read to show their own Unsubscribe
 * button. The alternative the recipient reaches for is "report spam", and that
 * verdict is recorded against the sending domain — where it follows every
 * other firm's vendor mail. */

test('an https URL gets both headers, so the provider offers one click', () => {
  const h = unsubscribeHeaders('https://upfloat.co/api/msme/unsubscribe/abc123')
  assert.equal(h['List-Unsubscribe'], '<https://upfloat.co/api/msme/unsubscribe/abc123>')
  assert.equal(h['List-Unsubscribe-Post'], ONE_CLICK_POST_VALUE)
})

test('the URI is wrapped in angle brackets, as RFC 2369 requires', () => {
  const h = unsubscribeHeaders('https://example.com/u/1')
  assert.ok(h['List-Unsubscribe'].startsWith('<'))
  assert.ok(h['List-Unsubscribe'].endsWith('>'))
})

test('plain http gets the opt-out header but NOT the one-click claim', () => {
  // RFC 8058 ties List-Unsubscribe-Post to an HTTPS URI. Claiming one-click
  // over http advertises a capability that does not work, and a provider that
  // tries it and fails has learned something worse than if we had claimed
  // nothing. A local APP_URL is exactly this case.
  const h = unsubscribeHeaders('http://localhost:3000/api/msme/unsubscribe/abc')
  assert.equal(h['List-Unsubscribe'], '<http://localhost:3000/api/msme/unsubscribe/abc>')
  assert.equal(h['List-Unsubscribe-Post'], undefined)
})

test('no URL means no headers, not an empty or broken one', () => {
  for (const v of [null, undefined, '', '   ']) {
    assert.deepEqual(unsubscribeHeaders(v as string | null), {})
  }
})

test('a non-http scheme is refused rather than advertised', () => {
  for (const v of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@b.co', 'ftp://x/y', '/relative/path']) {
    assert.deepEqual(unsubscribeHeaders(v), {}, `accepted ${v}`)
  }
})

test('a URL that would break the header field is refused', () => {
  // A newline would let the remainder be read as further headers; a stray
  // angle bracket would end the field early rather than be escaped.
  for (const v of [
    'https://x.co/a\r\nBcc: someone@else.com',
    'https://x.co/a\nX-Thing: y',
    'https://x.co/<script>',
    'https://x.co/a>b',
  ]) {
    assert.deepEqual(unsubscribeHeaders(v), {}, `accepted ${JSON.stringify(v)}`)
  }
})

test('the scheme check is case-insensitive', () => {
  assert.equal(
    unsubscribeHeaders('HTTPS://upfloat.co/u/1')['List-Unsubscribe-Post'],
    ONE_CLICK_POST_VALUE,
  )
})

test('the one-click value is exactly what RFC 8058 specifies', () => {
  // The provider matches on this string; a reworded value is ignored.
  assert.equal(ONE_CLICK_POST_VALUE, 'List-Unsubscribe=One-Click')
})
