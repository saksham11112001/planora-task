import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import {
  VALID_PLAN_TIERS,
  isValidPlanTier,
  readPlanNotes,
  readPaidAmount,
  razorpayLookupUrl,
} from '../lib/billing/planNotes.ts'

describe('isValidPlanTier', () => {
  test('accepts exactly the three paid tiers', () => {
    assert.deepEqual([...VALID_PLAN_TIERS], ['starter', 'pro', 'business'])
    for (const t of VALID_PLAN_TIERS) assert.equal(isValidPlanTier(t), true)
  })

  test('rejects free, unknown strings and non-strings', () => {
    // 'free' is deliberately not purchasable through verify — a paid callback
    // must never be able to write a downgrade.
    for (const bad of ['free', 'enterprise', 'BUSINESS', '', ' pro', 'pro ']) {
      assert.equal(isValidPlanTier(bad), false, `expected ${JSON.stringify(bad)} to be rejected`)
    }
    for (const bad of [null, undefined, 0, 1, true, {}, [], ['pro']]) {
      assert.equal(isValidPlanTier(bad), false)
    }
  })
})

describe('readPlanNotes', () => {
  test('reads org_id and plan_tier from a Razorpay order', () => {
    assert.deepEqual(
      readPlanNotes({
        id: 'order_abc',
        amount: 958800,
        notes: { org_id: 'org-1', plan_tier: 'starter', type: 'plan_upgrade' },
      }),
      // billingCycle is null: this order predates the notes carrying one.
      { orgId: 'org-1', planTier: 'starter', billingCycle: null },
    )
  })

  test('reads them from a subscription too', () => {
    assert.deepEqual(
      readPlanNotes({ id: 'sub_abc', notes: { org_id: 'org-2', plan_tier: 'business' } }),
      { orgId: 'org-2', planTier: 'business', billingCycle: null },
    )
  })

  test('trims surrounding whitespace on org_id', () => {
    assert.deepEqual(
      readPlanNotes({ notes: { org_id: '  org-3  ', plan_tier: 'pro' } }),
      { orgId: 'org-3', planTier: 'pro', billingCycle: null },
    )
  })

  test('reads the billing cycle when the order carries one', () => {
    assert.deepEqual(
      readPlanNotes({ notes: { org_id: 'org-4', plan_tier: 'pro', billing_cycle: 'annual' } }),
      { orgId: 'org-4', planTier: 'pro', billingCycle: 'annual' },
    )
    assert.deepEqual(
      readPlanNotes({ notes: { org_id: 'org-5', plan_tier: 'pro', billing_cycle: 'monthly' } }),
      { orgId: 'org-5', planTier: 'pro', billingCycle: 'monthly' },
    )
  })

  test('a junk billing_cycle reads as null, never as annual', () => {
    // Null makes the caller fall back and log. Anything that coerced to
    // 'annual' would hand out a year of access for one month's money.
    for (const bad of ['yearly', 'ANNUAL', '', 12, true, null]) {
      const r = readPlanNotes({ notes: { org_id: 'o', plan_tier: 'pro', billing_cycle: bad } })
      assert.equal(r?.billingCycle, null, `expected ${JSON.stringify(bad)} to read as null`)
    }
  })

  test('returns null when the entity is missing or not an object', () => {
    for (const bad of [null, undefined, 'order_abc', 42, true]) {
      assert.equal(readPlanNotes(bad), null)
    }
  })

  test('returns null when notes are absent or not an object', () => {
    assert.equal(readPlanNotes({ id: 'order_abc' }), null)
    assert.equal(readPlanNotes({ id: 'order_abc', notes: null }), null)
    assert.equal(readPlanNotes({ id: 'order_abc', notes: 'plan_tier=pro' }), null)
  })

  test('returns null when org_id is missing, blank or not a string', () => {
    assert.equal(readPlanNotes({ notes: { plan_tier: 'pro' } }), null)
    assert.equal(readPlanNotes({ notes: { org_id: '', plan_tier: 'pro' } }), null)
    assert.equal(readPlanNotes({ notes: { org_id: '   ', plan_tier: 'pro' } }), null)
    assert.equal(readPlanNotes({ notes: { org_id: 123, plan_tier: 'pro' } }), null)
  })

  test('returns null when plan_tier is absent or not one of ours', () => {
    assert.equal(readPlanNotes({ notes: { org_id: 'org-1' } }), null)
    assert.equal(readPlanNotes({ notes: { org_id: 'org-1', plan_tier: 'free' } }), null)
    assert.equal(readPlanNotes({ notes: { org_id: 'org-1', plan_tier: 'god_mode' } }), null)
    assert.equal(readPlanNotes({ notes: { org_id: 'org-1', plan_tier: null } }), null)
  })

  test('an MSME pack order does not read as a plan order', () => {
    // MSME orders carry pack_tier, not plan_tier. Returning null keeps the
    // plan verify route from acting on one.
    assert.equal(
      readPlanNotes({ notes: { org_id: 'org-1', pack_tier: 'pack_business', org_name: 'X' } }),
      null,
    )
  })

  test('a setup-fee order does not read as a plan order', () => {
    assert.equal(readPlanNotes({ notes: { org_id: 'org-1', type: 'setup_fee' } }), null)
  })
})

describe('razorpayLookupUrl', () => {
  test('prefers the subscription when both ids are present', () => {
    // A subscription payment carries both; its notes live on the subscription.
    assert.equal(
      razorpayLookupUrl({ orderId: 'order_1', subscriptionId: 'sub_1' }),
      'https://api.razorpay.com/v1/subscriptions/sub_1',
    )
  })

  test('uses the order endpoint for one-time plan orders', () => {
    assert.equal(
      razorpayLookupUrl({ orderId: 'order_1' }),
      'https://api.razorpay.com/v1/orders/order_1',
    )
  })

  test('returns null when neither id is usable', () => {
    assert.equal(razorpayLookupUrl({}), null)
    assert.equal(razorpayLookupUrl({ orderId: null, subscriptionId: null }), null)
    assert.equal(razorpayLookupUrl({ orderId: '', subscriptionId: '' }), null)
  })

  test('percent-encodes the id so it cannot escape the path', () => {
    assert.equal(
      razorpayLookupUrl({ orderId: '../subscriptions/sub_evil' }),
      'https://api.razorpay.com/v1/orders/..%2Fsubscriptions%2Fsub_evil',
    )
  })
})
