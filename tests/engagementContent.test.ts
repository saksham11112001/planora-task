// The marketing catalogue and its send-ordering rules.
//
// engagementContent.ts imports nothing, so it can be exercised directly
// without a Supabase client or an email provider.
import { test, describe } from 'node:test'
import assert             from 'node:assert/strict'
import {
  ENGAGEMENT_ITEMS, ENGAGEMENT_ORDER, getEngagementItem, selectNextItem,
  type EngagementItem,
} from '../lib/email/engagementContent.ts'

describe('engagement catalogue integrity', () => {
  test('every id is unique', () => {
    // A duplicate id would make marketing_email_log think a piece had already
    // been sent, silently retiring the twin for every existing reader.
    const ids = ENGAGEMENT_ITEMS.map(i => i.id)
    assert.equal(new Set(ids).size, ids.length)
  })

  test('every item is complete enough to render', () => {
    for (const i of ENGAGEMENT_ITEMS) {
      assert.ok(i.subject?.trim(),    `${i.id}: no subject`)
      assert.ok(i.title?.trim(),      `${i.id}: no title`)
      assert.ok(i.body?.length,       `${i.id}: no body`)
      assert.ok(i.cta?.label?.trim(), `${i.id}: no CTA label`)
      assert.ok(i.cta?.href?.trim(),  `${i.id}: no CTA href`)
      for (const p of i.body) assert.ok(p.trim(), `${i.id}: blank paragraph`)
    }
  })

  test('every CTA is an absolute https link', () => {
    // These render into email, where a relative href resolves against the mail
    // client and goes nowhere.
    for (const i of ENGAGEMENT_ITEMS) {
      assert.match(i.cta.href, /^https:\/\//, `${i.id}: ${i.cta.href}`)
    }
  })

  test('ENGAGEMENT_ORDER tracks the catalogue exactly', () => {
    assert.deepEqual(ENGAGEMENT_ORDER, ENGAGEMENT_ITEMS.map(i => i.id))
  })

  test('getEngagementItem resolves a real id and refuses an unknown one', () => {
    assert.equal(getEngagementItem(ENGAGEMENT_ITEMS[0].id)?.id, ENGAGEMENT_ITEMS[0].id)
    assert.equal(getEngagementItem('does-not-exist'), undefined)
  })

  test('no placeholder or templating markers survived into the copy', () => {
    // Guards against an unfilled figure shipping to the whole list.
    for (const i of ENGAGEMENT_ITEMS) {
      const text = [i.subject, i.title, ...i.body, i.tip ?? ''].join(' ')
      assert.doesNotMatch(text, /\{\{|\[\[|TODO|FIXME|XXX|Lorem ipsum/i, `${i.id}`)
    }
  })

  test('the MSME case studies are present and categorised', () => {
    const cases = ENGAGEMENT_ITEMS.filter(i => i.id.startsWith('case-'))
    assert.ok(cases.length >= 10, `only ${cases.length} case studies`)
    for (const c of cases) assert.equal(c.category, 'msme', `${c.id} miscategorised`)
  })
})

describe('selectNextItem', () => {
  const mk = (id: string, category: EngagementItem['category']): EngagementItem =>
    ({ id, category, emoji: '•', subject: id, title: id, body: [id],
       cta: { label: 'x', href: 'https://example.com' } })

  const items = [
    mk('a1', 'feature'), mk('a2', 'feature'),
    mk('b1', 'msme'),    mk('b2', 'msme'),
  ]

  test('a brand-new reader gets the first item', () => {
    assert.equal(selectNextItem(new Set(), undefined, items)?.id, 'a1')
  })

  test('never returns something already received', () => {
    const already = new Set(['a1', 'a2', 'b1'])
    assert.equal(selectNextItem(already, 'b1', items)?.id, 'b2')
  })

  test('returns undefined once the catalogue is exhausted', () => {
    assert.equal(selectNextItem(new Set(items.map(i => i.id)), 'b2', items), undefined)
  })

  test('skips the category just sent', () => {
    // Having had a1 (feature), the plain "first unreceived" answer would be a2,
    // also feature. The rotation should reach for msme instead.
    assert.equal(selectNextItem(new Set(['a1']), 'a1', items)?.id, 'b1')
  })

  test('falls back to first-unreceived when only the last category remains', () => {
    // Only feature items left, and feature was the last send. A reader must
    // still get mail rather than be skipped over a variety preference.
    const already = new Set(['b1', 'b2', 'a1'])
    assert.equal(selectNextItem(already, 'b1', items)?.id, 'a2')
  })

  test('an unknown last-template id does not suppress anything', () => {
    // A retired piece can linger in the log after being removed from the
    // catalogue; it must not resolve to a category and must not blank the pick.
    assert.equal(selectNextItem(new Set(), 'retired-piece', items)?.id, 'a1')
  })

  test('the real catalogue repeats a category only when nothing else is left', () => {
    /* Walk the whole catalogue the way the cron does, for a reader starting
       from zero, and check the rotation at every step.

       A back-to-back repeat is only defensible when the remaining pool holds
       nothing else — at the tail of the catalogue one category always runs out
       last, and skipping a reader to preserve variety would be the worse bug.
       So this asserts the real invariant rather than a repeat count: no repeat
       ever happens while an alternative was still on the shelf. */
    const already = new Set<string>()
    let last: string | undefined
    let sends = 0

    for (;;) {
      const next = selectNextItem(already, last)
      if (!next) break
      if (last) {
        const lastCategory = getEngagementItem(last)!.category
        if (next.category === lastCategory) {
          const alternative = ENGAGEMENT_ITEMS
            .find(i => !already.has(i.id) && i.category !== lastCategory)
          assert.equal(alternative, undefined,
            `send ${sends + 1} repeated ${lastCategory} while ${alternative?.id} was available`)
        }
      }
      already.add(next.id)
      last = next.id
      sends++
    }

    assert.equal(sends, ENGAGEMENT_ITEMS.length, 'did not cover the catalogue exactly once')
  })
})
