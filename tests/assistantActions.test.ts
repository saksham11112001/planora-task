/**
 * The assistant proposes; the person confirms; an existing route does the work.
 *
 * These tests pin the middle of that sentence. Everything the model returns is
 * treated as untrusted input, and the two things that must never happen are:
 * an id the model invented reaching the database, and a confirmation sentence
 * that describes something other than what will actually be sent.
 *
 * Run: npm test
 */
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { parseToolCall, describeAction, toRequest, isReadOnly, applyResidualFilter, ASSISTANT_TOOLS, type KnownIds } from '../lib/assistant/actions.ts'
import { toOpenAITools } from '../lib/assistant/openaiSchema.ts'

const known: KnownIds = {
  clients: new Set(['client-1', 'client-2']),
  members: new Set(['user-1', 'user-2']),
  tasks:   new Set(['task-1']),
}

/** Narrow to the success branch, failing with the real error if it is not. */
function actionOf(r: ReturnType<typeof parseToolCall>) {
  assert.equal(r.ok, true, r.ok ? '' : `expected success, got: ${r.error}`)
  return (r as { ok: true; action: any }).action
}

describe('parseToolCall — create_task', () => {
  test('accepts a minimal, well-formed call', () => {
    const a = actionOf(parseToolCall('create_task', { title: 'File GSTR-3B' }, known))
    assert.equal(a.kind, 'create_task')
    assert.equal(a.title, 'File GSTR-3B')
    assert.equal(a.client_id, null)
  })

  test('trims the title and refuses an empty one', () => {
    assert.equal(actionOf(parseToolCall('create_task', { title: '  Audit  ' }, known)).title, 'Audit')
    for (const bad of ['', '   ', null, undefined, 42]) {
      assert.equal(parseToolCall('create_task', { title: bad }, known).ok, false, `title ${String(bad)}`)
    }
  })

  test('refuses a title past the column limit rather than letting the API 400', () => {
    assert.equal(parseToolCall('create_task', { title: 'x'.repeat(501) }, known).ok, false)
    assert.equal(parseToolCall('create_task', { title: 'x'.repeat(500) }, known).ok, true)
  })

  // The single most important test in this file. A model asked to file
  // something for a client it was never shown can produce a plausible id.
  test('refuses an id that was not in the context it was given', () => {
    const r = parseToolCall('create_task', { title: 'Audit', client_id: 'client-999' }, known)
    assert.equal(r.ok, false)
    assert.match((r as { ok: false; error: string }).error, /does not match anything/)
  })

  test('refuses an assignee that was not in context', () => {
    assert.equal(parseToolCall('create_task', { title: 'Audit', assignee_id: 'user-999' }, known).ok, false)
  })

  test('treats an absent id as absent, not as an error', () => {
    for (const v of [undefined, null, '']) {
      const a = actionOf(parseToolCall('create_task', { title: 'Audit', client_id: v }, known))
      assert.equal(a.client_id, null)
    }
  })

  test('rejects a date that is not a real calendar date', () => {
    for (const bad of ['2026-02-30', '2026-13-01', '31-03-2026', 'next tuesday', '2026-3-1']) {
      assert.equal(parseToolCall('create_task', { title: 'Audit', due_date: bad }, known).ok, false, bad)
    }
    assert.equal(actionOf(parseToolCall('create_task', { title: 'Audit', due_date: '2026-02-28' }, known)).due_date, '2026-02-28')
    assert.equal(actionOf(parseToolCall('create_task', { title: 'Audit', due_date: '2028-02-29' }, known)).due_date, '2028-02-29')
  })

  test('rejects a priority outside the enum', () => {
    assert.equal(parseToolCall('create_task', { title: 'Audit', priority: 'critical' }, known).ok, false)
    assert.equal(actionOf(parseToolCall('create_task', { title: 'Audit', priority: 'urgent' }, known)).priority, 'urgent')
  })

  // A repeating task with no schedule would quietly become a one-off, which
  // is exactly the kind of silent wrong result this feature must not produce.
  test('refuses a repeating task with no schedule', () => {
    assert.equal(parseToolCall('create_task', { title: 'GST', is_recurring: true }, known).ok, false)
    const a = actionOf(parseToolCall('create_task', { title: 'GST', is_recurring: true, frequency: 'monthly_20' }, known))
    assert.equal(a.frequency, 'monthly_20')
  })

  test('drops a schedule on a task that is not repeating', () => {
    const a = actionOf(parseToolCall('create_task', { title: 'GST', frequency: 'monthly_20' }, known))
    assert.equal(a.frequency, undefined)
    assert.equal(a.is_recurring, undefined)
  })
})

