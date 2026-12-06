/**
 * The one way the app saves a change to a task.
 *
 * WHY THIS EXISTS
 * ---------------
 * There were 79 hand-written `PATCH` call sites across the task screens and no
 * shared helper, so each screen had its own idea of what "save" means. They
 * disagreed, and the disagreement is what users experienced as the app being
 * unreliable:
 *
 *   TaskDetailPanel.patch()      optimistic, rolls back, tells you
 *   MyTasksView.patchTaskField() optimistic, rolls back, tells you
 *   ProjectView.patchTaskInline() optimistic, and that is all
 *
 * On the project board every inline edit went through the third one. It showed
 * the new value, fired the request, and never looked at the answer. A refusal
 * or a dropped connection left the change on screen until something refetched
 * and silently put the old value back. The same edit on My Tasks reported the
 * error properly. Same action, different screen, different outcome.
 *
 * Three further holes this closes:
 *
 *   - `fetch` REJECTS on a dropped connection rather than returning a non-OK
 *     response, so a bare `await fetch(...)` throws straight past the rollback
 *     and the error toast. Every one of the three helpers above had this hole,
 *     which on patchy mobile data is the common case. safeFetchJson never
 *     throws, so that cannot happen here.
 *
 *   - The server may write some fields and refuse others. It now returns
 *     `refused` for the rest; a partial save must say so rather than flash
 *     "Saved".
 *
 *   - The server makes implicit changes of its own (clearing approval_status
 *     on reopen, auto-completing a parent). Callers that ignored the response
 *     body drifted out of step with the row until the next refetch.
 */
import { safeFetchJson } from '../http/safeFetch.ts'
import { composeFailure } from '../http/mutate.ts'
import { refusedFieldsMessage } from './editableFields.ts'
import { toast } from '../../store/appStore.ts'

export interface SaveTaskOptions {
  /**
   * Undo the optimistic update. Called on any failure, including a dropped
   * connection — which is exactly the case the old code missed.
   */
  rollback?: () => void
  /**
   * Suppress the toast. For bulk operations that count failures and report
   * once, instead of firing one toast per task.
   */
  silent?: boolean
  /** Extra context only the caller knows, prepended to whatever went wrong. */
  context?: string
  /** Injected in tests so behaviour can be checked without a network. */
  fetchImpl?: typeof fetch
  /** Injected in tests so the message can be asserted without a toast store. */
  notifyError?: (message: string) => void
}

export interface SaveTaskResult<T = Record<string, unknown>> {
  ok: boolean
  /** The updated row as the server sees it, including its own implicit writes. */
  data?: T
  error?: string
  /** The API's own `code`, for callers that must branch on the reason. */
  code?: string
  status?: number
  /** Fields the server would not write. Empty on a clean save. */
  refused: string[]
}

type TaskResponse<T> = { data?: T; refused?: string[] }

/**
 * Save a partial change to one task.
 *
 * Never throws. The caller applies its optimistic update first and passes a
 * `rollback` that undoes it; this decides whether to run it.
 */
export async function saveTask<T = Record<string, unknown>>(
  taskId: string,
  fields: Record<string, unknown>,
  opts: SaveTaskOptions = {},
): Promise<SaveTaskResult<T>> {
  const notify = opts.notifyError ?? toast.error
  const res = await safeFetchJson<TaskResponse<T>>(`/api/tasks/${taskId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fields),
  }, opts.fetchImpl ?? fetch)

  if (!res.ok) {
    opts.rollback?.()
    const message = composeFailure(opts.context, res.error)
    if (!opts.silent) notify(message)
    return { ok: false, error: message, code: res.code, status: res.status, refused: [] }
  }

  const refused = Array.isArray(res.data?.refused) ? res.data.refused : []
  if (refused.length && !opts.silent) {
    // The rest of the change did save, so this is not a rollback — but the
    // user must not be told "Saved" over a field that was thrown away.
    notify(refusedFieldsMessage(refused))
  }

  return { ok: true, data: res.data?.data, refused }
}

/**
 * Move a task to Trash.
 *
 * A soft delete: the row keeps a 30-day grace period. Whether it can be
 * restored from the UI depends on the org's plan, which is why the callers
 * still confirm first.
 */
export async function removeTask(
  taskId: string,
  opts: SaveTaskOptions = {},
): Promise<SaveTaskResult> {
  const notify = opts.notifyError ?? toast.error
  const res = await safeFetchJson<TaskResponse<Record<string, unknown>>>(
    `/api/tasks/${taskId}`, { method: 'DELETE' }, opts.fetchImpl ?? fetch,
  )
  if (!res.ok) {
    opts.rollback?.()
    // No default context here: "Could not delete that task. You cannot delete
    // this task" says the same thing twice. The server's reason stands alone.
    const message = composeFailure(opts.context, res.error)
    if (!opts.silent) notify(message)
    return { ok: false, error: message, refused: [] }
  }
  return { ok: true, refused: [] }
}

/**
 * Apply the same change to many tasks and report once.
 *
 * Bulk actions previously fired N requests and either ignored every answer or
 * produced N toasts. This reports a single honest line: how many saved, and
 * why the rest did not.
 */
export async function saveManyTasks(
  taskIds: string[],
  fields: Record<string, unknown>,
  opts: { rollback?: () => void; fetchImpl?: typeof fetch; notifyError?: (m: string) => void } = {},
): Promise<{ ok: boolean; savedIds: string[]; failedIds: string[] }> {
  const results = await Promise.all(
    taskIds.map(id => saveTask(id, fields, { silent: true, fetchImpl: opts.fetchImpl })),
  )
  const savedIds  = taskIds.filter((_, i) => results[i].ok)
  const failedIds = taskIds.filter((_, i) => !results[i].ok)

  if (failedIds.length) {
    opts.rollback?.()
    // One distinct reason is far more useful than "3 failed".
    const reason = results.find(r => !r.ok)?.error ?? 'Some changes could not be saved.'
    ;(opts.notifyError ?? toast.error)(
      failedIds.length === taskIds.length
        ? reason
        : `${savedIds.length} of ${taskIds.length} saved. ${reason}`,
    )
  }
  return { ok: failedIds.length === 0, savedIds, failedIds }
}
