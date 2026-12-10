import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolvePackEntitlement, financialYearOf, financialYearWindow,
  financialYearEnd, isValidFinancialYear, selectableFinancialYears,
} from '../lib/msme/packs.ts'
import { consumesSlotThisYear } from '../lib/msme/sendEligibility.ts'
import { getSlotUsage } from '../lib/msme/slots.ts'
import { grantYearPack } from '../lib/msme/packGrant.ts'

// ── Which financial year an instant falls in ───────────────────────────────

test('financialYearOf: April starts the new year, March ends the old one', () => {
  assert.equal(financialYearOf('2026-04-01T06:00:00.000Z'), '2026-27')
  assert.equal(financialYearOf('2026-03-31T06:00:00.000Z'), '2025-26')
  assert.equal(financialYearOf('2026-12-09T06:00:00.000Z'), '2026-27')
  assert.equal(financialYearOf('2027-01-15T06:00:00.000Z'), '2026-27')
})

test('financialYearOf: the boundary is 1 April in India, not in UTC', () => {
  // 31 March 2026, 20:00 UTC is already 1 April 01:30 IST. A firm sending at
  // half past one in the morning on 1 April is spending the NEW year's slot.
  assert.equal(financialYearOf('2026-03-31T20:00:00.000Z'), '2026-27')
  // 18:00 UTC is 23:30 IST on 31 March — still the old year.
  assert.equal(financialYearOf('2026-03-31T18:00:00.000Z'), '2025-26')
})

test('financialYearWindow: 1 April to 1 April, IST, half-open', () => {
  const w = financialYearWindow('2026-27')
  assert.equal(w.startIso,        '2026-03-31T18:30:00.000Z')   // 1 Apr 2026 00:00 IST
  assert.equal(w.endExclusiveIso, '2027-03-31T18:30:00.000Z')   // 1 Apr 2027 00:00 IST
  // Consecutive years must abut exactly, or a send falls in neither.
  assert.equal(financialYearWindow('2025-26').endExclusiveIso, w.startIso)
})

test('financialYearEnd: the 31 March a firm would name', () => {
  assert.equal(financialYearEnd('2026-27'), '2027-03-31')
  assert.equal(financialYearEnd('2025-26'), '2026-03-31')
})

test('isValidFinancialYear: the halves have to follow on', () => {
  assert.equal(isValidFinancialYear('2026-27'), true)
  assert.equal(isValidFinancialYear('2099-00'), true)   // century rollover
  assert.equal(isValidFinancialYear('2026-28'), false)
  assert.equal(isValidFinancialYear('2026'),    false)
  assert.equal(isValidFinancialYear('2026-2027'), false)
  assert.equal(isValidFinancialYear(undefined), false)
  assert.equal(isValidFinancialYear(2026),      false)
})

test('selectableFinancialYears: last year, this year, next year', () => {
  assert.deepEqual(
    selectableFinancialYears('2026-12-09T06:00:00.000Z'),
    ['2025-26', '2026-27', '2027-28'],
  )
  // In April the window has already rolled over.
  assert.deepEqual(
    selectableFinancialYears('2027-04-02T06:00:00.000Z'),
    ['2026-27', '2027-28', '2028-29'],
  )
})

// ── Entitlement is per financial year ──────────────────────────────────────

const YEARS = {
  years: {
    '2025-26': { tier: 'pack_250', vendor_limit: 250, paid_at: '2025-07-01T00:00:00.000Z' },
    '2026-27': { tier: 'pack_100', vendor_limit: 100, paid_at: '2026-12-01T00:00:00.000Z' },
  },
}

test('each year reports its own pack', () => {
  const a = resolvePackEntitlement(YEARS, '2025-26')
  assert.equal(a.tier, 'pack_250')
  assert.equal(a.vendorLimit, 250)
  assert.equal(a.isPaid, true)

  const b = resolvePackEntitlement(YEARS, '2026-27')
  assert.equal(b.tier, 'pack_100')
  assert.equal(b.vendorLimit, 100)
  assert.equal(b.isPaid, true)
})

