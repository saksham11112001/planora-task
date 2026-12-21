# upFloat — Developer Handover

**Repo:** `saksham11112001/planora-task` · **Live:** upfloat.co, msme.upfloat.co, sng-adwisers.com
**Stack:** Next.js 15.5 (App Router) · React 19 · Supabase · Tailwind v4 · Inngest · Brevo · Vercel
**Last full audit:** 2026-12-17 → [`docs/codebase-audit-2026-12.md`](docs/codebase-audit-2026-12.md)

> This document is for **the developer who inherits the code**. For moving accounts,
> domains and billing to a new owner, see [`ACCOUNT_TRANSFER_GUIDE.md`](ACCOUNT_TRANSFER_GUIDE.md).

---

## 1. What this is

A multi-tenant SaaS for **Indian CA / CPA firms**. Two products share one codebase and
one database:

| Product | Where | What it does |
|---|---|---|
| **upFloat** (task manager) | `upfloat.co` → `/dashboard` | Tasks, recurring compliance, clients, projects, invoices, time, leave, CRM, reports |
| **upFloat MSME** | `msme.upfloat.co` → `/msme` | Chases a firm's vendors for MSME declarations, computes s.43B(h) exposure, files MSME-1 |

Plus two satellite surfaces: a **client portal** (magic-link, no login) and a
**partner portal** (referral commissions).

**Scale:** 112k lines TS/TSX · 558 files · 152 API routes · 71 pages · 57 tables ·
24 background jobs · 84 migrations.

**Honest framing:** this was built fast, largely with AI assistance, by a solo engineer
alongside a practising CA. The code is in better shape than that suggests — `tsc` is
clean, 810 tests pass, CI gates every push, and the comments are unusually good. What is
*not* in good shape is the surrounding state: which migrations are applied, what 48 env
vars do. Section 7 is the honest list.

---

## 2. Get it running

```powershell
git clone https://github.com/saksham11112001/planora-task.git; cd planora-task; npm install
```

```powershell
Copy-Item .env.example .env.local
```

Fill in `.env.local`. **The four that actually block boot** are the three Supabase keys
and `NEXT_PUBLIC_APP_URL` — everything else degrades gracefully, and `.env.example` says
exactly what breaks without each one.

```powershell
npm run dev
```

Before you push, always:

```powershell
npm run typecheck; if ($?) { npm test }
```

### What you need access to

Supabase (project `xjaybcthnneppfdgmtaq`) · Vercel · Inngest · Brevo · Cloudflare R2 ·
Razorpay · GitHub · Sentry · the domain registrar. The transfer order for all of these is
in `ACCOUNT_TRANSFER_GUIDE.md`.

### ⚠️ There is no seed script and no local database

`npm run dev` points at **production Supabase**. There is no dockerised local DB, no
fixtures, no `supabase/seed.sql`. Set `DISABLE_EMAILS=true` in `.env.local` before you
touch anything that sends mail, or you will email real customers' vendors from your
laptop.

---

## 3. Architecture in ten minutes

### 3.1 Route groups

| Path | Layout | Notes |
|---|---|---|
| `app/(app)/` | `AppShell` — sidebar, header, walkthrough | The main product. 25 feature pages. |
| `app/(msme)/msme/` | Own layout, no sidebar | MSME dashboard + super-admin, on the `msme.` subdomain |
| `app/(partner-portal)/partners/` | Own layout | Partner referral dashboard |
| `app/msme/` | Public | Vendor form (`form/[token]`), privacy, unsubscribed |
| `app/msme-landing/` | Public, light-only | MSME product landing page |
| `app/portal/[token]/` | Public | Client portal, magic link, no auth |
| `app/page.tsx`, `professionals/`, `privacy/`, `terms/` | Public, **always light mode** | Marketing |
| `app/api/` | — | 152 routes |

**`app/(app)/layout.tsx`** resolves user + org + membership server-side, then renders
`AppShell`. No membership → redirect to `/onboarding`.
**`AppShell.tsx`** hydrates the Zustand session store and mounts `WalkthroughOverlay`,
`Sidebar`, `Header`, `RouteLoader`.

