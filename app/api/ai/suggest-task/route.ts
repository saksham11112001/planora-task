import { createClient }   from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { NextResponse }    from 'next/server'
import type { NextRequest } from 'next/server'
import { generateText, aiEnabled, parseJsonish } from '@/lib/ai/openai'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  if (!aiEnabled()) return NextResponse.json({ error: 'AI is not switched on for this deployment.' }, { status: 503 })

  const { title, projectName, clientName } = await req.json()
  if (!title?.trim()) return NextResponse.json({ error: 'Title required' }, { status: 400 })

  const context = [
    projectName && `Project: ${projectName}`,
    clientName  && `Client: ${clientName}`,
  ].filter(Boolean).join('\n')

  const result = await generateText({
    instructions: 'You are a task management assistant for Indian CA/CPA accounting firms. Respond with valid JSON only — no prose, no code fence.',
    prompt: `Given a task title, suggest:
1. A concise description (2–3 sentences, plain prose, under 70 words)
2. The best priority: low | medium | high | urgent
3. A suggested recurring frequency (if the task sounds periodic) — one of: daily | weekly | bi_weekly | monthly | quarterly | annual — or null if one-time
4. Up to 4 suggested subtask titles (short, actionable — empty array if none make sense)

Respond with ONLY valid JSON in this exact shape:
{"description":"...","priority":"medium","frequency":null,"subtasks":["...","..."]}

Task title: "${title}"
${context}`,
    maxOutputTokens: 2000,
  })

  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })

  const parsed = parseJsonish<any>(result.text)
  // The fallback is kept deliberately: this endpoint asks for JSON in prose,
  // so a model that answers in prose is a real outcome rather than an error,
  // and the description is the field that matters most. Worth replacing with a
  // json_schema response format separately -- that would remove this branch
  // rather than paper over it.
  if (!parsed) {
    return NextResponse.json({ description: result.text, priority: 'medium', frequency: null, subtasks: [] })
  }

  return NextResponse.json({
    description: parsed.description ?? '',
    priority:    ['low','medium','high','urgent'].includes(parsed.priority) ? parsed.priority : 'medium',
    frequency:   parsed.frequency ?? null,
    subtasks:    Array.isArray(parsed.subtasks) ? parsed.subtasks.slice(0, 4) : [],
  })
}