test('a year that was never bought falls back to the free allowance', () => {
  const ent = resolvePackEntitlement(YEARS, '2027-28')
  assert.equal(ent.tier, 'free')
  assert.equal(ent.vendorLimit, 5)
  assert.equal(ent.isPaid, false)
  // And it is a REAL year with a real window, not a null one.
  assert.equal(ent.endsOn, '2028-03-31')
})

test('a past year stays entitled — late filing depends on it', () => {
  // Read long after 2025-26 closed. Nothing expires.
  const ent = resolvePackEntitlement(YEARS, '2025-26')
  assert.equal(ent.isPaid, true)
  assert.equal(ent.vendorLimit, 250)
})

test('no config at all is the free allowance, per year', () => {
  for (const fy of ['2025-26', '2026-27']) {
    const ent = resolvePackEntitlement(null, fy)
    assert.equal(ent.vendorLimit, 5)
    assert.equal(ent.financialYear, fy)
  }
})

test('add-on slots stack on top of whatever the year has', () => {
  assert.equal(resolvePackEntitlement(YEARS, '2026-27', 100).vendorLimit, 200)
  // Bought outright, so they are not tied to a year and survive one with no pack.
  assert.equal(resolvePackEntitlement(YEARS, '2027-28', 100).vendorLimit, 105)
})

// ── Legacy flat config, so no backfill is needed to deploy ─────────────────

const LEGACY = {
  tier: 'pack_250', vendor_limit: 250,
  paid_at: '2026-07-15T00:00:00.000Z',          // falls in 2026-27
  expires_at: '2027-07-15T00:00:00.000Z',       // the old rolling term, ignored
}

test('a legacy flat pack covers the year it was paid in', () => {
  const ent = resolvePackEntitlement(LEGACY, '2026-27')
  assert.equal(ent.tier, 'pack_250')
  assert.equal(ent.vendorLimit, 250)
  assert.equal(ent.isPaid, true)
})

test('a legacy flat pack does not leak into any other year', () => {
  for (const fy of ['2025-26', '2027-28']) {
    const ent = resolvePackEntitlement(LEGACY, fy)
    assert.equal(ent.tier, 'free', `${fy} should not inherit the legacy pack`)
    assert.equal(ent.vendorLimit, 5)
  }
})

test('an explicit year outranks the legacy flat pack for the same year', () => {
  const mixed = { ...LEGACY, years: { '2026-27': { tier: 'pack_500', vendor_limit: 500 } } }
  assert.equal(resolvePackEntitlement(mixed, '2026-27').vendorLimit, 500)
})

test('a legacy free row is not mistaken for a paid pack', () => {
  const ent = resolvePackEntitlement(
    { tier: 'free', vendor_limit: 5, paid_at: '2026-07-15T00:00:00.000Z' }, '2026-27')
  assert.equal(ent.isPaid, false)
})

// ── Whether one vendor costs a slot ────────────────────────────────────────

test('a vendor not yet emailed this year costs a slot', () => {
  assert.equal(consumesSlotThisYear(false, 0), true)
  // Emailed in an EARLIER year: still a new slot this year, because this
  // year's allowance is what this year's payment bought.
  assert.equal(consumesSlotThisYear(false, 7), true)
})

test('a vendor already emailed this year is free', () => {
  // This is what stops the September and March halves of one year from each
  // charging for the same vendor.
  assert.equal(consumesSlotThisYear(true, 1), false)
})

test('a caller that cannot say falls back to the lifetime rule', () => {
  assert.equal(consumesSlotThisYear(undefined, 0), true)
  assert.equal(consumesSlotThisYear(undefined, 3), false)
})

// ── getSlotUsage: counted from msme_declarations ───────────────────────────

