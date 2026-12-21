import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  SLOT_GRACE_MINUTES, localMinutes, scheduleZones, zoneGroupGapMinutes,
  localCronTriggers, countriesAtLocalTime,
} from '../lib/inngest/orgClock.ts'
import { COUNTRIES } from '../lib/locale/countries.ts'

/**
 * These guard a scheduling change that is invisible until it is wrong, and
 * then is wrong in the worst way: a firm's whole day of task spawning and
 * reminders silently skipped, or every recipient sent two copies.
 *
 * The two properties that matter:
 *   COVERAGE  — every country is picked up by exactly one firing per day.
 *   EXCLUSIVITY — no firing picks up a country that is not at that local
 *                 time, so nobody gets another timezone's 7 AM.
 */

// 1:30 AM UTC is 7:00 AM IST — the instant every daily job used to fire on.
const IST_7AM_DEC = new Date('2026-12-21T01:30:00Z')
const IST_7AM_JUL = new Date('2027-07-21T01:30:00Z')

describe('zone grouping', () => {
  test('zones with the same clock are collapsed into one trigger', () => {
    const zones = scheduleZones()
    // America/New_York and America/Toronto are the same clock all year. Two
    // triggers would fire the function twice at the same instant and both
    // runs would see both countries as due — a duplicate digest each.
    assert.ok(zones.includes('America/New_York') !== zones.includes('America/Toronto'),
      'New_York and Toronto must not both get a trigger')
    assert.equal(new Set(zones).size, zones.length, 'duplicate zone in the list')
  })

  test('India leads the list, so a job\'s first trigger is the one that must not move', () => {
    assert.equal(scheduleZones()[0], 'Asia/Kolkata')
  })

  test('every country profile is covered by one of the representative zones', () => {
    // Not by name — by clock. A profile whose zone matches no group would
    // never be scheduled at all.
    const hits = countriesAtLocalTime(7, 0, IST_7AM_DEC, 24 * 60)
    assert.equal(hits.length, Object.keys(COUNTRIES).length)
  })

  test('zone groups are further apart than the grace window', () => {
    // If two groups were closer than the window, one group's trigger would
    // also sweep up the other's orgs and send them their digest early.
    assert.ok(zoneGroupGapMinutes() > SLOT_GRACE_MINUTES,
      `closest groups are ${zoneGroupGapMinutes()} min apart, grace is ${SLOT_GRACE_MINUTES}`)
  })
})

describe('cron triggers', () => {
  test('India\'s trigger is the old IST schedule, written in local time', () => {
    // 'TZ=Asia/Kolkata 0 7 * * *' is the same instant as '30 1 * * *' UTC on
    // every day of the year. India has no daylight saving, so this is an
    // identity, not an approximation.
    assert.equal(localCronTriggers(7, 0)[0].cron, 'TZ=Asia/Kolkata 0 7 * * *')
    assert.equal(localCronTriggers(8, 15)[0].cron, 'TZ=Asia/Kolkata 15 8 * * *')
    assert.equal(localCronTriggers(18, 0)[0].cron, 'TZ=Asia/Kolkata 0 18 * * *')
  })

  test('a weekly or monthly job keeps its day, in local terms', () => {
    // 'Tuesday 10:30' has to mean Tuesday where the reader is. At 10:30 on a
    // Sydney Tuesday it is still Monday evening in UTC, so a fixed-UTC weekly
    // cron would reach half the world on the wrong day.
    assert.equal(localCronTriggers(10, 30, { dayOfWeek: '2' })[0].cron,
      'TZ=Asia/Kolkata 30 10 * * 2')
    assert.equal(localCronTriggers(9, 0, { dayOfMonth: '1' })[0].cron,
      'TZ=Asia/Kolkata 0 9 1 * *')
    for (const t of localCronTriggers(10, 30, { dayOfWeek: '2' })) {
      assert.match(t.cron, /^TZ=\S+ 30 10 \* \* 2$/)
    }
  })

  test('one trigger per zone group, all at the same local time', () => {
    const triggers = localCronTriggers(7, 0)
    assert.equal(triggers.length, scheduleZones().length)
    for (const t of triggers) assert.match(t.cron, /^TZ=\S+ 0 7 \* \* \*$/)
  })
})