describe('parseToolCall — update_task', () => {
  test('refuses a task it was not shown', () => {
    const r = parseToolCall('update_task', { task_id: 'task-999', status: 'completed' }, known)
    assert.equal(r.ok, false)
    assert.match((r as { ok: false; error: string }).error, /could not tell which task/i)
  })

  test('refuses an update that changes nothing', () => {
    const r = parseToolCall('update_task', { task_id: 'task-1' }, known)
    assert.equal(r.ok, false)
    assert.match((r as { ok: false; error: string }).error, /what to change/)
  })

  test('carries only the fields that were actually set', () => {
    const a = actionOf(parseToolCall('update_task', { task_id: 'task-1', status: 'completed', priority: null }, known))
    assert.equal(a.status, 'completed')
    assert.ok(!('priority' in a), 'a null priority must not become a change')
    assert.ok(!('due_date' in a))
  })

  test('distinguishes clearing a due date from not touching it', () => {
    const cleared = actionOf(parseToolCall('update_task', { task_id: 'task-1', status: 'todo', due_date: null }, known))
    assert.ok(!('due_date' in cleared), 'null due_date is treated as untouched, not cleared')
    const set = actionOf(parseToolCall('update_task', { task_id: 'task-1', due_date: '2026-03-31' }, known))
    assert.equal(set.due_date, '2026-03-31')
  })
})

describe('parseToolCall — find_tasks and unknown tools', () => {
  test('a filterless find is valid — "show my tasks" is a real request', () => {
    assert.equal(actionOf(parseToolCall('find_tasks', {}, known)).kind, 'find_tasks')
  })

  test('still refuses an invented id on a read', () => {
    assert.equal(parseToolCall('find_tasks', { client_id: 'client-999' }, known).ok, false)
  })

  test('refuses a tool name it does not implement', () => {
    const r = parseToolCall('delete_everything', {}, known)
    assert.equal(r.ok, false)
    assert.match((r as { ok: false; error: string }).error, /do not know how to do/)
  })

  test('refuses arguments that are not an object', () => {
    for (const bad of [null, 'title', 42, ['title']]) {
      assert.equal(parseToolCall('create_task', bad, known).ok, false)
    }
  })

  test('only find_tasks runs without confirmation', () => {
    assert.equal(isReadOnly(actionOf(parseToolCall('find_tasks', {}, known))), true)
    assert.equal(isReadOnly(actionOf(parseToolCall('create_task', { title: 'x' }, known))), false)
    assert.equal(isReadOnly(actionOf(parseToolCall('update_task', { task_id: 'task-1', status: 'todo' }, known))), false)
  })
})

describe('describeAction — the sentence the user confirms', () => {
  const names = {
    clients: { 'client-1': 'Sharma Textiles' },
    members: { 'user-1': 'Priya' },
    tasks:   { 'task-1': 'File GSTR-3B' },
  }

  test('names every field that will be written', () => {
    const a = actionOf(parseToolCall('create_task', {
      title: 'File GSTR-3B', client_id: 'client-1', assignee_id: 'user-1',
      due_date: '2026-03-31', priority: 'high',
    }, known))
    const s = describeAction(a, names)
    assert.match(s, /File GSTR-3B/)
    assert.match(s, /Sharma Textiles/)
    assert.match(s, /Priya/)
    assert.match(s, /2026-03-31/)
    assert.match(s, /high/)
  })

  test('shows names, never raw ids — an id tells the user nothing', () => {
    const s = describeAction(actionOf(parseToolCall('create_task', {
      title: 'Audit', client_id: 'client-1', assignee_id: 'user-1',
    }, known)), names)
    assert.ok(!s.includes('client-1'), s)
    assert.ok(!s.includes('user-1'), s)
  })

  test('describes an update in terms of what changes', () => {
    const s = describeAction(actionOf(parseToolCall('update_task', {
      task_id: 'task-1', status: 'completed',
    }, known)), names)
    assert.match(s, /File GSTR-3B/)
    assert.match(s, /completed/)
  })

  test('does not fall over when a name is missing', () => {
    const s = describeAction(actionOf(parseToolCall('create_task', { title: 'Audit', client_id: 'client-1' }, known)), {})
    assert.match(s, /Audit/)
    assert.ok(!s.includes('undefined'), s)
  })
})

