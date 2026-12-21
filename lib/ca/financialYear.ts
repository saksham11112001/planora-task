/**
 * The financial year — India's by default, and any other country's on ask.
 *
 * WHY THIS EXISTS
 * ---------------
 * `'2026-27'` was hardcoded as the default financial year in ten places — two
 * view components, four API routes, the FY dropdown's option list and the
 * import paths. Correct while written, and silently wrong from 1 April 2027
 * onwards: the compliance calendar, Client Setup and the master-task API would
 * all have defaulted to the PREVIOUS year's calendar. A firm would have opened
 * Compliance in April, seen last year's dates, and had no reason to suspect
 * the year selector rather than their own data.
 *
 * India's financial year runs 1 April to 31 March, which is what every date in
 * the compliance catalogue assumes.
 *
 * WHY IT TAKES A COUNTRY
 * ----------------------
 * Every country profile declares a `fiscalYearStart` — 7 for Australia, 1 for
 * the US, Canada, Singapore and the UAE — and nothing read it. The April pivot
 * below was hardcoded, so an Australian firm asking for "this financial year"
 * in May would have been told 2025-26 when theirs ran to 30 June.
 *
 * Omitting the country means India, and every Indian result is unchanged:
 * `month >= 4` is what `month >= startMonth('IN')` evaluates to.
 *
 * THE LABEL HAS TWO SHAPES
 * ------------------------
 * A year that starts in April or July spans two calendar years and reads
 * '2026-27'. One that starts in January IS a calendar year, and writing it
 * '2026-27' would be a plain lie — those read '2026'. Both shapes round-trip
 * through isValid / previous / next.
 *
 * Pure: `today` is passed in, defaulting to the clock only at the edge.
 */
import { getCountry } from '../locale/countries.ts'

/**
 * First month (1-12) of the financial year in a country, falling back to
 * April. The fallback is not decoration: a malformed profile must not turn
 * every date in the compliance catalogue into nonsense.
 */
function startMonth(countryCode?: string | null): number {
  const m = getCountry(countryCode).fiscalYearStart
  return Number.isInteger(m) && m >= 1 && m <= 12 ? m : 4
}

/** Render a financial year that begins in `startYear`, in the right shape. */
function label(startYear: number, firstMonth: number): string {
  return firstMonth === 1
    ? String(startYear)
    : `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`
}

/** Label for the financial year containing a date, e.g. '2026-27' or '2026'. */
export function financialYearOf(today: string, countryCode?: string | null): string {
  // Shape-checked before parsing, NOT coerced. Number('') is 0, not NaN, so
  // slicing an empty string and trusting Number.isFinite produced a confident
  // '-1-00' for empty input. The same coercion trap has appeared three times
  // in this codebase; a regex is the only reading that cannot be fooled.
  if (typeof today !== 'string' || !/^\d{4}-\d{2}/.test(today)) return ''
  const year  = Number(today.slice(0, 4))
  const month = Number(today.slice(5, 7))
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return ''
  // Months before the start month belong to the financial year that began in
  // the previous calendar year — in India, Jan/Feb/Mar. This is the off-by-one
  // the function exists to stop people rewriting.
  const first = startMonth(countryCode)
  const start = month >= first ? year : year - 1
  return label(start, first)
}

/** Is this a well-formed financial-year label with consecutive halves? */
export function isValidFinancialYear(fy: unknown): fy is string {
  if (typeof fy !== 'string') return false
  const t = fy.trim()
  // A bare calendar year, for a country whose financial year starts 1 January.
  if (/^\d{4}$/.test(t)) return true
  const m = /^(\d{4})-(\d{2})$/.exec(t)
  if (!m) return false
  // '2026-28' is a typo, not a range.
  return m[2] === String((Number(m[1]) + 1) % 100).padStart(2, '0')
}

/**
 * The financial year before this one, in the shape it was given in.
 *
 * The shape is read off the label rather than taken as another argument: a
 * caller stepping through years already holds a label, not a country, and a
 * mismatch between the two would silently rewrite '2026' as '2025-26'.
 */
export function previousFinancialYear(fy: string): string {
  if (!isValidFinancialYear(fy)) return fy
  const start = Number(fy.trim().slice(0, 4)) - 1
  return label(start, fy.trim().length === 4 ? 1 : 4)
}

/** The financial year after this one, in the shape it was given in. */
export function nextFinancialYear(fy: string): string {
  if (!isValidFinancialYear(fy)) return fy
  const start = Number(fy.trim().slice(0, 4)) + 1
  return label(start, fy.trim().length === 4 ? 1 : 4)
}

/**
 * The years to offer in a selector: last year, this year, next year.
 *
 * Derived rather than listed. The hardcoded `['2025-26','2026-27','2027-28']`
 * would have stopped offering the current year in April 2028 — the dropdown
 * simply would not have contained the year the firm was working in.
 */
export function financialYearOptions(today: string, countryCode?: string | null): string[] {
  const current = financialYearOf(today, countryCode)
  if (!current) return []
  return [previousFinancialYear(current), current, nextFinancialYear(current)]
}

/**
 * Re-date a master task's `dates` map onto a given financial year.
 *
 * WHY THIS EXISTS
 * ---------------
 * The default catalogue in lib/data/caDefaultTasks.ts stores absolute dates
 * ('2026-10-31'), and "Load defaults" copied them into whichever financial
 * year you asked for, verbatim. Two consequences, both silent:
 *
 *   1. Entries that were never updated carried a stale year. HVAT (Return)
 *      shipped oct:'2025-10-31' on an otherwise FY-2026-27 catalogue. Loaded
 *      into FY 2026-27 it produced a task whose due date was a year in the
 *      past, so the nightly spawner classified it 'too_old' and skipped it --
 *      every night, without an error. The obligation simply never appeared.
 *
 *   2. The whole catalogue goes stale annually. Loading defaults for
 *      FY 2027-28 would have handed every firm FY 2026-27's dates.
 *
 * Rebasing on the way in removes both. The month and day are statutory and are
 * kept exactly; only the year is recomputed from which side of the financial
 * year's first month the date falls on (1 April in India).
 *
 * The DATE's own month decides the year, not the map key. A few catalogue
 * entries file a date under a neighbouring key (IEC renewal sits under 'jun'
 * with a July date), and the statutory day is the thing to preserve.
 */
export function rebaseDatesToFy(
  dates: Record<string, string> | null | undefined,
  fy: string,
  countryCode?: string | null,
): Record<string, string> {
  if (!dates || typeof dates !== 'object') return {}
  // An unparseable year must not silently rewrite every date to NaN. Returning
  // the input unchanged is the only safe failure here: wrong-but-original
  // beats confidently-corrupted.
  if (!isValidFinancialYear(fy)) return { ...dates }
  const startYear = Number(fy.trim().slice(0, 4))
  const first     = startMonth(countryCode)

  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(dates)) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      out[key] = value          // leave anything unrecognised exactly as found
      continue
    }
    const month = Number(value.slice(5, 7))
    const day   = Number(value.slice(8, 10))
    if (month < 1 || month > 12) { out[key] = value; continue }

    // Which side of the financial year's first month the date falls on.
    const year = month >= first ? startYear : startYear + 1

    // 29 February only exists in a leap year. Rebasing a leap date onto a
    // common year would otherwise produce '2027-02-29', which Postgres rejects
    // outright -- the whole "Load defaults" insert would fail on one date.
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    const safeDay = month === 2 && day === 29 && !isLeap ? 28 : day

    out[key] = `${year}-${String(month).padStart(2, '0')}-${String(safeDay).padStart(2, '0')}`
  }
  return out
}
