# Why editing a task feels unreliable — audit, 5 Dec 2026

Scope: every client path that creates, edits or deletes a task, and the API
routes behind them. Measured, not guessed: counts below come from scanning the
tree, and each defect was traced to the line that causes it.

## The headline numbers

| Measure | Count |
|---|---|
| Mutating `fetch` calls to `/api/…` in client code | 256 |
| `PATCH` call sites alone | 79 |
| Shared helper they go through | **0** |
| Mutations that never look at the response | 10 confirmed on task paths |

The absence of a shared helper is the root cause of the inconsistency. Each
screen re-implements "save this change", and they disagree. The same edit is
reliable on one screen and silently lost on another.

Three reference implementations exist side by side:

| Site | Optimistic | Rolls back | Tells the user | Handles network error |
|---|---|---|---|---|
| `TaskDetailPanel.patch()` | yes | yes | yes | **no** |
| `MyTasksView.patchTaskField()` | yes | yes | yes | **no** |
| `ProjectView.patchTaskInline()` | yes | **no** | **no** | **no** |

---

## C1 — A pending edit is thrown away when the panel closes

`components/tasks/TaskDetailPanel.tsx:269`

```js
useEffect(() => {
  if (!task && saveTimerRef.current) {
    clearTimeout(saveTimerRef.current)   // discards the edit
    saveTimerRef.current = null
  }
}, [task])
```

Title and description save on a 600–800 ms debounce. Closing the panel inside
that window cancels the timer and the edit is gone, with no error and no
indication. `onBlur` covers clicking away, but **Escape calls `onClose()`
directly and never fires blur**.

So: type a title, press Escape straight away → lost. Wait a second, press
Escape → saved. Identical actions, different outcomes, decided by how fast the
user moved. This is the single biggest source of "sometimes it updates,
sometimes it doesn't".

## C2 — "Add to project" could never have worked

`app/api/tasks/[id]/route.ts:224` lists the fields a PATCH may write.
`project_id` is **not in it**, at any permission tier.

`TaskDetailPanel.tsx:383` sends `{ project_id }` and nothing else. Every field
is stripped, `updates` is empty, and the route returns
`400 Nothing to update`. The user clicks "Add to project" and is told
"Nothing to update".

## C3 — Fields outside your tier are dropped in silence

Same whitelist. A field the caller may not write is deleted from the payload and
the request still returns **200 with the task**. Nothing says a field was
refused.

A non-manager editing their own task has `start_date`, `frequency`,
`next_occurrence_date`, `is_recurring`, `sort_order` and `approval_status`
quietly removed. The panel shows "Saved ✓", the database is unchanged, and the
value reverts on the next load. Partial saves report as complete ones.

## C4 — Ten task mutations ignore their own result

No rollback, no message. The optimistic state stands until something else
refetches, then silently reverts.

| File | Line | What silently fails |
|---|---|---|
| `app/(app)/projects/[projectId]/ProjectView.tsx` | 287 | subtask status |
| | 303 | **every inline field edit on the board** |
| | 445 | bulk complete |
| `app/(app)/tasks/MyTasksView.tsx` | 627 | bulk status change |
| | 1663 | subtask tick |
| `components/tasks/TaskDetailPanel.tsx` | 1608 | subtask assignee cascade |
| `app/(app)/recurring/RecurringView.tsx` | 254 | subtask status |
| `app/(app)/compliance/ComplianceShell.tsx` | 236, 244, 252 | pause / resume compliance task |
| `app/(app)/compliance/CATasksView.tsx` | 234, 251 | bulk delete, bulk status |

## C5 — A dropped connection is invisible on the paths that matter most

`fetch` *rejects* on a dead connection rather than returning a non-OK response,
so a bare `await fetch(...)` with no `try` throws straight past the rollback and
the error toast. The edit stays on screen as though it saved.

Of 83 task-mutating fetches across the six main task files, 18 sit inside a
`try` block. The exposed 65 include **all three of the shared-ish helpers**
every inline edit flows through:

| Helper | File | Line |
|---|---|---|
| `patch()` | `components/tasks/TaskDetailPanel.tsx` | 296 |
| `patchTaskField()` | `app/(app)/tasks/MyTasksView.tsx` | 698 |
| `patchTaskInline()` | `app/(app)/projects/[projectId]/ProjectView.tsx` | 293 |

So the two helpers that otherwise handle failure correctly still lose the edit
silently when the connection drops — which on patchy mobile data is the common
case, not the rare one.

---

## Not fixed here — decisions that are yours, not mine

**Undo on delete is blocked by a paywall.** Deleting a task is a *soft* delete
with a 30-day grace period (`app/api/tasks/[id]/route.ts:399`), so the data to
undo a misclick is always there. But `POST /api/trash` returns **402** unless
the org is on a paid plan (`app/api/trash/route.ts:44`).

That makes an "Undo" button on the delete toast dishonest for free orgs, which
is why this audit keeps the confirmation prompt instead of replacing it with
undo. Letting an accidental delete be reversed for a few minutes on any plan is
a different product from browsable 30-day trash recovery, and worth separating —
but that is a pricing decision.

**Restore reopens completed work.** `app/api/trash/route.ts:56` restores with
`status: 'todo'` unconditionally, so recovering a finished task marks it
unfinished. Needs the pre-delete status stored to fix properly.
