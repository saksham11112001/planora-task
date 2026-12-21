import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  financialYearOf, isValidFinancialYear, previousFinancialYear,
  nextFinancialYear, financialYearOptions, rebaseDatesToFy,
} from '../lib/ca/financialYear.ts'

/* ── which year a date belongs to ────────────────────────────────────────── */

test('April starts a new financial year', () => {
  assert.equal(financialYearOf('2026-04-01'), '2026-27')
  assert.equal(financialYearOf('2026-12-31'), '2026-27')
})

test('January to March belong to the year that began the previous April', () => {
  // The off-by-one this exists to stop people rewriting.
  assert.equal(financialYearOf('2027-01-15'), '2026-27')
  assert.equal(financialYearOf('2027-03-31'), '2026-27')
})

test('the year rolls on 1 April, not 1 January', () => {
  assert.equal(financialYearOf('2027-03-31'), '2026-27')
  assert.equal(financialYearOf('2027-04-01'), '2027-28')
})

test('a century boundary formats the second half correctly', () => {
  assert.equal(financialYearOf('2099-04-01'), '2099-00')
  assert.equal(financialYearOf('2100-03-31'), '2099-00')
})

test('an unparseable date yields empty rather than a wrong year', () => {
  assert.equal(financialYearOf('rubbish'), '')
  assert.equal(financialYearOf(''), '')
})

/* ── validation ─────────────────────────────────────────────────────────── */

test('a well-formed label with consecutive halves is valid', () => {
  assert.ok(isValidFinancialYear('2026-27'))
  assert.ok(isValidFinancialYear('2099-00'))
})

test('halves that do not follow on are rejected', () => {
  // '2026-28' is a typo, not a range.
  assert.ok(!isValidFinancialYear('2026-28'))
  assert.ok(!isValidFinancialYear('2026-26'))
})

test('malformed labels are rejected', () => {
  for (const v of ['FY26-27', '26-27', '', null, undefined, 202627, '2026-2027', '20266']) {
    assert.ok(!isValidFinancialYear(v), `accepted ${String(v)}`)
  }
})

test('a bare calendar year is valid now, and was not before', () => {
  // Deliberate change. A country whose financial year starts on 1 January —
  // the US, Canada, Singapore, the UAE — has a financial year that IS a
  // calendar year, and labelling 2026 as '2026-27' would be a plain lie.
  // India is untouched: it still produces and accepts '2026-27'.
  assert.ok(isValidFinancialYear('2026'))
  assert.ok(isValidFinancialYear(' 2026 '))
  assert.equal(nextFinancialYear('2026'), '2027', 'the shape has to survive stepping')
  assert.equal(previousFinancialYear('2026'), '2025')
  assert.equal(nextFinancialYear('2026-27'), '2027-28', 'and India must keep its own')
})

/* ── stepping ───────────────────────────────────────────────────────────── */

test('stepping back and forward crosses years correctly', () => {
  assert.equal(previousFinancialYear('2026-27'), '2025-26')
  assert.equal(nextFinancialYear('2026-27'), '2027-28')
})

test('stepping over a century boundary keeps the two-digit half right', () => {
  assert.equal(nextFinancialYear('2099-00'), '2100-01')
  assert.equal(previousFinancialYear('2100-01'), '2099-00')
})

test('stepping forward then back returns to the same year', () => {
  for (const fy of ['2025-26', '2026-27', '2099-00']) {
    assert.equal(previousFinancialYear(nextFinancialYear(fy)), fy)
  }
})

test('an invalid year is returned unchanged rather than mangled', () => {
  assert.equal(nextFinancialYear('rubbish'), 'rubbish')
  assert.equal(previousFinancialYear('2026-28'), '2026-28')
})

/* ── selector options ───────────────────────────────────────────────────── */

test('the selector offers last year, this year and next', () => {
  assert.deepEqual(financialYearOptions('2026-10-18'), ['2025-26', '2026-27', '2027-28'])
})

test('the options always contain the current year, whatever the date', () => {
  // The hardcoded list this replaces would have stopped containing the
  // current year in April 2028 — the dropdown would not have held the year
  // the firm was working in.
  for (const d of ['2026-04-01', '2028-07-09', '2031-02-28', '2099-12-31']) {
    const opts = financialYearOptions(d)
    assert.ok(opts.includes(financialYearOf(d)), `missing current year for ${d}`)
    assert.equal(opts.length, 3)
  }
})

