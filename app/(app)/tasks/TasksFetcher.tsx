import { createAdminClient } from '@/lib/supabase/admin'
import { getSessionUser } from '@/lib/supabase/cached'
import { getActiveOrgMembership } from '@/lib/supabase/activeOrg'
import { MyTasksView } from './MyTasksView'
import { shiftDays } from '@/lib/utils/recurringSchedule'

// `description` is deliberately absent. My Tasks never renders it — the only
// reader is TaskDetailPanel, which fetches the single task it opens (it treats
// an absent description as "not loaded", distinct from null meaning "empty").
// It was the widest column here, carried on up to 3,500 rows across the three
// task reads below, on every load of the app's most-used page.
const TASK_COLS = 'id, title, status, priority, due_date, assignee_id, approver_id, client_id, project_id, parent_task_id, approval_status, approval_required, estimated_hours, is_recurring, custom_fields, created_at, updated_at, is_billable, billable_amount, created_by, assignee:users!tasks_assignee_id_fkey(id, name, avatar_url), approver:users!tasks_approver_id_fkey(id, name), creator:users!tasks_created_by_fkey(id, name), projects(id, name, color)'
import { isAnnualSchedule } from '@/lib/compliance/annualSchedule'

const PARENT_COLS = 'id, title, status, priority'

