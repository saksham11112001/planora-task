// Wording and money formatting for the abandoned-checkout nudge. A wrong
// figure in a payment prompt is worse than showing no prompt at all.
import { test, describe } from 'node:test'
import assert             from 'node:assert/strict'
import { rupees, describePending, moreSuffix, mostValuable, TIER_NAME }
  from '../lib/msme/pendingPaymentCopy.ts'

describe('rupees', () => {
  test('uses Indian digit grouping, not thousands', () => {
    // 20,05,882 paise = ₹20,059 — grouped 2,00,000-style, never 20,059 as
    // "20,059" would be in en-US for larger values.
    assert.equal(rupees(2005882), '₹20,059')
    assert.equal(rupees(10000000), '₹1,00,000')
    assert.equal(rupees(100000000), '₹10,00,000')
  })

  test('rounds to whole rupees', () => {
    // The paise on a GST-inclusive price are noise in a one-line prompt.
    assert.equal(rupees(2005882), '₹20,059')   // 20058.82 -> 20059
    assert.equal(rupees(2005800), '₹20,058')   // 20058.00 -> 20058
    assert.equal(rupees(149),     '₹1')        // 1.49 -> 1
    assert.equal(rupees(150),     '₹2')        // 1.50 -> 2
  })

  test('zero is a real amount, not a missing one', () => {
    assert.equal(rupees(0), '₹0')
  })

  test('a broken amount never reaches the screen as NaN', () => {
    // An absent or overflowed amount must not render "₹NaN" in a payment
    // prompt — that reads as a product fault to a paying customer.
    assert.equal(rupees(NaN), '₹—')
    assert.equal(rupees(Infinity), '₹—')
    assert.equal(rupees(-Infinity), '₹—')
  })
})

describe('describePending', () => {
  test('names the pack tier in human words', () => {
    const line = describePending({
      pack_tier: 'pack_250', vendor_limit: 250, amount_paise: 2005882, is_addon: false,
    })
    assert.match(line, /Professional pack/)
    assert.match(line, /250 vendors/)
    assert.match(line, /₹20,059/)
  })

  test('an unknown tier falls back to its raw key rather than blanking', () => {
    // Better an unlovely label than a sentence with a hole in it.
    const line = describePending({
      pack_tier: 'pack_future', vendor_limit: 900, amount_paise: 100000, is_addon: false,
    })
    assert.match(line, /pack_future/)
  })

  test('add-on slots get their own wording', () => {
    const line = describePending({
      pack_tier: 'addon_50', vendor_limit: 50, amount_paise: 500000, is_addon: true,
    })
    assert.match(line, /50 extra vendor slots/)
    assert.match(line, /₹5,000/)
    assert.doesNotMatch(line, /pack/, 'add-on copy should not call itself a pack')
  })

  test('every known tier produces a line with no leftover key', () => {
    for (const tier of Object.keys(TIER_NAME)) {
      const line = describePending({
        pack_tier: tier, vendor_limit: 25, amount_paise: 100000, is_addon: false,
      })
      assert.doesNotMatch(line, /pack_/, `${tier} leaked its raw key`)
    }
  })
})

describe('moreSuffix', () => {
  test('says nothing when there is only one', () => {
    assert.equal(moreSuffix(1), '')
    assert.equal(moreSuffix(0), '')
  })

  test('counts the others, not the total', () => {
    assert.equal(moreSuffix(2), ' (+1 more unfinished)')
    assert.equal(moreSuffix(3), ' (+2 more unfinished)')
  })
})

describe('mostValuable', () => {
  test('picks the largest amount', () => {
    const list = [
      { id: 'a', amount_paise: 100000 },
      { id: 'b', amount_paise: 2005882 },
      { id: 'c', amount_paise: 500000 },
    ]
    assert.equal(mostValuable(list)?.id, 'b')
  })

  test('does not mutate the caller\'s array', () => {
    // The component also reads pending.length after this call; a sort in place
    // would be a silent reordering of state.
    const list = [{ id: 'a', amount_paise: 1 }, { id: 'b', amount_paise: 9 }]
    const copy = [...list]
    mostValuable(list)
    assert.deepEqual(list, copy)
  })

  test('an empty list yields nothing rather than throwing', () => {
    assert.equal(mostValuable([]), undefined)
  })
})