describe('who is due right now', () => {
  test('at the old Indian firing instant, only India is due', () => {
    assert.deepEqual(countriesAtLocalTime(7, 0, IST_7AM_DEC), ['IN'])
    assert.deepEqual(countriesAtLocalTime(7, 0, IST_7AM_JUL), ['IN'])
    // And the digest slots, which are the ones users actually noticed.
    assert.deepEqual(countriesAtLocalTime(8, 15, new Date('2026-12-21T02:45:00Z')), ['IN'])
    assert.deepEqual(countriesAtLocalTime(18, 0, new Date('2026-12-21T12:30:00Z')), ['IN'])
  })

  test('Australia is due at 7am Sydney, which is the previous evening in UTC', () => {
    // AEDT in December is +11.
    assert.deepEqual(countriesAtLocalTime(7, 0, new Date('2026-12-21T20:00:00Z')), ['AU'])
    // AEST in July is +10, and the fixed-UTC alternative would be an hour out.
    assert.deepEqual(countriesAtLocalTime(7, 0, new Date('2027-07-21T21:00:00Z')), ['AU'])
  })

  test('the US and Canada come back together, because they share a clock', () => {
    const due = countriesAtLocalTime(7, 0, new Date('2026-12-21T12:00:00Z'))
    assert.deepEqual([...due].sort(), ['CA', 'US'])
  })

  test('nobody is due in between', () => {
    assert.deepEqual(countriesAtLocalTime(7, 0, new Date('2026-12-21T05:00:00Z')), [])
  })

  test('a late run still counts, a very late one does not', () => {
    const late = (min: number) =>
      countriesAtLocalTime(7, 0, new Date(IST_7AM_DEC.getTime() + min * 60000))
    assert.deepEqual(late(0),  ['IN'])
    assert.deepEqual(late(19), ['IN'], 'a 19-minute delay must not skip the day')
    assert.deepEqual(late(SLOT_GRACE_MINUTES), [], 'the window has to close somewhere')
  })

  test('a slot at midnight does not fall off the end of the day', () => {
    // 18:30 UTC is 00:00 IST. Naive subtraction gives -1110 and matches nothing.
    assert.deepEqual(countriesAtLocalTime(0, 0, new Date('2026-12-21T18:30:00Z')), ['IN'])
  })
})

describe('coverage and exclusivity across a whole day', () => {
  for (const [label, base] of [['December', '2026-12-21'], ['July', '2027-07-21']] as const) {
    test(`${label}: every country is due in exactly one window, and never with a stranger`, () => {
      const windowMinutes: Record<string, number> = {}
      const coappeared = new Set<string>()

      for (let m = 0; m < 1440; m++) {
        const at  = new Date(`${base}T00:00:00Z`)
        at.setUTCMinutes(m)
        const due = countriesAtLocalTime(7, 0, at)
        for (const c of due) windowMinutes[c] = (windowMinutes[c] ?? 0) + 1
        if (due.length > 1) coappeared.add([...due].sort().join('+'))
      }

      // COVERAGE: each country is due for exactly the grace window, once a
      // day. Fewer means a day skipped; more means two firings would both
      // claim it.
      for (const code of Object.keys(COUNTRIES)) {
        assert.equal(windowMinutes[code], SLOT_GRACE_MINUTES,
          `${code} was due for ${windowMinutes[code] ?? 0} minutes, expected ${SLOT_GRACE_MINUTES}`)
      }

      // EXCLUSIVITY: the only countries that may appear together are the ones
      // that genuinely share a clock. Anything else means a firm somewhere is
      // getting another country's morning.
      assert.deepEqual([...coappeared].sort(), ['CA+US'])
    })
  }
})

describe('localMinutes', () => {
  test('reads the wall clock in the zone, not the host', () => {
    assert.equal(localMinutes('Asia/Kolkata', new Date('2026-12-21T01:30:00Z')), 7 * 60)
    assert.equal(localMinutes('UTC',          new Date('2026-12-21T01:30:00Z')), 1 * 60 + 30)
    assert.equal(localMinutes('Asia/Kolkata', new Date('2026-12-21T18:30:00Z')), 0)
  })
})