### 3.2 The subdomain rewrite — read this before debugging anything MSME

`middleware.ts:229` branches on `host.startsWith('msme.')`:

- Unauthenticated on `msme.upfloat.co/` → **rewrite** (URL stays `/`) to `/msme-landing`
- Authenticated on `/` → redirect to `/msme` (not `/dashboard`)
- Login redirect target on the MSME subdomain is always `/msme`

**There are four directories containing "msme" and they are easy to confuse:**

| Directory | What it actually is |
|---|---|
| `app/(app)/msme/MsmeView.tsx` | The 3,196-line component. **No `page.tsx` here** — it is just the view. |
| `app/(msme)/msme/page.tsx` | The page that imports and renders `MsmeView`, on the subdomain |
| `app/msme-landing/` | Public landing page, rewritten onto `/` |
| `app/msme/` | Public vendor-facing pages (form, privacy, unsubscribed) |

### 3.3 Data flow — the same shape on every page

1. **Server page** (`page.tsx`): `getSessionUser()` + `getActiveOrgMembership(userId)`,
   then pass down to a `*Client.tsx` / `*View.tsx`.
2. **Client view**: `fetch('/api/…')` inside `useEffect`/`useCallback`; render.
3. **Mutations**: optimistic update, then PATCH.

⚠️ **Only ~18 files use the `patch()` helper** (`lib/http/mutate.ts`) that rolls back on
failure. **~67 issue raw `fetch(…, { method })` with no rollback.** Do not assume rollback
exists — check the call site.

### 3.4 Org resolution — three helpers, two live

This is the single most important thing to get right, and the old docs got it wrong.

| Context | User | Membership |
|---|---|---|
| Server pages (`.tsx`) | `getSessionUser()` — `lib/supabase/cached.ts` | `getActiveOrgMembership(userId)` — `lib/supabase/activeOrg.ts` |
| API routes (`route.ts`) | `getAuthUser(supabase)` — `lib/supabase/authUser.ts` | `getApiOrgMembership(supabase, userId, request, cols)` — `lib/supabase/apiActiveOrg.ts` |

⚠️ **Never use `getOrgMembership()` from `lib/supabase/cached.ts`.** Zero live callers,
kept only so old imports compile. It returns the user's *first* org by `created_at` and
ignores the active-org cookie — it silently breaks org switching for multi-org users.

The active org lives in the `upfloat_active_org` cookie. Org switching does a
`window.location.href` hard reload, deliberately, to clear the Next router cache.

### 3.5 Supabase clients

| Helper | File | Use for |
|---|---|---|
| `createClient()` | `lib/supabase/server.ts` | Server Components, API routes (cookie session) |
| `createClient()` | `lib/supabase/client.ts` | Client components (browser) |
| `createAdminClient()` | `lib/supabase/admin.ts` | **Service role — bypasses RLS** |

### 3.6 ⚠️ Tenant isolation is enforced in TypeScript, not in the database

Most queries use `createAdminClient()` (service role, RLS bypassed) and scope rows with
`.eq('org_id', mb.org_id)` in application code.

**A single missing `.eq('org_id', …)` is a cross-tenant data leak, and the database will
not stop it.** The audit found no route currently missing it — 152/152 authenticate — but
there is no second line of defence. Treat every new query touching an org-scoped table as
security-sensitive.

### 3.7 API route shape

Every route:

```ts
const supabase = await createClient()
const user = await getAuthUser(supabase)
if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

const mb = await getApiOrgMembership(supabase, user.id, request, 'org_id, role')
if (!mb) return NextResponse.json({ error: 'No org' }, { status: 403 })

const admin = createAdminClient()
const denied = await assertCan(admin, mb.org_id, user.id, mb.role, 'clients.create')
if (denied) return NextResponse.json({ error: denied.error }, { status: denied.status })

// … query, always .eq('org_id', mb.org_id)
if (error) return NextResponse.json(dbError(error, 'clients'), { status: 500 })
```

