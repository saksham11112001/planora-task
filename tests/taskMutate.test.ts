/**
 * The one way the app saves a task change.
 *
 * Each test here is a way the old hand-rolled call sites failed silently:
 * a refusal nobody surfaced, a dropped connection that threw past the
 * rollback, a partial save that reported as a complete one.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { saveTask, removeTask, saveManyTasks } from '../lib/tasks/mutate.ts'

/** A fetch that answers with the given status and JSON body. */
function stubFetch(status: number, body: unknown) {
  return async () => new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  }) as unknown as Response
}
/** A fetch that rejects, the way a real one does when the connection drops. */
const deadNetwork = async () => { throw new TypeError('Failed to fetch') }

function collector() {
  const messages: string[] = []
  return { messages, notifyError: (m: string) => { messages.push(m) } }
}

describe('saveTask', () => {
  test('a clean save reports success and does not roll back', async () => {
    let rolledBack = false
    const n = collector()
    const r = await saveTask('t1', { title: 'New' }, {
      rollback: () => { rolledBack = true },
      fetchImpl: stubFetch(200, { data: { id: 't1', title: 'New' } }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, true)
    assert.deepEqual(r.refused, [])
    assert.equal(rolledBack, false)
    assert.deepEqual(n.messages, [])
  })

  test('returns the server row, so implicit server writes are not missed', async () => {
    // Reopening a task clears approval_status and completed_at server-side.
    // Call sites that ignored the body drifted out of step until a refetch.
    const r = await saveTask<Record<string, unknown>>('t1', { status: 'todo' }, {
      fetchImpl: stubFetch(200, {
        data: { id: 't1', status: 'todo', approval_status: null, completed_at: null },
      }) as never,
      notifyError: () => {},
    })
    assert.equal(r.data?.approval_status, null)
    assert.equal(r.data?.completed_at, null)
  })

  test('a partial save names what was refused and does NOT roll back', async () => {
    // The rest of the change did save, so undoing it would be wrong — but the
    // user must not be told "Saved" over a field that was thrown away.
    let rolledBack = false
    const n = collector()
    const r = await saveTask('t1', { title: 'New', frequency: 'weekly_mon' }, {
      rollback: () => { rolledBack = true },
      fetchImpl: stubFetch(200, { data: { id: 't1' }, refused: ['frequency'] }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, true)
    assert.deepEqual(r.refused, ['frequency'])
    assert.equal(rolledBack, false, 'a refused field must not undo the fields that saved')
    assert.equal(n.messages.length, 1)
    assert.match(n.messages[0], /repeat schedule was not saved/)
  })

  test('a dropped connection rolls back and says so, instead of throwing past it', async () => {
    // The regression this helper exists for: `await fetch(...)` REJECTS on a
    // dead connection, so the rollback and the toast below it never ran and
    // the edit sat on screen looking saved.
    let rolledBack = false
    const n = collector()
    const r = await saveTask('t1', { title: 'New' }, {
      rollback: () => { rolledBack = true },
      fetchImpl: deadNetwork as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.equal(rolledBack, true)
    assert.match(n.messages[0], /internet connection/i)
  })

  test('a refusal surfaces the server message verbatim', async () => {
    const n = collector()
    const r = await saveTask('t1', { status: 'completed' }, {
      fetchImpl: stubFetch(422, { error: 'Blocked by: GST filing. Complete those tasks first.' }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.equal(n.messages[0], 'Blocked by: GST filing. Complete those tasks first.')
  })

  test("carries the server's code, so a caller can branch on the reason", async () => {
    // The compliance subtask flow offers a "not available (nil)" option when a
    // missing document is what blocked completion, instead of an error toast.
    // That needs the reason, not just the sentence.
    const r = await saveTask('t1', { status: 'completed' }, {
      silent: true,
      fetchImpl: stubFetch(422, {
        error: 'Upload the required document before marking this compliance subtask complete',
        code: 'ATTACHMENT_REQUIRED',
      }) as never,
      notifyError: () => {},
    })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'ATTACHMENT_REQUIRED')
    assert.equal(r.status, 422)
  })

  test('an HTML error page does not become a blank message', async () => {
    const n = collector()
    const r = await saveTask('t1', { title: 'x' }, {
      fetchImpl: (async () => new Response('<html>502</html>', { status: 502 })) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.ok(n.messages[0].length > 0)
  })

  test('silent mode rolls back but stays quiet, for bulk callers', async () => {
    let rolledBack = false
    const n = collector()
    await saveTask('t1', { status: 'completed' }, {
      silent: true,
      rollback: () => { rolledBack = true },
      fetchImpl: stubFetch(403, { error: 'Permission denied' }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(rolledBack, true)
    assert.deepEqual(n.messages, [])
  })
})

describe('removeTask', () => {
  test('reports the server reason rather than a generic failure', async () => {
    const n = collector()
    const r = await removeTask('t1', {
      fetchImpl: stubFetch(403, { error: 'You cannot delete this task' }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.equal(n.messages[0], 'You cannot delete this task')
  })

  test('a dropped connection restores the row the caller removed optimistically', async () => {
    let rolledBack = false
    const r = await removeTask('t1', {
      rollback: () => { rolledBack = true },
      fetchImpl: deadNetwork as never,
      notifyError: () => {},
    })
    assert.equal(r.ok, false)
    assert.equal(rolledBack, true)
  })
})

describe('saveManyTasks', () => {
  test('reports once with a real reason, not one toast per task', async () => {
    const n = collector()
    const r = await saveManyTasks(['a', 'b', 'c'], { status: 'completed' }, {
      fetchImpl: stubFetch(422, { error: 'Upload the required document first' }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.deepEqual(r.failedIds, ['a', 'b', 'c'])
    assert.equal(n.messages.length, 1, 'three failures must not mean three toasts')
    assert.equal(n.messages[0], 'Upload the required document first')
  })

  test('a mixed result says how many saved and why the rest did not', async () => {
    const n = collector()
    // Keyed off the URL, not a call counter: Promise.all fires these
    // concurrently, so counting calls would make the test order-dependent.
    const r = await saveManyTasks(['a', 'b'], { status: 'completed' }, {
      fetchImpl: (async (url: string) => (
        url.endsWith('/a')
          ? new Response(JSON.stringify({ data: { id: 'a' } }), { status: 200 })
          : new Response(JSON.stringify({ error: 'Permission denied' }), { status: 403 })
      )) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.deepEqual(r.savedIds, ['a'])
    assert.deepEqual(r.failedIds, ['b'])
    assert.match(n.messages[0], /1 of 2 saved\. Permission denied/)
  })

  test('an all-clear run says nothing at all', async () => {
    const n = collector()
    const r = await saveManyTasks(['a', 'b'], { status: 'completed' }, {
      fetchImpl: stubFetch(200, { data: {} }) as never,
      notifyError: n.notifyError,
    })
    assert.equal(r.ok, true)
    assert.deepEqual(n.messages, [])
  })
})
