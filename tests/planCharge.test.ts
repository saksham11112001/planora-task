import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { planCharge, getCountry, COUNTRIES } from '../lib/locale/countries.ts'
import { readPaidAmount } from '../lib/billing/planNotes.ts'

/**
 * The exact tables that used to live in app/api/settings/billing/route.ts as
 * PLAN_PAISE and PLAN_PAISE_ANNUAL, before planCharge() replaced them.
 *
 * These are live prices being charged to paying customers. The whole point of
 * routing India through the same function as everyone else is that India does
 * not move, so the old numbers are pinned here as literals rather than
 * recomputed from the profile — a test that derives its expectation the same
 * way the code does cannot catch the code changing.
 */
const OLD_PLAN_PAISE: Record<string, number> = {
  starter: 99900, pro: 249900, business: 499900,
}
const OLD_PLAN_PAISE_ANNUAL: Record<string, number> = {
  starter: 958800,    // ₹799/mo × 12 = ₹9,588
  pro:     2398800,   // ₹1,999/mo × 12 = ₹23,988
  business: 4798800,  // ₹3,999/mo × 12 = ₹47,988
}

describe('India is charged exactly what it was charged before', () => {
  test('monthly base amounts are unchanged to the paisa', () => {
    for (const [plan, paise] of Object.entries(OLD_PLAN_PAISE)) {
      assert.equal(planCharge('IN', plan, 'monthly')!.baseMinor, paise, plan)
    }
  })

  test('annual base amounts are unchanged to the paisa', () => {
    for (const [plan, paise] of Object.entries(OLD_PLAN_PAISE_ANNUAL)) {
      assert.equal(planCharge('IN', plan, 'annual')!.baseMinor, paise, plan)
    }
  })

  test('the GST-inclusive total still equals round(base * 1.18)', () => {
    // The old route computed Math.round(basePaise * 1.18) at three call sites.
    for (const [plan, paise] of Object.entries(OLD_PLAN_PAISE)) {
      const c = planCharge('IN', plan, 'monthly')!
      assert.equal(c.amountMinor, Math.round(paise * 1.18), plan)
    }
    for (const [plan, paise] of Object.entries(OLD_PLAN_PAISE_ANNUAL)) {
      const c = planCharge('IN', plan, 'annual')!
      assert.equal(c.amountMinor, Math.round(paise * 1.18), plan)
    }
  })

  test('the totals are the literal rupee figures customers see on the invoice', () => {
    assert.equal(planCharge('IN', 'starter',  'monthly')!.amountMinor, 117882)   // ₹1,178.82
    assert.equal(planCharge('IN', 'pro',      'monthly')!.amountMinor, 294882)   // ₹2,948.82
    assert.equal(planCharge('IN', 'business', 'monthly')!.amountMinor, 589882)   // ₹5,898.82
    assert.equal(planCharge('IN', 'starter',  'annual')!.amountMinor,  1131384)  // ₹11,313.84
    assert.equal(planCharge('IN', 'pro',      'annual')!.amountMinor,  2830584)  // ₹28,305.84
    assert.equal(planCharge('IN', 'business', 'annual')!.amountMinor,  5662584)  // ₹56,625.84
  })

  test('tax is split out consistently: base + tax === amount', () => {
    for (const plan of ['starter', 'pro', 'business']) {
      for (const cycle of ['monthly', 'annual']) {
        const c = planCharge('IN', plan, cycle)!
        assert.equal(c.baseMinor + c.taxMinor, c.amountMinor, `${plan}/${cycle}`)
        assert.equal(c.currency, 'INR')
        assert.equal(c.taxRate, 0.18)
        assert.equal(c.taxLabel, 'IGST @ 18%')
      }
    }
  })
})

