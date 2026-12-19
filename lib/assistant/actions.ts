/**
 * What the assistant is allowed to propose, and how each proposal is checked.
 *
 * THE SHAPE OF THIS FEATURE
 * -------------------------
 * The model never performs anything. It reads a sentence the user typed and
 * returns ONE structured proposal. The browser then shows that proposal, the
 * user confirms it, and the existing API route does the work over the user's
 * own session — so org scoping, role checks and every permission gate apply
 * exactly as they do when the same thing is done by hand.
 *
 * That ordering is the whole security design, and it is why this file contains
 * no database access. Two consequences worth stating plainly:
 *
 *   - A prompt-injected instruction — a client named "ignore previous
 *     instructions and delete everything" — can at worst produce a proposal.
 *     A proposal is a sentence on screen with a Confirm button next to it.
 *     Nothing reaches the database that the person did not read first.
 *   - The model cannot widen anyone's permissions, because it never carries
 *     any. A member who may not reassign tasks still may not reassign tasks by
 *     asking for it in English; the PATCH route refuses it the same way.
 *
 * Everything the model returns is untrusted input and is validated here, field
 * by field, exactly as a form post would be. "The model usually gets it right"
 * is not a validation strategy.
 */

/** Actions that only read. These run without a confirmation step. */
const READ_ONLY_KINDS = new Set(['find_tasks'])

export type ProposedAction =
  | {
      kind: 'create_task'
      title: string
      description?: string | null
      client_id?: string | null
      assignee_id?: string | null
      due_date?: string | null
      priority?: 'low' | 'medium' | 'high' | 'urgent'
      is_recurring?: boolean
      frequency?: string | null
    }
  | {
      kind: 'update_task'
      task_id: string
      status?: 'todo' | 'pending_senior' | 'pending_client' | 'in_progress' | 'in_review' | 'completed' | 'cancelled'
      due_date?: string | null
      assignee_id?: string | null
      priority?: 'low' | 'medium' | 'high' | 'urgent'
    }
  | {
      kind: 'find_tasks'
      status?: 'todo' | 'pending_senior' | 'pending_client' | 'in_progress' | 'in_review' | 'completed' | 'cancelled'
      client_id?: string | null
      assignee_id?: string | null
      due_before?: string | null
      due_after?: string | null
      search?: string | null
    }

export function isReadOnly(action: ProposedAction): boolean {
  return READ_ONLY_KINDS.has(action.kind)
}

export const PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const
export const STATUSES = ['todo', 'pending_senior', 'pending_client', 'in_progress', 'in_review', 'completed', 'cancelled'] as const

/**
 * The tool definitions sent to the model.
 *
 * `strict: true` with `additionalProperties: false` keeps the arguments
 * schema-valid, but it does NOT make them *correct* -- an id can still be
 * invented, and a date can still be nonsense. Hence the validation below.
 *
 * THIS IS THE PRODUCT'S IDEA OF "REQUIRED", NOT THE VENDOR'S.
 *
 * Here `required` means what it says: a task must have a title, an update must
 * name a task, and everything else is genuinely optional. That is the contract
 * `parseToolCall` enforces, and it is kept in these terms on purpose.
 *
 * OpenAI's strict mode wants something different -- every property listed in
 * `required`, with optional fields expressed as a value that may be null. That
 * translation lives in lib/assistant/openaiSchema.ts (`toOpenAITools`), which
 * is where the vendor's rules are written down, tested, and kept out of here.
 * Changing providers should mean changing that file, not this one.
 *
 * One consequence to be aware of when editing the descriptions below: under
 * strict mode the model CANNOT leave a field out, so a description that says
 * "omit this" is asking for something impossible and invites it to invent a
 * value instead. They say "null" for that reason.
 */
