import { createClient }      from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }  from '@/lib/supabase/admin'
import { NextResponse }       from 'next/server'
import type { NextRequest }   from 'next/server'
import { getApiOrgMembership } from '@/lib/supabase/apiActiveOrg'
import { generateText, aiEnabled, parseJsonish } from '@/lib/ai/openai'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role, organisations(name)')
  if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })

  if (!aiEnabled()) return NextResponse.json({ error: 'AI is not switched on for this deployment.' }, { status: 503 })

  const { taskId } = await req.json()
  if (!taskId) return NextResponse.json({ error: 'taskId required' }, { status: 400 })

  const admin = createAdminClient()
  const { data: task } = await admin.from('tasks')
    .select('id, title, due_date, client_id, clients(id, name)')
    .eq('id', taskId).eq('org_id', mb.org_id).maybeSingle()

  if (!task) return NextResponse.json({ error: 'Task not found' }, { status: 404 })

  const clientName = (task as any).clients?.name ?? 'the client'
  const orgName    = (mb.organisations as any)?.name ?? 'our firm'
  const dueStr     = task.due_date ?? 'soon'

  const result = await generateText({
    instructions: `You are an assistant for an Indian CA/CPA accounting firm called "${orgName}". Respond with valid JSON only -- no prose, no code fence.`,
    prompt: `Draft a polite but firm follow-up message to the client "${clientName}" asking them to provide documents needed for the task: "${task.title}" (due ${dueStr}).

Write TWO versions — one for email (2-3 short paragraphs, professional) and one for WhatsApp (3-4 sentences, friendly but direct).

Respond ONLY with valid JSON:
{"email":"...","whatsapp":"..."}`,
    // The old cap was 600, sized for two short messages. Reasoning tokens are
    // charged to the same budget, so that cap could be spent before a word of
    // the draft was written -- and the response would have come back
    // `incomplete` with an email cut off mid-sentence, which is worse than no
    // draft at all.
    maxOutputTokens: 3000,
  })

  // A failed draft is now a failure. Previously a provider error parsed to
  // `{email: '', whatsapp: ''}` and the panel opened an empty draft box with
  // copy buttons that would have put nothing on the clipboard.
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })

  const parsed = parseJsonish<any>(result.text)
  if (!parsed) return NextResponse.json({ email: result.text, whatsapp: '' })
  return NextResponse.json({ email: parsed.email ?? '', whatsapp: parsed.whatsapp ?? '' })
}
