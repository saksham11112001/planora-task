import { createClient }    from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { NextResponse }    from 'next/server'
import type { NextRequest } from 'next/server'
import { generateText, aiEnabled } from '@/lib/ai/openai'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const { title, projectName, clientName } = await req.json()
  if (!title?.trim()) return NextResponse.json({ error: 'Title required' }, { status: 400 })

  if (!aiEnabled()) return NextResponse.json({ error: 'AI is not switched on for this deployment.' }, { status: 503 })

  const context = [
    projectName && `Project: ${projectName}`,
    clientName  && `Client: ${clientName}`,
  ].filter(Boolean).join('\n')

  const result = await generateText({
    instructions: 'You write task descriptions for a project management tool used by Indian CA and accounting firms. Plain professional prose only — never bullet points, headers or preamble. Reply with the description and nothing else.',
    prompt: `Task title: "${title}"
${context}

Write 2-4 sentences that explain what needs to be done and include 1-2 clear acceptance criteria. Professional, actionable, plain prose only — no bullet points or headers. Keep it under 80 words.`,
    // Not 400. Reasoning tokens come out of this same budget, so a cap sized
    // for the prose alone can be spent entirely on thinking and return nothing
    // at all. Length is held by the prompt ("under 80 words"), not by this.
    maxOutputTokens: 2000,
  })

  // Reported as a failure rather than as an empty success. The old code read
  // `data.content?.[0]?.text ?? ''` with no res.ok check, so a rate limit, a
  // refusal or an outage all came back as a 200 carrying an empty string --
  // and the caller could not tell that apart from a model with nothing to say.
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })

  return NextResponse.json({ description: result.text })
}
