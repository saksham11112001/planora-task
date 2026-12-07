import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { inngest }                   from '@/lib/inngest/client'
import { getApiOrgMembership }       from '@/lib/supabase/apiActiveOrg'
import { blockingSubtasks, subtaskGateMessage, SUBTASK_GATE_COLS } from '@/lib/utils/subtaskGate'
import { assertCan } from '@/lib/utils/permissionGate'

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id }    = await params
  const supabase  = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role, organisations(name), users(name)')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  const admin = createAdminClient()

  const { data: task } = await admin
    .from('tasks')
    .select('id, title, status, approval_status, approval_required, assignee_id, approver_id, org_id, parent_task_id, is_recurring, custom_fields')
    .eq('id', id).eq('org_id', mb.org_id).single()
  if (!task) return NextResponse.json({ error: 'Task not found' }, { status: 404 })

  const { decision, comment } = await req.json()
  if (!['submit', 'approve', 'reject'].includes(decision)) {
    return NextResponse.json({ error: 'Invalid decision' }, { status: 400 })
  }

  // A recurring TEMPLATE (is_recurring=true, no parent) is never itself completable —
  // completion only ever applies to its spawned instances (parent_recurring_id set,
  // is_recurring=false). Completing the template would poison its status and cause
  // every calendar/monitor expansion of it to render as done. Block it here so no
  // entry point can corrupt the template.
  if ((task as any).is_recurring === true && !task.parent_task_id) {
    return NextResponse.json({
      error: 'Recurring tasks cannot be completed directly. Each occurrence is completed individually once it is generated.',
      code:  'RECURRING_TEMPLATE_NOT_COMPLETABLE',
    }, { status: 422 })
  }
  const isAssignee    = task.assignee_id === user.id
  const isOwnerOrAdmin = ['owner', 'admin'].includes(mb.role)

  /**
   * Record the step in the activity feed.
   *
   * Nothing in this route wrote to activity_log, so the entire approval
   * workflow — submit, approve, reject — was invisible in the app. Rejection in
   * particular: the assignee's task quietly returns to 'todo' and, unless the
   * email lands, nothing tells them their work came back.
   *
   * This route also updates `tasks` directly instead of going through PATCH, so
   * the auto-complete paths below never produced the 'task.completed' entry
   * that the PATCH route writes. Those are logged here too, otherwise work
   * finished through approval leaves no trace while the same work finished from
   * the board does.
   *
   * The actor's name comes from the membership row already fetched above, so
   * this costs no extra lookup. Non-blocking by design: a feed entry is not
   * worth failing an approval over.
   */
  // Read out of the narrowed values here rather than inside the closure: the
  // `if (!user) return` and `if (!task) return` guards above do not narrow
  // inside a function that could be called later, so TypeScript widens both
  // back to nullable at the point of use.
  const actorOrgId = mb.org_id
  const actorId    = user.id
  const actorName  = (mb.users as any)?.name ?? null
  const taskTitle  = task.title

  async function logStep(action: string, meta: Record<string, unknown> = {}) {
    try {
      await admin.from('activity_log').insert({
        org_id:      actorOrgId,
        user_id:     actorId,
        user_name:   actorName,
        action,
        entity_type: 'task',
        entity_id:   id,
        entity_name: taskTitle,
        meta,
      })
    } catch {}
  }

  // ── Who can do what ────────────────────────────────────────────────────────
  // submit: the assignee OR any owner/admin
  if (decision === 'submit') {
    if (!isAssignee && !isOwnerOrAdmin) return NextResponse.json({ error: 'Only the assignee can submit for approval' }, { status: 403 })

    // Block submit if this task is blocked by incomplete tasks
    const blockedByIds: string[] = (task as any).custom_fields?._blocked_by ?? []
    if (blockedByIds.length > 0) {
      // Use a single .in() query instead of N individual queries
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

    // Block submit if subtasks are incomplete
    // Owner/admin bypass: they can force-submit regardless of subtask state
    // _compliance_subtask rows are attachment-header placeholders — not real work items,
    // so they are always excluded from this gate.
    const { data: subtasks } = await admin
      .from('tasks').select(`${SUBTASK_GATE_COLS}, parent_task_id`)
      .eq('parent_task_id', id).eq('org_id', mb.org_id)
    if (!isOwnerOrAdmin) {
      const incomplete = blockingSubtasks(subtasks as any)
      if (incomplete.length > 0) {
        return NextResponse.json({
          error: subtaskGateMessage(incomplete),
          code: 'SUBTASKS_INCOMPLETE',
        }, { status: 422 })
      }
    }

    // CA compliance tasks: check attachment count against CA master requirement
    const isCaCompliance =
      (task as any).custom_fields?._ca_compliance === true ||
      subtasks?.some((s: any) => s.custom_fields?._compliance_subtask === true)
    if (isCaCompliance) {
      // Look up how many attachments the admin requires for this task in the CA master
      const { data: masterTask } = await admin
        .from('ca_master_tasks')
        .select('attachment_count, attachment_headers')
        .eq('org_id', mb.org_id)
        .eq('name', task.title)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle()

      const requiredCount = masterTask?.attachment_count ?? 1
      const { data: attachments } = await admin
        .from('task_attachments').select('id').eq('task_id', id).eq('org_id', mb.org_id)
      const actualCount = attachments?.length ?? 0

      if (requiredCount > 0 && actualCount < requiredCount) {
        const headers: string[] = masterTask?.attachment_headers ?? []
        const headerList = headers.length > 0 ? ` (${headers.join(', ')})` : ''
        const missing = requiredCount - actualCount
        return NextResponse.json({
          error: `${missing} more attachment${missing > 1 ? 's' : ''} required before submission${headerList} — ${actualCount} of ${requiredCount} uploaded`,
          code: 'ATTACHMENT_REQUIRED',
        }, { status: 422 })
      }
    }

    // Owner/admin submitting: auto-complete without entering approval queue
    if (isOwnerOrAdmin) {
      await admin.from('tasks').update({
        status: 'completed',
        completed_at: new Date().toISOString(),
        approval_status: 'approved',
      }).eq('id', id)
      await logStep('task.completed', { via: 'approval_autocomplete' })
      return NextResponse.json({ ok: true, message: 'Task completed', auto_completed: true })
    }

    // If no approver is assigned → auto-complete regardless of approval_required
    // (there is nobody who could approve it, so just complete the task)
    if (!task.approver_id) {
      await admin.from('tasks').update({
        status: 'completed',
        completed_at: new Date().toISOString(),
        approval_status: 'approved',
      }).eq('id', id)
      await logStep('task.completed', { via: 'no_approver' })
      return NextResponse.json({ ok: true, message: 'Task completed', auto_completed: true })
    }

    const existingCfForSubmit = (task as any).custom_fields ?? {}
    await admin.from('tasks').update({
      approval_status: 'pending', status: 'in_review',
      custom_fields: { ...existingCfForSubmit, _submitted_by: user.id },
    }).eq('id', id)

    await logStep('task.submitted', { approver_id: task.approver_id })

    // Notify designated approver.
    // maybeSingle, not single: approver_id can outlive the user row it points
    // at, and on no match single() hands back a null row plus an error, which
    // this destructure drops — leaving the task parked in 'in_review' with
    // nobody told. The feed entry above now survives that case.
    const { data: approverProfile } = await admin
      .from('users').select('email, name, phone_number').eq('id', task.approver_id!).maybeSingle()
    if (approverProfile?.email) {
      try {
        await inngest.send({
          name: 'task/approval-requested',
          data: {
            task_id: id, task_title: task.title,
            submitter_name: (mb.users as any)?.name ?? 'A team member',
            manager_email:  approverProfile.email,
            manager_phone:  (approverProfile as any).phone_number ?? null,
            org_name:       (mb.organisations as any)?.name ?? 'Your org',
          },
        })
      } catch (e) { console.error('[approve] inngest send failed:', e) }
    }
    return NextResponse.json({ ok: true, message: 'Submitted for approval' })
  }

  // approve / reject: designated approver OR, when nobody is designated,
  // whoever the org grants 'tasks.approve'.
  //
  // The permission governs the FALLBACK only. Being named approver on a task
  // is an assignment, not a role, so it is not something a role permission
  // should be able to take away — otherwise a task could be left with an
  // approver who is forbidden from approving it, which is unclosable.
  //
  // This replaces a hardcoded owner/admin/manager list. 'tasks.approve'
  // defaults to exactly that set, so no org's behaviour changes today; what
  // changes is that the toggle in Settings -> Permissions now does something.
  // It was previously offered and silently ignored, so an admin who revoked
  // approval rights from managers did not actually revoke anything.
  if (!task.approver_id) {
    const approveDenied = await assertCan(admin, mb.org_id, user.id, mb.role, 'tasks.approve')
    if (approveDenied) {
      return NextResponse.json({ error: 'No approver assigned to this task' }, { status: 403 })
    }
  }
  if (task.approver_id && task.approver_id !== user.id && !isOwnerOrAdmin) {
    return NextResponse.json({ error: 'Only the designated approver can approve or reject this task' }, { status: 403 })
  }
  // Block self-approval: whoever submitted cannot also approve/reject.
  //
  // UNLESS they are the task's DESIGNATED approver. Where a firm has put the
  // same person down as assignee and approver — routine in a small practice —
  // this rule made the task impossible to close: the only person entitled to
  // approve it was the one person forbidden from doing so, and every such task
  // had to be escalated to an owner or admin. The separation this protects
  // still holds for everyone else, because the check above already restricts
  // approval to the designated approver (or an owner/admin).
  const submittedBy   = (task as any).custom_fields?._submitted_by
  const isTaskApprover = !!task.approver_id && task.approver_id === user.id
  if (submittedBy && submittedBy === user.id && !isOwnerOrAdmin && !isTaskApprover) {
    return NextResponse.json({ error: 'You submitted this task for approval — another approver must review it' }, { status: 403 })
  }

  if (decision === 'approve') {
    // Block approving a parent task if real subtasks are still incomplete.
    // Owner/admin bypass: they can force-approve regardless of subtask state.
    //
    // Uses the SHARED gate, like submit above. This path had its own inline
    // copy that selected only id/status/custom_fields -- no is_archived -- so
    // a DELETED subtask still counted as outstanding. The panel filters
    // archived rows out, so a task showing "3/3 complete" could not be
    // approved, and the message named nothing to act on.
    //
    // It was also invisible to whoever could fix it: an owner or admin
    // bypasses this gate, so the task approved fine for them and failed only
    // for the approver it was assigned to. That is exactly the drift
    // lib/utils/subtaskGate.ts was extracted to prevent -- submit was moved
    // onto it and approve was left behind.
    const { data: subtasksForApprove } = await admin
      .from('tasks').select(SUBTASK_GATE_COLS).eq('parent_task_id', id).eq('org_id', mb.org_id)
    if (!isOwnerOrAdmin) {
      const incomplete = blockingSubtasks(subtasksForApprove as any)
      if (incomplete.length > 0) {
        return NextResponse.json({
          error: subtaskGateMessage(incomplete),
          code: 'SUBTASKS_INCOMPLETE',
        }, { status: 422 })
      }
    }

    const cfForApprove = { ...((task as any).custom_fields ?? {}) }
    delete cfForApprove._submitted_by
    await admin.from('tasks').update({
      approval_status: 'approved', status: 'completed',
      approved_by: user.id, approved_at: new Date().toISOString(), completed_at: new Date().toISOString(),
      custom_fields: cfForApprove,
    }).eq('id', id)
    await logStep('task.approved', { assignee_id: task.assignee_id })
  } else if (decision === 'reject') {
    const existingCf = { ...((task as any).custom_fields ?? {}) }
    delete existingCf._submitted_by
    const updatedCf  = comment?.trim()
      ? { ...existingCf, _rejection_comment: comment.trim() }
      : existingCf
    await admin.from('tasks').update({
      approval_status: 'rejected', status: 'todo', approved_by: user.id,
      approved_at: new Date().toISOString(),
      custom_fields: updatedCf,
    }).eq('id', id)
    await logStep('task.rejected', { assignee_id: task.assignee_id })
  }

  // Notify assignee
  if (task.assignee_id) {
    try {
      const { data: assigneeProfile } = await admin
        .from('users').select('email, phone_number').eq('id', task.assignee_id).maybeSingle()
      if (assigneeProfile?.email) {
        await inngest.send({
          name: 'task/approval-completed',
          data: {
            task_id: id, task_title: task.title,
            decision:         (decision === 'approve' ? 'approved' : 'rejected') as 'approved' | 'rejected',
            assignee_id:      task.assignee_id,
            assignee_email:   assigneeProfile.email,
            assignee_phone:   assigneeProfile.phone_number ?? null,
            reviewer_name:    (mb.users as any)?.name ?? 'Your manager',
            org_name:         (mb.organisations as any)?.name ?? 'Your org',
            rejection_comment: comment?.trim() ?? null,
          },
        })
      }
    } catch (e) { console.error('[approve] completion notify failed:', e) }
  }

  return NextResponse.json({ ok: true })
}