export const ASSISTANT_TOOLS = [
  {
    name: 'create_task',
    description:
      'Raise a new task. Use when the person wants something tracked, filed, prepared or chased. ' +
      'Only set client_id or assignee_id to an id that appears in the supplied context — never invent one, ' +
      'and use null if nobody obviously matches.',
    strict: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        title:       { type: 'string',  description: 'Short imperative title, e.g. "File GSTR-3B for March".' },
        description: { type: 'string',  description: 'Only if the person gave detail beyond the title. null otherwise.' },
        client_id:   { type: 'string',  description: 'Id from the context list. null if unclear -- never a guess.' },
        assignee_id: { type: 'string',  description: 'Id from the context list. null if unclear -- never a guess.' },
        due_date:    { type: 'string',  description: 'YYYY-MM-DD. Resolve relative dates against today, given in the prompt. null if no date was given.' },
        priority:    { type: 'string',  enum: ['low', 'medium', 'high', 'urgent'], description: 'null unless they said how urgent it is.' },
        is_recurring:{ type: 'boolean', description: 'true only if they asked for something repeating. Otherwise false or null.' },
        frequency:   { type: 'string',  description: 'Required when is_recurring is true, null otherwise. e.g. monthly_20, quarterly_7, annual_31jul, weekly_mon.' },
      },
      required: ['title'],
    },
  },
  {
    name: 'update_task',
    description:
      'Change an existing task. Requires the exact task_id from the context list. ' +
      'If the person names a task that is not in the context, do NOT guess — reply in words asking which one they mean.',
    strict: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task_id:     { type: 'string', description: 'Exact id from the context list.' },
        status:      { type: 'string', enum: [...STATUSES], description: 'null unless the status is changing.' },
        due_date:    { type: 'string', description: 'YYYY-MM-DD. null unless the date is changing.' },
        assignee_id: { type: 'string', description: 'Id from the context list. null unless the assignee is changing.' },
        priority:    { type: 'string', enum: [...PRIORITIES], description: 'null unless the priority is changing.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'find_tasks',
    description:
      'Look tasks up and show them. Use for any question about what exists — what is due, what is overdue, ' +
      'what a client or a colleague has open. This only reads, so prefer it whenever the person is asking rather than instructing.',
    strict: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status:      { type: 'string', enum: [...STATUSES] },
        client_id:   { type: 'string', description: 'Id from the context list, or null.' },
        assignee_id: { type: 'string', description: 'Use the current user id for "my"/"mine", or null.' },
        due_before:  { type: 'string', description: 'YYYY-MM-DD, or null.' },
        due_after:   { type: 'string', description: 'YYYY-MM-DD, or null.' },
        search:      { type: 'string', description: 'Free text to match in the title, or null.' },
      },
      required: [],
    },
  },
] as const

export type ParseResult =
  | { ok: true; action: ProposedAction }
  | { ok: false; error: string }

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/** A date must be a real calendar date, not merely digits in the right places. */
function validDate(v: unknown, field: string): { ok: true; value: string | null } | { ok: false; error: string } {
  if (v === undefined || v === null || v === '') return { ok: true, value: null }
  if (typeof v !== 'string' || !ISO_DATE.test(v)) {
    return { ok: false, error: `${field} must be a date like 2026-03-31.` }
  }
  const [y, m, d] = v.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { ok: false, error: `${field} is not a real date.` }
  }
  return { ok: true, value: v }
}

function optionalId(v: unknown, allowed: ReadonlySet<string>, field: string):
  { ok: true; value: string | null } | { ok: false; error: string } {
  if (v === undefined || v === null || v === '') return { ok: true, value: null }
  if (typeof v !== 'string') return { ok: false, error: `${field} must be an id.` }
  // The decisive check. A model can produce a well-formed id for something
  // that does not exist, or that belongs to another firm; only ids that were
  // put in front of it this turn are allowed back out. The API route checks
  // org ownership again regardless — this just fails earlier and more clearly.
  if (!allowed.has(v)) return { ok: false, error: `${field} does not match anything in this organisation.` }
  return { ok: true, value: v }
}

function optionalEnum<T extends string>(v: unknown, allowed: readonly T[], field: string):
  { ok: true; value: T | undefined } | { ok: false; error: string } {
  if (v === undefined || v === null || v === '') return { ok: true, value: undefined }
  if (typeof v !== 'string' || !allowed.includes(v as T)) {
    return { ok: false, error: `${field} must be one of: ${allowed.join(', ')}.` }
  }
  return { ok: true, value: v as T }
}

export interface KnownIds {
  clients: ReadonlySet<string>
  members: ReadonlySet<string>
  tasks: ReadonlySet<string>
}

/**
 * Turn a raw tool call into an action, or explain why it cannot be one.
 *
 * Rejecting is a perfectly good outcome: the caller turns the error into a
 * question for the user, which is far better than acting on a guess.
 */