describe('Australia is charged the price the billing page quotes', () => {
  test('the amount equals the listed price, with no Indian GST added', () => {
    // This is the bug in one assertion: the page said A$115, the server said
    // ₹2,948.82. Now the page reads pricing.pro.monthly and the server reads
    // planCharge, and they are the same number.
    const au = getCountry('AU')
    const pro = planCharge('AU', 'pro', 'monthly')!
    assert.equal(pro.currency, 'AUD')
    assert.equal(pro.baseMinor, au.pricing.pro.monthly * 100)
    assert.equal(pro.baseMinor, 11500)      // A$115.00
    assert.equal(pro.taxMinor, 0)
    assert.equal(pro.amountMinor, pro.baseMinor)
    assert.equal(pro.taxLabel, '')
  })

  test('annual is twelve times the effective monthly', () => {
    const annual = planCharge('AU', 'pro', 'annual')!
    assert.equal(annual.baseMinor, 92 * 12 * 100)   // A$1,104.00
    assert.equal(annual.amountMinor, annual.baseMinor)
  })
})

describe('planCharge across every country', () => {
  test('agrees with the pricing table the billing page renders from', () => {
    // One source of truth, asserted. If these ever diverge the customer is
    // quoted one number and charged another, which is where this started.
    for (const [code, profile] of Object.entries(COUNTRIES)) {
      for (const plan of ['starter', 'pro', 'business'] as const) {
        const monthly = planCharge(code, plan, 'monthly')!
        const annual  = planCharge(code, plan, 'annual')!
        assert.equal(monthly.baseMinor, Math.round(profile.pricing[plan].monthly * 100), `${code}/${plan}`)
        assert.equal(annual.baseMinor,  Math.round(profile.pricing[plan].annual * 12 * 100), `${code}/${plan}`)
        assert.equal(monthly.currency, profile.currency, code)
        assert.ok(Number.isInteger(monthly.amountMinor), `${code}/${plan}: minor units must be whole`)
        assert.ok(Number.isInteger(annual.amountMinor),  `${code}/${plan}: minor units must be whole`)
      }
    }
  })

  test('only India adds tax', () => {
    for (const code of Object.keys(COUNTRIES)) {
      const c = planCharge(code, 'pro', 'monthly')!
      if (code === 'IN') assert.ok(c.taxMinor > 0, 'India must still charge IGST')
      else               assert.equal(c.taxMinor, 0, `${code} must not be charged Indian GST`)
    }
  })

  test('an unknown country falls back to India rather than charging nothing', () => {
    assert.deepEqual(planCharge('ZZ', 'pro', 'monthly'), planCharge('IN', 'pro', 'monthly'))
    assert.deepEqual(planCharge(null, 'pro', 'monthly'), planCharge('IN', 'pro', 'monthly'))
  })

  test('returns null for a plan with no price, so the route 400s', () => {
    for (const bad of ['free', 'enterprise', '', 'PRO']) {
      assert.equal(planCharge('IN', bad, 'monthly'), null, bad)
    }
  })

  test('any cycle that is not "annual" is treated as monthly', () => {
    const monthly = planCharge('AU', 'pro', 'monthly')
    for (const cycle of ['monthly', '', 'weekly', 'MONTHLY']) {
      assert.deepEqual(planCharge('AU', 'pro', cycle), monthly, cycle)
    }
  })
})

describe('readPaidAmount', () => {
  test('reads the amount and currency a Razorpay order recorded', () => {
    assert.deepEqual(
      readPaidAmount({ id: 'order_abc', amount: 11500, currency: 'AUD' }),
      { amountMinor: 11500, currency: 'AUD' },
    )
  })

  test('returns null for a subscription, which carries no amount', () => {
    assert.equal(readPaidAmount({ id: 'sub_abc', notes: { org_id: 'o' } }), null)
  })

  test('refuses anything that is not a positive amount in a real currency', () => {
    for (const bad of [
      null, undefined, 'order_abc', 42,
      { amount: 0, currency: 'INR' },
      { amount: -100, currency: 'INR' },
      { amount: NaN, currency: 'INR' },
      { amount: '11500', currency: 'AUD' },
      { amount: 11500 },
      { amount: 11500, currency: 'aud' },
      { amount: 11500, currency: 'AUSSIE' },
    ]) {
      assert.equal(readPaidAmount(bad), null, JSON.stringify(bad))
    }
  })
})
