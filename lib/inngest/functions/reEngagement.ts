import { inngest }          from '../client'
import { createAdminClient } from '@/lib/supabase/admin'
import { sendReEngagementEmail } from '@/lib/email/send'
import { acquireEmailSlot }  from '@/lib/email/gate'
import { localCronTriggers, orgScopeAtLocalTime } from '../orgClock'

/**
 * Runs daily at 11:30 AM in each org's own timezone.
 * Finds users who have not logged in for exactly 7 days (±12 h window)
 * and have at least one active org membership. Sends a re-engagement email
 * including their overdue task and pending approval counts.
 */
export const reEngagement = inngest.createFunction(
  { id: 're-engagement', name: 'Re-engagement — 7-day inactive users', concurrency: { limit: 1 } },
  // 11:30 local — moved off 10:00, where it ran alongside the MSME reminder
  // pass. The stagger holds in every zone, since every job shifted together.
  localCronTriggers(11, 30),
  async () => {
    const admin  = createAdminClient()
    const now    = new Date()

    // Whose 11:30 is it? One trigger per timezone, so most runs do nothing.
    //
    // This job is keyed on USERS, not orgs — it finds people who have not
    // opened the product for a week. A user has no timezone of their own, so
    // the org they belong to decides which firing is theirs; that membership
    // is resolved inside the loop below and the check happens there.
    const scope = await orgScopeAtLocalTime(admin, 11, 30)
    if (!scope) return { sent: 0, skipped: 'no country at 11:30 local' }
    if (scope.onlyOrgIds?.length === 0) return { sent: 0, skipped: `no orgs in ${scope.countries.join(',')}` }


    // 7-day inactivity window: last seen between 7 and 8 days ago
    const from8d = new Date(now.getTime() - 8 * 86400000).toISOString()
    const from7d = new Date(now.getTime() - 7 * 86400000).toISOString()

    // Reads users.last_seen_at, written by /api/heartbeat.
    //
    // This used to filter on users.last_sign_in_at — a column no migration
    // creates and no code writes. The query matched nothing every single day,
    // so this email had never reached a single user despite the function
    // running on schedule and reporting success.
    //
    // last_seen_at is also the better signal: sessions here are long-lived, so
    // a sign-in timestamp would say nothing about whether someone has opened
    // the product in the last week.
    const { data: inactiveUsers } = await admin
      .from('users')
      .select('id, email, name, last_seen_at')
      .gte('last_seen_at', from8d)
      .lt('last_seen_at', from7d)
      .limit(500)

    if (!inactiveUsers?.length) return { sent: 0 }

    let sent = 0
    for (const u of inactiveUsers) {
      if (!u.email) continue

      // Must be an active org member
      const { data: mb } = await admin.from('org_members')
        .select('org_id, organisations(name)')
        .eq('user_id', u.id).eq('is_active', true)
        .limit(1).maybeSingle()
      if (!mb) continue

      const orgId   = mb.org_id
      const orgName = (mb.organisations as any)?.name ?? 'your workspace'

      // Not this firing's org — this user gets their own 11:30.
      if (!scope.includes(orgId as string)) continue

      // "Overdue" on the org's own calendar. This was todayStr(), which reads
      // the HOST clock — UTC on serverless, not IST — and only matched India's
      // date because 11:30 IST is 06:00 UTC, the same calendar day. An org with
      // no locale row still resolves to India inside todayFor().
      const orgToday = scope.todayFor(orgId as string)

      // Count overdue tasks assigned to user
      const { count: overdueCount } = await admin.from('tasks')
        .select('*', { count: 'exact', head: true })
        .eq('org_id', orgId).eq('assignee_id', u.id)
        .in('status', ['todo', 'pending_senior', 'pending_client', 'in_progress']).lt('due_date', orgToday)

      // Count tasks pending their approval
      const { count: pendingCount } = await admin.from('tasks')
        .select('*', { count: 'exact', head: true })
        .eq('org_id', orgId).eq('approver_id', u.id)
        .eq('approval_status', 'pending')

      if (!(await acquireEmailSlot(u.id, 're_engagement'))) continue

      try {
        await sendReEngagementEmail({
          to:           u.email,
          userName:     u.name ?? u.email.split('@')[0],
          orgName,
          daysSince:    7,
          overdueCount: overdueCount ?? 0,
          pendingCount: pendingCount ?? 0,
        })
        sent++
      } catch (e) {
        console.error('[re-engagement] Failed for user', u.id, e)
      }
    }

    return { sent }
  }
)
