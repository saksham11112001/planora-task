/**
 * One place that knows we talk to OpenAI.
 *
 * Five routes used to each build their own request to a model provider, four
 * of them by hand-writing the same raw `fetch` four times. That duplication is
 * why all four shared the same two faults (below), so the fix is one module
 * rather than four corrections.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 * ----------------------------------
 * It does not wrap tool calling. The assistant route needs the tool-call
 * shape, the strict schemas and the usage block, and hiding those behind a
 * helper would make the one security-critical call site harder to read, not
 * easier. This covers the plain "give me some prose" calls only.
 */
import OpenAI from 'openai'

/**
 * Read at call time, never at module scope.
 *
 * Next evaluates module scope during the build, so a key captured there is the
 * BUILD's environment, not the running deployment's. That is a genuinely
 * horrible failure to debug: the feature works locally and is off in
 * production for no visible reason.
 */
export function aiKey(): string | undefined {
  const k = process.env.OPENAI_API_KEY
  return k && k.trim() ? k.trim() : undefined
}

export function aiEnabled(): boolean {
  return !!aiKey()
}

/**
 * The model for work where being wrong matters — reading an instruction and
 * filling in a form. Overridable without a deploy, because which model is
 * current changes faster than this code does, and because the right
 * cost/accuracy trade is the firm's to make, not this file's.
 */
export function smartModel(): string {
  return process.env.OPENAI_MODEL?.trim() || 'gpt-6.2-sol'
}

/** The model for prose nobody acts on directly: a draft, a summary, a hint. */
export function fastModel(): string {
  return process.env.OPENAI_MODEL_FAST?.trim() || 'gpt-6-luna'
}

export function openaiClient(apiKey: string): OpenAI {
  // Retries are the SDK's own, and they matter here: a 429 or a 503 from the
  // provider is routine and transient, and every one of these call sites used
  // to turn it into a blank answer presented as a real one.
  return new OpenAI({ apiKey, maxRetries: 2, timeout: 60_000 })
}

export type TextResult =
  | { ok: true;  text: string }
  | { ok: false; status: number; error: string }

export interface TextOptions {
  prompt: string
  /** Stable guidance. Kept separate from `prompt` so prompt caching can reuse it. */
  instructions?: string
  model?: string
  /**
   * Ceiling on EVERYTHING the model emits, reasoning included.
   *
   * This is the trap that the old code would have walked straight into. These
   * four routes capped output at 200-600 tokens, which was right for a
   * non-reasoning model and is not right now: reasoning tokens are charged to
   * this same budget, so a tight cap can be spent entirely on thinking and
   * return a `status: 'incomplete'` response with no visible text at all.
   * Prose length is controlled by the prompt ("under 80 words"), not by this.
   */
  maxOutputTokens?: number
  /**
   * 'low' rather than 'none' or 'minimal'. Those would be cheaper and are
   * plausibly right for prose, but per-model support for each value varies and
   * an unsupported value is a 400. Not worth a hard failure to save a fraction
   * of a cent; revisit per model against the reasoning guide.
   */
  effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high'
}

/**
 * Ask for prose. Never throws, and never reports success without text.
 *
 * The four routes this replaces each did:
 *
 *     const res  = await fetch('https://api.anthropic.com/v1/messages', ...)
 *     const data = await res.json()
 *     const text = data.content?.[0]?.text?.trim() ?? ''
 *     return NextResponse.json({ description: text })
 *
 * Two faults in four lines, both of which this removes:
 *
 *   - No `res.ok` check. A provider error is valid JSON with no `content`, so
 *     `?? ''` turned every refusal, rate limit and outage into a 200 carrying
 *     an empty string. The UI then showed an empty box with no error — the
 *     caller could not tell a failure from a model that had nothing to say.
 *   - No try/catch. `fetch` REJECTS on a network-level failure and `res.json()`
 *     throws on an HTML error page, so either one escaped the handler as an
 *     unhandled rejection and became an opaque 500.
 */
export async function generateText(opts: TextOptions): Promise<TextResult> {
  const apiKey = aiKey()
  if (!apiKey) {
    return { ok: false, status: 503, error: 'AI is not switched on for this deployment.' }
  }

  try {
    const response = await openaiClient(apiKey).responses.create({
      model: opts.model ?? fastModel(),
      ...(opts.instructions ? { instructions: opts.instructions } : {}),
      input: opts.prompt,
      max_output_tokens: opts.maxOutputTokens ?? 2000,
      reasoning: { effort: opts.effort ?? 'low' },
    })

    // Ran out of room, or was stopped. Either way the text on hand may be cut
    // off mid-sentence, and a truncated client message is worse than none.
    if (response.status === 'incomplete') {
      console.error('[ai] response incomplete', { reason: response.incomplete_details?.reason })
      return { ok: false, status: 502, error: 'The AI did not finish. Try again, or write it by hand.' }
    }

    const text = (response.output_text ?? '').trim()
    if (!text) {
      // Includes a refusal, which arrives as a `refusal` content part and so
      // leaves output_text empty. Reported as a failure rather than as an
      // empty success, which is the whole point of this function.
      console.error('[ai] empty output', { status: response.status })
      return { ok: false, status: 502, error: 'The AI returned nothing. Try again.' }
    }
    return { ok: true, text }
  } catch (err: any) {
    // Never pass the provider's own message on: it can carry request details,
    // and it means nothing to someone running a CA practice.
    console.error('[ai] call failed', { status: err?.status, name: err?.name, message: err?.message })
    const busy = err?.status === 429 || err?.status === 503 || err?.status === 529
    return {
      ok: false,
      status: 503,
      error: busy
        ? 'The AI is busy right now. Try again in a moment.'
        : 'The AI could not be reached. Nothing has been changed.',
    }
  }
}

/**
 * The same, for the two routes that ask for JSON in the prose.
 *
 * Kept as parse-with-fallback rather than switched to a structured-output
 * schema, because that would change what these endpoints return and this
 * change is a provider swap. Worth doing separately: `text.format` with a
 * json_schema would remove the fallback branch entirely.
 */
export function parseJsonish<T>(text: string): T | null {
  try { return JSON.parse(text) as T } catch { /* fall through */ }
  // Models wrap JSON in a fenced block often enough to be worth one retry.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced) {
    try { return JSON.parse(fenced[1]) as T } catch { /* fall through */ }
  }
  const braced = text.match(/\{[\s\S]*\}/)
  if (braced) {
    try { return JSON.parse(braced[0]) as T } catch { /* fall through */ }
  }
  return null
}