`dbError()` returns a **plain object**, not a `NextResponse` — always wrap it. (All 152
routes currently do.)

### 3.8 Roles

`owner > admin > manager > member > viewer`

Owner and admin bypass all permission checks — hard-coded, not toggleable. Fine-grained
permissions live per-org in `org_settings.role_permissions`, read server-side via
`lib/utils/permissionGate.ts` (`DEFAULT_PERMISSIONS` is the fallback), and client-side via
`useOrgSettings()`.

### 3.9 Background jobs

All async work is **Inngest** (`lib/inngest/`), 24 functions registered in
`app/api/inngest/route.ts`. Events are `noun/verb` (`task/assigned`).

The load-bearing ones: `recurringSpawn` (spawns task instances daily),
`caComplianceSpawn`, `dailyReminders`, `digestMorning`/`digestEvening`,
`databaseBackup`, `dataRetention`.

⚠️ **Mixed timezone conventions.** 12 crons use `TZ=Asia/Kolkata`; 4 — including
`recurringSpawn`, `caComplianceSpawn`, `dailyReminders`, `clientDocReminders` — are bare
UTC with an IST conversion in a trailing comment (`'30 2 * * *', // 8:00 AM IST`). Both
work. Subtract 5½ hours before editing one of the four.

### 3.10 Email — ⚠️ the filename lies

**`lib/email/resend.ts` is a Brevo client.** It posts to `api.brevo.com` and reads
`BREVO_API_KEY`. It exports a `resend.emails.send(...)` facade only so the ~40 call sites
did not change when the provider was swapped. **There is no Resend account.** The `resend`
npm package is still in `dependencies` and never imported.

If mail is not arriving, go to **Brevo**, not Resend.

### 3.11 File storage

Cloudflare R2 (primary) → Supabase Storage (fallback). `lib/storage/r2.ts` exports
`R2_CONFIGURED`; every upload route checks it and falls back. Uploads work without R2 —
they just cost egress.

---

## 4. Debugging the ten things most likely to break

### 1. A page 500s right after a deploy
**Almost always an unapplied migration.** This is the most frequent failure mode in this
codebase — the README lists four past incidents by name. Check whether the deploy
references a new table or column, and run the migration. See §7.1.

### 2. "No rows" when rows clearly exist
PostgREST silently caps at **1000 rows**, and a long `.in()` list can blow the URL length
and return **414**, which also reads as "no rows". Use `fetchAllRows()` and `chunk()` from
`lib/supabase/fetchAll.ts`.

### 3. A background job silently sends to fewer people than expected
Same cause, in the cron jobs. They run **across every organisation**, so their arrays grow
with total platform size. `dailyReminders`, `msmeReminders`, `clientDocReminders` and
`trialExpiry` all use unpaged `.in()`. No error is raised — just fewer emails.

### 4. Org switching shows the wrong org's data
Something used `getOrgMembership()` from `cached.ts` instead of the active-org-aware
resolver. See §3.4.

### 5. A 500 where you expected a 404
Most `.single()` reads follow `const { data } = …; if (!data) return 404`, which is safe.
`app/api/recurring/route.ts:124` does not — it passes the error to `dbError()` with a 500.

### 6. Email not arriving
In order: `DISABLE_EMAILS` set? → `BREVO_API_KEY` set? → **Brevo** dashboard (not Resend)
→ Brevo's 300/day free-plan cap returns **402** and `lib/email/resend.ts` logs it →
recipient `email_bounced` or `marketing_opt_out`? → `lib/email/gateRules.ts`.

### 7. Build passes but production breaks
`next.config.ts` sets **`typescript: { ignoreBuildErrors: true }`** — a type error ships.
CI (`.github/workflows/ci.yml`) runs typecheck + tests on every push and PR, which is the
actual gate. Run `npm run typecheck && npm test` locally.

