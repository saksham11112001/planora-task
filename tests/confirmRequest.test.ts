/**
 * The existing confirm() messages were written for a one-line dialog, so they
 * already read "question? consequence." — the two halves separated, with
 * nowhere to put the second. These tests pin the split that turns all 28 of
 * them into a proper dialog without rewriting any of them, and pin the button
 * labels, where a wrong default puts the wrong word on the dangerous button.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

const BLANK_LINE = String.fromCharCode(10, 10)
import { splitQuestion, normaliseConfirm, flattenForNative, DISCARD_CONFIRM } from '../lib/ui/confirmRequest.ts'

describe('splitQuestion', () => {
  test('splits a real message from the app into question and consequence', () => {
    const r = splitQuestion('Delete 3 task(s)? They will be moved to Trash.')
    assert.equal(r.title, 'Delete 3 task(s)?')
    assert.equal(r.body, 'They will be moved to Trash.')
  })

  test('leaves a bare question alone', () => {
    const r = splitQuestion('Delete this task?')
    assert.equal(r.title, 'Delete this task?')
    assert.equal(r.body, null)
  })

  test('splits only at the first question mark', () => {
    const r = splitQuestion('Rotate the join code? The old code stops working. Sure?')
    assert.equal(r.title, 'Rotate the join code?')
    assert.equal(r.body, 'The old code stops working. Sure?')
  })

  test('does not split a question with nothing after it', () => {
    assert.equal(splitQuestion('Delete this notice? ').body, null)
  })

  // Chopping a paragraph at its first question mark produces a title nobody
  // can read, so it is left whole instead.
  test('leaves an over-long first clause whole', () => {
    const long = 'A'.repeat(130) + '? tail'
    const r = splitQuestion(long)
    assert.equal(r.body, null)
    assert.equal(r.title, long)
  })

  test('trims surrounding whitespace', () => {
    const r = splitQuestion('   Delete it? Gone for good.   ')
    assert.equal(r.title, 'Delete it?')
    assert.equal(r.body, 'Gone for good.')
  })

  test('handles a message with no question mark at all', () => {
    const r = splitQuestion('This cannot be undone.')
    assert.equal(r.title, 'This cannot be undone.')
    assert.equal(r.body, null)
  })
})

describe('normaliseConfirm — the string form', () => {
  test('splits the message and uses neutral labels', () => {
    const n = normaliseConfirm('Delete 2 tasks? They move to Trash.')
    assert.equal(n.title, 'Delete 2 tasks?')
    assert.equal(n.body, 'They move to Trash.')
    assert.equal(n.confirmLabel, 'Continue')
    assert.equal(n.cancelLabel, 'Cancel')
  })

  // Inferring "destructive" from the word "delete" would make the red button
  // come and go with the wording, which is worse than never showing it.
  test('never infers destructive styling from the words', () => {
    assert.equal(normaliseConfirm('Delete everything?').destructive, false)
  })
})

describe('normaliseConfirm — the options form', () => {
  test('a destructive action defaults its button to Delete, not OK', () => {
    const n = normaliseConfirm({ title: 'Delete 12 tasks?', destructive: true })
    assert.equal(n.confirmLabel, 'Delete')
    assert.equal(n.destructive, true)
  })

  test('a non-destructive action defaults to Continue', () => {
    assert.equal(normaliseConfirm({ title: 'Clone this project?' }).confirmLabel, 'Continue')
  })

  test('an explicit label always wins', () => {
    const n = normaliseConfirm({ title: 'x', destructive: true, confirmLabel: 'Delete 12 tasks' })
    assert.equal(n.confirmLabel, 'Delete 12 tasks')
  })

  test('blank and whitespace-only overrides fall back rather than render empty', () => {
    const n = normaliseConfirm({ title: 'x', destructive: true, confirmLabel: '   ', cancelLabel: '' })
    assert.equal(n.confirmLabel, 'Delete')
    assert.equal(n.cancelLabel, 'Cancel')
  })

  test('an empty title never renders a nameless dialog', () => {
    assert.equal(normaliseConfirm({ title: '   ' }).title, 'Are you sure?')
  })

  test('an empty body is null, not an empty paragraph', () => {
    assert.equal(normaliseConfirm({ title: 'x', body: '  ' }).body, null)
  })

  test('the options form does not split the title — the caller already chose', () => {
    const n = normaliseConfirm({ title: 'Delete it? Really?', body: 'Gone.' })
    assert.equal(n.title, 'Delete it? Really?')
    assert.equal(n.body, 'Gone.')
  })
})

describe('flattenForNative — the no-host fallback', () => {
  test('keeps both halves, so the fallback loses no information', () => {
    const n = normaliseConfirm({ title: 'Delete 3 tasks?', body: 'They move to Trash.' })
    const s = flattenForNative(n)
    assert.match(s, /Delete 3 tasks\?/)
    assert.match(s, /They move to Trash\./)
  })

  test('a bodyless confirm flattens to just the question', () => {
    assert.equal(flattenForNative(normaliseConfirm({ title: 'Delete this?' })), 'Delete this?')
  })
})

describe('DISCARD_CONFIRM — the unsaved-changes wording', () => {
  test('the cancel button protects the work, and says so', () => {
    // "Cancel" on a discard prompt is ambiguous -- cancel the closing, or
    // cancel the form? -- and the ambiguous word would sit on the button that
    // keeps the typing.
    const n = normaliseConfirm(DISCARD_CONFIRM)
    assert.equal(n.cancelLabel, 'Keep editing')
    assert.notEqual(n.cancelLabel, 'Cancel')
  })

  test('the button that throws the work away is labelled and styled as such', () => {
    const n = normaliseConfirm(DISCARD_CONFIRM)
    assert.equal(n.confirmLabel, 'Discard')
    assert.equal(n.destructive, true)
  })

  test('it carries a body, so the fallback dialog still explains itself', () => {
    const n = normaliseConfirm(DISCARD_CONFIRM)
    assert.ok(n.body && n.body.length > 0)
    assert.match(flattenForNative(n), /has been saved yet/)
  })

  test('it survives the no-host path with both halves intact', () => {
    // A route group that does not mount the host falls back to window.confirm,
    // and the question has to still make sense there.
    const s = flattenForNative(normaliseConfirm(DISCARD_CONFIRM))
    assert.match(s, /Discard what you have typed\?/)
    assert.ok(s.includes(BLANK_LINE))
  })
})
