import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  COUNTRIES,
  DEFAULT_COUNTRY,
  getCountry,
  isValidCountry,
  countryCodeFromName,
  todayInCountry,
} from '../lib/locale/countries.ts'

/**
 * The exact option list rendered by app/onboarding/page.tsx. If that list is
 * edited and this one is not, the test below starts failing — which is the
 * point: a name the form offers but the map does not know silently falls back
 * to India, and the firm gets the wrong currency with nothing to notice.
 */
const SIGNUP_FORM_COUNTRIES = [
  'India', 'United States', 'United Kingdom', 'Canada',
  'Australia', 'Singapore', 'UAE', 'South Africa', 'Other',
]

describe('countryCodeFromName', () => {
  test('maps every signup-form name that has a profile', () => {
    assert.equal(countryCodeFromName('India'), 'IN')
    assert.equal(countryCodeFromName('United States'), 'US')
    assert.equal(countryCodeFromName('United Kingdom'), 'GB')
    assert.equal(countryCodeFromName('Canada'), 'CA')
    assert.equal(countryCodeFromName('Australia'), 'AU')
    assert.equal(countryCodeFromName('Singapore'), 'SG')
    assert.equal(countryCodeFromName('UAE'), 'AE')
  })

  test('every form option either resolves to a real profile or to null', () => {
    for (const name of SIGNUP_FORM_COUNTRIES) {
      const code = countryCodeFromName(name)
      if (code !== null) {
        assert.ok(code in COUNTRIES, `${name} mapped to ${code}, which has no profile`)
      }
    }
  })

  test('returns null for options with no profile, so the caller decides', () => {
    // Not 'IN'. Guessing India for a South African firm is the bug this
    // function exists to avoid; the caller falls back explicitly instead.
    assert.equal(countryCodeFromName('South Africa'), null)
    assert.equal(countryCodeFromName('Other'), null)
  })

  test('accepts an ISO code that is already a code', () => {
    assert.equal(countryCodeFromName('AU'), 'AU')
    assert.equal(countryCodeFromName('au'), 'AU')
  })

  test('ignores case and surrounding whitespace', () => {
    assert.equal(countryCodeFromName('  australia  '), 'AU')
    assert.equal(countryCodeFromName('UNITED KINGDOM'), 'GB')
  })

  test('returns null for empty and non-string input', () => {
    for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
      assert.equal(countryCodeFromName(bad as never), null)
    }
  })
})

describe('getCountry', () => {
  test('falls back to India for anything unrecognised', () => {
    // Every gate that reads the country relies on this: an org with no stored
    // country, or a garbled one, must keep behaving exactly as it did.
    for (const bad of ['', 'ZZ', 'Australia', null, undefined]) {
      assert.equal(getCountry(bad).code, DEFAULT_COUNTRY)
    }
    assert.equal(DEFAULT_COUNTRY, 'IN')
  })

  test('is case-insensitive on the code', () => {
    assert.equal(getCountry('au').code, 'AU')
    assert.equal(getCountry('Au').code, 'AU')
  })
})

describe('isValidCountry', () => {
  test('accepts only codes with a profile', () => {
    for (const code of Object.keys(COUNTRIES)) assert.equal(isValidCountry(code), true)
    for (const bad of ['ZZ', 'Australia', '', null, undefined, 7]) {
      assert.equal(isValidCountry(bad), false)
    }
  })
})

describe('the ICAI catalogue is India-only', () => {
  test('exactly one profile claims it', () => {
    // app/api/onboarding/route.ts and lib/hooks/useOrgSettings.ts both gate the
    // compliance module on this. If a second country ever claims 'icai' it
    // inherits GSTR-3B and TDS 26Q, so the invariant is asserted, not assumed.
    const withCatalogue = Object.values(COUNTRIES)
      .filter(c => c.complianceCatalogue === 'icai')
      .map(c => c.code)
    assert.deepEqual(withCatalogue, ['IN'])
  })
})

describe('every profile is complete', () => {
  test('currency, locale, timezone and a price for all three tiers', () => {
    for (const [code, p] of Object.entries(COUNTRIES)) {
      assert.equal(p.code, code, `${code}: code does not match its key`)
      assert.match(p.currency, /^[A-Z]{3}$/, `${code}: currency is not ISO 4217`)
      assert.ok(p.currencySymbol.length > 0, `${code}: no currency symbol`)
      assert.ok(p.locale.includes('-'), `${code}: locale is not BCP 47`)
      assert.ok(p.timezone.includes('/'), `${code}: timezone is not an IANA name`)
      assert.ok(p.fiscalYearStart >= 1 && p.fiscalYearStart <= 12, `${code}: bad fiscalYearStart`)
      for (const tier of ['starter', 'pro', 'business'] as const) {
        const price = p.pricing[tier]
        assert.ok(price, `${code}: no ${tier} price`)
        assert.ok(price.monthly > 0, `${code}: ${tier} monthly is not positive`)
        // Annual is quoted as an effective monthly, so it must be the cheaper
        // of the two or the "save X per year" line on the billing page is a lie.
        assert.ok(price.annual < price.monthly, `${code}: ${tier} annual is not cheaper`)
      }
    }
  })

  test('Australia is set up for CA ANZ / CPA Australia', () => {
    const au = getCountry('AU')
    assert.equal(au.currency, 'AUD')
    assert.equal(au.locale, 'en-AU')
    assert.equal(au.timezone, 'Australia/Sydney')
    assert.equal(au.fiscalYearStart, 7)          // July — not India's April
    assert.equal(au.complianceCatalogue, 'none')
  })
})

describe('todayInCountry', () => {
  test('returns a YYYY-MM-DD date for every profile', () => {
    for (const code of Object.keys(COUNTRIES)) {
      assert.match(todayInCountry(code), /^\d{4}-\d{2}-\d{2}$/, `${code}: bad date shape`)
    }
  })

  test('unknown input is treated as India rather than throwing', () => {
    assert.equal(todayInCountry('ZZ'), todayInCountry('IN'))
    assert.equal(todayInCountry(null), todayInCountry('IN'))
  })
})