function fakeAdmin(opts: {
  pack?: unknown
  addon?: unknown
  rows?: { vendor_id: string }[]
  error?: { message: string }
}) {
  const seen: string[] = []
  const admin = {
    from(table: string) {
      if (table === 'org_feature_settings') {
        let key = ''
        const b: any = {
          select: () => b,
          eq: (c: string, v: string) => { if (c === 'feature_key') key = v; return b },
          maybeSingle: async () => ({
            data: key === 'msme_pack'
              ? (opts.pack  ? { config: opts.pack }  : null)
              : (opts.addon ? { config: opts.addon } : null),
            error: null,
          }),
        }
        return b
      }
      seen.push(`table:${table}`)
      const b: any = {
        select: () => b,
        eq:  (c: string, v: unknown) => { seen.push(`eq:${c}=${v}`); return b },
        in:  (c: string, v: unknown[]) => { seen.push(`in:${c}=${v.join('|')}`); return b },
        gte: (c: string, v: unknown) => { seen.push(`gte:${c}=${v}`); return b },
        order: () => b,
        range: (from: number) => Promise.resolve({
          data:  from === 0 ? (opts.rows ?? []) : [],
          error: opts.error ?? null,
        }),
      }
      return b
    },
  }
  return { admin, seen }
}

test('counts distinct vendors across the year\u2019s two half-years', () => {
  const { admin, seen } = fakeAdmin({
    pack: YEARS,
    rows: [{ vendor_id: 'a' }, { vendor_id: 'b' }, { vendor_id: 'c' }],
  })
  return getSlotUsage(admin, 'org1', '2025-26').then(u => {
    assert.equal(u.slotsUsed, 3)
    assert.equal(u.slotsRemaining, 247)
    assert.equal(seen.includes('table:msme_declarations'), true)
    assert.equal(seen.includes('eq:org_id=org1'), true)
    // Both halves of 2025-26, and only those.
    assert.equal(seen.includes('in:period_end=2025-09-30|2026-03-31'), true)
    assert.equal(seen.includes('gte:email_count=1'), true)
  })
})

test('a vendor chased in both halves of one year costs one slot, not two', () => {
  const { admin } = fakeAdmin({
    pack: YEARS,
    // Two declaration rows, same vendor: September and March.
    rows: [{ vendor_id: 'a' }, { vendor_id: 'a' }, { vendor_id: 'b' }],
  })
  return getSlotUsage(admin, 'org1', '2025-26').then(u => {
    assert.equal(u.slotsUsed, 2)
    assert.deepEqual([...u.countedVendorIds].sort(), ['a', 'b'])
  })
})

test('each year is counted in its own window', () => {
  const { admin, seen } = fakeAdmin({ pack: YEARS, rows: [{ vendor_id: 'a' }] })
  return getSlotUsage(admin, 'org1', '2026-27').then(u => {
    // 2026-27's pack is the 100, not the 250 that 2025-26 holds.
    assert.equal(u.entitlement.vendorLimit, 100)
    assert.equal(u.slotsRemaining, 99)
    assert.equal(seen.includes('in:period_end=2026-09-30|2027-03-31'), true)
  })
})

test('a renewed year starts at zero even though the vendors are the same', () => {
  // The bug this whole model exists to fix: 66 vendors emailed under the
  // previous year must not be charged against the new one.
  const { admin } = fakeAdmin({ pack: YEARS, rows: [] })
  return getSlotUsage(admin, 'org1', '2026-27').then(u => {
    assert.equal(u.slotsUsed, 0)
    assert.equal(u.slotsRemaining, 100)
  })
})

test('an org over its allowance has none left, not a negative number', () => {
  const { admin } = fakeAdmin({
    pack: { years: { '2026-27': { tier: 'free', vendor_limit: 5 } } },
    rows: Array.from({ length: 9 }, (_, i) => ({ vendor_id: `v${i}` })),
  })
  return getSlotUsage(admin, 'org1', '2026-27').then(u => {
    assert.equal(u.slotsUsed, 9)
    assert.equal(u.slotsRemaining, 0)
  })
})