### 8. A client component crashes the whole page
`InboxView` and `RecurringView` **crash SWC on ternaries** (`cond ? <X/> : null`). Use
`&&`. This is a real, reproducible compiler bug, not superstition.

### 9. Something looks wrong only in dark mode
There are **3,078 hardcoded hex colours** despite the "never hardcode hex" rule — mostly
status-chip palettes in `WalkthroughOverlay`, `MsmeView`, `ReportsCharts`, `MyTasksView`.
Effect is cosmetic (light chips on dark). Public marketing pages are **intentionally**
light-only.

### 10. Nothing is in Sentry
Sentry is wired for server, edge and client, but **every init is a no-op until
`NEXT_PUBLIC_SENTRY_DSN` is set.** Confirm it is present in Vercel production.

---

## 5. Known traps

Things that will cost you an hour if nobody tells you:

- **`lib/email/resend.ts` is Brevo.** (§3.10)
- **Four `msme` directories.** (§3.2)
- **`npm run lint` does not work** — ESLint is in neither dependency list, and `next lint`
  is removed in Next 16. Typecheck + tests are the real gates.
- **Always import `node:crypto`, never bare `'crypto'`.** The repo used to depend on
  `crypto@1.0.1` — npm's deprecation placeholder, an empty stub — with 24 files importing
  the bare specifier. Removed 2026-12-17; all 25 crypto importers now use `node:crypto`.
  A bare `'crypto'` import would reintroduce the hazard, since HMAC verification on
  payment webhooks, portal tokens and OTP hashing depends on getting the real module.
- **`custom_fields` PATCH merges, not overwrites.** The server merges incoming keys over
  the existing object to preserve `_ca_compliance`, `_blocked_by`, `_nil_return`.
- **`tasks.frequency` only accepts the normalised DB enum.** Granular strings
  (`weekly_mon`, `monthly_15`) live only in the app layer — always call
  `normalizeFrequency()` before writing. `nextOccurrence(freq, from)` handles both.
- **`TaskDetailPanel` is a centered modal (z-50 backdrop), not a sidebar.**
- **Kanban approval drag** needs `POST /api/tasks/[id]/approve` with
  `{ decision: 'submit' }` — a plain PATCH to `status` will not set `approval_status` or
  notify the approver.
- **Board is the default tab** in `MyTasksView`, not List.
- **`'use client'` must be the literal first line**, before any comment or import.
- **FK joins must be explicit:** `assignee:users!tasks_assignee_id_fkey(id, name)`.
- **`GHOST_ADMIN_USER_ID` grants silent admin access to every org** and is hidden from
  member lists. Nothing is logged. (§7.3)

---

## 6. Operations

### Deploys
Vercel, auto-deploys `main`. Preview deploys per PR. **Apply the migration before merging
a PR that needs one** — Vercel will not wait for you.

### Cron schedule

**These times are LOCAL to each organisation**, not IST. Every customer-facing job
declares one cron trigger per timezone group (`TZ=<zone> <min> <hour> …`) and then
processes only the orgs whose local time it actually is — see
`lib/inngest/orgClock.ts`. An Indian firm's 07:00 is the same instant it always
was; a Sydney firm gets its own 07:00 instead of 12:30.

So each row below fires six times a day in total, once per zone group, and five of
those runs find nobody and return immediately.

| Local time | Job |
|---|---|
| 07:00 | `recurringSpawn` — spawns recurring task instances |
| 07:20 | `caComplianceSpawn` |
| 07:40 | `clientDocReminders` |
| 08:00 | `dailyReminders` |
| 08:15 | `digestMorning` |
| 09:00 | `trialExpiry` |
| 09:30 | `onboardingNudge` |
| 10:30 Tue | `engagementEmails` — marketing |
| 11:00 | `upgradePush` · 11:30 `reEngagement` |
| 18:00 | `digestEvening` |

**Still on IST, one run each, deliberately:**

