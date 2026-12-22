import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { isAnnualSchedule, isAnnualComplianceTask } from '../lib/compliance/annualSchedule.ts'

/**
 * The Annual Compliance Tasks toggle in My Tasks hides every task it does not
 * select, so a wrong answer here does not look like a bug — it looks like a
 * task that was never created. These pin the rule down.
 *
 * The shapes below mirror what CAMasterView's generator produces: it starts at
 * `startMonth` and steps through the financial year by 1 / 3 / 6 / 12 months,
 * writing one `dates` entry per occurrence.
 */

const annual      = { mar: '2027-03-31' }
const halfYearly  = { apr: '2026-10-31', oct: '2027-04-30' }
const quarterly   = { apr: '2026-07-31', jul: '2026-10-31', oct: '2027-01-31', jan: '2027-04-30' }
const monthly     = Object.fromEntries(
  ['apr','may','jun','jul','aug','sep','oct','nov','dec','jan','feb','mar']
    .map((m, i) => [m, `2026-${String((i % 12) + 1).padStart(2, '0')}-15`])
)

describe('isAnnualSchedule — one date in the financial year means annual', () => {
  test('a single due date is annual', () => {
    assert.equal(isAnnualSchedule(annual), true)
  })

  test('half-yearly, quarterly and monthly are not', () => {
    assert.equal(isAnnualSchedule(halfYearly), false)
    assert.equal(isAnnualSchedule(quarterly),  false)
    assert.equal(isAnnualSchedule(monthly),    false)
    assert.equal(Object.keys(monthly).length, 12)
  })

  test('an empty schedule is not annual — it is no schedule at all', () => {
    assert.equal(isAnnualSchedule({}), false)
  })

  test('null and undefined mean "unknown", not "no"', () => {
    // A CA task from the importer or the client portal has no _assignment_id,
    // so there is no master task to read. That must stay distinguishable from
    // a master task that genuinely runs monthly.
    assert.equal(isAnnualSchedule(null), null)
    assert.equal(isAnnualSchedule(undefined), null)
  })

  test('a malformed value is unknown rather than annual', () => {
    // An array of one would otherwise count as a single key and read as annual.
    assert.equal(isAnnualSchedule(['2027-03-31']), null)
    assert.equal(isAnnualSchedule('2027-03-31'), null)
    assert.equal(isAnnualSchedule(7), null)
  })
})

describe('isAnnualComplianceTask — what the board actually filters on', () => {
  const caTask = (extra: Record<string, unknown> = {}) =>
    ({ custom_fields: { _ca_compliance: true }, ...extra })

  test('a CA task on a once-a-year master task is annual', () => {
    assert.equal(isAnnualComplianceTask(caTask({ _ca_annual: true })), true)
  })

  test('a CA task on any other cadence is not', () => {
    assert.equal(isAnnualComplianceTask(caTask({ _ca_annual: false })), false)
  })

  test('an ordinary task is never annual, whatever _ca_annual says', () => {
    // Without the _ca_compliance guard a stray field on a normal task would
    // pull it out of the everyday board.
    assert.equal(isAnnualComplianceTask({ custom_fields: {}, _ca_annual: true }), false)
    assert.equal(isAnnualComplianceTask({ _ca_annual: true }), false)
  })

  test('unknown is treated as not annual, so the task stays visible', () => {
    // The whole point: with the box unticked the board shows non-annual work.
    // A task we cannot classify must land there, not vanish behind the toggle.
    assert.equal(isAnnualComplianceTask(caTask({ _ca_annual: null })), false)
    assert.equal(isAnnualComplianceTask(caTask()), false)
  })

  test('the two sets partition the list — nothing is in both, nothing in neither', () => {
    const tasks = [
      caTask({ id: 'a', _ca_annual: true }),
      caTask({ id: 'b', _ca_annual: false }),
      caTask({ id: 'c', _ca_annual: null }),
      { id: 'd', custom_fields: {} },
      { id: 'e' },
    ]
    const annualSet = tasks.filter(isAnnualComplianceTask)
    const rest      = tasks.filter(t => !isAnnualComplianceTask(t))
    assert.equal(annualSet.length + rest.length, tasks.length)
    assert.deepEqual(annualSet.map((t: any) => t.id), ['a'])
    assert.deepEqual(rest.map((t: any) => t.id), ['b', 'c', 'd', 'e'])
  })

  test('junk input does not throw', () => {
    assert.equal(isAnnualComplianceTask(null), false)
    assert.equal(isAnnualComplianceTask(undefined), false)
    assert.equal(isAnnualComplianceTask('task'), false)
  })
})