describe('toRequest — where a confirmed action is sent', () => {
  test('a create goes to the existing POST route, with kind stripped', () => {
    const r = toRequest(actionOf(parseToolCall('create_task', { title: 'Audit' }, known)))
    assert.equal(r.url, '/api/tasks')
    assert.equal(r.method, 'POST')
    assert.equal(r.body?.title, 'Audit')
    assert.ok(!('kind' in (r.body ?? {})), 'kind is ours, not the API\'s')
  })

  test('an update goes to the existing PATCH route, with the id in the path only', () => {
    const r = toRequest(actionOf(parseToolCall('update_task', { task_id: 'task-1', status: 'completed' }, known)))
    assert.equal(r.url, '/api/tasks/task-1')
    assert.equal(r.method, 'PATCH')
    assert.deepEqual(r.body, { status: 'completed' })
  })

  test('a find sends the route only the filters it actually honours', () => {
    const r = toRequest(actionOf(parseToolCall('find_tasks', { status: 'todo', client_id: 'client-1' }, known)))
    assert.equal(r.method, 'GET')
    assert.match(r.url, /^\/api\/tasks\?/)
    assert.match(r.url, /status=todo/)
    assert.match(r.url, /client_id=client-1/)
    assert.equal(r.body, undefined)
  })

  // GET /api/tasks ignores unknown params rather than failing, so a date sent
  // as a query param would quietly widen the answer to every task.
  test('keeps dates and text out of the query string, where they would be ignored', () => {
    const r = toRequest(actionOf(parseToolCall('find_tasks', {
      due_before: '2026-03-31', search: 'GST',
    }, known)))
    assert.ok(!r.url.includes('due_before'), r.url)
    assert.ok(!r.url.includes('search'), r.url)
    assert.deepEqual(r.filter, { due_before: '2026-03-31', search: 'GST' })
  })

  test('asks for top-level tasks only — a subtask is a step, not an answer', () => {
    assert.match(toRequest(actionOf(parseToolCall('find_tasks', {}, known))).url, /top_level=true/)
  })
})

describe('applyResidualFilter — the part the server cannot do', () => {
  const rows = [
    { id: 'a', title: 'File GSTR-3B', due_date: '2026-03-10' },
    { id: 'b', title: 'TDS return',   due_date: '2026-04-20' },
    { id: 'c', title: 'Audit prep',   due_date: null },
  ]

  test('an undated task is never "due before" a date', () => {
    const out = applyResidualFilter(rows, { due_before: '2026-12-31' }).map((r) => r.id)
    assert.deepEqual(out, ['a', 'b'])
  })

  test('due_before includes the day itself', () => {
    assert.deepEqual(applyResidualFilter(rows, { due_before: '2026-03-10' }).map((r) => r.id), ['a'])
  })

  test('due_after includes the day itself', () => {
    assert.deepEqual(applyResidualFilter(rows, { due_after: '2026-04-20' }).map((r) => r.id), ['b'])
  })

  test('combines a window from both ends', () => {
    const out = applyResidualFilter(rows, { due_after: '2026-03-01', due_before: '2026-03-31' })
    assert.deepEqual(out.map((r) => r.id), ['a'])
  })

  test('matches titles case-insensitively', () => {
    assert.deepEqual(applyResidualFilter(rows, { search: 'gstr' }).map((r) => r.id), ['a'])
  })

  test('an empty filter changes nothing', () => {
    assert.equal(applyResidualFilter(rows, {}).length, 3)
  })

  test('tolerates a missing title', () => {
    assert.deepEqual(applyResidualFilter([{ title: null, due_date: null }], { search: 'x' }), [])
  })
})

/**
 * Two different meanings of the word "required", and what happens if they are
 * confused.
 *
 * The catalogue says what the PRODUCT requires: a task needs a title, an
 * update needs a task id, everything else is optional. OpenAI's strict mode
 * requires something else entirely -- every property listed in `required`,
 * `additionalProperties: false`, and optional fields expressed as values that
 * may be null. Break any of those and it is a 400 on every single request,
 * with no local symptom at all: the types check, the build is clean, and only
 * a live API key would tell you.
 *
 * So the catalogue is pinned in the product's terms and the adapter's output
 * is pinned in the vendor's, and the two are tested apart on purpose. That
 * separation is the thing being protected here -- it is what made it possible
 * to move providers without touching parseToolCall.
 */
