import { test } from 'node:test'
import assert from 'node:assert/strict'
import { msmeToday } from '../lib/msme/today.ts'
import { todayInCountry, getCountry, DEFAULT_COUNTRY } from '../lib/locale/countries.ts'

/* msmeToday() decides which half-year every firm is shown, which period a
 * declaration is opened for, where the 15-day non-response window starts and
 * where the section 16 interest clock stops. Nothing tested it.
 *
 * It rests on one assumption the comment in countries.ts calls reliable but
 * never checks: that the en-CA locale formats as YYYY-MM-DD. If an ICU build
 * ever returned 12/10/2026 instead, nothing would throw — every date
 * comparison in this module is a STRING comparison, so the module would
 * silently start answering with the wrong period rather than failing. */

test('the date is ISO YYYY-MM-DD, which every comparison in the module assumes', () => {
  assert.match(msmeToday(), /^\d{4}-\d{2}-\d{2}$/)
})

test('it is India\u2019s today, not the server\u2019s', () => {
  // Vercel runs in UTC. Between 18:30 and 23:59 UTC the Indian date is already
  // tomorrow, and for the first 5.5 hours of 30 September and 31 March — the
  // two days this module exists for — a UTC date is the WRONG half-year.
  const now = new Date()
  const ist = new Date(now.getTime() + (5 * 60 + 30) * 60_000)
  const expected = ist.toISOString().slice(0, 10)
  assert.equal(msmeToday(), expected)
})

test('no country resolves to India without a lookup', () => {
  assert.equal(DEFAULT_COUNTRY, 'IN')
  assert.equal(getCountry(null).timezone, 'Asia/Kolkata')
  assert.equal(msmeToday(), todayInCountry('IN'))
})

test('an unknown or blank country falls back rather than throwing', () => {
  for (const code of [null, undefined, '', 'ZZ', 'not-a-country']) {
    assert.match(todayInCountry(code as string | null), /^\d{4}-\d{2}-\d{2}$/)
  }
})

test('the ISO date sorts chronologically as a plain string', () => {
  // The property the whole module relies on: period_end comparisons, the
  // .lt('period_end', …) carry-forward lookup, and outstandingOn()'s
  // invoiceDate > asOn test are all string comparisons.
  assert.ok('2026-03-31' < '2026-09-30')
  assert.ok('2026-09-30' < '2027-03-31')
  assert.ok('2026-04-01' > '2026-03-31')
})
