/**
 * What the model is shown is also the limit of what it can act on: an id that
 * never appears in the shortlist is refused by parseToolCall. So these tests
 * are about two things at once — keeping the prompt small, and keeping the
 * blast radius small.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { selectContext, scoreName, promptTokens, renderContext } from '../lib/assistant/context.ts'

const clients = [
  { id: 'c1', name: 'Sharma Textiles Pvt Ltd' },
  { id: 'c2', name: 'Mehta & Associates' },
  { id: 'c3', name: 'Verma Industries Limited' },
  { id: 'c4', name: 'Sharma Exports LLP' },
]
const members = [
  { id: 'u1', name: 'Priya Nair' },
  { id: 'u2', name: 'Rahul Gupta' },
]

describe('promptTokens', () => {
  test('drops stopwords and short noise', () => {
    const t = promptTokens('file the GST return for Sharma by 31 March')
    assert.ok(t.has('file'))
    assert.ok(t.has('gst'))
    assert.ok(t.has('sharma'))
    assert.ok(!t.has('the'), 'stopword survived')
    assert.ok(!t.has('for'), 'stopword survived')
    assert.ok(!t.has('by'), 'two-letter token survived')
  })

  test('splits on punctuation so "Mehta & Associates" matches "Mehta"', () => {
    assert.ok(promptTokens('chase Mehta & Co').has('mehta'))
  })
})

describe('scoreName', () => {
  test('a verbatim name beats everything', () => {
    const p = 'file gst for sharma textiles pvt ltd this month'
    assert.equal(scoreName('Sharma Textiles Pvt Ltd', promptTokens(p), p), 100)
  })

  test('scores on the share of the name matched, not the raw count', () => {
    const p = 'sharma'
    const tight = scoreName('Sharma Ltd', promptTokens(p), p)        // 1 of 1 real token
    const loose = scoreName('Sharma Steel Rolling Mills', promptTokens(p), p) // 1 of 4
    assert.ok(tight > loose, `expected ${tight} > ${loose}`)
  })

  test('is zero when nothing matches — no match is the common right answer', () => {
    const p = 'file gst for verma'
    assert.equal(scoreName('Mehta & Associates', promptTokens(p), p), 0)
  })

  // Without this, every client in the book matches the word "Ltd".
  test('company suffixes alone never constitute a match', () => {
    const p = 'make a task for the ltd company'
    assert.equal(scoreName('Sharma Textiles Pvt Ltd', promptTokens(p), p), 0)
  })

  test('tolerates an empty or junk name', () => {
    assert.equal(scoreName('', promptTokens('sharma'), 'sharma'), 0)
    assert.equal(scoreName('&&&', promptTokens('sharma'), 'sharma'), 0)
  })
})

describe('selectContext', () => {
  test('passes through only the clients the words actually point at', () => {
    const sel = selectContext('file GSTR-3B for Sharma Textiles', { clients, members })
    const ids = sel.clients.map((c) => c.id)
    assert.ok(ids.includes('c1'), 'the named client must be shown')
    assert.ok(!ids.includes('c2'), 'an unrelated client must not be')
    assert.ok(!ids.includes('c3'))
  })

  test('keeps every genuine candidate when a name is ambiguous', () => {
    // Two Sharmas. Showing both lets the model ask; showing one invents certainty.
    const sel = selectContext('raise a task for Sharma', { clients })
    const ids = sel.clients.map((c) => c.id).sort()
    assert.deepEqual(ids, ['c1', 'c4'])
  })

  test('shows no clients at all when none match', () => {
    const sel = selectContext('remind me to call the bank', { clients })
    assert.deepEqual(sel.clients, [])
    assert.equal(sel.known.clients.size, 0)
  })

  // The whole safety argument rests on this.
  test('known ids are exactly what was shown, and nothing else', () => {
    const sel = selectContext('task for Sharma Textiles', { clients, members })
    for (const c of sel.clients) assert.ok(sel.known.clients.has(c.id))
    assert.equal(sel.known.clients.size, sel.clients.length)
    assert.ok(!sel.known.clients.has('c2'), 'an unshown client must not be writable')
  })

  test('small teams go through whole — people are called by first name or "me"', () => {
    const sel = selectContext('assign it to someone', { members })
    assert.equal(sel.members.length, 2, 'both members should survive with no name match')
  })

  test('a large team is filtered like anything else', () => {
    const many = Array.from({ length: 60 }, (_, i) => ({ id: `u${i}`, name: `Person${i} Surname${i}` }))
    const sel = selectContext('give it to Person7', { members: many })
    assert.ok(sel.members.length < 60, 'a 60-person firm must not be sent whole')
    assert.ok(sel.members.some((m) => m.id === 'u7'), 'the named person must survive')
  })

  test('caps a long shortlist and says it was cut', () => {
    const many = Array.from({ length: 80 }, (_, i) => ({ id: `c${i}`, name: `Sharma Unit ${i}` }))
    const sel = selectContext('sharma', { clients: many }, { maxClients: 10 })
    assert.equal(sel.clients.length, 10)
    assert.equal(sel.truncated.clients, true)
  })

  test('does not claim truncation when nothing was cut', () => {
    const sel = selectContext('sharma', { clients })
    assert.equal(sel.truncated.clients, false)
  })

  test('builds a name lookup covering exactly what was shown', () => {
    const sel = selectContext('task for Sharma Textiles', { clients, members })
    assert.equal(sel.names.clients['c1'], 'Sharma Textiles Pvt Ltd')
    assert.equal(sel.names.clients['c2'], undefined)
  })

  test('handles an empty org without throwing', () => {
    const sel = selectContext('do something', {})
    assert.deepEqual(sel.clients, [])
    assert.deepEqual(sel.members, [])
    assert.deepEqual(sel.tasks, [])
  })
})

describe('renderContext', () => {
  const opts = { today: '2026-12-05', currentUserId: 'u1', currentUserName: 'Priya Nair' }

  test('states the date, so relative dates resolve against the firm\'s today', () => {
    const out = renderContext(selectContext('x', {}), opts)
    assert.match(out, /2026-12-05/)
    assert.match(out, /Kolkata/)
  })

  test('tells the model who "me" is', () => {
    const out = renderContext(selectContext('my tasks', { members }), opts)
    assert.match(out, /Priya Nair/)
    assert.match(out, /u1/)
  })

  test('when nothing matched, says so and forbids guessing', () => {
    const out = renderContext(selectContext('call the bank', { clients }), opts)
    assert.match(out, /none matched/)
    assert.match(out, /Do not guess/)
  })

  test('warns when the list was cut, so a near-miss becomes a question', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, name: `Sharma Unit ${i}` }))
    const out = renderContext(selectContext('sharma', { clients: many }, { maxClients: 5 }), opts)
    assert.match(out, /more exist/)
    assert.match(out, /ask rather than pick/)
  })

  test('lists id and name on one line, which is the cheapest useful shape', () => {
    const out = renderContext(selectContext('Sharma Textiles', { clients }), opts)
    assert.match(out, /c1\s+Sharma Textiles Pvt Ltd/)
  })
})
