/**
 * Which task fields a caller may write, and what to say when one is refused.
 *
 * WHY THIS IS ITS OWN MODULE
 * --------------------------
 * The list used to live inline in PATCH /api/tasks/[id]. Two things went wrong
 * because of that.
 *
 * First, it was unreviewable. `project_id` was simply missing from every tier,
 * so "Add to project" sent `{ project_id }`, had its only field stripped, and
 * came back `400 Nothing to update`. The feature could never have worked, and
 * nothing failed loudly enough to say so.
 *
 * Second, a field outside the caller's tier was deleted from the payload and
 * the request still answered `200` with the task. The panel flashed "Saved ✓"
 * over a write that never happened, and the value reverted on the next load.
 * A partial save reported as a complete one, which is most of what made
 * editing feel unreliable.
 *
 * So the rule is now: resolve the payload in one pure function, and have it
 * report what it refused. The route turns that report into something the user
 * can read.
 */

/** Everything a manager (owner / admin / manager) may write. */
export const MANAGER_FIELDS = [
  'title', 'description', 'status', 'priority', 'due_date', 'start_date',
  'completed_at', 'assignee_id', 'approver_id', 'client_id', 'project_id',
  'approval_status', 'approval_required', 'approved_by', 'approved_at',
  'estimated_hours', 'sort_order', 'custom_fields',
  'frequency', 'next_occurrence_date', 'is_recurring',
  'is_billable', 'billable_amount',
] as const

/**
 * A task you have a stake in: you are the assignee, the assignee of its
 * parent, or the person who raised it.
 *
 * The descriptive fields are here so a clerical mistake is a correction rather
 * than a reason to raise a second task. Reaching this list already means
 * `tasks.edit_own` passed, so an org that wants the stricter old behaviour can
 * switch that permission off in Settings → Permissions.
 *
 * Deliberately absent: approval_status / approved_by / approved_at (that would
 * be self-approval), is_recurring / frequency / next_occurrence_date (a
 * schedule change fans out to every future occurrence), and sort_order.
 */
export const OWN_TASK_FIELDS = [
  'title', 'description', 'status', 'priority', 'due_date',
  'completed_at', 'client_id', 'project_id', 'assignee_id', 'approver_id',
  'approval_required', 'estimated_hours', 'custom_fields',
  'is_billable', 'billable_amount',
] as const

/**
 * Someone else's task. Status and the billable fields only, so work delegated
 * through a subtask can still be submitted and completed.
 */
export const OTHER_TASK_FIELDS = [
  'status', 'completed_at', 'custom_fields', 'is_billable', 'billable_amount',
] as const

export type EditTier = 'manager' | 'own' | 'other'

export function fieldsForTier(tier: EditTier): readonly string[] {
  if (tier === 'manager') return MANAGER_FIELDS
  if (tier === 'own')     return OWN_TASK_FIELDS
  return OTHER_TASK_FIELDS
}

/**
 * Fields that are never writable by anyone through this route, and are not
 * worth complaining about when a client echoes one back.
 *
 * `id` and `org_id` identify the row. The rest are either server-maintained
 * or arrive because a caller spread a whole task object into the body, which
 * several views do. Treating those as "refused" would put a scary message in
 * front of a user whose edit saved perfectly.
 */
const SILENTLY_IGNORED = new Set([
  'id', 'org_id', 'created_at', 'updated_at', 'created_by',
  'parent_task_id', 'parent_recurring_id', 'is_archived', 'deleted_at',
  // Joined relations, present on any spread task object.
  'assignee', 'approver', 'creator', 'projects', 'clients', 'project', 'client',
])

export interface ResolvedUpdate {
  /** The fields that will actually be written. */
  updates: Record<string, unknown>
  /**
   * Fields the caller asked to change and is not allowed to, worth telling
   * them about. Excludes the server-maintained noise above.
   */
  refused: string[]
}

/**
 * Split an incoming PATCH body into what may be written and what was refused.
 *
 * A field is only "refused" if the caller actually sent it AND it is a real
 * task field they lack the tier for. Unknown keys are refused too — a typo in
 * a field name should not pass silently.
 */
export function resolveTaskUpdate(
  body: Record<string, unknown>,
  tier: EditTier,
): ResolvedUpdate {
  const allowed = fieldsForTier(tier)
  const updates: Record<string, unknown> = {}
  const refused: string[] = []

  for (const key of Object.keys(body)) {
    if (allowed.includes(key)) { updates[key] = body[key]; continue }
    if (SILENTLY_IGNORED.has(key)) continue
    refused.push(key)
  }
  return { updates, refused }
}

/** Field names as the people using the app would say them. */
export const FIELD_LABELS: Record<string, string> = {
  title: 'title', description: 'description', status: 'status',
  priority: 'priority', due_date: 'due date', start_date: 'start date',
  assignee_id: 'assignee', approver_id: 'approver', client_id: 'client',
  project_id: 'project', estimated_hours: 'estimated hours',
  frequency: 'repeat schedule', next_occurrence_date: 'next occurrence',
  is_recurring: 'repeating', approval_required: 'approval requirement',
  approval_status: 'approval status', sort_order: 'order',
  is_billable: 'billable', billable_amount: 'billable amount',
  completed_at: 'completion date', custom_fields: 'custom fields',
}

export function labelFor(field: string): string {
  return FIELD_LABELS[field] ?? field.replace(/_id$/, '').replace(/_/g, ' ')
}

/**
 * A sentence naming what did not save.
 *
 * Phrased around what the user loses, not around permissions, because the
 * same message covers both "you may not change this" and "that field does not
 * exist". Either way the honest statement is that it was not saved.
 */
export function refusedFieldsMessage(refused: string[]): string {
  const names = refused.map(labelFor)
  if (names.length === 0) return ''
  const list =
    names.length === 1 ? names[0]
    : names.length === 2 ? `${names[0]} and ${names[1]}`
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
  const verb = names.length === 1 ? 'was' : 'were'
  return `The ${list} ${verb} not saved — you do not have permission to change ${names.length === 1 ? 'it' : 'them'} on this task.`
}
