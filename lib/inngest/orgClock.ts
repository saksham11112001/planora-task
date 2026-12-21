/**
 * Running a daily job on each org's own clock.
 *
 * THE PROBLEM
 * -----------
 * Every scheduled job was anchored to India. `recurringSpawn` fired at 7:00 AM
 * IST, `dailyReminders` at 8:00, the "Morning digest" at 8:15 and the evening
 * one at 6:00 PM. For a firm in Sydney that is 12:30, 13:30, 13:45 and 23:30 —
 * the morning briefing arrives after lunch and the evening one near midnight.
 *
 * THE SHAPE OF THE FIX
 * --------------------
 * A job gets one cron trigger per timezone instead of one in total, each
 * written `TZ=<zone> <min> <hour> * * *` so it fires at the same LOCAL time
 * everywhere and follows daylight saving on its own. At run time the job asks
 * `countriesAtLocalTime()` which countries are actually at that hour now, and
 * processes only their orgs.
 *
 * India is unchanged to the minute. `TZ=Asia/Kolkata 0 7 * * *` is the same
 * instant as the `30 1 * * *` UTC expression it replaces, every day of the
 * year — India has no daylight saving.
 *
 * WHY ZONES ARE DEDUPLICATED
 * --------------------------
 * America/New_York and America/Toronto keep the same offset as each other all
 * year. Giving each its own trigger would fire the function TWICE at the same
 * instant, and both runs would see both countries as due — one duplicate
 * digest per recipient. Zones are therefore grouped by their actual offsets
 * and one trigger is emitted per group; `countriesAtLocalTime` then returns
 * every country in that group, so the US and Canada are handled by the single
 * run that covers them both.
 *
 * Imported relatively, not through `@/`, so it is testable under bare
 * `node --test`.
 */
import { COUNTRIES, DEFAULT_COUNTRY, getCountry, todayInCountry } from '../locale/countries.ts'

/**
 * How late a trigger may fire and still count as its slot.
 *
 * Inngest does not promise the second. Without a window a run that started two
 * minutes late would decide no country was due and skip the day silently.
 *
 * It must stay well below the gap between any two zone groups, or one group's
 * trigger would also pick up another group's orgs and send them their digest
 * early. The closest two groups are 1h30 apart; `zoneGroupGapMinutes()` exists
 * so a test can keep asserting that.
 */
export const SLOT_GRACE_MINUTES = 20

/** Minutes since local midnight in `zone`, for the given instant. */
export function localMinutes(zone: string, now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now)
  const hour   = Number(parts.find(p => p.type === 'hour')?.value ?? '0')
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
  // en-GB renders midnight as 24 in some ICU builds.
  return (hour % 24) * 60 + minute
}

/** A zone's UTC offset in minutes at a given instant. */
function offsetMinutes(zone: string, at: Date): number {
  // Format the same instant as if it were UTC, read it back, and take the
  // difference. Avoids pulling in a timezone library for six lines.
  const asUtc = new Date(at.toLocaleString('en-US', { timeZone: 'UTC' }))
  const local = new Date(at.toLocaleString('en-US', { timeZone: zone }))
  return Math.round((local.getTime() - asUtc.getTime()) / 60000)
}

/** Offsets in January and July — enough to tell two zones apart including DST. */
function offsetSignature(zone: string): string {
  const year = new Date().getUTCFullYear()
  const jan  = offsetMinutes(zone, new Date(Date.UTC(year, 0, 15, 12)))
  const jul  = offsetMinutes(zone, new Date(Date.UTC(year, 6, 15, 12)))
  return `${jan}/${jul}`
}

/**
 * One representative zone per distinct offset behaviour, India first.
 *
 * India leads so that the trigger list a job declares always starts with the
 * expression that reproduces its old schedule — the one that matters most if
 * someone is reading the diff to check nothing moved.
 */
export function scheduleZones(): string[] {
  const seen = new Map<string, string>()
  const codes = [DEFAULT_COUNTRY, ...Object.keys(COUNTRIES).filter(c => c !== DEFAULT_COUNTRY)]
  for (const code of codes) {
    const zone = COUNTRIES[code].timezone
    const sig  = offsetSignature(zone)
    if (!seen.has(sig)) seen.set(sig, zone)
  }
  return [...seen.values()]
}

/** How far apart, in minutes, the two closest zone groups are. */
export function zoneGroupGapMinutes(): number {
  const at = new Date()
  const offsets = scheduleZones().map(z => offsetMinutes(z, at)).sort((a, b) => a - b)
  let min = Infinity
  for (let i = 1; i < offsets.length; i++) min = Math.min(min, offsets[i] - offsets[i - 1])
  return min
}

/**
 * The instant 23:59:59 local time falls on `dateStr` in a country's zone.
 *
 * "Due in N hours" was computed against a hardcoded `T23:59:59+05:30`, so a
 * Sydney firm was told how long was left until 23:59 in Mumbai — four and a
 * half hours after their own day had ended.
 *
 * Guess at UTC, then correct by the zone's offset at the guessed instant. A
 * daylight-saving change inside those few hours would leave it an hour out,
 * which does not matter for a figure that is rendered as whole hours left.
 */
