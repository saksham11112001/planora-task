import { inngest }               from '../client'
import { createAdminClient }       from '@/lib/supabase/admin'
import { sendDueSoonEmail, sendEscalationEmail, sendApprovalDigestEmail } from '@/lib/email/send'
import { acquireEmailSlot }                        from '@/lib/email/gate'
import { waTaskDueSoon, waTaskOverdue } from '@/lib/whatsapp/send'
import { getOrgNotifMode, queueNotification } from '@/lib/email/queue'
import { todayInCountry }          from '@/lib/locale/countries'
import { endOfLocalDayMs, localCronTriggers, orgScopeAtLocalTime } from '../orgClock'

/**
 * Runs at 8:00 AM in each org's own timezone.
 * 1. Tasks due in 1–3 days → due-soon reminder to assignee
 * 2. Tasks overdue by exactly 1 day → escalation alert to manager
 * 3. Tasks overdue (any) → WhatsApp overdue ping to assignee (if opted in)
 *
 * One cron trigger per timezone group; the first is 'TZ=Asia/Kolkata 0 8 * * *',
 * the same instant as the '30 2 * * *' UTC expression it replaces.
 *
 * "Overdue" is decided on the org's own calendar now too. A task due the 21st
 * counted as overdue from 8 AM IST, which is still the 20th in Toronto — the
 * assignee was chased for being late on something not yet due where they are.
 */