describe('ASSISTANT_TOOLS — the catalogue stays in the product\'s terms', () => {
  const schemas = ASSISTANT_TOOLS.map((t) => t.input_schema as any)

  test('every tool is strict and closed, which is what the guarantee requires', () => {
    for (const t of ASSISTANT_TOOLS) {
      assert.equal(t.strict, true, `${t.name} must be strict`)
      assert.equal((t.input_schema as any).additionalProperties, false, `${t.name} must be closed`)
    }
  })

  // `required` here means genuinely mandatory. If this ever listed every
  // property, the catalogue would have absorbed the vendor's dialect and
  // parseToolCall's own contract ("a task needs a title") would no longer be
  // readable from it.
  test('only the genuinely mandatory fields are required', () => {
    const byName = Object.fromEntries(ASSISTANT_TOOLS.map((t) => [t.name, t.input_schema as any]))
    assert.deepEqual([...(byName.create_task.required ?? [])], ['title'])
    assert.deepEqual([...(byName.update_task.required ?? [])], ['task_id'])
    assert.deepEqual([...(byName.find_tasks.required ?? [])], [])
  })

  test('every required field is a property that actually exists', () => {
    for (const sc of schemas) {
      for (const r of sc.required ?? []) {
        assert.ok(r in sc.properties, `required "${r}" is not a declared property`)
      }
    }
  })

  // Null belongs in the adapted schema, not here. Keeping the catalogue free
  // of it is what lets the same three tools be described to a provider that
  // forbids nullable unions and one that mandates them.
  test('the catalogue itself carries no nulls and no union types', () => {
    for (const sc of schemas) {
      for (const [name, def] of Object.entries<any>(sc.properties)) {
        assert.equal(Array.isArray(def.type), false, `${name} should be a plain type in the catalogue`)
        assert.equal(def.anyOf, undefined, `${name} should not use anyOf in the catalogue`)
        if (def.enum) assert.ok(!def.enum.includes(null), `${name} enum should not carry null in the catalogue`)
      }
    }
  })

  // Enum values are compared case-insensitively, so two that differ only in
  // capitalisation are ambiguous rather than distinct.
  test('no enum has values differing only in capitalisation', () => {
    for (const sc of schemas) {
      for (const [name, def] of Object.entries<any>(sc.properties)) {
        if (!def.enum) continue
        const lowered = def.enum.map((v: unknown) => String(v).toLowerCase())
        assert.equal(new Set(lowered).size, def.enum.length, `${name} has case-colliding enum values`)
      }
    }
  })

  // Under strict mode the model cannot leave a field out, so a description
  // telling it to "omit" one asks for something impossible -- and a model that
  // cannot do as it is told tends to invent a value instead, which is the
  // single thing this feature must never do.
  test('no description tells the model to omit a field it cannot omit', () => {
    for (const sc of schemas) {
      for (const [name, def] of Object.entries<any>(sc.properties)) {
        const d = String(def.description ?? '')
        assert.ok(!/\bomit\b/i.test(d), `${name} description says "omit", which strict mode makes impossible`)
      }
    }
  })

  // Validation is keyed off the tool name, so a tool the parser does not
  // implement would reach the model and come back as a dead end.
  test('every declared tool is one parseToolCall implements', () => {
    for (const t of ASSISTANT_TOOLS) {
      const r = parseToolCall(t.name, {}, known)
      const unimplemented = !r.ok && /do not know how to do/.test(r.error)
      assert.equal(unimplemented, false, `${t.name} is declared but not implemented`)
    }
  })
})

