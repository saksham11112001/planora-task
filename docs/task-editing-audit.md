# Why editing a task feels unreliable — audit, 5 Dec 2026

> **Status: C1–C5 fixed.** Raw task `PATCH`/`DELETE` call sites in client code:
> **28 → 0**. Everything now goes through `lib/tasks/mutate.ts`. Verified with
> a clean typecheck, 561 tests and a clean production build. Not verified by
> clicking through the screens — every task page needs a signed-in account —
> so the walkthrough at the end of this file is worth doing once on a real org.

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


---

## What changed

| Root cause | Fix |
|---|---|
| C1 pending edit discarded on close | The debounce holds the edit **with the id of the task it belongs to** and delivers it on close, covering both `task={null}` and unmount. Pending fields now **merge**, so title-then-description no longer drops the title. |
| C2 `project_id` in no tier | Added to the manager and own-task tiers in `lib/tasks/editableFields.ts`. "Add to project" works. |
| C3 refused fields dropped silently | The resolver reports what it refused. All-refused → `403` naming the fields; partial → the row plus `refused`, and the client says what did not save instead of flashing "Saved". |
| C4 ten mutations ignoring their result | All converted. Each has a rollback and surfaces the server's own reason. |
| C5 dropped connection invisible | Everything goes through `safeFetchJson`, which cannot throw. An edit is now always either saved or visibly undone. |

### Further bugs found while fixing the above

- `ProjectView.completeTask` had no `return` after its failure branch, so a
  task that could **not** be completed showed the error *and* "Done! 🎉".
- `CATasksView.bulkAssign` counted only **rejected** promises, and a `403` is
  fulfilled, not rejected. Every refusal counted as a success: the toast said
  "5 tasks assigned" when none had been.
- `ComplianceShell.toggleTaskBoard` wrapped everything in `try { … } catch {}`.
  An empty catch, and the column is mirrored into `localStorage` — so a pause
  that failed outright kept looking paused across reloads.
- The route wrote its own approval fields into `body`, where the whitelist then
  stripped them whenever the approver was not a manager. **A designated
  approver completing a task never had the approval recorded.**

### Worth checking by hand once

1. Edit a task title, press **Escape** immediately. The new title must be there
   when you reopen it. This was the main bug.
2. Edit the title, then the description, within a second, then close. Both must
   persist.
3. Open a one-time task → **Add to project**. It must move, not say "Nothing to
   update".
4. As a non-manager, change the due date on someone else's task. You should get
   a message naming the field, not a silent revert.
5. Turn off Wi-Fi, change a priority on the project board. The value must snap
   back with a message, not sit there looking saved.