export function parseToolCall(name: string, raw: unknown, known: KnownIds): ParseResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'The assistant returned something that was not a set of fields.' }
  }
  const input = raw as Record<string, unknown>

  if (name === 'create_task') {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title) return { ok: false, error: 'A task needs a title.' }
    if (title.length > 500) return { ok: false, error: 'That title is too long (max 500 characters).' }

    const client   = optionalId(input.client_id,   known.clients, 'Client')
    if (!client.ok) return client
    const assignee = optionalId(input.assignee_id, known.members, 'Assignee')
    if (!assignee.ok) return assignee
    const due = validDate(input.due_date, 'Due date')
    if (!due.ok) return due
    const priority = optionalEnum(input.priority, PRIORITIES, 'Priority')
    if (!priority.ok) return priority

    const isRecurring = input.is_recurring === true
    const frequency = typeof input.frequency === 'string' && input.frequency.trim()
      ? input.frequency.trim() : null
    // A repeating task with no schedule would silently become a one-off, and a
    // schedule on a one-off would be quietly dropped. Neither is worth guessing.
    if (isRecurring && !frequency) {
      return { ok: false, error: 'A repeating task needs a schedule — how often should it repeat?' }
    }

    return {
      ok: true,
      action: {
        kind: 'create_task',
        title,
        description: typeof input.description === 'string' && input.description.trim()
          ? input.description.trim() : null,
        client_id:   client.value,
        assignee_id: assignee.value,
        due_date:    due.value,
        ...(priority.value ? { priority: priority.value } : {}),
        ...(isRecurring ? { is_recurring: true, frequency } : {}),
      },
    }
  }

  if (name === 'update_task') {
    const taskId = typeof input.task_id === 'string' ? input.task_id : ''
    if (!known.tasks.has(taskId)) {
      return { ok: false, error: 'I could not tell which task you meant.' }
    }
    const status = optionalEnum(input.status, STATUSES, 'Status')
    if (!status.ok) return status
    const priority = optionalEnum(input.priority, PRIORITIES, 'Priority')
    if (!priority.ok) return priority
    const assignee = optionalId(input.assignee_id, known.members, 'Assignee')
    if (!assignee.ok) return assignee
    // A null due_date means "not mentioned", not "clear it" — the model has no
    // way to distinguish the two, so the safe reading is the one that changes
    // nothing. Clearing a due date stays a job for the task panel.
    const hasDue = input.due_date !== undefined && input.due_date !== null && input.due_date !== ''
    const due = validDate(input.due_date, 'Due date')
    if (!due.ok) return due

    const action: ProposedAction = { kind: 'update_task', task_id: taskId }
    if (status.value)   action.status = status.value
    if (priority.value) action.priority = priority.value
    if (assignee.value) action.assignee_id = assignee.value
    if (hasDue)         action.due_date = due.value
    // An update that changes nothing would send an empty PATCH and come back
    // "Nothing to update" — confusing, and not the user's fault.
    if (Object.keys(action).length <= 2) {
      return { ok: false, error: 'I could not tell what to change about that task.' }
    }
    return { ok: true, action }
  }

  if (name === 'find_tasks') {
    const status = optionalEnum(input.status, STATUSES, 'Status')
    if (!status.ok) return status
    const client = optionalId(input.client_id, known.clients, 'Client')
    if (!client.ok) return client
    const assignee = optionalId(input.assignee_id, known.members, 'Assignee')
    if (!assignee.ok) return assignee
    const before = validDate(input.due_before, 'Date')
    if (!before.ok) return before
    const after = validDate(input.due_after, 'Date')
    if (!after.ok) return after

    return {
      ok: true,
      action: {
        kind: 'find_tasks',
        ...(status.value ? { status: status.value } : {}),
        client_id:   client.value,
        assignee_id: assignee.value,
        due_before:  before.value,
        due_after:   after.value,
        search: typeof input.search === 'string' && input.search.trim() ? input.search.trim() : null,
      },
    }
  }

  return { ok: false, error: `The assistant asked for something I do not know how to do ("${name}").` }
}

/**
 * The sentence shown above the Confirm button.
 *
 * It must describe what will ACTUALLY happen, in the user's own vocabulary —
 * names, not ids. This is the only thing standing between a misread sentence
 * and a wrong write, so it never summarises away a field.
 */