test('every option is itself a valid financial year', () => {
  for (const d of ['2026-10-18', '2099-04-01']) {
    for (const fy of financialYearOptions(d)) {
      assert.ok(isValidFinancialYear(fy), `${fy} is not valid`)
    }
  }
})

describe('rebaseDatesToFy', () => {
  test('April to December take the first half of the financial year', () => {
    assert.deepEqual(
      rebaseDatesToFy({ apr: '2020-04-13', oct: '2020-10-31', dec: '2020-12-31' }, '2026-27'),
      { apr: '2026-04-13', oct: '2026-10-31', dec: '2026-12-31' },
    )
  })

  test('January to March roll into the second half', () => {
    assert.deepEqual(
      rebaseDatesToFy({ jan: '2020-01-31', feb: '2020-02-14', mar: '2020-03-31' }, '2026-27'),
      { jan: '2027-01-31', feb: '2027-02-14', mar: '2027-03-31' },
    )
  })

  test('the HVAT (Return) regression: a stale year is corrected on load', () => {
    // Shipped as 2025 dates on an FY 2026-27 catalogue. Loaded verbatim, the
    // due date was a year past, so the spawner skipped it as 'too_old' every
    // night and the obligation never appeared for anyone.
    assert.deepEqual(
      rebaseDatesToFy({ jul: '2025-07-31', oct: '2025-10-31', jan: '2026-01-31' }, '2026-27'),
      { jul: '2026-07-31', oct: '2026-10-31', jan: '2027-01-31' },
    )
  })

  test('loading a future year no longer hands out this year’s dates', () => {
    assert.deepEqual(
      rebaseDatesToFy({ apr: '2026-04-13', mar: '2027-03-31' }, '2030-31'),
      { apr: '2030-04-13', mar: '2031-03-31' },
    )
  })

  test('the statutory day and month are never altered, only the year', () => {
    const src = { apr: '2026-04-01', oct: '2026-10-25', jan: '2027-01-07' }
    const out = rebaseDatesToFy(src, '2031-32')
    for (const k of Object.keys(src)) {
      assert.equal(out[k].slice(5), src[k as keyof typeof src].slice(5), `${k} kept its month-day`)
    }
  })

  test('the DATE’s month decides the year, not the map key', () => {
    // IEC renewal is filed under 'jun' with a July date. Trusting the key
    // would move a July date by a year whenever the key disagreed.
    assert.deepEqual(rebaseDatesToFy({ jun: '2026-07-31' }, '2026-27'), { jun: '2026-07-31' })
    assert.deepEqual(rebaseDatesToFy({ oct: '2025-07-31' }, '2026-27'), { oct: '2026-07-31' })
  })

  test('29 February is clamped rather than producing an invalid date', () => {
    // '2027-02-29' does not exist; Postgres rejects it and the whole
    // "Load defaults" insert would fail on one date.
    assert.deepEqual(rebaseDatesToFy({ feb: '2024-02-29' }, '2026-27'), { feb: '2027-02-28' })
    // A genuine leap year keeps the 29th.
    assert.deepEqual(rebaseDatesToFy({ feb: '2024-02-29' }, '2027-28'), { feb: '2028-02-29' })
  })

  test('an invalid financial year returns the dates untouched', () => {
    // Wrong-but-original beats confidently-corrupted.
    const src = { apr: '2026-04-13' }
    assert.deepEqual(rebaseDatesToFy(src, 'rubbish'), src)
    assert.deepEqual(rebaseDatesToFy(src, '2026-28'), src)
  })

  test('malformed and empty input do not throw', () => {
    assert.deepEqual(rebaseDatesToFy({ apr: 'not-a-date' }, '2026-27'), { apr: 'not-a-date' })
    assert.deepEqual(rebaseDatesToFy({ apr: '2026-13-01' }, '2026-27'), { apr: '2026-13-01' })
    assert.deepEqual(rebaseDatesToFy({}, '2026-27'), {})
    assert.deepEqual(rebaseDatesToFy(null, '2026-27'), {})
    assert.deepEqual(rebaseDatesToFy(undefined, '2026-27'), {})
  })

  test('rebasing is idempotent', () => {
    const once  = rebaseDatesToFy({ oct: '2025-10-31', jan: '2026-01-31' }, '2026-27')
    const twice = rebaseDatesToFy(once, '2026-27')
    assert.deepEqual(twice, once)
  })
})

/* ── other countries' financial years ────────────────────────────── */

