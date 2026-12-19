import { createClient }     from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient } from '@/lib/supabase/admin'
import { inngest }            from '@/lib/inngest/client'
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import { assertCan }          from '@/lib/utils/permissionGate'
import { dbError }             from '@/lib/api-error'
import { nextOccurrence, normalizeFrequency, isValidGranularFrequency, shiftDays } from '@/lib/utils/recurringSchedule'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { blockingSubtasks, subtaskGateMessage, SUBTASK_GATE_COLS } from '@/lib/utils/subtaskGate'
import { resolveTaskUpdate, refusedFieldsMessage, type EditTier } from '@/lib/tasks/editableFields'

const VALID_PRIORITIES    = ['low', 'medium', 'high', 'urgent']
const VALID_TASK_STATUSES = ['todo', 'pending_senior', 'pending_client', 'in_progress', 'in_review', 'completed', 'cancelled']

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  const mb = await getApiOrgMembership(supabase, user.id, _req, 'org_id')
  if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })
  const admin = createAdminClient()
  const { data, error } = await admin.from('tasks')
    .select('*, assignee:users!tasks_assignee_id_fkey(id,name), approver:users!tasks_approver_id_fkey(id,name), creator:users!tasks_created_by_fkey(id,name), projects(id,name,color), clients(id,name,color)')
    .eq('id', id).eq('org_id', mb.org_id).maybeSingle()
  if (error || !data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  return NextResponse.json({ data })
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })
  const admin = createAdminClient()

  const { data: task } = await admin
    .from('tasks')
    .select('id, assignee_id, approver_id, org_id, approval_required, approval_status, status, parent_task_id, is_recurring, custom_fields, created_by')
    .eq('id', id).eq('org_id', mb.org_id).maybeSingle()
  if (!task) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const isManager     = ['owner','admin','manager'].includes(mb.role)
  const isOwnerOrAdmin = ['owner','admin'].includes(mb.role)
  const isAssignee = task.assignee_id === user.id
  // The person who raised the task owns its details. Without this a member who
  // created a task and assigned it to a colleague could not fix their own typo,
  // wrong client or wrong due date — the only remedy was raising a second task,
  // which is what filled boards with near-duplicate and blank entries.
  const isCreator  = !!task.created_by && task.created_by === user.id
  const isApprover = task.approver_id
    ? task.approver_id === user.id
    : isManager

  // For subtasks: also allow the parent task's assignee to act on the subtask.
  // This covers the common case where a member is assigned the parent compliance task
  // and needs to check off individual subtasks (e.g. "Computation", "Reconciliation").
  let isParentAssignee = false
  if (!isManager && !isAssignee && task.parent_task_id) {
    const { data: parentTask } = await admin
      .from('tasks').select('assignee_id').eq('id', task.parent_task_id).eq('org_id', mb.org_id).maybeSingle()
    isParentAssignee = parentTask?.assignee_id === user.id
  }

  if (!isManager && !isAssignee && !isParentAssignee && !isCreator)
    return NextResponse.json({ error: 'Permission denied' }, { status: 403 })

  const body = await req.json()

  // ── RECURRING TEMPLATE GUARD ───────────────────────────────────────────────
  // A recurring template (is_recurring=true, no parent) is never directly completable.
  // Completion only applies to its spawned occurrences (parent_recurring_id set,
  // is_recurring=false). Completing the template poisons its status and makes every
  // calendar/monitor expansion render as done. Block any forward status move here so no
  // entry point (project board drag, detail panel, kanban) can corrupt it. Other field
  // edits (title, frequency, assignee, etc.) on the template are still allowed.
  if (
    (task as any).is_recurring === true && !task.parent_task_id &&
    (body.status === 'completed' || body.status === 'in_review')
  ) {
    return NextResponse.json({
      error: 'Recurring tasks cannot be completed directly. Each occurrence is completed individually once it is generated.',
      code:  'RECURRING_TEMPLATE_NOT_COMPLETABLE',
    }, { status: 422 })
  }

  // ── PERMISSION GATE ────────────────────────────────────────────────────────
  // Complete task
  if (body.status === 'completed' || body.status === 'in_review') {
    const denied = await assertCan(admin, mb.org_id, user.id, mb.role, 'tasks.complete')
    if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })
  }
  // Re-assign task to someone else.
  // The creator is exempt: POST /api/tasks accepts assignee_id behind nothing
  // but tasks.create, so anyone who can raise a task can already choose who it
  // goes to. Refusing the same change one second later taught users to delete
  // and re-raise instead of correcting. Handing someone ELSE's task to a third
  // party is still a genuine escalation and stays behind tasks.assign.
  if ('assignee_id' in body && body.assignee_id !== task.assignee_id && !isCreator) {
    const denied = await assertCan(admin, mb.org_id, user.id, mb.role, 'tasks.assign')
    if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })
  }
  // General edit permission: people with a stake in this task (assignee, parent-task
  // assignee, or the person who raised it) check edit_own; everyone else checks edit.
  const isOwnTask = isAssignee || isParentAssignee || isCreator
  {
    const perm = isOwnTask ? 'tasks.edit_own' : 'tasks.edit'
    const denied = await assertCan(admin, mb.org_id, user.id, mb.role, perm)
    if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })
  }

  // A non-manager may ADD an approver to their own task, never remove one that
  // is already in force. The approval gate further down reads the PRE-update
  // row, so without this a two-step PATCH — clear the flag, then complete —
  // walks straight past it.
  if (!isManager && task.approval_required) {
    const clearsFlag     = 'approval_required' in body && !body.approval_required
    const clearsApprover = 'approver_id' in body && !body.approver_id
    if (clearsFlag || clearsApprover) {
      return NextResponse.json({
        error: 'Only a manager can remove the approval requirement from a task',
        code:  'APPROVAL_LOCK',
      }, { status: 403 })
    }
  }

  // ── APPROVAL GATE ──────────────────────────────────────────────
  // ── BLOCKER GATE — check _blocked_by before allowing progress ─────────────
  // Applies to any forward move: completed OR in_review (kanban drag to pending-approval col)
  if (body.status === 'completed' || body.status === 'in_review') {
    const blockedByIds: string[] = (task as any).custom_fields?._blocked_by ?? []
    if (blockedByIds.length > 0) {
      const { data: blockerTasks } = await admin
        .from('tasks').select('id, title, status')
        .in('id', blockedByIds).eq('org_id', mb.org_id)
      const incomplete = (blockerTasks ?? []).filter(t => t.status !== 'completed').map(t => t.title as string)
      if (incomplete.length > 0) {
        const names = incomplete.slice(0, 2).join(', ') + (incomplete.length > 2 ? ` +${incomplete.length - 2} more` : '')
        return NextResponse.json({
          error: `Blocked by: ${names}. Complete those tasks first.`,
          code: 'BLOCKED_BY_INCOMPLETE',
        }, { status: 422 })
      }
    }
  }

  // Block completing a PARENT task if it has incomplete subtasks
  // Manager/owner/admin bypass: they can force-complete regardless of subtask state
  if (body.status === 'completed' && !task.parent_task_id && !isManager) {
    const { data: subtasks } = await admin
      .from('tasks').select(SUBTASK_GATE_COLS).eq('parent_task_id', id).eq('org_id', mb.org_id)
    // Shared with the approve route. This branch used to count compliance
    // placeholders as real work, which the approve route already excluded —
    // the two gates disagreed about what a subtask is.
    const incomplete = blockingSubtasks(subtasks as any)
    if (incomplete.length > 0) {
      return NextResponse.json({
        error: subtaskGateMessage(incomplete),
        code: 'SUBTASKS_INCOMPLETE',
      }, { status: 422 })
    }
  }

  // Block completing a COMPLIANCE SUBTASK if no attachment uploaded
  // Only applies to subtasks flagged with { _compliance_subtask: true } in custom_fields
  if (body.status === 'completed' && task.parent_task_id) {
    const isComplianceSubtask = (task as any).custom_fields?._compliance_subtask === true
    if (isComplianceSubtask) {
      // Check attachments on the subtask itself first, then fall back to parent task
      const { data: subtaskAttachments } = await admin
        .from('task_attachments').select('id').eq('task_id', id).eq('org_id', mb.org_id).limit(1)
      let hasAttachment = !!(subtaskAttachments && subtaskAttachments.length > 0)
      if (!hasAttachment) {
        const { data: parentAttachments } = await admin
          .from('task_attachments').select('id').eq('task_id', task.parent_task_id).eq('org_id', mb.org_id).limit(1)
        hasAttachment = !!(parentAttachments && parentAttachments.length > 0)
      }
      if (!hasAttachment) {
        return NextResponse.json({
          error: `Upload the required document before marking this compliance subtask complete`,
          code: 'ATTACHMENT_REQUIRED',
        }, { status: 422 })
      }
    }
  }

  // Writes the server makes on the caller's behalf. Applied after the field
  // whitelist has run, so they are never mistaken for something the caller sent.
  const forced: Record<string, unknown> = {}

  // If someone tries to directly set status=completed on an approval-required task
  // that hasn't been approved yet, block it and tell them to use the approve flow.
  if (
    body.status === 'completed' &&
    task.approval_required &&
    task.approval_status !== 'approved'
  ) {
    // Owners/admins can bypass the approval gate entirely; so can the designated approver
    if (!isApprover && !isOwnerOrAdmin) {
      return NextResponse.json({
        error: 'This task requires approval before it can be completed. Use "Submit for approval" instead.',
        code: 'APPROVAL_REQUIRED',
      }, { status: 422 })
    }
    // Approver completing directly → also mark as approved.
    // Recorded separately from `body` on purpose: these are the server's own
    // writes, not the caller's. Putting them in `body` meant a non-manager
    // approver had them stripped by the field whitelist, so their approval was
    // never actually recorded — and once the whitelist started reporting what
    // it refused, it would have accused them of editing fields they never sent.
    forced.approval_status = 'approved'
    forced.approved_by     = user.id
    forced.approved_at     = new Date().toISOString()
  }

  // Which fields this caller may write, and what to say about any they may
  // not. The lists live in lib/tasks/editableFields.ts so the route and its
  // tests cannot drift, and so a missing field is reviewable: `project_id` was
  // absent from every tier, which is why "Add to project" always answered
  // "Nothing to update".
  const tier: EditTier = isManager ? 'manager' : isOwnTask ? 'own' : 'other'
  const { updates, refused } = resolveTaskUpdate(body, tier)
  Object.assign(updates, forced)

  // Always allow approval_status + completed_at clear when reopening to 'todo'
  // or parking the task in a waiting state.
  //
  // The waiting statuses belong here for the same reason 'todo' does: moving a
  // task to "Pending from Client" takes it OUT of review. Leaving
  // approval_status = 'pending' would keep it in the Approvals queue and in the
  // board's "Pending approval" column while it also sits in its waiting column
  // — the task would be in two places at once, each claiming a different
  // status. Clearing completed_at matters for the same reason when a finished
  // task is reopened into a waiting state.
  if (updates.status === 'todo' || updates.status === 'pending_senior' || updates.status === 'pending_client') {
    updates.approval_status = null
    updates.completed_at    = null
  }
  // Submitting for approval: always mark approval_status pending when task moves to in_review.
  // This ensures non-manager members (who cannot explicitly set approval_status) still produce
  // a row that the Approvals page query (.eq('approval_status','pending')) can find.
  if (updates.status === 'in_review') {
    updates.approval_status = 'pending'
  }
  if (!Object.keys(updates).length) {
    // Everything the caller sent was refused. Saying "Nothing to update" here
    // is what made a blocked edit look like a bug in the app rather than a
    // permission boundary, so name the fields instead.
    if (refused.length) {
      return NextResponse.json(
        { error: refusedFieldsMessage(refused), refused, code: 'FIELDS_REFUSED' },
        { status: 403 },
      )
    }
    return NextResponse.json({ error: 'Nothing to update' }, { status: 400 })
  }

  if (updates.priority && !VALID_PRIORITIES.includes(updates.priority as string))
    return NextResponse.json({ error: `Invalid priority "${updates.priority}". Must be one of: low, medium, high, urgent` }, { status: 400 })
  if (updates.status && !VALID_TASK_STATUSES.includes(updates.status as string))
    return NextResponse.json({ error: `Invalid status "${updates.status}". Must be one of: todo, pending_senior, pending_client, in_progress, in_review, completed, cancelled` }, { status: 400 })
  if (updates.frequency && !isValidGranularFrequency(updates.frequency as string))
    return NextResponse.json({ error: `Invalid frequency "${updates.frequency}". Use a valid frequency like daily, weekly_mon, monthly_15, etc.` }, { status: 400 })

  // When frequency changes, normalize the granular value (e.g. weekly_fri → weekly)
  // before writing to the DB column, which only accepts the base enum values.
  // Recalculate next_occurrence_date from today using the granular value (so the
  // correct weekday / day-of-month is respected) unless the caller explicitly
  // supplied a new date (e.g. the panel pre-computed it or the user edited it).
  if (updates.frequency && typeof updates.frequency === 'string') {
    const granularFreq = updates.frequency as string
    if (!('next_occurrence_date' in updates)) {
      const today = new Date().toISOString().split('T')[0]
      updates.next_occurrence_date = nextOccurrence(granularFreq, shiftDays(today, -1))
    }
    // Persist granular value so multi-day variants (weekly_days:sat,sun) survive round-trips.
    // inferGranularFrequency can only recover a single day from next_occurrence_date.
    updates.custom_fields = {
      ...((updates.custom_fields as Record<string, unknown>) ?? {}),
      _granular_frequency: granularFreq,
    }
    updates.frequency = normalizeFrequency(granularFreq)
  }

  // Merge custom_fields rather than overwrite — preserve existing flags (_ca_compliance, etc.)
  if (updates.custom_fields && typeof updates.custom_fields === 'object') {
    updates.custom_fields = {
      ...((task as any).custom_fields ?? {}),
      ...(updates.custom_fields as Record<string, unknown>),
    }
  }

  const { data, error } = await admin
    .from('tasks').update(updates).eq('id', id).select('*').maybeSingle()
  if (error) return NextResponse.json(dbError(error, 'tasks/[id]'), { status: 500 })
  // maybeSingle() returns null when RLS hides the updated row — treat as success
  if (!data) return NextResponse.json({ data: { id }, ...(refused.length ? { refused } : {}) })

  // Auto-complete parent when all subtasks done — only if parent doesn't require approval
  if (updates.status === 'completed' && data?.parent_task_id) {
    const { data: siblings } = await admin
      .from('tasks').select('id, status')
      .eq('parent_task_id', data.parent_task_id).eq('org_id', mb.org_id)
    if (siblings?.length && siblings.every(s => s.status === 'completed')) {
      const { data: parentTask } = await admin
        .from('tasks').select('approval_required, approval_status')
        .eq('id', data.parent_task_id).eq('org_id', mb.org_id).maybeSingle()
      // Skip auto-complete if parent requires approval and hasn't been approved yet
      if (!parentTask?.approval_required || parentTask?.approval_status === 'approved') {
        await admin.from('tasks')
          .update({ status: 'completed', completed_at: new Date().toISOString() })
          .eq('id', data.parent_task_id)
          .neq('status', 'completed')   // idempotent: skip if already completed
      }
    }
  }

  // Fire notification if assignee changed to a different person
  const newAssigneeId = body.assignee_id
  if (newAssigneeId && newAssigneeId !== user.id &&
      newAssigneeId !== task.assignee_id) {
    try {
      const { data: assignee } = await admin.from('users')
        .select('email, phone_number').eq('id', newAssigneeId).maybeSingle()
      const { data: assigner } = await admin.from('users')
        .select('name').eq('id', user.id).maybeSingle()
      const { data: org } = await admin.from('organisations')
        .select('name').eq('id', mb.org_id).maybeSingle()
      if (assignee?.email) {
        await inngest.send({
          id: `task-reassigned-${id}-${newAssigneeId}-${Date.now()}`,
          name: 'task/assigned',
          data: {
            task_id: id,
            task_title: data.title,
            assignee_id: newAssigneeId,
            assignee_email: assignee.email,
            assignee_phone: (assignee as any).phone_number ?? null,
            assigner_name: (assigner as any)?.name ?? 'Someone',
            org_id: mb.org_id,
            org_name: (org as any)?.name ?? '',
            due_date: data.due_date ?? null,
            project_name: null,
          },
        })
      }
    } catch (e) { console.error('[tasks PATCH] inngest send failed:', e) }
  }

  // ── Activity log (non-blocking) ────────────────────────────────────────────
  if (updates.status) {
    try {
      const isCompleted = updates.status === 'completed'
      const action = isCompleted ? 'task.completed' : 'task.status_changed'
      const { data: actor } = await admin.from('users').select('name').eq('id', user.id).maybeSingle()
      await admin.from('activity_log').insert({
        org_id:      mb.org_id,
        user_id:     user.id,
        user_name:   (actor as any)?.name ?? null,
        action,
        entity_type: 'task',
        entity_id:   id,
        entity_name: data.title,
        meta:        { from: task.status, to: updates.status },
      })
    } catch {}
  }

  // Assignment is the event that matters most to the person on the other end —
  // "this is now yours" — and it was the one thing the activity feed never
  // recorded: the block above only writes on a status change, so a reassignment
  // produced an email and nothing at all inside the app. Same condition as the
  // notification above, so the two can never disagree about what happened.
  if (newAssigneeId && newAssigneeId !== user.id && newAssigneeId !== task.assignee_id) {
    try {
      const [{ data: actor }, { data: target }] = await Promise.all([
        admin.from('users').select('name').eq('id', user.id).maybeSingle(),
        admin.from('users').select('name').eq('id', newAssigneeId).maybeSingle(),
      ])
      await admin.from('activity_log').insert({
        org_id:      mb.org_id,
        user_id:     user.id,
        user_name:   (actor as any)?.name ?? null,
        action:      'task.assigned',
        entity_type: 'task',
        entity_id:   id,
        entity_name: data.title,
        meta:        { to_id: newAssigneeId, to_name: (target as any)?.name ?? null },
      })
    } catch {}
  }

  // A partial save must not report as a complete one: when some fields were
  // written and others refused, the caller needs both the new row and the list
  // of what did not take, so it can say so instead of flashing "Saved".
  return NextResponse.json({ data, ...(refused.length ? { refused } : {}) })
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role')
  if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })
  const admin = createAdminClient()

  const { data: target } = await admin
    .from('tasks')
    .select('id, created_by, custom_fields')
    .eq('id', id).eq('org_id', mb.org_id).maybeSingle()
  if (!target) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const deleteDenied = await assertCan(admin, mb.org_id, user.id, mb.role, 'tasks.delete')
  if (deleteDenied) {
    // Fallback: whoever raised a task may bin their own mistake. Without this a
    // member's blank or wrong entry was permanent and had to be worked around,
    // which is what buried real work in near-duplicates. This is a SOFT delete
    // (30-day Trash), and it deliberately does not extend to compliance tasks
    // the spawner created — those are ledger rows, not user entries.
    const isOwnEntry     = !!target.created_by && target.created_by === user.id
    const isSpawnedCA    = !!(target.custom_fields as any)?._assignment_id
    if (!isOwnEntry || isSpawnedCA) {
      return NextResponse.json({ error: deleteDenied.error }, { status: deleteDenied.status })
    }
  }
  // Soft delete — move to trash with deleted_at timestamp
  // Tasks are permanently purged after 30 days via cron
  const deletedAt = new Date().toISOString()
  const { error } = await admin
    .from('tasks')
    .update({ is_archived: true, deleted_at: deletedAt })
    .eq('id', id).eq('org_id', mb.org_id)
  if (error) return NextResponse.json(dbError(error, 'tasks/[id]'), { status: 500 })

  // Also archive all subtasks so they don't linger in other views
  await admin
    .from('tasks')
    .update({ is_archived: true, deleted_at: deletedAt })
    .eq('parent_task_id', id).eq('org_id', mb.org_id)

  return NextResponse.json({ success: true })
}
