import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decideSend, planSends, summarisePlan, sendSkipText } from '../lib/msme/sendEligibility.ts'
import type { SendInput } from '../lib/msme/sendEligibility.ts'

const base: SendInput = {
  emailBounced: false,
  periodStatus: 'none',
  periodEmailCount: 0,
  lifetimeEmailCount: 0,
  maxEmails: 5,
  slotsRemaining: 10,
}
const i = (o: Partial<SendInput> = {}): SendInput => ({ ...base, ...o })

/* ── the point of the whole feature ──────────────────────────────────────── */

test('a vendor who submitted in September can still be chased for March', () => {
  // The March declaration does not exist yet, so periodStatus is 'none' even
  // though the vendor has a completed September declaration. If this ever
  // returns send:false the half-yearly feature does not work at all.
  const d = decideSend(i({ periodStatus: 'none', lifetimeEmailCount: 3 }))
  assert.equal(d.send, true)
})

test('a vendor chased to the cap in September starts from zero in March', () => {
  // periodEmailCount restarts; lifetimeEmailCount does not. Applying the cap
  // to the lifetime count would make a chased vendor permanently unreachable.
  const d = decideSend(i({ periodEmailCount: 0, lifetimeEmailCount: 5, maxEmails: 5 }))
  assert.equal(d.send, true)
  assert.equal(d.send && d.attemptNo, 1)   // "email 1 of 5" for the NEW cycle
})

test('a vendor already paid for costs no further slot in a later cycle', () => {
  // Their lifetime count is above zero, so no slot is consumed even with the
  // org completely out of budget.
  const d = decideSend(i({ lifetimeEmailCount: 2, slotsRemaining: 0 }))
  assert.equal(d.send, true)
  assert.equal(d.send && d.consumesSlot, false)
})

/* ── per-period gates ─────────────────────────────────────────────────────── */

test('a vendor who already answered for THIS period is not chased again', () => {
  for (const s of ['submitted', 'not_msme'] as const) {
    const d = decideSend(i({ periodStatus: s }))
    assert.equal(d.send, false)
    assert.equal(!d.send && d.reason, 'already_declared')
  }
})

test('a period in progress is still chaseable', () => {
  for (const s of ['none', 'pending', 'emailed'] as const) {
    assert.equal(decideSend(i({ periodStatus: s })).send, true, `${s} should be sendable`)
  }
})

test('the cap applies to this period and counts the first email', () => {
  // maxEmails is 1 immediate + 4 follow-ups, so attempt 5 is the last allowed.
  assert.equal(decideSend(i({ periodEmailCount: 4, maxEmails: 5 })).send, true)
  const d = decideSend(i({ periodEmailCount: 5, maxEmails: 5 }))
  assert.equal(d.send, false)
  assert.equal(!d.send && d.reason, 'max_emails')
})

test('attempt numbers follow this period, not the vendor lifetime', () => {
  const d = decideSend(i({ periodEmailCount: 2, lifetimeEmailCount: 9 }))
  assert.equal(d.send && d.attemptNo, 3)
})

/* ── opt-out wins over everything ─────────────────────────────────────────── */

test('a bounced or unsubscribed vendor is never emailed', () => {
  // Checked first: every send to a dead address damages sender reputation for
  // ALL of the firm's vendor mail.
  const d = decideSend(i({ emailBounced: true, periodStatus: 'none', slotsRemaining: 99 }))
  assert.equal(d.send, false)
  assert.equal(!d.send && d.reason, 'bounced')
})

test('an unrecognised bounce reason still blocks', () => {
  // A caller that cannot supply the reason, or a reason nothing can classify,
  // must keep the old strict behaviour. Defaulting the other way would turn
  // every unreadable bounce into a repeat send.
  for (const reason of [undefined, null, 'Delivery failed']) {
    const d = decideSend(i({ emailBounced: true, bounceReason: reason }))
    assert.equal(d.send, false, `reason ${String(reason)} must block`)
  }
})

