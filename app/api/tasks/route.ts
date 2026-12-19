import { createClient }      from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient } from '@/lib/supabase/admin'
import { NextResponse }      from 'next/server'
import type { NextRequest }  from 'next/server'
import { inngest }           from '@/lib/inngest/client'
import { assertCan }         from '@/lib/utils/permissionGate'
import { dbError }           from '@/lib/api-error'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { isValidGranularFrequency, firstOccurrenceDate } from '@/lib/utils/recurringSchedule'
import { fetchAllRows }  from '@/lib/supabase/fetchAll'

const VALID_PRIORITIES    = ['low', 'medium', 'high', 'urgent']
const VALID_TASK_STATUSES = ['todo', 'pending_senior', 'pending_client', 'in_progress', 'in_review', 'completed', 'cancelled']

export async function GET(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })
  const mb = await getApiOrgMembership(supabase, user.id, request, 'org_id, role')
  if (!mb) return NextResponse.json({ data: [] })
  const admin = createAdminClient()

  const sp  = request.nextUrl.searchParams

  // ── How widely this request may see ──────────────────────────────────────
  const isPrivileged = ['owner', 'admin', 'manager'].includes(mb.role)
  let scopeToInvolved = !isPrivileged

  // Exception: the subtasks of a task you can already see.
  //
  // Without this, someone assigned a parent task sees only the subtasks they
  // personally own. The panel showed "4/4 complete" while the server counted
  // eight and refused to let them submit, naming a subtask they had no way to
  // see — an unfixable state from where they were standing, since the thing
  // blocking them was invisible.
  //
  // Whoever is responsible for finishing a task has to be able to see
  // everything standing in the way of finishing it. This widens visibility
  // only to children of a task the caller already has access to, and only when
  // they asked for that task's children — it is checked against the parent, in
  // this org, every time, so it cannot be used to enumerate anything else.
  const parentId = sp.get('parent_id')
  if (scopeToInvolved && parentId) {
    const { data: parent } = await admin
      .from('tasks')
      .select('id, assignee_id, approver_id, created_by')
      .eq('id', parentId)
      .eq('org_id', mb.org_id)
      .maybeSingle()
    const ownsParent = !!parent && (
      parent.assignee_id === user.id ||
      parent.approver_id === user.id ||
      parent.created_by  === user.id
    )
    if (ownsParent) scopeToInvolved = false
  }

  // Built fresh per page — a PostgREST builder is single-use, and paging below
  // issues one request per page.
  const buildQuery = () => {
    let q = admin.from('tasks')
      .select('id, title, status, priority, due_date, assignee_id, approver_id, approval_status, approval_required, approved_by, approved_at, completed_at, project_id, client_id, is_recurring, frequency, next_occurrence_date, parent_task_id, parent_recurring_id, custom_fields, created_at, updated_at, is_billable, billable_amount, created_by')
      .eq('org_id', mb.org_id).neq('is_archived', true)

    // Decided above: normally "only tasks you are involved in", relaxed for the
    // subtasks of a parent you already have access to.
    if (scopeToInvolved) {
      q = q.or(`assignee_id.eq.${user.id},approver_id.eq.${user.id},created_by.eq.${user.id}`)
    }
    if (sp.get('project_id'))   q = q.eq('project_id', sp.get('project_id')!)
    if (sp.get('assignee_id'))  q = q.eq('assignee_id', sp.get('assignee_id')!)
    if (sp.get('client_id'))    q = q.eq('client_id', sp.get('client_id')!)
    if (sp.get('status'))       q = q.eq('status', sp.get('status')!)
    if (sp.get('mine') === 'true') q = q.eq('assignee_id', user.id)
    // pending_approvals=true: tasks where the current user is approver and decision is pending
    if (sp.get('pending_approvals') === 'true')
      q = q.eq('status', 'in_review').eq('approval_status', 'pending').eq('approver_id', user.id)
    if (sp.get('parent_id'))    q = q.eq('parent_task_id', sp.get('parent_id')!)
    if (sp.get('top_level') === 'true') q = q.is('parent_task_id', null)
    // Inverse of top_level — every subtask in the org, whoever owns it. Used by
    // Monitor's opt-in "include subtasks" view, which is deliberately a separate
    // on-demand request so the default page load stays small.
    if (sp.get('subtasks_only') === 'true') q = q.not('parent_task_id', 'is', null)
    // Tasks with no due date. Monitor counts these rather than loading them —
    // it is organised entirely around when work is due, so a dateless task has
    // no meaningful row there — and fetches them through this on demand when
    // an admin asks to go and fix them. Same shape as subtasks_only above.
    if (sp.get('no_due_date') === 'true') q = q.is('due_date', null)
    if (sp.get('exclude_recurring') === 'true') q = q.or('is_recurring.is.null,is_recurring.eq.false')
    if (sp.get('parent_recurring_id')) q = q.eq('parent_recurring_id', sp.get('parent_recurring_id')!)
    // Filter to CA compliance tasks only (custom_fields @> '{"_ca_compliance":true}')
    if (sp.get('ca_compliance') === 'true') q = (q as any).contains('custom_fields', { _ca_compliance: true })
    // Find all tasks that are blocking a given task id (reverse lookup via JSONB @> contains)
    if (sp.get('blocks_task_id')) {
      const btid = sp.get('blocks_task_id')!
      q = (q as any).contains('custom_fields', { _blocked_by: [btid] })
    }
    // Order by due date, then by id. Paging needs a TOTAL order and due_date is
    // full of ties — without the tiebreak Postgres may repeat a row on one page
    // and drop another.
    return q.order('due_date', { ascending: true, nullsFirst: false }).order('id', { ascending: true })
  }

  const parsedLimit  = parseInt(sp.get('limit')  ?? '0', 10)
  const parsedOffset = parseInt(sp.get('offset') ?? '0', 10)
  const _limit  = (!isNaN(parsedLimit) && parsedLimit > 0) ? Math.min(parsedLimit, 5000) : 5000
  const _offset = Math.max(isNaN(parsedOffset) ? 0 : parsedOffset, 0)

  // One request can never return more than PostgREST's max-rows (1000 on
  // Supabase's defaults), and it truncates silently — no error, no flag, just a
  // short array. This endpoint advertises up to 5000, so anything past the first
  // page has to be fetched a page at a time. The CA Tasks board reads this
  // endpoint, which is why a firm past the cap saw compliance tasks for only its
  // earliest-dated clients: everything after the cut-off never left the server.
  const { data, error } = await fetchAllRows<Record<string, unknown>>(
    (from, to) => buildQuery().range(_offset + from, _offset + to),
    { maxRows: _limit },
  )
  if (error) return NextResponse.json(dbError(error, 'tasks'), { status: 500 })
  // NEVER cache this. Client components fetch it with the default cache mode, so
  // `max-age=60, stale-while-revalidate=300` let the BROWSER answer from its own
  // store for a minute and then keep serving the stale copy for five more while
  // it revalidated behind the scenes. A teammate completing a task stayed
  // invisible to everyone else for up to six minutes, and reloading did not help
  // — a page reload does not bypass the HTTP cache for fetches JavaScript makes
  // after load, so "I refreshed and it still says To do" was the expected result,
  // not a fluke. Task status is the one thing this product must never be wrong
  // about; the saved round-trip is not worth it.
  return NextResponse.json({ data }, {
    headers: { 'Cache-Control': 'private, no-store' },
  })
}

