import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolvePackEntitlement, type MsmePackConfig } from '../lib/msme/packs.ts'
import { consumesSlotThisTerm } from '../lib/msme/sendEligibility.ts'
import { getSlotUsage } from '../lib/msme/slots.ts'

const JAN = '2026-01-15T00:00:00.000Z'
const JUL = '2026-07-15T00:00:00.000Z'
const DEC = '2026-12-09T00:00:00.000Z'

// ── termStart: the window usage is counted over ────────────────────────────

test('a live paid pack counts from the day it was paid for', () => {
  // The bug this fixes: a renewal wrote a fresh paid_at but usage was still
  // counted over all time, so buying a second year bought no new slots.
  const ent = resolvePackEntitlement(
    { tier: 'pack_250', vendor_limit: 250, paid_at: JUL, expires_at: '2027-07-15T00:00:00.000Z' },
    0, new Date(DEC),
  )
  assert.equal(ent.termStart, JUL)
  assert.equal(ent.vendorLimit, 250)
  assert.equal(ent.isExpired, false)
})

test('the free tier counts over all time, not over a term', () => {
  // There is no term to reset on. A window would let an org on the free five
  // email five vendors, wait, and email five more for ever.
  const ent = resolvePackEntitlement(null, 0, new Date(DEC))
  assert.equal(ent.termStart, null)
  assert.equal(ent.vendorLimit, 5)
})

test('an expired pack counts over all time', () => {
  const ent = resolvePackEntitlement(
    { tier: 'pack_250', vendor_limit: 250, paid_at: JAN, expires_at: JUL },
    0, new Date(DEC),
  )
  assert.equal(ent.isExpired, true)
  assert.equal(ent.termStart, null)
  assert.equal(ent.vendorLimit, 5)
})

test('a paid pack with no paid_at cannot be dated, so it counts over all time', () => {
  // Counting from an unknown term start would hand out a fresh allowance on a
  // term nobody can locate.
  const ent = resolvePackEntitlement(
    { tier: 'pack_250', vendor_limit: 250 } as MsmePackConfig,
    0, new Date(DEC),
  )
  assert.equal(ent.termStart, null)
  assert.equal(ent.isExpired, false)
})

// ── consumesSlotThisTerm ───────────────────────────────────────────────────

test('a vendor never emailed always costs a slot', () => {
  assert.equal(consumesSlotThisTerm(null, 0, JUL), true)
  assert.equal(consumesSlotThisTerm(null, 0, null), true)
})

test('a vendor emailed in a previous term costs a slot in this one', () => {
  // The heart of the fix. Last year's chase does not buy this year's slot.
  assert.equal(consumesSlotThisTerm(JAN, 4, JUL), true)
})

test('a vendor already emailed within this term is free', () => {
  // Otherwise the September and March cycles would each charge for the same
  // vendor, and one firm would pay twice inside one term.
  assert.equal(consumesSlotThisTerm(DEC, 2, JUL), false)
})

test('a vendor emailed exactly at the term boundary is inside the term', () => {
  assert.equal(consumesSlotThisTerm(JUL, 1, JUL), false)
})

test('with no term, any previously emailed vendor is free', () => {
  // The pre-existing lifetime rule, which the free tier and expired packs keep.
  assert.equal(consumesSlotThisTerm(JAN, 1, null), false)
  assert.equal(consumesSlotThisTerm(null, 3, null), false)
})

test('emailed but undateable charges the slot rather than giving it away', () => {
  // email_count says they were contacted, last_emailed_at does not say when.
  assert.equal(consumesSlotThisTerm(null, 3, JUL), true)
})

// ── getSlotUsage: which query the window produces ──────────────────────────

type Filter = { m: string; col: string; val: unknown }

function fakeAdmin(o: {
  pack?:       MsmePackConfig | null
  addon?:      { extra_slots?: number } | null
  count?:      number
  countError?: { message: string }
}) {
  const filters: Filter[] = []
  const result = () => ({
    then: (res: (v: unknown) => void) =>
      res({ count: o.count ?? 0, error: o.countError ?? null }),
  })

  const admin = {
    from(table: string) {
      if (table === 'org_feature_settings') {
        let key = ''
        const q: Record<string, unknown> = {}
        q.select = () => q
        q.eq = (col: string, val: string) => { if (col === 'feature_key') key = val; return q }
        q.maybeSingle = async () => ({
          data: key === 'msme_pack'
            ? (o.pack  ? { config: o.pack }  : null)
            : (o.addon ? { config: o.addon } : null),
        })
        return q
      }
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq  = (col: string, val: unknown) => { filters.push({ m: 'eq',  col, val }); return q }
      q.gte = (col: string, val: unknown) => { filters.push({ m: 'gte', col, val }); return result() }
      q.gt  = (col: string, val: unknown) => { filters.push({ m: 'gt',  col, val }); return result() }
      return q
    },
  }
  return { admin, filters }
}

test('a live pack counts the vendors emailed since the term began', async () => {
  const { admin, filters } = fakeAdmin({
    pack:  { tier: 'pack_250', vendor_limit: 250, paid_at: JUL, expires_at: '2027-07-15T00:00:00.000Z' },
    count: 0,
  })
  const usage = await getSlotUsage(admin, 'org-1')

  assert.deepEqual(filters.find(f => f.m === 'gte'), { m: 'gte', col: 'last_emailed_at', val: JUL })
  assert.equal(filters.some(f => f.m === 'gt'), false)
  assert.equal(usage.slotsUsed, 0)
  assert.equal(usage.slotsRemaining, 250)
})

test('the free tier still counts every vendor ever emailed', async () => {
  const { admin, filters } = fakeAdmin({ count: 5 })
  const usage = await getSlotUsage(admin, 'org-1')

  assert.deepEqual(filters.find(f => f.m === 'gt'), { m: 'gt', col: 'email_count', val: 0 })
  assert.equal(filters.some(f => f.m === 'gte'), false)
  assert.equal(usage.slotsRemaining, 0)
})

test('add-on slots extend the term allowance', async () => {
  const { admin } = fakeAdmin({
    pack:  { tier: 'pack_250', vendor_limit: 250, paid_at: JUL, expires_at: '2027-07-15T00:00:00.000Z' },
    addon: { extra_slots: 100 },
    count: 60,
  })
  const usage = await getSlotUsage(admin, 'org-1')
  assert.equal(usage.entitlement.vendorLimit, 350)
  assert.equal(usage.slotsRemaining, 290)
})

test('an org over its allowance has none left, not a negative balance', async () => {
  // An expired pack drops the limit to 5 while usage stays where it was, so
  // this is reachable in practice and must not produce a negative budget that
  // planSends would then decrement.
  const { admin } = fakeAdmin({ count: 66 })
  const usage = await getSlotUsage(admin, 'org-1')
  assert.equal(usage.slotsUsed, 66)
  assert.equal(usage.slotsRemaining, 0)
})

test('an unreadable count reports zero used rather than failing the send', async () => {
  const { admin } = fakeAdmin({ countError: { message: 'connection reset' } })
  const usage = await getSlotUsage(admin, 'org-1')
  assert.equal(usage.slotsUsed, 0)
})