test('an opt-out blocks even though the reason is readable', () => {
  const d = decideSend(i({
    emailBounced: true,
    bounceReason: 'Opted out — unsubscribed via email link',
  }))
  assert.equal(d.send, false)
  assert.equal(!d.send && d.reason, 'bounced')
})

test('a FULL MAILBOX does not block — the address was always correct', () => {
  // The defect this fixes: one temporarily full inbox marked the vendor
  // bounced, and because every send path refused a bounced vendor, they could
  // never be contacted again. The firm's screen then told them to "fix" an
  // address that had nothing wrong with it.
  const d = decideSend(i({
    emailBounced: true,
    bounceReason: "452-4.2.2 The recipient's inbox is out of storage space",
  }))
  assert.equal(d.send, true)
})

test('a soft-bounced vendor still obeys the period cap', () => {
  // Unblocking must not also exempt them from the cap, or a permanently full
  // mailbox would be retried without limit.
  const d = decideSend(i({
    emailBounced:     true,
    bounceReason:     '450 4.7.3 Organization queue quota exceeded',
    periodEmailCount: 5,
    maxEmails:        5,
  }))
  assert.equal(d.send, false)
  assert.equal(!d.send && d.reason, 'max_emails')
})

test('a soft-bounced vendor does not consume a second slot', () => {
  // They were emailed before, so the slot is already paid for.
  const d = decideSend(i({
    emailBounced:       true,
    bounceReason:       '4.2.2 mailbox full',
    lifetimeEmailCount: 2,
    slotsRemaining:     0,
  }))
  assert.equal(d.send, true)
  assert.equal(d.send && d.consumesSlot, false)
})

/* ── slots ────────────────────────────────────────────────────────────────── */

test('a never-emailed vendor consumes a slot', () => {
  const d = decideSend(i({ lifetimeEmailCount: 0 }))
  assert.equal(d.send && d.consumesSlot, true)
})

test('a never-emailed vendor is blocked when no slots remain', () => {
  const d = decideSend(i({ lifetimeEmailCount: 0, slotsRemaining: 0 }))
  assert.equal(d.send, false)
  assert.equal(!d.send && d.reason, 'slot_limit')
})

test('an ineligible vendor is not charged a slot', () => {
  // The slot check is last precisely so this reports the real reason rather
  // than blaming the budget.
  const d = decideSend(i({ periodStatus: 'submitted', slotsRemaining: 0 }))
  assert.equal(!d.send && d.reason, 'already_declared')
})

/* ── batch planning ───────────────────────────────────────────────────────── */

type V = { id: string } & Partial<SendInput>
const read = (v: V) => ({
  emailBounced:       v.emailBounced ?? false,
  periodStatus:       v.periodStatus ?? 'none' as const,
  periodEmailCount:   v.periodEmailCount ?? 0,
  lifetimeEmailCount: v.lifetimeEmailCount ?? 0,
  maxEmails:          v.maxEmails ?? 5,
})

test('the slot budget is drawn down in order and then blocks', () => {
  const plan = planSends<V>(
    [{ id: 'a' }, { id: 'b' }, { id: 'c' }], read, 2)
  assert.deepEqual(plan.map(p => p.decision.send), [true, true, false])
  assert.equal(!plan[2].decision.send && plan[2].decision.reason, 'slot_limit')
})

test('returning vendors do not eat the budget meant for new ones', () => {
  // The bug this replaces: bulk-shoot pre-sliced the never-emailed vendors by
  // the budget and dropped the remainder with no reason recorded. Here a
  // returning vendor sandwiched between new ones costs nothing.
  const plan = planSends<V>(
    [{ id: 'new1' }, { id: 'returning', lifetimeEmailCount: 4 }, { id: 'new2' }], read, 2)
  assert.deepEqual(plan.map(p => p.decision.send), [true, true, true])
  assert.deepEqual(plan.map(p => p.decision.send && p.decision.consumesSlot),
                   [true, false, true])
})