describe('fiscalYearStart is actually read now', () => {
  test('omitting the country is India, byte for byte', () => {
    // The whole safety case for this change. Every existing caller passes no
    // country, so every existing caller must get exactly what it got before.
    for (const d of ['2026-04-01', '2026-12-31', '2027-01-15', '2027-03-31', '2027-04-01']) {
      assert.equal(financialYearOf(d), financialYearOf(d, 'IN'), d)
      assert.equal(financialYearOf(d), financialYearOf(d, null), d)
      assert.equal(financialYearOf(d), financialYearOf(d, undefined), d)
    }
    assert.equal(financialYearOf('2026-04-01', 'IN'), '2026-27')
    assert.equal(financialYearOf('2027-03-31', 'IN'), '2026-27')
  })

  test('Australia turns over on 1 July, not 1 April', () => {
    // The bug this fixes: on 1 April 2027 the hardcoded pivot flipped every
    // country's financial year, including the ones that do not turn over then.
    assert.equal(financialYearOf('2027-04-01', 'AU'), '2026-27')
    assert.equal(financialYearOf('2027-04-01', 'IN'), '2027-28')
    assert.equal(financialYearOf('2027-06-30', 'AU'), '2026-27')
    assert.equal(financialYearOf('2027-07-01', 'AU'), '2027-28')
    assert.equal(financialYearOf('2026-07-01', 'AU'), '2026-27')
    assert.equal(financialYearOf('2026-06-30', 'AU'), '2025-26')
  })

  test('the UK matches India — both run April to March', () => {
    assert.equal(financialYearOf('2027-03-31', 'GB'), '2026-27')
    assert.equal(financialYearOf('2027-04-01', 'GB'), '2027-28')
  })

  test('a January start is a calendar year and is labelled as one', () => {
    // '2026-27' for a year that ends on 31 December 2026 would be a lie.
    for (const c of ['US', 'CA', 'SG', 'AE']) {
      assert.equal(financialYearOf('2026-01-01', c), '2026', c)
      assert.equal(financialYearOf('2026-12-31', c), '2026', c)
      assert.equal(financialYearOf('2027-01-01', c), '2027', c)
    }
  })

  test('an unknown country falls back to India rather than breaking', () => {
    assert.equal(financialYearOf('2027-03-31', 'ZZ'), '2026-27')
    assert.equal(financialYearOf('2027-03-31', ''),   '2026-27')
  })

  test('the selector offers three years in the right shape', () => {
    assert.deepEqual(financialYearOptions('2026-10-18', 'AU'), ['2025-26', '2026-27', '2027-28'])
    assert.deepEqual(financialYearOptions('2026-10-18', 'US'), ['2025', '2026', '2027'])
    // Unchanged for India, with and without the argument.
    assert.deepEqual(financialYearOptions('2026-10-18'),       ['2025-26', '2026-27', '2027-28'])
    assert.deepEqual(financialYearOptions('2026-10-18', 'IN'), ['2025-26', '2026-27', '2027-28'])
  })

  test('every option round-trips through validation, in both shapes', () => {
    for (const c of ['IN', 'AU', 'GB', 'US', 'CA', 'SG', 'AE']) {
      const opts = financialYearOptions('2026-10-18', c)
      assert.equal(opts.length, 3, c)
      for (const fy of opts) assert.ok(isValidFinancialYear(fy), `${c}: ${fy}`)
      assert.equal(nextFinancialYear(opts[0]), opts[1], c)
      assert.equal(previousFinancialYear(opts[2]), opts[1], c)
    }
  })

  test('rebasing pivots on the country\'s first month', () => {
    // India: Apr–Dec take the first year, Jan–Mar the second.
    assert.deepEqual(
      rebaseDatesToFy({ may: '2020-05-15', feb: '2020-02-20' }, '2026-27'),
      { may: '2026-05-15', feb: '2027-02-20' })
    // Australia: Jul–Dec take the first year, Jan–JUN the second — so a May
    // date lands a year later than it would on the Indian pivot.
    assert.deepEqual(
      rebaseDatesToFy({ may: '2020-05-15', feb: '2020-02-20' }, '2026-27', 'AU'),
      { may: '2027-05-15', feb: '2027-02-20' })
    // Omitting the country must stay India's answer.
    assert.deepEqual(
      rebaseDatesToFy({ may: '2020-05-15' }, '2026-27'),
      rebaseDatesToFy({ may: '2020-05-15' }, '2026-27', 'IN'))
  })

  test('rebasing onto a calendar year puts every month in that year', () => {
    assert.deepEqual(
      rebaseDatesToFy({ jan: '2020-01-31', dec: '2020-12-31' }, '2026', 'US'),
      { jan: '2026-01-31', dec: '2026-12-31' })
  })
})