| IST | Job | Why |
|---|---|---|
| 03:30 | `databaseBackup` | One database — one backup a night, not six |
| Sun 03:00 | `dataRetention` | Same: one weekly sweep |
| 10:00 | `msmeReminders` | India-only product, India-only deadlines |
| Mon 12:00 | `weeklyUsageReport` | Goes to the super admins, not to customers |

Each of those four says so in a comment at its cron line, so the next reader does
not assume they were missed.

### Health & monitoring
- `/api/health` → `200 {status:'ok'}` or `503 {status:'degraded'}`. Point an uptime
  monitor at it.
- Sentry: server, edge, client. Inert without `NEXT_PUBLIC_SENTRY_DSN`.
- `onFunctionFailed` Inngest handler catches job failures.

### Backups
`databaseBackup` runs nightly to R2 and prunes old copies. ⚠️ **The restore path has never
been tested.** `scripts/restore-backup.ts` does not exist. A backup you cannot restore is
a hope, not a backup — this is worth half a day.

---

## 7. Known gaps — the honest list

Full detail and verification SQL in [`docs/codebase-audit-2026-12.md`](docs/codebase-audit-2026-12.md).

### 7.1 Migrations have no applied-state tracker — *the biggest one*
84 `.sql` files, no sequence numbers, no ordering, **no record of what has been run**. No
runner; each file is pasted into the Supabase SQL editor by hand. 73/84 are idempotent.
You cannot currently determine production schema state from the repo. Audit §6 has a
`schema_migrations` table to adopt and a drift query to run.

### 7.2 `EMAIL_ACTION_SECRET` — now fails closed ✅, but **confirm it is set**
Resolution goes through `lib/email/signingSecret.ts`, which **throws in production**
rather than falling back to the development secret committed in this repo.

Two accessors, deliberately: `signingSecret()` guards authenticity and throws;
`ipHashSalt()` guards privacy only and degrades, so a missing secret cannot 500 the public
lead-capture form. Absent is fatal, short only warns — a short private key is a different
problem from a published one, and refusing on length would be a new way to break
production for no real gain.

⚠️ **This raised the stakes of a missing value.** If `EMAIL_ACTION_SECRET` is unset in
production you will see `MissingSigningSecretError` and **task-assignment emails will
stop**. That is the correct direction, but check Vercel before relying on it.

### 7.3 Ghost admin has no audit trail
`GHOST_ADMIN_USER_ID` gets synthetic `admin` membership in every org, hidden from member
lists, wired into the resolvers behind every page and route. **Nothing is logged** — there
is no way to answer "who read this firm's data, and when". For a product holding CA
clients' financial records that is a DPDP Act 2023 exposure. On transfer, repoint the
UUID or the previous owner keeps silent access to all customer data.

### 7.4 68 dependency vulnerabilities (3 critical, 21 high)
`next`, `@sentry/nextjs` and `protobufjs` all have criticals **with fixes available** —
`npm audit fix` clears them. The audit verified that all three criticals are **not
reachable** in this configuration (no `remotePatterns`, no `dangerouslyAllowSVG`, Linux
host, no Sentry `tunnelRoute`), so this is important but not on fire.

`xlsx@0.18.5` is the real one: prototype pollution + ReDoS, **no fix on npm**, and it
parses user-uploaded spreadsheets in `app/api/import/route.ts`. Move to the SheetJS CDN
build or migrate to `exceljs` (already a dependency).

### 7.5 No test coverage of `app/`
810 tests, all passing, **all targeting pure helpers in `lib/`**. Zero tests for 152 API
routes and 370 app files. That is the right place to have started, but the safety net
stops exactly where production incidents happen — auth, org scoping, payload validation.

Constraint: bare Node cannot resolve the `@/` alias, so a testable module must import
nothing (or only other import-free modules) with explicit `.ts` extensions. That is why
coverage stops at `lib/`.

### 7.6 Type safety is weaker than `tsc` exit 0 implies
**510 `as any` casts**, 321 `: any`, 69 `any[]` — mostly around Supabase results, exactly
where a schema change should have errored. A renamed column type-checks and fails at
runtime.