export const dailyReminders = inngest.createFunction(
  {
    id:          'daily-reminders',
    name:        'Daily: due-soon + overdue + escalation',
    concurrency: { limit: 1 },
  },
  localCronTriggers(8, 0),

  async ({ step }) => {
    const admin = createAdminClient()
    const now   = new Date()

    // Whose 8 AM is it? This function has one trigger per timezone, so most
    // of its runs belong to a zone with no orgs in it and do nothing.
    const scope = await orgScopeAtLocalTime(admin, 8, 0)
    const nil = { due_soon_count: 0, escalation_count: 0, overdue_wa_count: 0, approver_digest_count: 0 }
    if (!scope) return { ...nil, skipped: 'no country at 08:00 local' }
    if (scope.onlyOrgIds?.length === 0) return { ...nil, skipped: `no orgs in ${scope.countries.join(',')}` }

    // Every country in a single firing shares a clock — tests/orgClock.test.ts
    // keeps that true — so any one of them gives the date for all of them.
    const today = todayInCountry(scope.countries[0])

    // Day arithmetic from the org's own date rather than from UTC "now". Noon
    // keeps the shift clear of any daylight-saving boundary.
    const dayOffset = (days: number) =>
      new Date(Date.parse(`${today}T12:00:00Z`) + days * 86400000).toISOString().split('T')[0]

    // Due-soon window: tasks due in 1, 2, or 3 days
    const in1day = dayOffset(1)
    const in3day = dayOffset(3)

    // Escalation window: tasks overdue by exactly 1 day
    const yesterday = dayOffset(-1)

    // ── Step 1: Due-soon tasks (due in 1–3 days) ──────────────────────
    const dueSoonTasks = await step.run('fetch-due-soon-tasks', async () => {
      // Restricted to this firing only when it is NOT the default country.
      // Leaving India's query untouched is the strongest guarantee that
      // India's reminders still select the same rows; the few orgs elsewhere
      // are removed by scope.includes() on the way out.
      let q = admin.from('tasks')
        .select(`
          id, title, due_date, project_id, org_id,
          assignee:users!tasks_assignee_id_fkey(id, name, email, phone_number, whatsapp_opted_in),
          project:projects(name),
          org:organisations!inner(name)
        `)
      if (scope.onlyOrgIds) q = q.in('org_id', scope.onlyOrgIds)

      const { data: tasks } = await q
        .in('status', ['todo', 'pending_senior', 'pending_client', 'in_progress'])
        .gte('due_date', in1day)
        .lte('due_date', in3day)
        .not('assignee_id', 'is', null)
        .eq('is_archived', false)
        .limit(500)   // cap per run — prevents memory blowout at scale
      // Drop any org that is not part of this firing. Without this, a firm
      // abroad would be reminded at India's 8 AM as well as its own.
      return (tasks ?? []).filter(t => scope.includes((t as any).org_id as string))
    })

    // Batch-fetch notification preferences for all unique assignees — avoids N+1 per task
    const dueSoonPrefsMap = await step.run('fetch-due-soon-prefs', async () => {
      const userIds = [...new Set(dueSoonTasks.map((t: any) => (t.assignee as any)?.id).filter(Boolean))]
      if (!userIds.length) return {} as Record<string, { via_email: boolean; via_whatsapp: boolean }>
      const { data } = await admin.from('notification_preferences')
        .select('user_id, via_email, via_whatsapp')
        .in('user_id', userIds)
        .eq('event_type', 'task_due_soon')
      const map: Record<string, { via_email: boolean; via_whatsapp: boolean }> = {}
      for (const p of data ?? []) map[p.user_id] = { via_email: p.via_email, via_whatsapp: p.via_whatsapp }
      return map
    })

    let dueSoonCount = 0
    for (const task of dueSoonTasks) {
      await step.run(`remind-due-soon-${task.id}`, async () => {
        const assignee = task.assignee as any
        if (!assignee?.email) return

        const prefs = dueSoonPrefsMap[assignee.id] ?? null

        const sendEmail = prefs?.via_email    ?? true
        const sendWA    = prefs?.via_whatsapp ?? false

        const dueDate   = task.due_date as string
        // End of the due day where the ASSIGNEE'S ORG is, not in India. This
        // was `${dueDate}T23:59:59+05:30`, which told a Sydney firm how long
        // was left until midnight in Mumbai.
        const dueEndMs  = endOfLocalDayMs(scope.countryOf((task as any).org_id ?? ''), dueDate)
        const msLeft    = dueEndMs - now.getTime()
        const hoursLeft = Math.max(0, Math.round(msLeft / 3600000))

        if (sendEmail) {
          const orgName = (task.org as any)?.name ?? ''
          const orgMode = await getOrgNotifMode((task as any).org_id ?? '')
          if (orgMode === 'digest' && (task as any).org_id) {
            await queueNotification({
              orgId: (task as any).org_id, userId: assignee.id, userEmail: assignee.email,
              eventType: 'task_due_soon',
              subject: `"${task.title}" is due in ${hoursLeft}h`,
            })
            dueSoonCount++
          } else {
            const canSend = await acquireEmailSlot(assignee.id, `daily_reminder_${task.id}`)
            if (canSend) {
              await sendDueSoonEmail({
                to:           assignee.email,
                assigneeName: assignee.name,
                taskId:       task.id,
                taskTitle:    task.title,
                orgName,
                dueDate,
                hoursLeft,
                projectName:  (task.project as any)?.name ?? null,
                projectId:    task.project_id,
              })
              dueSoonCount++
            }
          }
        }

        if (sendWA && assignee.whatsapp_opted_in && assignee.phone_number) {
          await waTaskDueSoon({
            phone:        assignee.phone_number,
            assigneeName: assignee.name,
            taskTitle:    task.title,
            hoursLeft,
            taskId:       task.id,
            projectId:    task.project_id,
          })
        }
      })
    }

    // ── Step 2: Escalation — tasks overdue by exactly 1 day → email manager ──
    const escalationTasks = await step.run('fetch-escalation-tasks', async () => {
      let q = admin.from('tasks')
        .select(`
          id, title, due_date, project_id,
          assignee:users!tasks_assignee_id_fkey(id, name, email),
          creator:users!tasks_created_by_fkey(id, name, email),
          approver:users!tasks_approver_id_fkey(id, name, email),
          project:projects(name),
          org:organisations!inner(name),
          org_id
        `)
      if (scope.onlyOrgIds) q = q.in('org_id', scope.onlyOrgIds)

      const { data: tasks } = await q
        .in('status', ['todo', 'pending_senior', 'pending_client', 'in_progress'])
        .lte('due_date', yesterday)
        .gte('due_date', dayOffset(-3))
        .not('assignee_id', 'is', null)
        .eq('is_archived', false)
        .limit(300)
      // Drop any org that is not part of this firing. Without this, a firm
      // abroad would be reminded at India's 8 AM as well as its own.
      return (tasks ?? []).filter(t => scope.includes((t as any).org_id as string))
    })

    // Batch-fetch overdue prefs for all unique users in escalation tasks
    const escalationPrefsMap = await step.run('fetch-escalation-prefs', async () => {
      const userIds = [...new Set(escalationTasks.flatMap((t: any) => [
        (t.assignee as any)?.id, (t.creator as any)?.id, (t.approver as any)?.id,
      ].filter(Boolean)))]
      if (!userIds.length) return {} as Record<string, { via_email: boolean }>
      const { data } = await admin.from('notification_preferences')
        .select('user_id, via_email')
        .in('user_id', userIds)
        .eq('event_type', 'task_overdue')
      const map: Record<string, { via_email: boolean }> = {}
      for (const p of data ?? []) map[p.user_id] = { via_email: p.via_email }
      return map
    })

    let escalationCount = 0
    for (const task of escalationTasks) {
      await step.run(`escalate-${task.id}`, async () => {
        const assignee = task.assignee as any
        const creator  = (task as any).creator as any
        const approver = (task as any).approver as any

        // Notify the task's creator and approver only (assignee is notified separately below)
        const seenIds = new Set<string>()
        if (assignee?.id) seenIds.add(assignee.id)
        const stakeholders: Array<{ id: string; name: string; email: string }> = []

        const addStakeholder = (u: any) => {
          if (!u?.id || !u?.email || seenIds.has(u.id)) return
          seenIds.add(u.id)
          stakeholders.push(u)
        }
        addStakeholder(creator)
        addStakeholder(approver)

        for (const recipient of stakeholders) {
          const recipientPrefs = escalationPrefsMap[recipient.id] ?? null
          if ((recipientPrefs?.via_email ?? true) === false) continue

          const orgMode = await getOrgNotifMode((task as any).org_id)
          if (orgMode === 'digest') {
            await queueNotification({
              orgId: (task as any).org_id, userId: recipient.id, userEmail: recipient.email,
              eventType: 'escalation_alert',
              subject: `Overdue: "${task.title}" (assigned to ${assignee?.name ?? 'team member'})`,
            })
            escalationCount++
            continue
          }

          if (!(await acquireEmailSlot(recipient.id, `escalation_${task.id}`))) continue
          await sendEscalationEmail({
            to:           recipient.email,
            managerName:  recipient.name,
            assigneeName: assignee?.name ?? 'Team member',
            taskId:       task.id,
            taskTitle:    task.title,
            dueDate:      task.due_date as string,
            daysOverdue:  1,
            orgName:      (task.org as any)?.name ?? '',
            projectName:  (task.project as any)?.name ?? null,
            projectId:    task.project_id,
          })
          escalationCount++
        }

        // Also notify the assignee directly that their task has been escalated
        const assigneeEscPrefs = escalationPrefsMap[assignee?.id] ?? null
        if ((assigneeEscPrefs?.via_email ?? true) && assignee?.email) {
          const assigneeOrgMode = await getOrgNotifMode((task as any).org_id)
          if (assigneeOrgMode === 'digest') {
            await queueNotification({
              orgId:     (task as any).org_id,
              userId:    assignee.id,
              userEmail: assignee.email,
              eventType: 'escalation_alert',
              subject:   `Your task "${task.title}" is overdue and has been escalated to your manager`,
            })
          } else if (await acquireEmailSlot(assignee.id, `escalation_assignee_${task.id}`)) {
            await sendEscalationEmail({
              to:           assignee.email,
              managerName:  'Your manager',
              assigneeName: assignee.name ?? 'You',
              taskId:       task.id,
              taskTitle:    task.title,
              dueDate:      task.due_date as string,
              daysOverdue:  1,
              orgName:      (task.org as any)?.name ?? '',
              projectName:  (task.project as any)?.name ?? null,
              projectId:    task.project_id,
            })
          }
        }
      })
    }

    // ── Step 3: General overdue → WhatsApp ping to assignee ──────────────
    const overdueTasks = await step.run('fetch-overdue-tasks', async () => {
      let q = admin.from('tasks')
        .select(`
          id, title, due_date, project_id, org_id,
          assignee:users!tasks_assignee_id_fkey(id, name, email, phone_number, whatsapp_opted_in),
          project:projects(name),
          org:organisations!inner(name)
        `)
      if (scope.onlyOrgIds) q = q.in('org_id', scope.onlyOrgIds)

      const { data: tasks } = await q
        .in('status', ['todo', 'pending_senior', 'pending_client', 'in_progress'])
        .lt('due_date', today)
        .not('assignee_id', 'is', null)
        .eq('is_archived', false)
        .limit(200)
      // Drop any org that is not part of this firing. Without this, a firm
      // abroad would be reminded at India's 8 AM as well as its own.
      return (tasks ?? []).filter(t => scope.includes((t as any).org_id as string))
    })

    // Batch-fetch WhatsApp prefs for all unique overdue assignees
    const overduePrefsMap = await step.run('fetch-overdue-prefs', async () => {
      const userIds = [...new Set(overdueTasks.map((t: any) => (t.assignee as any)?.id).filter(Boolean))]
      if (!userIds.length) return {} as Record<string, { via_whatsapp: boolean }>
      const { data } = await admin.from('notification_preferences')
        .select('user_id, via_whatsapp')
        .in('user_id', userIds)
        .eq('event_type', 'task_overdue')
      const map: Record<string, { via_whatsapp: boolean }> = {}
      for (const p of data ?? []) map[p.user_id] = { via_whatsapp: p.via_whatsapp }
      return map
    })

    let overdueCount = 0
    for (const task of overdueTasks) {
      await step.run(`overdue-wa-${task.id}`, async () => {
        const assignee = task.assignee as any
        if (!assignee) return

        const prefs = overduePrefsMap[assignee.id] ?? null

        if ((prefs?.via_whatsapp ?? false) && assignee.whatsapp_opted_in && assignee.phone_number) {
          await waTaskOverdue({
            phone:        assignee.phone_number,
            assigneeName: assignee.name,
            taskTitle:    task.title,
            dueDate:      task.due_date as string,
            taskId:       task.id,
            projectId:    task.project_id,
          })
          overdueCount++
        }
      })
    }

    // ── Step 4: Morning digest for approvers — pending approval tasks ────────
    const approverDigestCount = await step.run('approver-morning-digest', async () => {
      // Find all tasks pending approval, grouped by approver
      let q = admin.from('tasks')
        .select(`
          id, title, due_date, project_id, org_id,
          approver_id,
          approver:users!tasks_approver_id_fkey(id, name, email),
          assignee:users!tasks_assignee_id_fkey(id, name),
          org:organisations!inner(name)
        `)
      if (scope.onlyOrgIds) q = q.in('org_id', scope.onlyOrgIds)

      const { data: pendingTasks } = await q
        .eq('status', 'in_review')
        .eq('approval_status', 'pending')
        .not('approver_id', 'is', null)
        .eq('is_archived', false)
        .limit(500)

      const scopedPending = (pendingTasks ?? []).filter(
        t => scope.includes((t as any).org_id as string))
      if (scopedPending.length === 0) return 0

      // Group by approver
      const byApprover = new Map<string, { approver: any; tasks: any[] }>()
      for (const t of scopedPending) {
        const approver = (t as any).approver as any
        if (!approver?.email) continue
        const key = approver.id
        if (!byApprover.has(key)) byApprover.set(key, { approver, tasks: [] })
        byApprover.get(key)!.tasks.push(t)
      }

      // Batch-fetch approver prefs in one query
      const approverIds = [...byApprover.keys()]
      const approverPrefsMap: Record<string, boolean> = {}
      if (approverIds.length > 0) {
        const { data: approverPrefsRows } = await admin.from('notification_preferences')
          .select('user_id, via_email')
          .in('user_id', approverIds)
          .eq('event_type', 'task_approved')
        for (const p of approverPrefsRows ?? []) approverPrefsMap[p.user_id] = p.via_email
      }

      let sent = 0
      for (const { approver, tasks } of byApprover.values()) {
        const approverEmailPref = approverPrefsMap[approver.id] ?? true
        if (approverEmailPref === false) continue

        const approverOrgId = (tasks[0] as any)?.org_id as string | undefined
        if (!approverOrgId) continue  // no org context, skip digest
        const approverOrgMode = await getOrgNotifMode(approverOrgId)

        if (approverOrgMode === 'digest' && approverOrgId) {
          // Queue each pending-approval task as a separate digest item so they're
          // consolidated into the approver's next digest email (grouped by event type).
          for (const t of tasks) {
            await queueNotification({
              orgId:     approverOrgId,
              userId:    approver.id,
              userEmail: approver.email,
              eventType: 'approval_requested',
              subject:   `"${t.title}" is awaiting your review (submitted by ${(t.assignee as any)?.name ?? 'a team member'})`,
            })
          }
          sent++
          continue
        }

        // Immediate mode — send a single approval-summary email listing all pending tasks
        if (!(await acquireEmailSlot(approver.id, 'approver_digest'))) continue
        await sendApprovalDigestEmail({
          to:           approver.email,
          approverName: approver.name,
          orgName:      (tasks[0].org as any)?.name ?? '',
          tasks: tasks.map(t => ({
            taskId:       t.id,
            taskTitle:    t.title,
            assigneeName: (t.assignee as any)?.name ?? 'Team member',
            dueDate:      t.due_date ?? null,
            projectId:    t.project_id,
          })),
        })
        sent++
      }
      return sent
    })

    return { due_soon_count: dueSoonCount, escalation_count: escalationCount, overdue_wa_count: overdueCount, approver_digest_count: approverDigestCount }
  }
)