export async function TasksFetcher() {
  const user = await getSessionUser()
  if (!user) return null

  const mb = await getActiveOrgMembership(user.id)
  if (!mb) return null

  const supabase = createAdminClient()

  const isOwnerAdmin = ['owner', 'admin'].includes(mb.role)

  const base = supabase.from('tasks').select(TASK_COLS)
    .eq('org_id', mb.org_id).neq('is_archived', true)
    .order('due_date', { ascending: true, nullsFirst: false })

  // My Tasks always scopes to the logged-in user regardless of role —
  // admins/owners use the Team or Reports views for org-wide oversight.
  const scopedBase = base.eq('assignee_id', user.id).or('is_recurring.is.null,is_recurring.eq.false')

  const [
    { data: tasks, error: tasksError },
    { data: members },
    { data: clientsData },
    { data: assignedByMeRaw },
    { data: caAssignments },
    { data: caInstances },
    { data: pendingApprovalRaw },
  ] = await Promise.all([
    scopedBase.limit(2000),

    supabase.from('org_members')
      .select('user_id, users(id, name)').eq('org_id', mb.org_id).eq('is_active', true),

    supabase.from('clients').select('id, name, color, status').eq('org_id', mb.org_id).order('name'),

    isOwnerAdmin
      ? supabase.from('tasks').select(TASK_COLS)
          .eq('org_id', mb.org_id).eq('created_by', user.id)
          .neq('is_archived', true).is('parent_task_id', null)
          .or('is_recurring.is.null,is_recurring.eq.false')
          .or('custom_fields.is.null,custom_fields.not.cs.{"_ca_compliance":true}')
          .order('due_date', { ascending: true, nullsFirst: false }).limit(1000)
      : Promise.resolve({ data: [] }),

    isOwnerAdmin
      ? supabase.from('ca_client_assignments')
          .select('id, client_id, assignee_id, master_task:ca_master_tasks(id, name, priority, dates, days_before_due)')
          .eq('org_id', mb.org_id)
      : Promise.resolve({ data: [] as any[] }),

    isOwnerAdmin
      ? supabase.from('ca_task_instances').select('assignment_id, due_date').eq('org_id', mb.org_id)
      : Promise.resolve({ data: [] as any[] }),

    // Tasks where current user is the designated approver and approval is pending.
    // Excludes tasks where the user is also the assignee (those are already in their own list).
    supabase.from('tasks').select(TASK_COLS)
      .eq('org_id', mb.org_id)
      .eq('approver_id', user.id)
      .eq('approval_status', 'pending')
      .neq('is_archived', true)
      .is('parent_task_id', null)
      .neq('assignee_id', user.id)
      .order('due_date', { ascending: true, nullsFirst: false }).limit(500),
  ])

  if (tasksError) console.error('[TasksFetcher] tasks query failed:', tasksError.message)

  const clientMap: Record<string, { id: string; name: string; color: string }> = {}
  clientsData?.forEach(c => { clientMap[c.id] = { id: c.id, name: c.name, color: c.color } })
  const clientList = (clientsData ?? []).filter(c => (c as any).status === 'active')
    .map(c => ({ id: c.id, name: c.name, color: c.color }))

  const memberList = (members ?? []).map(m => ({
    id: (m.users as any)?.id ?? m.user_id,
    name: (m.users as any)?.name ?? 'Unknown',
  }))

  const isVisible = (t: any) => {
    const cf = t.custom_fields
    if (cf?._ca_compliance === true) return cf?._triggered === true
    return true
  }

  const enrich = (t: any) => ({
    ...t,
    description: t.description ?? null, due_date: t.due_date ?? null,
    assignee_id: t.assignee_id ?? null, client_id: t.client_id ?? null,
    project_id: t.project_id ?? null, approval_status: t.approval_status ?? null,
    approval_required: t.approval_required ?? false, estimated_hours: t.estimated_hours ?? null,
    is_recurring: t.is_recurring ?? false, completed_at: null,
    is_archived: false, created_at: t.created_at ?? '', updated_at: t.updated_at ?? null,
    created_by: t.created_by ?? null,
    approver_id: t.approver_id ?? null,
    approver: (t.approver as any) ?? null,
    assignee: (t.assignee as any) ?? null,
    creator: (t.creator as any) ?? null,
    client: t.client_id ? (clientMap[t.client_id] ?? null) : null,
    project: (t.projects as any) ?? null,
  })

  const taskList            = (tasks ?? []).filter(isVisible).map(enrich) as any[]
  const assignedByMeList    = (assignedByMeRaw ?? []).filter(isVisible).map(enrich)
  const pendingApprovalList = (pendingApprovalRaw ?? []).map(enrich) as any[]

  // Context tasks: fetch parents of subtasks so the board can nest them correctly.
  const seenIds = new Set(taskList.map((t: any) => t.id))
  const parentIds = [...new Set(
    (tasks ?? []).map((t: any) => t.parent_task_id).filter((id: any) => id && !seenIds.has(id))
  )] as string[]

  // A CA task's trigger date is due_date − master.days_before_due, and
  // days_before_due lives on ca_master_tasks — not on the spawned task. Resolve
  // it through the assignment id stamped into custom_fields so MyTasksView can
  // tell long-lead compliance work (spawned months early) from ordinary work.
  // Scoped to the assignments this user actually has tasks for, so orgs with
  // thousands of assignments don't pay for a full-table read on every load.
  const caAssignmentIds = [...new Set(
    taskList
      .filter((t: any) => t.custom_fields?._ca_compliance === true && t.custom_fields?._assignment_id)
      .map((t: any) => t.custom_fields._assignment_id as string)
  )] as string[]

  const [{ data: parentRows }, { data: leadRows }] = await Promise.all([
    parentIds.length > 0
      ? supabase.from('tasks').select(PARENT_COLS).in('id', parentIds).eq('org_id', mb.org_id)
      : Promise.resolve({ data: [] as any[] }),
    caAssignmentIds.length > 0
      ? supabase.from('ca_client_assignments')
          .select('id, master_task:ca_master_tasks(days_before_due, dates)')
          .eq('org_id', mb.org_id).in('id', caAssignmentIds)
      : Promise.resolve({ data: [] as any[] }),
  ])

  const leadDaysByAssignment: Record<string, number> = {}
  // Does this master task fall due exactly once a year? See the helper for
  // why the answer is the number of entries in `dates` and not a column.
  // Read from the same join as days_before_due, so it costs no extra query.
  const annualByAssignment: Record<string, boolean> = {}
  ;(leadRows ?? []).forEach((r: any) => {
    const d = (r.master_task as any)?.days_before_due
    if (typeof d === 'number') leadDaysByAssignment[r.id] = d
    const annual = isAnnualSchedule((r.master_task as any)?.dates)
    if (annual !== null) annualByAssignment[r.id] = annual
  })

  if (parentIds.length > 0) {
    ;(parentRows ?? []).forEach((p: any) => {
      if (seenIds.has(p.id)) return
      seenIds.add(p.id)
      taskList.push(enrich({
        ...p,
        description: null, due_date: null, assignee_id: null, approver_id: null,
        client_id: null, project_id: null, approval_status: null, approval_required: false,
        estimated_hours: null, is_recurring: false, custom_fields: { _context_task: true },
        created_at: '', updated_at: null, is_billable: false, billable_amount: null,
        assignee: null, approver: null, creator: null, projects: null, parent: null,
        org_id: mb.org_id, parent_task_id: null,
      }))
    })
  }

  // Deduplicate CA compliance tasks: collapse same-assignment tasks spawned twice
  // (race condition between cron + manual trigger). Use _assignment_id if present
  // so tasks from different assignments sharing the same title/client/date are NOT
  // incorrectly treated as duplicates.
  const seenCAKeys = new Set<string>()
  const dedupedTaskList = taskList.filter((t: any) => {
    // Show subtasks that are directly assigned to the current user.
    // Only drop subtasks that arrived as context (shouldn't happen, but guard anyway).
    if (t.parent_task_id && t.custom_fields?._context_task === true) return false
    if (t.custom_fields?._ca_compliance === true) {
      const assignmentId = t.custom_fields._assignment_id ?? ''
      const key = assignmentId
        ? `${assignmentId}__${t.due_date ?? ''}`
        : `${t.title}__${t.client_id ?? ''}__${t.due_date ?? ''}`
      if (seenCAKeys.has(key)) return false
      seenCAKeys.add(key)
    }
    return true
  })

  // _lead_days: how many days before the due date this task was spawned.
  // _ca_annual: true when its master task comes round once a year.
  // Both read-only, derived here and never written back.
  //
  // Either can be null — a CA task created by the importer or by the client
  // portal carries no _assignment_id, so there is no master task to read. Null
  // is treated as "not annual" downstream, which keeps such a task visible on
  // the normal board rather than hiding it in a view nobody has open.
  const displayTaskList = dedupedTaskList.map((t: any) =>
    t.custom_fields?._ca_compliance === true
      ? {
          ...t,
          _lead_days: leadDaysByAssignment[t.custom_fields?._assignment_id] ?? null,
          _ca_annual: annualByAssignment[t.custom_fields?._assignment_id]   ?? null,
        }
      : t
  )

  type UpcomingCATrigger = {
    id: string; title: string; triggerDate: string; dueDate: string
    clientId: string | null; clientName: string | null; clientColor: string | null
    assigneeId: string | null; priority: string
  }
  const upcomingCATriggers: UpcomingCATrigger[] = []
  if (isOwnerAdmin && caAssignments) {
    const todayD = new Date()
    const todayS = todayD.toISOString().slice(0, 10)
    const limitD = new Date(todayD); limitD.setDate(todayD.getDate() + 3)
    const limitS = limitD.toISOString().slice(0, 10)
    const existingSet = new Set((caInstances ?? []).map((i: any) => `${i.assignment_id}__${i.due_date}`))
    for (const asgn of (caAssignments as any[])) {
      const mt = asgn.master_task
      if (!mt?.dates) continue
      for (const [, dueDateStr] of Object.entries(mt.dates as Record<string, string>)) {
        if (typeof dueDateStr !== 'string') continue
        const daysBeforeDue = (mt.days_before_due as number) ?? 7
        const triggerS = shiftDays(dueDateStr, -daysBeforeDue)
        if (triggerS > todayS && triggerS <= limitS && !existingSet.has(`${asgn.id}__${dueDateStr}`)) {
          upcomingCATriggers.push({
            id: `upcoming-${asgn.id}-${dueDateStr}`,
            title: mt.name as string,
            triggerDate: triggerS,
            dueDate: dueDateStr,
            clientId: asgn.client_id ?? null,
            clientName: clientMap[asgn.client_id]?.name ?? null,
            clientColor: clientMap[asgn.client_id]?.color ?? null,
            assigneeId: asgn.assignee_id ?? null,
            priority: (mt.priority as string) ?? 'medium',
          })
        }
      }
    }
  }

  return (
    <MyTasksView
      tasks={displayTaskList as any}
      pendingApprovalTasks={pendingApprovalList}
      assignedByMeTasks={assignedByMeList as any}
      isManager={isOwnerAdmin}
      members={memberList}
      clients={clientList}
      currentUserId={user.id}
      userRole={mb.role}
      canCreate={['owner', 'admin', 'manager', 'member'].includes(mb.role)}
      upcomingCATriggers={upcomingCATriggers}
    />
  )
}