### 7.7 19 files over 1000 lines
`CAMasterView.tsx` (3,333), `MsmeView.tsx` (3,196), `TaskDetailPanel.tsx` (2,801),
`MyTasksView.tsx` (2,524). These are the screens that carry the product. Navigable, but
this is where you will lose the most time.

### 7.8 Smaller, open
- ✅ **Fixed 2026-12-17:** user bug reports used to email a hardcoded personal Gmail.
  `app/api/report-issue/route.ts` now reads `superAdminEmails()`, and the notification
  body escapes user input via `lib/email/escapeHtml.ts`. **Set `SUPER_ADMIN_EMAIL`** — if
  it is blank, reports are still stored and visible at `/complaints`, but nobody is
  emailed (the route logs an error saying so).
- `app/api/tasks/email-action/route.ts` still carries its own inline copy of the HTML
  escape; point it at `lib/email/escapeHtml.ts` when convenient.
- Only 8 of 57 tables have RLS in a migration file. The rest may have been set via the
  dashboard — **cannot be settled from the repo**; run the audit §6 query.
- `/api/storage/signed-url` treats any `issue-reports/` key as readable by any
  authenticated user, cross-tenant.
- No Content-Security-Policy (deliberate and documented — would break the inline theme
  script, PostHog, Razorpay, Supabase).
- `getOrgMembership()` in `cached.ts` is dead and should be deleted.
- Marketing collateral (`.html`, `.xlsx`, `.csv`) sits loose in the repo root.

### 7.9 Recommended order
1. **Confirm `EMAIL_ACTION_SECRET` and `SUPER_ADMIN_EMAIL` are set in production**
   (§7.2, §7.8) — both now fail loudly rather than silently
2. Repoint `GHOST_ADMIN_USER_ID`; add ghost-access logging (§7.3)
3. `npm audit fix`, then build + test (§7.4)
4. Run the RLS and `anon`-grant queries from audit §6
5. Adopt `schema_migrations` and back-fill (§7.1)

Items 1–4 are worth doing before handing the keys to anyone.

---

## 8. Where everything else is documented

| File | Covers |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) | Working conventions, critical rules, module map — **read first** |
| [`docs/codebase-audit-2026-12.md`](docs/codebase-audit-2026-12.md) | Full audit, verification SQL, prioritised fixes |
| [`.env.example`](.env.example) | All 48 env vars, required/optional, what breaks without each |
| [`ACCOUNT_TRANSFER_GUIDE.md`](ACCOUNT_TRANSFER_GUIDE.md) | Moving accounts, domains, billing to a new owner |
| [`supabase/migrations/README.md`](supabase/migrations/README.md) | How to apply migrations; past drift incidents |
| [`docs/partner-msme-flow.md`](docs/partner-msme-flow.md) | Partner referral + MSME commission flow |
| [`docs/assistant.md`](docs/assistant.md) | Cmd+K AI assistant |
| [`docs/app-wide-write-audit.md`](docs/app-wide-write-audit.md) | Earlier mutation-path audit |
| [`docs/task-editing-audit.md`](docs/task-editing-audit.md) | Earlier task-editing audit |
| [`AI_CONTEXT_CODEBASE.md`](AI_CONTEXT_CODEBASE.md) | ⚠️ Historical bug log by session. Useful archaeology, **stale as current-state reference** |
| [`RAZORPAY_WHATSAPP_INTEGRATION.md`](RAZORPAY_WHATSAPP_INTEGRATION.md) | Payments + WhatsApp |

**The comments in the code are the best documentation in this project.** Several files
carry a full post-mortem of the bug that motivated them —
`app/api/health/route.ts`, `close_anon_grants_on_rls_disabled_tables.sql` and
`.github/workflows/ci.yml` are worth reading as orientation. When a comment and a document
disagree, trust the comment.

---

*Rewritten 2026-12-17. The previous version was organised as a session-by-session
changelog and was six months stale; that history now lives in `AI_CONTEXT_CODEBASE.md`.*