describe('toOpenAITools — the vendor\'s rules, which are the opposite', () => {
  const tools = toOpenAITools(ASSISTANT_TOOLS)

  test('the flat shape, not the Chat Completions nested one', () => {
    for (const t of tools) {
      assert.equal(t.type, 'function')
      assert.equal(typeof t.name, 'string')
      assert.equal(typeof t.description, 'string')
      assert.equal(t.strict, true)
      assert.equal((t as any).function, undefined, 'Responses takes a flat tool, not { function: {...} }')
      assert.equal(t.parameters.type, 'object')
      assert.equal(t.parameters.additionalProperties, false)
    }
  })

  test('one adapted tool per catalogue tool, names carried across', () => {
    assert.deepEqual(tools.map((t) => t.name), ASSISTANT_TOOLS.map((t) => t.name))
  })

  // The rule that the Anthropic shape broke, inverted.
  test('EVERY property is required — this is the 400 if it is wrong', () => {
    for (const t of tools) {
      assert.deepEqual(
        [...t.parameters.required].sort(),
        Object.keys(t.parameters.properties).sort(),
        `${t.name} must list every property in required`,
      )
    }
  })

  test('a mandatory field stays non-nullable, so the schema still demands it', () => {
    const create = tools.find((t) => t.name === 'create_task')!
    assert.equal(create.parameters.properties.title.type, 'string')
    const update = tools.find((t) => t.name === 'update_task')!
    assert.equal(update.parameters.properties.task_id.type, 'string')
  })

  test('an optional field becomes nullable, which is how strict mode says optional', () => {
    const create = tools.find((t) => t.name === 'create_task')!
    assert.deepEqual(create.parameters.properties.client_id.type,   ['string', 'null'])
    assert.deepEqual(create.parameters.properties.due_date.type,    ['string', 'null'])
    assert.deepEqual(create.parameters.properties.is_recurring.type, ['boolean', 'null'])
  })

  // The subtle one. Widening `type` is not enough on its own: `enum` restricts
  // the value to its members, so a field nullable by type and non-null by enum
  // permits nothing at all -- and a field the model cannot leave unset is a
  // field it will fill in with a guess.
  test('a nullable enum carries null in the enum too, or it permits nothing', () => {
    const create = tools.find((t) => t.name === 'create_task')!
    const priority = create.parameters.properties.priority as any
    assert.deepEqual(priority.type, ['string', 'null'])
    assert.ok(priority.enum.includes(null), 'nullable enum must allow null as a value')
    assert.ok(priority.enum.includes('urgent'), 'the real values must survive')

    const find = tools.find((t) => t.name === 'find_tasks')!
    const status = find.parameters.properties.status as any
    assert.ok(status.enum.includes(null))
    assert.ok(status.enum.includes('completed'))
  })

  test('descriptions survive the translation', () => {
    const create = tools.find((t) => t.name === 'create_task')!
    assert.match(String(create.parameters.properties.title.description), /imperative title/)
  })

  test('adapting does not mutate the catalogue', () => {
    const before = JSON.stringify(ASSISTANT_TOOLS)
    toOpenAITools(ASSISTANT_TOOLS)
    assert.equal(JSON.stringify(ASSISTANT_TOOLS), before)
  })
})

/**
 * Null is now how the model says "not mentioned", so every optional field must
 * accept it and mean exactly that. This was already true before the adapter
 * existed -- validDate, optionalId and optionalEnum all open with the check --
 * but it was incidental then and it is load-bearing now.
 */
describe('parseToolCall — null means "not mentioned", on every optional field', () => {
  test('create_task: a payload of explicit nulls is the same as a bare title', () => {
    const withNulls = parseToolCall('create_task', {
      title: 'File GSTR-3B', description: null, client_id: null, assignee_id: null,
      due_date: null, priority: null, is_recurring: null, frequency: null,
    }, known)
    const bare = parseToolCall('create_task', { title: 'File GSTR-3B' }, known)
    assert.equal(withNulls.ok, true)
    assert.equal(bare.ok, true)
    assert.deepEqual(withNulls, bare)
  })

  test('find_tasks: all-null is the same as an empty filter', () => {
    const withNulls = parseToolCall('find_tasks', {
      status: null, client_id: null, assignee_id: null,
      due_before: null, due_after: null, search: null,
    }, known)
    assert.deepEqual(withNulls, parseToolCall('find_tasks', {}, known))
  })

  // The one case where "not mentioned" and "clear it" could be confused. The
  // model has no way to say the difference, so the safe reading is the one
  // that changes nothing.
  test('update_task: a null due_date does not clear the date', () => {
    const r = parseToolCall('update_task', { task_id: 'task-1', status: 'completed', due_date: null }, known)
    assert.equal(r.ok, true)
    assert.equal('due_date' in (r as any).action, false, 'null must not be sent as a date change')
  })

  test('update_task: nothing but nulls is refused rather than sent as an empty PATCH', () => {
    const r = parseToolCall('update_task', {
      task_id: 'task-1', status: null, due_date: null, assignee_id: null, priority: null,
    }, known)
    assert.equal(r.ok, false)
  })

  test('a null title is still a missing title', () => {
    const r = parseToolCall('create_task', { title: null }, known)
    assert.equal(r.ok, false)
    assert.match((r as any).error, /needs a title/)
  })

  test('is_recurring: null is not true, so no schedule is demanded', () => {
    const r = parseToolCall('create_task', { title: 'Audit', is_recurring: null, frequency: null }, known)
    assert.equal(r.ok, true)
    assert.equal('is_recurring' in (r as any).action, false)
  })
})
