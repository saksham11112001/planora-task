# Every write in the app, not just tasks — audit, 5 Dec 2026

Follow-up to `task-editing-audit.md`. Same question asked of the rest of the
product: when a write fails, does anyone find out?

## Measured

| Measure | Count |
|---|---|
| Mutating `fetch` calls outside the task routes | 213 |
| …whose response is never checked | 32 flagged, **6 genuine** |
| …not inside a `try`, so a dropped connection kills the handler | 66 |

26 of the 32 were false positives — the response is checked further down than
a mechanical scan sees. The six below were confirmed by reading each one.

## Confirmed and fixed

### A1 · The firm's whole compliance configuration could fail to save
`app/(app)/compliance/CompliancePage.tsx:85`

`saveOverridesApi` and `saveCustomTasksApi` set the new state, fired a `POST`,
and never read the answer. A refusal or a dropped connection left the entire
org's compliance setup looking saved while the server still held the old one.
The difference surfaced only on the next page load.

### A2 · Client onboarding announced tasks the server had refused
`app/(app)/clients/new/NewClientForm.tsx:248`

```js
await Promise.allSettled(taskPromises)   // result discarded
…
toast.success(`${form.name} added · ${selectedCount} compliance tasks created!`)
```

Two bugs stacked. The result was discarded, and **an HTTP 4xx is a *fulfilled*
promise**, so even counting rejections would have missed every refusal. A new
client could be created with none of its compliance tasks while the message
said all twelve were created — on the main onboarding path for a CA firm.

### A3 · Clients shown in a group they were never added to
`app/(app)/clients/ClientGroupsSection.tsx:80`

`Promise.all` over the assignment `PATCH`es, results discarded, then every
selected client was moved into the group on screen regardless.

### A4 · Complaint status was pure fire-and-forget
`app/(app)/complaints/ComplaintsView.tsx:53`

No check at all. A complaint could read as resolved while the server still had
it open.

### A5 · A bulk schedule change was written onto rows that rejected it
`app/(app)/recurring/RecurringView.tsx:386`

The failure count was computed correctly and then ignored: the new frequency
was applied to **every** selected row, including the refused ones.

### A6 · The "report a problem" button failed silently
`components/layout/Header.tsx:141`

A bare `await fetch` inside `} catch {}`, and the dialog closed and cleared
itself either way. A report that never reached the server looked exactly like
one that did — on the control whose only job is telling you something is
broken. It now keeps the dialog open and the text intact so a retry loses
nothing.

## What changed structurally

`lib/http/mutate.ts` — the task helper, generalised:

- `mutateJson()` — never throws, rolls back on any failure, shows the server's
  own message.
- `mutateMany()` — returns **which ids** succeeded, so a caller rolls back only
  the ones that failed. This is the shape all three batch bugs above needed.
- `batchFailureMessage()` — "1 of 2 saved; 1 failed. Blocked by: GST filing."

`lib/tasks/mutate.ts` now builds on it rather than duplicating it.

### A design flaw its own tests caught

`saveTask` had a `fallback` option for "the message when the server sends
none". Writing the test proved **that never happens** — `safeFetchJson` always
produces a message — so the option was dead code and every caller's context was
being thrown away. Replaced with `context`, which is *prepended* to the real
reason: one toast carrying both.

## Not fixed — the remaining 66

Writes outside a `try` that a dropped connection can still kill. None of them
is a confirmed wrong-state bug today; they are latent. Converting them is
mechanical now that the helper exists, but it is a large diff touching screens
this change set does not otherwise go near, so it is better done per-area.