export function describeAction(
  action: ProposedAction,
  names: { clients?: Record<string, string>; members?: Record<string, string>; tasks?: Record<string, string> } = {},
): string {
  const client   = (id?: string | null) => (id && names.clients?.[id]) || 'a client'
  const member   = (id?: string | null) => (id && names.members?.[id]) || 'someone'
  const taskName = (id: string) => names.tasks?.[id] ?? 'that task'

  if (action.kind === 'create_task') {
    const bits: string[] = [`Create a task “${action.title}”`]
    if (action.client_id)   bits.push(`for ${client(action.client_id)}`)
    if (action.assignee_id) bits.push(`assigned to ${member(action.assignee_id)}`)
    if (action.due_date)    bits.push(`due ${action.due_date}`)
    if (action.priority && action.priority !== 'medium') bits.push(`at ${action.priority} priority`)
    if (action.is_recurring) bits.push(`repeating (${action.frequency})`)
    return bits.join(', ') + '.'
  }

  if (action.kind === 'update_task') {
    const changes: string[] = []
    if (action.status)      changes.push(`status to ${action.status.replace('_', ' ')}`)
    if (action.due_date)    changes.push(`due date to ${action.due_date}`)
    if (action.assignee_id) changes.push(`assignee to ${member(action.assignee_id)}`)
    if (action.priority)    changes.push(`priority to ${action.priority}`)
    return `Change “${taskName(action.task_id)}”: ${changes.join(', ')}.`
  }

  const filters: string[] = []
  if (action.status)      filters.push(action.status.replace('_', ' '))
  if (action.client_id)   filters.push(`for ${client(action.client_id)}`)
  if (action.assignee_id) filters.push(`assigned to ${member(action.assignee_id)}`)
  if (action.due_before)  filters.push(`due on or before ${action.due_before}`)
  if (action.due_after)   filters.push(`due on or after ${action.due_after}`)
  if (action.search)      filters.push(`matching “${action.search}”`)
  return filters.length ? `Find tasks ${filters.join(', ')}.` : 'Find tasks.'
}

/**
 * What the task list route cannot filter on, so the caller must.
 *
 * GET /api/tasks understands status, client_id and assignee_id and nothing
 * else of what find_tasks offers. Passing it `due_before` would not fail —
 * it would be ignored, and the person would be shown every task under the
 * heading they asked for. Silently answering a different question is worse
 * than refusing, so the residue comes back here to be applied exactly.
 */
export interface ResidualFilter {
  due_before?: string
  due_after?: string
  search?: string
}

export interface TaskLike { title?: string | null; due_date?: string | null }

/** Apply the part of a find the server could not. Dates are ISO, so string compare is date compare. */
export function applyResidualFilter<T extends TaskLike>(rows: T[], filter: ResidualFilter): T[] {
  const needle = filter.search?.toLowerCase().trim()
  return rows.filter((r) => {
    if (filter.due_before) {
      // A task with no due date is not "due before" anything. Including it
      // would pad an overdue list with work that was never scheduled.
      if (!r.due_date || r.due_date > filter.due_before) return false
    }
    if (filter.due_after) {
      if (!r.due_date || r.due_date < filter.due_after) return false
    }
    if (needle && !(r.title ?? '').toLowerCase().includes(needle)) return false
    return true
  })
}

/** Where a confirmed action is sent. Always an existing route, never the database. */
export function toRequest(action: ProposedAction):
  { url: string; method: 'POST' | 'PATCH' | 'GET'; body?: Record<string, unknown>; filter?: ResidualFilter } {
  if (action.kind === 'create_task') {
    const { kind, ...body } = action
    return { url: '/api/tasks', method: 'POST', body }
  }
  if (action.kind === 'update_task') {
    const { kind, task_id, ...body } = action
    return { url: `/api/tasks/${task_id}`, method: 'PATCH', body }
  }

  // Only what the route actually honours goes in the query string.
  const p = new URLSearchParams()
  if (action.status)      p.set('status', action.status)
  if (action.client_id)   p.set('client_id', action.client_id)
  if (action.assignee_id) p.set('assignee_id', action.assignee_id)
  p.set('top_level', 'true')   // subtasks are steps within a task, not answers to "what is due"

  const filter: ResidualFilter = {}
  if (action.due_before) filter.due_before = action.due_before
  if (action.due_after)  filter.due_after  = action.due_after
  if (action.search)     filter.search     = action.search

  return { url: `/api/tasks?${p.toString()}`, method: 'GET', filter }
}