test('every vendor in a batch gets a decision, so none vanishes silently', () => {
  const plan = planSends<V>([
    { id: 'ok' },
    { id: 'bounced', emailBounced: true },
    { id: 'done', periodStatus: 'submitted' },
    { id: 'capped', periodEmailCount: 5 },
  ], read, 10)
  assert.equal(plan.length, 4)
  assert.deepEqual(plan.map(p => p.decision.send ? 'send' : p.decision.reason),
                   ['send', 'bounced', 'already_declared', 'max_emails'])
})

test('a zero or negative budget still produces decisions', () => {
  const plan = planSends<V>([{ id: 'a' }], read, -5)
  assert.equal(!plan[0].decision.send && plan[0].decision.reason, 'slot_limit')
})

test('an empty batch plans nothing', () => {
  assert.deepEqual(planSends<V>([], read, 5), [])
})

/* ── messages ─────────────────────────────────────────────────────────────── */

test('skip messages name the period, so a firm is not told to upgrade wrongly', () => {
  assert.match(sendSkipText('already_declared', 5), /for this period/)
  assert.match(sendSkipText('max_emails', 5), /Maximum 5 emails.*for this period/)
  assert.match(sendSkipText('slot_limit', 5), /Upgrade your pack/)
  assert.match(sendSkipText('bounced', 5), /unsubscribed|bounced/)
})

/* ── what the bulk button promises ───────────────────────────────────────── */

/**
 * The bulk-send button runs the plan BEFORE the click so it can say what it
 * will do. The bug these pin down: "Email 160 selected" with 14 slots left
 * sent 14 and returned 146 rows of explanation, which the firm read as bulk
 * send being broken. The label now comes from the same planner the server
 * runs, so it cannot promise more than the server will deliver.
 */

test('the summary tells a slot shortfall apart from work already done', () => {
  const plan = planSends<V>([
    { id: 'new1' },
    { id: 'new2' },
    { id: 'new3' },
    { id: 'answered', periodStatus: 'submitted' },
    { id: 'bounced',  emailBounced: true },
  ], read, 2)
  const s = summarisePlan(plan)
  // Two slots, three new vendors: one is short. The other two are not a
  // money problem and must not be counted as one — offering "buy slots" to
  // fix a vendor who already answered would be nonsense.
  assert.deepEqual(s, { sendable: 2, blockedBySlots: 1, blockedOther: 2 })
})

test('the three numbers always account for every vendor', () => {
  const vendors: V[] = [
    { id: 'a' }, { id: 'b', periodStatus: 'submitted' }, { id: 'c', emailBounced: true },
    { id: 'd', periodEmailCount: 5 }, { id: 'e' }, { id: 'f', lifetimeEmailCount: 3 },
  ]
  for (const budget of [0, 1, 2, 5, 100]) {
    const s = summarisePlan(planSends<V>(vendors, read, budget))
    assert.equal(
      s.sendable + s.blockedBySlots + s.blockedOther, vendors.length,
      `budget ${budget} lost a vendor`,
    )
  }
})

test('with no slots left nothing is sendable, and the reason is the slots', () => {
  // This is the state that produced the report. The button must say so up
  // front rather than sending nothing and explaining afterwards.
  const s = summarisePlan(planSends<V>([{ id: 'a' }, { id: 'b' }, { id: 'c' }], read, 0))
  assert.deepEqual(s, { sendable: 0, blockedBySlots: 3, blockedOther: 0 })
})

test('a returning vendor stays sendable even with the budget exhausted', () => {
  // Their slot was paid for already, so an empty budget must not stop the
  // chase — otherwise a firm mid-cycle could never send reminder 2.
  const s = summarisePlan(planSends<V>(
    [{ id: 'new' }, { id: 'returning', lifetimeEmailCount: 2 }], read, 0))
  assert.deepEqual(s, { sendable: 1, blockedBySlots: 1, blockedOther: 0 })
})

test('an empty selection summarises to all zeros rather than throwing', () => {
  assert.deepEqual(summarisePlan(planSends<V>([], read, 5)),
                   { sendable: 0, blockedBySlots: 0, blockedOther: 0 })
})
