/**
 * The generic write helper.
 *
 * Each case is a way a hand-written call site in this codebase actually
 * failed. The batch ones matter most: three separate places announced work as
 * done that the server had refused.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mutateJson, mutateMany, batchFailureMessage } from '../lib/http/mutate.ts'

const json = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
const deadNetwork = (async () => { throw new TypeError('Failed to fetch') }) as unknown as typeof fetch

function collector() {
  const messages: string[] = []
  return { messages, notifyError: (m: string) => { messages.push(m) } }
}

describe('mutateJson', () => {
  test('returns the parsed body on success', async () => {
    const r = await mutateJson<{ data: { id: string } }>('/api/x', { method: 'POST', body: { a: 1 } }, {
      fetchImpl: json(200, { data: { id: 'c1' } }), notifyError: () => {},
    })
    assert.equal(r.ok, true)
    assert.equal(r.data?.data.id, 'c1')
  })

  test('a dropped connection rolls back and reports, instead of throwing past both', async () => {
    let rolledBack = false
    const n = collector()
    const r = await mutateJson('/api/x', { method: 'PATCH', body: {} }, {
      rollback: () => { rolledBack = true }, fetchImpl: deadNetwork, notifyError: n.notifyError,
    })
    assert.equal(r.ok, false)
    assert.equal(rolledBack, true)
    assert.match(n.messages[0], /internet connection/i)
  })

  test("the server's reason always survives, with no context given", async () => {
    const n = collector()
    await mutateJson('/api/x', { method: 'POST', body: {} }, {
      fetchImpl: json(422, { error: 'GSTIN already registered' }), notifyError: n.notifyError,
    })
    assert.equal(n.messages[0], 'GSTIN already registered')
  })

  test("the caller's context is PREPENDED to the reason, never replaces it", async () => {
    // An earlier version treated this as a fallback for when the server said
    // nothing — which never happens, so the option was dead code and the
    // caller's context was thrown away.
    const n = collector()
    await mutateJson('/api/x', { method: 'POST', body: {} }, {
      context: 'Subtasks are done, but the task could not be closed.',
      fetchImpl: json(422, { error: 'Blocked by: GST filing.' }), notifyError: n.notifyError,
    })
    assert.equal(n.messages[0],
      'Subtasks are done, but the task could not be closed. Blocked by: GST filing.')
  })

  test('context still reaches the user when the response was not JSON at all', async () => {
    const n = collector()
    await mutateJson('/api/x', { method: 'POST', body: {} }, {
      context: 'Could not create the client.',
      fetchImpl: (async () => new Response('<html>502</html>', { status: 502 })) as never,
      notifyError: n.notifyError,
    })
    assert.match(n.messages[0], /^Could not create the client\./)
    assert.ok(n.messages[0].length > 'Could not create the client.'.length)
  })

  test('a DELETE needs no body and sends no content-type', async () => {
    let seen: RequestInit | undefined
    const r = await mutateJson('/api/x/1', { method: 'DELETE' }, {
      fetchImpl: (async (_u: string, i: RequestInit) => {
        seen = i
        return new Response(JSON.stringify({ success: true }), { status: 200 })
      }) as never,
      notifyError: () => {},
    })
    assert.equal(r.ok, true)
    assert.equal(seen?.body, undefined)
    assert.equal((seen?.headers as Record<string, string> | undefined)?.['Content-Type'], undefined)
  })

  test('composeFailure does not double punctuation or repeat itself', async () => {
    const n = collector()
    await mutateJson('/api/x', { method: 'POST', body: {} }, {
      context: 'Could not move the task',   // no trailing stop
      fetchImpl: json(422, { error: 'Blocked by: GST filing.' }), notifyError: n.notifyError,
    })
    assert.equal(n.messages[0], 'Could not move the task. Blocked by: GST filing.')

    // A context that already states the reason must not say it twice.
    const n2 = collector()
    await mutateJson('/api/x', { method: 'POST', body: {} }, {
      context: 'Permission denied on this task',
      fetchImpl: json(403, { error: 'Permission denied' }), notifyError: n2.notifyError,
    })
    assert.equal(n2.messages[0], 'Permission denied on this task')
  })

  test('silent mode rolls back without speaking', async () => {
    let rolledBack = false
    const n = collector()
    await mutateJson('/api/x', { method: 'POST', body: {} }, {
      silent: true, rollback: () => { rolledBack = true },
      fetchImpl: json(403, { error: 'Permission denied' }), notifyError: n.notifyError,
    })
    assert.equal(rolledBack, true)
    assert.deepEqual(n.messages, [])
  })
})

describe('mutateMany', () => {
  test('an HTTP refusal counts as a FAILURE, not a success', async () => {
    // The bug this exists for: callers used Promise.allSettled and counted
    // only `status === 'rejected'`. A 403 response is a FULFILLED promise, so
    // every refusal was counted as a success — one screen said "5 tasks
    // assigned" when none had been, and client onboarding announced "12
    // compliance tasks created" over twelve rejections.
    const out = await mutateMany(['a', 'b', 'c'], id =>
      mutateJson(`/api/x/${id}`, { method: 'PATCH', body: {} }, {
        silent: true, fetchImpl: json(403, { error: 'Permission denied' }), notifyError: () => {},
      }))
    assert.equal(out.ok, false)
    assert.deepEqual(out.failed, ['a', 'b', 'c'])
    assert.deepEqual(out.succeeded, [])
    assert.equal(out.reason, 'Permission denied')
  })

  test('names exactly which ids failed, so only those are rolled back', async () => {
    // Keyed off the id, not a counter: these run concurrently.
    const out = await mutateMany(['ok1', 'bad', 'ok2'], id =>
      mutateJson(`/api/x/${id}`, { method: 'PATCH', body: {} }, {
        silent: true,
        fetchImpl: (async (u: string) => new Response(
          JSON.stringify(u.includes('bad') ? { error: 'Blocked' } : { data: {} }),
          { status: u.includes('bad') ? 422 : 200 },
        )) as never,
        notifyError: () => {},
      }))
    assert.deepEqual(out.succeeded, ['ok1', 'ok2'])
    assert.deepEqual(out.failed, ['bad'])
  })

  test('one dead request does not take the whole batch down', async () => {
    const out = await mutateMany(['a', 'b'], () =>
      mutateJson('/api/x', { method: 'DELETE' }, {
        silent: true, fetchImpl: deadNetwork, notifyError: () => {},
      }))
    assert.equal(out.ok, false)
    assert.equal(out.failed.length, 2)
  })

  test('an empty list is a clean success, not a crash', async () => {
    const out = await mutateMany([], async () => ({ ok: true }))
    assert.equal(out.ok, true)
    assert.deepEqual(out.failed, [])
  })
})

describe('batchFailureMessage', () => {
  test('says nothing when everything saved', () => {
    assert.equal(batchFailureMessage({ ok: true, succeeded: ['a'], failed: [] }), '')
  })

  test('total failure names the count and the reason', () => {
    assert.equal(
      batchFailureMessage({ ok: false, succeeded: [], failed: ['a', 'b'], reason: 'Permission denied' }, 'task'),
      '2 tasks could not be saved. Permission denied',
    )
  })

  test('partial failure says how many got through', () => {
    assert.equal(
      batchFailureMessage({ ok: false, succeeded: ['a'], failed: ['b'], reason: 'Blocked' }, 'task'),
      '1 of 2 saved; 1 failed. Blocked',
    )
  })

  test('singular and plural read correctly', () => {
    assert.match(batchFailureMessage({ ok: false, succeeded: [], failed: ['a'] }, 'client'), /^1 client could not/)
    assert.match(batchFailureMessage({ ok: false, succeeded: [], failed: ['a','b'] }, 'client'), /^2 clients could not/)
  })
})