test('a count that cannot be read reports none used, and fails open', () => {
  const { admin } = fakeAdmin({ pack: YEARS, error: { message: 'boom' } })
  return getSlotUsage(admin, 'org1', '2025-26').then(u => {
    assert.equal(u.slotsUsed, 0)
    assert.equal(u.slotsRemaining, 250)
  })
})

test('an unparseable year counts nothing rather than widening anything', () => {
  const { admin, seen } = fakeAdmin({ pack: YEARS, rows: [{ vendor_id: 'a' }] })
  return getSlotUsage(admin, 'org1', '2026-28').then(u => {
    assert.equal(u.slotsUsed, 0)
    assert.equal(u.entitlement.vendorLimit, 5)      // free, not a pack
    assert.equal(seen.includes('table:msme_declarations'), false)
  })
})

// ── grantYearPack: the write that stops a purchase erasing the last one ────

function fakeGrantAdmin(existing: unknown) {
  const written: any[] = []
  const admin = {
    from() {
      const b: any = {
        select: () => b,
        eq: () => b,
        maybeSingle: async () => ({ data: existing ? { config: existing } : null, error: null }),
        upsert: async (row: any) => { written.push(row); return { error: null } },
      }
      return b
    },
  }
  return { admin, written }
}

test('buying a year adds it without touching the others', async () => {
  const { admin, written } = fakeGrantAdmin(YEARS)
  await grantYearPack(admin, 'org1', '2027-28', { tier: 'pack_500', vendor_limit: 500 }, 'NOW')
  const years = written[0].config.years
  assert.deepEqual(Object.keys(years).sort(), ['2025-26', '2026-27', '2027-28'])
  assert.equal(years['2025-26'].vendor_limit, 250)   // untouched
  assert.equal(years['2027-28'].vendor_limit, 500)
  assert.equal(years['2027-28'].paid_at, 'NOW')
})

test('a legacy flat pack is carried across, not overwritten', async () => {
  // THE ORIGINAL BUG: buying 2026-27 wiped the year already paid for, because
  // the config had room for exactly one pack.
  const { admin, written } = fakeGrantAdmin(LEGACY)         // flat, 2026-27
  await grantYearPack(admin, 'org1', '2027-28', { tier: 'pack_250', vendor_limit: 250 }, 'NOW')
  const cfg = written[0].config
  assert.deepEqual(Object.keys(cfg.years).sort(), ['2026-27', '2027-28'])
  assert.equal(cfg.years['2026-27'].tier, 'pack_250')
  // The flat keys are folded in and dropped, so only one place describes the org.
  assert.equal(cfg.tier, undefined)
  assert.equal(cfg.expires_at, undefined)
})

test('an explicit year is not clobbered by the legacy row it duplicates', async () => {
  const { admin, written } = fakeGrantAdmin({
    ...LEGACY, years: { '2026-27': { tier: 'pack_500', vendor_limit: 500 } },
  })
  await grantYearPack(admin, 'org1', '2027-28', { tier: 'pack_100', vendor_limit: 100 }, 'NOW')
  assert.equal(written[0].config.years['2026-27'].vendor_limit, 500)
})

test('re-granting the same year replaces it rather than duplicating it', async () => {
  const { admin, written } = fakeGrantAdmin(YEARS)
  // The webhook and the client-side verify both run for one payment.
  await grantYearPack(admin, 'org1', '2026-27', { tier: 'pack_100', vendor_limit: 100 }, 'NOW')
  const years = written[0].config.years
  assert.equal(Object.keys(years).length, 2)
  assert.equal(years['2026-27'].vendor_limit, 100)
})

test('a free legacy row is not carried across as a paid year', async () => {
  const { admin, written } = fakeGrantAdmin({ tier: 'free', vendor_limit: 5, paid_at: 'X' })
  await grantYearPack(admin, 'org1', '2026-27', { tier: 'pack_250', vendor_limit: 250 }, 'NOW')
  assert.deepEqual(Object.keys(written[0].config.years), ['2026-27'])
})
