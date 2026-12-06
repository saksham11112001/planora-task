/**
 * The one way the app sends a write of any kind.
 *
 * lib/tasks/mutate.ts did this for tasks and removed a whole class of bug:
 * optimistic updates with no way back, failures nobody surfaced, and `fetch`
 * rejecting on a dropped connection so the rollback never ran. The same
 * failures exist outside tasks — in compliance settings, client onboarding,
 * client groups and complaints — so the core lives here and anything can use
 * it.
 *
 * Counting across the client code: 213 mutating requests outside the task
 * routes, of which 66 could be killed outright by a network blip.
 *
 * Rules this enforces, which hand-written call sites kept getting wrong:
 *
 *   1. It never throws. `fetch` REJECTS when the connection drops; a bare
 *      `await fetch(...)` therefore skips every line after it, including the
 *      rollback and the error message. The edit then sits on screen looking
 *      saved.
 *   2. A failure runs the caller's rollback before anything else.
 *   3. The message is the SERVER'S. "Failed to save" throws away the only
 *      part that tells somebody what to do next.
 */
import { safeFetchJson } from './safeFetch.ts'
import { toast } from '../../store/appStore.ts'

export interface MutateOptions {
  /** Undo the optimistic update. Runs on any failure, network included. */
  rollback?: () => void
  /** Suppress the toast — for batch callers that report once at the end. */
  silent?: boolean
  /**
   * Extra context only the caller knows, PREPENDED to whatever went wrong —
   * e.g. "Subtasks are done, but the task could not be closed."
   *
   * It does not replace the reason. An earlier version of this treated it as
   * a fallback for when the server said nothing, which never happened:
   * safeFetchJson always produces a message, so the option was dead code and
   * the caller's context was silently thrown away. Composing gives one toast
   * with everything in it — the context and "Blocked by: GST filing".
   */
  context?: string
  /** Injected in tests so behaviour can be checked without a network. */
  fetchImpl?: typeof fetch
  /** Injected in tests so the message can be asserted without a toast store. */
  notifyError?: (message: string) => void
}

export interface MutateResult<T = Record<string, unknown>> {
  ok: boolean
  data?: T
  error?: string
  /** The API's own `code`, for callers that must branch on the reason. */
  code?: string
  status?: number
}

/**
 * Join the caller's context to the reason, without doubling up punctuation or
 * repeating the reason when the context already contains it.
 */
export function composeFailure(context: string | undefined, reason: string): string {
  const r = reason.trim()
  const c = context?.trim()
  if (!c) return r || 'Could not save that change.'
  if (!r) return c
  if (c.toLowerCase().includes(r.toLowerCase())) return c
  return /[.!?]$/.test(c) ? `${c} ${r}` : `${c}. ${r}`
}

/** POST / PATCH / PUT / DELETE a JSON endpoint and always come back with a result. */
export async function mutateJson<T = Record<string, unknown>>(
  url: string,
  init: { method: 'POST' | 'PATCH' | 'PUT' | 'DELETE'; body?: unknown },
  opts: MutateOptions = {},
): Promise<MutateResult<T>> {
  const notify = opts.notifyError ?? toast.error
  const res = await safeFetchJson<T>(url, {
    method: init.method,
    ...(init.body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(init.body),
    }),
  }, opts.fetchImpl ?? fetch)

  if (!res.ok) {
    opts.rollback?.()
    const message = composeFailure(opts.context, res.error)
    if (!opts.silent) notify(message)
    return { ok: false, error: message, code: res.code, status: res.status }
  }
  return { ok: true, data: res.data }
}

export interface BatchOutcome<Id> {
  ok: boolean
  succeeded: Id[]
  failed: Id[]
  /** One real reason, taken from the first failure. */
  reason?: string
}

/**
 * Run the same write over many items and report ONCE.
 *
 * Batch call sites in this codebase failed in three distinct ways, all of
 * which this prevents:
 *
 *   - `Promise.all(ids.map(fetch))` with the results discarded, then a toast
 *     announcing every item as done.
 *   - `Promise.allSettled` counting only `status === 'rejected'` — but an HTTP
 *     403 is a FULFILLED promise, so every refusal was counted as a success.
 *   - An optimistic update applied to every id regardless of which ones
 *     actually failed.
 *
 * The caller gets back exactly which ids succeeded, so it can put only the
 * failed ones back.
 */
export async function mutateMany<Id>(
  ids: Id[],
  run: (id: Id) => Promise<MutateResult<unknown>>,
): Promise<BatchOutcome<Id>> {
  const results = await Promise.all(ids.map(run))
  const succeeded = ids.filter((_, i) => results[i].ok)
  const failed    = ids.filter((_, i) => !results[i].ok)
  return {
    ok: failed.length === 0,
    succeeded,
    failed,
    reason: results.find(r => !r.ok)?.error,
  }
}

/**
 * "4 of 7 saved. <reason>" — a sentence that says how bad it is and why.
 *
 * Returns '' when everything succeeded, so the caller can show its own
 * success message instead.
 */
export function batchFailureMessage(
  outcome: BatchOutcome<unknown>,
  noun = 'item',
): string {
  if (outcome.ok) return ''
  const total  = outcome.succeeded.length + outcome.failed.length
  const plural = outcome.failed.length === 1 ? noun : `${noun}s`
  const head = outcome.succeeded.length === 0
    ? `${outcome.failed.length} ${plural} could not be saved.`
    : `${outcome.succeeded.length} of ${total} saved; ${outcome.failed.length} failed.`
  return outcome.reason ? `${head} ${outcome.reason}` : head
}
