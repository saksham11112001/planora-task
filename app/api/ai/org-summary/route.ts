import { createClient }      from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }  from '@/lib/supabase/admin'
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { todayStr }            from '@/lib/utils/format'
import { generateText, aiEnabled } from '@/lib/ai/openai'

export async function GET(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role, organisations(name), users(name)')
  if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })
  if (!['owner', 'admin'].includes(mb.role))
    return NextResponse.json({ error: 'Admin only' }, { status: 403 })

  if (!aiEnabled()) return NextResponse.json({ error: 'AI is not switched on for this deployment.' }, { status: 503 })

  const admin  = createAdminClient()
  const orgId  = mb.org_id
  const today  = todayStr()
  const from7  = new Date(Date.now() - 7 * 86400000).toISOString().split('T')[0]

  const [overdueRes, todayRes, inReviewRes, completedRes, riskRes] = await Promise.all([
    admin.from('tasks').select('*', { count: 'exact', head: true })
      .eq('org_id', orgId).neq('is_archived', true)
      .in('status', ['todo','pending_senior','pending_client','in_progress']).lt('due_date', today),
    admin.from('tasks').select('*', { count: 'exact', head: true })
      .eq('org_id', orgId).neq('is_archived', true)
      .in('status', ['todo','pending_senior','pending_client','in_progress']).eq('due_date', today),
    admin.from('tasks').select('*', { count: 'exact', head: true })
      .eq('org_id', orgId).eq('status', 'in_review').eq('approval_status', 'pending'),
    admin.from('tasks').select('*', { count: 'exact', head: true })
      .eq('org_id', orgId).eq('status', 'completed').gte('completed_at', from7),
    // clients with tasks due in next 7 days not yet started
    admin.from('tasks')
      .select('client_id, clients(name)', { count: 'exact' })
      .eq('org_id', orgId).eq('status', 'todo')
      .not('client_id', 'is', null)
      .gte('due_date', today)
      .lte('due_date', new Date(Date.now() + 7 * 86400000).toISOString().split('T')[0])
      .limit(5),
  ])

  const overdueCount    = overdueRes.count ?? 0
  const todayCount      = todayRes.count ?? 0
  const pendingApproval = inReviewRes.count ?? 0
  const completedWeek   = completedRes.count ?? 0
  const riskClients     = [...new Set((riskRes.data ?? []).map((t: any) => (t as any).clients?.name).filter(Boolean))].slice(0, 3)

  const orgName  = (mb.organisations as any)?.name ?? 'your org'
  const userName = (mb.users as any)?.name?.split(' ')[0] ?? 'there'

  const result = await generateText({
    instructions: `You are a smart assistant for an Indian CA firm called "${orgName}". Be concise, warm and actionable. Do not repeat numbers verbatim -- turn them into insight. No bullet points. Reply with the briefing and nothing else.`,
    prompt: `Write a 2-3 sentence daily briefing for ${userName} based on these stats:
- Overdue tasks: ${overdueCount}
- Due today: ${todayCount}
- Pending approvals: ${pendingApproval}
- Completed this week: ${completedWeek}
- Clients with tasks due in next 7 days (not started): ${riskClients.length > 0 ? riskClients.join(', ') : 'none'}`,
    // Was 200, which would not have survived a reasoning model: the thinking
    // alone can exceed it, leaving an `incomplete` response and a dashboard
    // card that silently never appears.
    maxOutputTokens: 1500,
  })

  // The card hides itself when there is no summary, which is the right
  // behaviour for a passive dashboard panel -- nobody asked for this, so a
  // failure should not become an error message on the dashboard. The status
  // code is still honest for anyone reading the network tab.
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })

  return NextResponse.json({ summary: result.text })
}