export async function POST(request: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, request, 'org_id, role, organisations(name), users(name)')
  if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })
  const admin = createAdminClient()

  const body = await request.json()

  // Always check tasks.create permission — subtask creation is not exempt
  const denied = await assertCan(admin, mb.org_id, user.id, mb.role, 'tasks.create')
  if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })

  const { title, description, status = 'todo', priority = 'medium', assignee_id, approver_id,
          client_id, project_id, due_date, estimated_hours, approval_required = false,
          parent_task_id, is_recurring = false, frequency, next_occurrence_date,
          custom_fields, is_billable = false, billable_amount } = body
  if (!title?.trim()) return NextResponse.json({ error: 'Title required' }, { status: 400 })
  if (approval_required && !approver_id)
    return NextResponse.json({ error: 'approver_id is required when approval_required is true' }, { status: 400 })
  if (title.trim().length > 500) return NextResponse.json({ error: 'Title too long (max 500 chars)' }, { status: 400 })
  if (priority && !VALID_PRIORITIES.includes(priority)) return NextResponse.json({ error: `Invalid priority "${priority}". Must be one of: low, medium, high, urgent` }, { status: 400 })
  if (status && !VALID_TASK_STATUSES.includes(status)) return NextResponse.json({ error: `Invalid status "${status}". Must be one of: todo, pending_senior, pending_client, in_progress, in_review, completed, cancelled` }, { status: 400 })
  if (is_recurring && frequency && !isValidGranularFrequency(frequency)) return NextResponse.json({ error: `Invalid frequency "${frequency}". Use a valid frequency like daily, weekly_mon, monthly_15, etc.` }, { status: 400 })

  // If attaching to a parent task, verify it belongs to the same org
  if (parent_task_id) {
    const { data: parentTask } = await admin
      .from('tasks').select('id, org_id').eq('id', parent_task_id).eq('org_id', mb.org_id).maybeSingle()
    if (!parentTask) return NextResponse.json({ error: 'Parent task not found' }, { status: 404 })
  }

  const { data: task, error } = await admin.from('tasks').insert({
    org_id: mb.org_id, title: title.trim(), description: description || null,
    status, priority, assignee_id: assignee_id || null, client_id: client_id || null,
    project_id: project_id || null, due_date: due_date || null,
    estimated_hours: estimated_hours ?? null, approval_required: !!approval_required,
    approver_id: approver_id || null, created_by: user.id, is_recurring: is_recurring ?? false,
    frequency: (is_recurring && frequency) ? frequency : null,
    // Never NULL for a working recurring template. The daily job selects on
    // `next_occurrence_date <= today`, and in SQL `NULL <= today` is NULL
    // rather than TRUE — so a template with no date is never selected and
    // silently never spawns anything, for as long as it exists.
    //
    // This previously stored only what the caller happened to send, while
    // PATCH has always recalculated from the frequency. A repeat task created
    // through any path that omitted the field was born dead.
    next_occurrence_date: is_recurring
      ? firstOccurrenceDate(frequency, due_date, next_occurrence_date, new Date().toISOString().slice(0, 10))
      : null,
    parent_task_id: parent_task_id || null,
    is_billable: !!is_billable,
    billable_amount: (is_billable && billable_amount != null) ? Number(billable_amount) : null,
  }).select('*').maybeSingle()

  if (error) return NextResponse.json(dbError(error, 'tasks'), { status: 500 })

  // ── Activity log (non-blocking) ────────────────────────────────────────────
  try {
    await admin.from('activity_log').insert({
      org_id:      mb.org_id,
      user_id:     user.id,
      user_name:   (mb.users as any)?.name ?? null,
      action:      'task.created',
      entity_type: 'task',
      entity_id:   task!.id,
      entity_name: task!.title,
      meta:        { status: task!.status },
    })
  } catch {}

  if (assignee_id && assignee_id !== user.id) {
    try {
      const { data: assignee } = await admin.from('users')
        .select('email, name, phone_number, whatsapp_opted_in').eq('id', assignee_id).maybeSingle()
      const { data: project } = project_id
        ? await admin.from('projects').select('name').eq('id', project_id).maybeSingle()
        : { data: null }
      if (assignee?.email) {
        await inngest.send({
          id: `task-assigned-${task.id}-${assignee_id}`,
          name: 'task/assigned',
          data: {
            task_id: task.id, task_title: task.title,
            assignee_id, assignee_email: assignee.email,
            assignee_name: assignee.name ?? null,
            assignee_phone: assignee.phone_number ?? null,
            assigner_name: (mb.users as any)?.name ?? 'Someone',
            org_id: mb.org_id, org_name: (mb.organisations as any)?.name ?? '',
            due_date: due_date ?? null, project_name: (project as any)?.name ?? null,
          },
        })
      }
    } catch (e) { console.error('[tasks POST] inngest send failed:', e) }
  }
  // Create compliance subtasks if provided
  const subtasks = body.subtasks as { title: string; required: boolean; due_date?: string }[] | undefined
  if (Array.isArray(subtasks) && subtasks.length > 100)
    return NextResponse.json({ error: 'Maximum 100 subtasks per task' }, { status: 400 })
  if (subtasks && subtasks.length > 0 && task?.id) {
    const subtaskInserts = subtasks.map(s => ({
      org_id:         mb.org_id,
      title:          String(s.title ?? '').slice(0, 500),
      status:         'todo' as const,
      priority:       body.priority ?? 'medium',
      assignee_id:    (s as any).assignee_id || body.assignee_id || null,
      client_id:      body.client_id || null,
      project_id:     body.project_id || null,
      due_date:       s.due_date || body.due_date || null,
      parent_task_id: task.id,
      created_by:     user.id,
      is_recurring:   false,
      custom_fields:  s.required ? { _compliance_subtask: true } : null,
    }))
    const { error: subErr } = await admin.from('tasks').insert(subtaskInserts)
    if (subErr) console.error('[tasks POST] subtask insert failed:', subErr.message)
  }

  return NextResponse.json({ data: task }, { status: 201 })
}