export function endOfLocalDayMs(countryCode: string | null | undefined, dateStr: string): number {
  const zone  = getCountry(countryCode).timezone
  const guess = Date.parse(`${dateStr}T23:59:59Z`)
  return guess - offsetMinutes(zone, new Date(guess)) * 60000
}

/**
 * Cron triggers that fire at `hour:minute` LOCAL TIME in every zone a country
 * profile uses. Hand the result straight to inngest.createFunction().
 *
 * `dayOfWeek` / `dayOfMonth` carry the weekly and monthly jobs. The day is
 * the LOCAL day in each zone, which is the point: 'Tuesday 10:30' means
 * Tuesday where the reader is, not Tuesday in Mumbai — and at 10:30 Tuesday
 * in Sydney it is still Monday evening in UTC.
 */
export function localCronTriggers(
  hour: number,
  minute: number,
  opts: { dayOfMonth?: string; dayOfWeek?: string } = {},
): { cron: string }[] {
  const dom = opts.dayOfMonth ?? '*'
  const dow = opts.dayOfWeek  ?? '*'
  return scheduleZones().map(zone => ({ cron: `TZ=${zone} ${minute} ${hour} ${dom} * ${dow}` }))
}

/**
 * Which countries are at `hour:minute` local time right now (within the grace
 * window). Usually one group; the US and Canada come back together because
 * they share a clock.
 */
export function countriesAtLocalTime(
  hour: number,
  minute: number,
  now: Date = new Date(),
  graceMinutes: number = SLOT_GRACE_MINUTES,
): string[] {
  const target = hour * 60 + minute
  const hits: string[] = []
  for (const [code, profile] of Object.entries(COUNTRIES)) {
    // Wrap the difference into [0, 1440) so a slot near midnight still works.
    const delta = (localMinutes(profile.timezone, now) - target + 1440) % 1440
    if (delta < graceMinutes) hits.push(code)
  }
  return hits
}

export interface OrgScope {
  /** Country codes this firing covers. */
  countries: string[]
  /**
   * Org ids to restrict the query to, or null when the firing covers the
   * DEFAULT country — in which case the query is left exactly as it was and
   * the handful of orgs that are elsewhere are removed by `includes()`.
   *
   * That asymmetry is deliberate. Almost every org is Indian, so listing them
   * all in an `.in()` would be a long URL for no reason, and leaving India's
   * query untouched is the strongest guarantee that India's behaviour has not
   * changed.
   */
  onlyOrgIds: string[] | null
  /** Is this org part of the firing? */
  includes(orgId: string): boolean
  /** The org's country code. */
  countryOf(orgId: string): string
  /** "Today" (YYYY-MM-DD) where this org actually is. */
  todayFor(orgId: string): string
}

/** Minimal shape of the admin client this needs — keeps the module testable. */
interface SettingsReader {
  from(table: 'org_settings'): {
    select(cols: string): Promise<{ data: { org_id: string; locale: unknown }[] | null; error: unknown }>
  }
}

/**
 * Work out which orgs this firing is for, or null when no country is at that
 * local time (the common case: a job has one trigger per zone, so most runs of
 * most jobs belong to some other zone and should do nothing).
 *
 * Callers MUST treat a thrown error as a failed run rather than as "no orgs" —
 * silently processing nothing is how the CA spawner went ten days creating
 * nothing while looking healthy.
 */
export async function orgScopeAtLocalTime(
  admin: unknown,
  hour: number,
  minute: number,
  now: Date = new Date(),
): Promise<OrgScope | null> {
  const countries = countriesAtLocalTime(hour, minute, now)
  if (countries.length === 0) return null

  const { data, error } = await (admin as SettingsReader)
    .from('org_settings').select('org_id, locale')
  if (error) {
    throw new Error(`Could not read org locales: ${(error as { message?: string }).message ?? error}`)
  }

  const countryByOrg = new Map<string, string>()
  for (const row of data ?? []) {
    const raw = (row.locale as { country?: unknown } | null)?.country
    countryByOrg.set(row.org_id, getCountry(typeof raw === 'string' ? raw : null).code)
  }

  const active = new Set(countries)
  const coversDefault = active.has(DEFAULT_COUNTRY)

  const scope: OrgScope = {
    countries,
    onlyOrgIds: coversDefault
      ? null
      : [...countryByOrg.entries()].filter(([, c]) => active.has(c)).map(([id]) => id),
    countryOf: (orgId: string) => countryByOrg.get(orgId) ?? DEFAULT_COUNTRY,
    includes:  (orgId: string) => active.has(countryByOrg.get(orgId) ?? DEFAULT_COUNTRY),
    todayFor:  (orgId: string) => todayInCountry(countryByOrg.get(orgId) ?? DEFAULT_COUNTRY),
  }
  return scope
}
