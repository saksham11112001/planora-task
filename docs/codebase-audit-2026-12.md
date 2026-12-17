# Codebase audit — December 2026

**Scope:** every `app/`, `lib/`, `components/`, `store/` file; all 152 API routes; all 84
migrations; dependency tree; CI; observability.
**Method:** static analysis only. There are no `.env` files on the audit machine, so the
app cannot be run locally — nothing here was confirmed against a live request.
**Date:** 2026-12-17 · commit `8a53836` (merged to `main`).

---

## 0. Verdict

The app is in **better shape than "vibe coded" suggests**, and a competent Next.js
developer can take it over. Three things carry it:

- The static gates genuinely pass: `tsc` clean, 810/810 tests, `next build` exit 0.
- CI runs typecheck + tests on every push and PR.
- Comment quality is unusually high. Many files explain *why*, not just what — several
  carry a full post-mortem of the bug that motivated them.

What a new owner will struggle with is **not the code — it's the surrounding state**:
which of 84 migrations are applied, what 48 environment variables do, and the fact that
`CLAUDE.md` points at a deprecated helper. Those are documentation problems, and they are
why this audit exists alongside a rewritten handover doc.

**Scale:** 112,478 lines of TS/TSX · 558 files · 152 API routes · 71 pages · 57 tables ·
24 background jobs · 84 migrations · 48 env vars.

---

## 1. Findings that block a clean handover

### 1.1 — `CLAUDE.md` documents a helper with no live callers  ·  **fixed in this pass**

`CLAUDE.md:40` told a new developer that every page calls
`getSessionUser()` + `getOrgMembership()` from `lib/supabase/cached.ts`.

`getOrgMembership` has **zero live callers**, and its own docstring says so:

> *"respects the active-org cookie and handles multi-org users. Kept only so old call
> sites keep compiling; currently has NO live callers."*

It reads the user's *first* org by `created_at`, ignoring the active-org cookie. A
developer who follows the documented pattern silently breaks org switching for every
multi-org user — which is the exact bug family the comment in that file warns about.

The actual convention, by usage count:

| Context | User | Org membership | Files |
|---|---|---|---|
| Server pages (`.tsx`) | `getSessionUser()` | `getActiveOrgMembership(userId)` | 62 / 58 |
| API routes (`route.ts`) | `getAuthUser(supabase)` | `getApiOrgMembership(supabase, userId, request, cols)` | 124 / 107 |
| Deprecated | — | `getOrgMembership()` | **0** |

`CLAUDE.md` has been corrected. This was the single highest-value finding in the audit.

### 1.2 — 84 migrations, no applied-state tracker  ·  **open**

`supabase/migrations/` holds 84 `.sql` files with **no sequence numbers, no ordering, and
no record of which have been run.** There is no `schema_migrations` table and no runner —
the README says each file must be pasted into the Supabase SQL editor by hand when it
lands on `main`.

The README already documents four drift incidents, all "code shipped, migration not
applied": `clients.is_archived`, `client_notices`, `client_credentials`, withdrawal unique
indexes. This is the codebase's most frequent production failure mode, and a new owner
inherits it with no way to determine current state.

73 of 84 files are idempotent. The 11 that are not are mostly one-off data repairs and
read-only reports; of those, only `add_bni_coupon.sql` (a bare `INSERT`) would do damage
if run twice.

**Recommendation:** adopt a tracker before anything else. A single table plus a
one-line insert at the end of every future migration is enough — see §6.

### 1.3 — No `.env.example` for 48 environment variables  ·  **fixed in this pass**

48 variables are read by the code. `PROJECT_HANDOVER.md` documented 16 of them; **32 were
undocumented**, including every shared secret: `CRON_SECRET`, `EMAIL_ACTION_SECRET`,
`MSME_INTERNAL_SECRET`, `NOTICE_INGEST_SECRET`, `RAZORPAY_WEBHOOK_SECRET`,
`BREVO_WEBHOOK_SECRET`, `SUPER_ADMIN_EMAIL`, both Upstash Redis keys.

One documented variable, `RESEND_API_KEY`, is **not used anywhere** — see §1.4.

A `.env.example` now exists listing all 48 with required/optional status and what breaks
when each is missing.

### 1.4 — `lib/email/resend.ts` does not use Resend  ·  **open (naming only)**

The file is a **Brevo** client. It posts to `https://api.brevo.com/v3/smtp/email` and
reads `BREVO_API_KEY`. It exports a `resend.emails.send(...)` facade purely so the ~40
call sites did not have to change when the provider was swapped.

The `resend` npm package is still in `dependencies` and is **never imported**.

Consequence: a new developer debugging a delivery failure opens the Resend dashboard,
finds no account, and loses an hour. Rename to `lib/email/sender.ts` (or `brevo.ts`) and
drop the dead dependency when convenient — it is cosmetic but it is exactly the kind of
trap that makes a handover painful.

### 1.5 — User bug reports emailed a personal Gmail  ·  **fixed**

**Fixed 2026-12-17.** `app/api/report-issue/route.ts` had a single hardcoded personal
Gmail address as the recipient of every in-app issue report. After a transfer the new
owner would have received **no** user complaints and had no way to notice — the report is
still written to `issue_reports`, so nothing is lost; nobody is told.

Recipients now come from `superAdminEmails()` (`lib/utils/superAdmin.ts`), the same source
every other admin surface already gates on. When `SUPER_ADMIN_EMAIL` is unset the route
logs an error naming the report id and returns success, so the user-facing flow is never
blocked by an operator misconfiguration.

The same pass fixed the HTML injection in that file: `message`, `userEmail`, `url`,
`reportId` and the attachment URLs were interpolated raw into the notification body. They
now go through `escapeHtml()`. Blast radius was one admin inbox rather than users, hence
the low severity — but a report containing markup rendered as markup.

Checked and deliberately **not** changed: the `subject` line still interpolates the raw
page label. `brevoSend` puts it in a **JSON body** to Brevo's API, not into raw SMTP
headers, so newline header-injection is not reachable. Worth bounding its length one day —
`url` is unbounded form data — but that is a nuisance, not a vulnerability.

`escapeHtml` was extracted to `lib/email/escapeHtml.ts` with 12 tests. It replaces a
primitive that existed as an inline copy in `app/api/tasks/email-action/route.ts` plus a
hand-duplicated copy in `tests/emailActionEscape.test.ts` carrying the comment *"if that
one changes, this must too"*. A security primitive kept in sync by comment is one edit
from drifting; `tests/escapeHtml.test.ts` now asserts the two agree. **That route still
has its own copy** — switching it to the shared module was out of scope for this pass and
is a safe follow-up.

### 1.6 — Ghost admin has no audit trail  ·  **open**

`lib/supabase/ghostAdmin.ts` grants the user whose UUID matches `GHOST_ADMIN_USER_ID`
synthetic `admin` membership in **every organisation**, while
`app/api/team/route.ts:28` filters them out of member lists so they are invisible to the
customer.

It is wired into `activeOrg.ts` and `apiActiveOrg.ts` — the resolvers behind every page
and every API route — so it affects the whole surface.

This is a normal support capability, but:

- **Nothing is logged.** No row in `activity_log`, no Sentry breadcrumb, no analytics
  event. There is no way to answer "who looked at this firm's data, and when".
- For a product holding Indian CA firms' client financial records, undisclosed support
  access is a **DPDP Act 2023** exposure. The privacy policy should name it.
- On transfer the UUID must be repointed, or the previous owner retains silent read
  access to every customer's data. **This is the single most important transfer step.**

---

## 2. Security

### 2.1 — Dependency vulnerabilities: 68 (3 critical, 21 high)

`npm audit --omit=dev` on the production tree.

| Package | Severity | Status |
|---|---|---|
| `next` 15.5.14 | **critical ×3** | fix available |
| `@sentry/nextjs` 10.63.0 | **critical** | fix available |
| `protobufjs` (via Sentry → OTel) | **critical** | fix available |
| `xlsx` 0.18.5 | high ×2 | **no fix on npm** |
| `exceljs`, `inngest`, `unzipper`, `zod` | high | breaking fix |
| 14 others (lodash, nanoid, postcss, sharp, dompurify, …) | high | fix available |

**Mitigating facts, verified in config — the critical ratings overstate real exposure:**

- Two of the three `next` criticals are RCE in the **Image Optimization API** via SVG and
  AVIF. `next.config.ts` declares **no `remotePatterns`** and does **not** set
  `dangerouslyAllowSVG`, so the optimizer only ever handles repo-local images. Not
  reachable by an attacker.
- The third is RCE on **Windows-hosted** servers. Production is Vercel (Linux).
- The `@sentry/nextjs` critical is a middleware bypass **when `tunnelRoute` is set**.
  Grepped: it is not set anywhere. Not applicable.
- `protobufjs` arrives only through Sentry's OpenTelemetry chain and is never fed
  attacker-controlled descriptors.

`xlsx` is the one with no clean answer: prototype pollution and ReDoS, no npm fix, and it
parses **user-uploaded spreadsheets** in `app/api/import/route.ts`. That is a real,
reachable path. Options: move to the SheetJS CDN build, or migrate import to `exceljs`
(already a dependency).

**Recommendation:** run `npm audit fix` (non-breaking; clears `next`, Sentry, protobufjs
and most of the high list) and verify with a build. Treat `xlsx` as a separate decision.

### 2.2 — Tenant isolation rests entirely on application code

Most queries use `createAdminClient()` — the Supabase **service role**, which bypasses RLS
completely — and scope rows with `.eq('org_id', mb.org_id)` in TypeScript.

This is a defensible architecture and the code is disciplined about it. But a new
developer must understand the consequence: **a single missing `.eq('org_id', …)` is a
cross-tenant data leak, and the database will not stop it.** There is no second line of
defence.

Audit result: **152/152 routes authenticate.** Of the 18 without the standard helper, 15
are webhooks (signature-verified), cron (`CRON_SECRET`), or magic-link/portal token routes
— all correctly gated. The 3 remaining are public by design and verified individually:
`/api/health` (reachability probe, leaks nothing), `/api/marketing/leads` (public lead
capture, honeypot + rate limit + consent gate), `/api/partner-portal/register` (public
partner signup).

No route was found reading another org's rows.

Only 8 of 57 tables have `ENABLE ROW LEVEL SECURITY` in a migration file. The rest may
have been enabled via the dashboard — the migrations folder is not a complete history, so
**this cannot be settled statically.** Run the query in §6 against production.

An earlier audit already caught and fixed four tables that were `grant all` to `anon` with
RLS off (`activity_log`, `client_groups`, `invoice_activity`, `invoice_company_codes`) —
see `close_anon_grants_on_rls_disabled_tables.sql`. Confirm that file was applied.

### 2.3 — `EMAIL_ACTION_SECRET` failed open to a secret committed in the repo  ·  **fixed**

**Fixed 2026-12-17.** Resolution now goes through `lib/email/signingSecret.ts`, which
throws `MissingSigningSecretError` in production instead of falling back. Covered by
`tests/signingSecret.test.ts` (16 cases). The original finding is kept below because the
**operational** half still stands: confirm the variable is set in Vercel, or task emails
will now fail loudly rather than send forgeable links.

Three call sites each read the variable directly with the same fallback —
`lib/email/actionToken.ts:15`, `lib/email/marketingToken.ts:6`, and
`app/api/marketing/leads/route.ts:25`:

```ts
function secret() {
  return process.env.EMAIL_ACTION_SECRET ?? 'upfloat-email-action-dev-secret'
}
```

If the variable is unset in production, every email-action token is HMAC-signed with a
string that is **public in the source tree**. Anyone who reads the repo can mint tokens.

Those tokens authorise `complete | submit | approve | reject` on a task, carrying a
`taskId` and a `userId`.

**Blast radius, measured — smaller than it first appears.**
`app/api/tasks/email-action/route.ts` does not trust the token alone. It re-reads the
task, looks up that user's `org_members` row, and enforces
`isManager || task.assignee_id === userId || task.approver_id === userId` (lines 54–143).
So a forged token cannot escalate: the attacker must name a user who genuinely holds the
role, and then acts *as* that user.

What it still buys an attacker who knows a task UUID and the assignee's user UUID:
approving, completing or rejecting that task on that person's behalf, with a **forged
audit trail and a real notification email to the assignee**. That is unauthorised state
change, not data exfiltration. Severity **medium, and entirely conditional** on the
variable being unset.

**How it was fixed.** `lib/email/signingSecret.ts` now owns resolution and exposes two
accessors, because the old single fallback conflated an authentication boundary with a
privacy measure — they fail in opposite directions:

| Accessor | Guards | Missing in production |
|---|---|---|
| `signingSecret(what)` | **authenticity** — task action links, unsubscribe signatures | **throws** |
| `ipHashSalt()` | **privacy** — salts a stored IP hash, authenticates nothing | falls back |

Throwing from `ipHashSalt()` would have taken down public lead capture to protect a hash
nobody can act on, so it degrades instead.

Two deliberate design choices, both to avoid introducing a *new* outage:

- **It throws at call time, not module load.** A module-load throw would take the whole
  app down; this way an unset secret fails the one request that needed signing.
- **Absent is fatal; short is not.** The vulnerability is a key an attacker can *read*.
  A short but genuinely private key does not have that property — breaking it means
  brute-forcing HMAC-SHA256. Refusing on length would risk breaking a production whose
  secret happens to be 12 characters, for almost no security gain, so a short key warns
  once per process and keeps working.

Verified byte-identical when the secret **is** set, so action links already sitting in
customers' inboxes continue to validate.

**Still to do: confirm `EMAIL_ACTION_SECRET` is set in Vercel production.** This is the
one item in this audit that cannot be checked from the repo — and it now matters more,
not less, because an unset secret stops task emails instead of sending forgeable ones.

### 2.4 — Smaller items

- **`crypto` npm shim installed** · **fixed 2026-12-17.** `package.json` depended on
  `crypto@1.0.1` — npm's **deprecation placeholder**, an empty stub whose own lockfile
  entry reads *"This package is no longer supported. It's now a built-in Node module."*
  **24 files** imported the bare specifier `from 'crypto'`.

  Nothing was broken: Next externalises node builtins server-side, so it resolved to the
  real module. But it was a loaded gun — any change to bundling, or one of those files
  moving to the edge runtime, would silently swap real crypto for `{}`, and the code that
  breaks is HMAC verification on **payment webhooks, portal tokens, OTP hashing and
  unsubscribe signatures**.

  All 24 now import `node:crypto` (25 files total with the one that already did), and the
  dependency is gone from `package.json` and `package-lock.json`. The stub was also
  deleted from `node_modules` before re-running the build, so a clean build proves nothing
  was resolving to it.
- **No Content-Security-Policy.** Deliberate and documented in `next.config.ts` (a strict
  CSP would break the inline theme script, PostHog, Razorpay and Supabase). All other
  baseline headers are present: HSTS 2y + preload-width, `nosniff`, `SAMEORIGIN`,
  `strict-origin-when-cross-origin`, a restrictive `Permissions-Policy`.
- **`/api/storage/signed-url`** treats any key under `issue-reports/` as readable by any
  authenticated user, by design. Issue-report attachments are therefore cross-tenant
  readable to anyone who can guess a key. Low impact, worth tightening.
- **No hardcoded secrets** anywhere in the repo. Clean.

---

## 3. Correctness

Scans run across the whole tree. Results, with honest severity:

| Check | Result |
|---|---|
| `dbError()` returned bare instead of wrapped | **0** — clean |
| `TODO` / `FIXME` / `HACK` | **0** real ones (6 hits are all `TODO_TASKS` mock data and `XXXX-XXXX` placeholders) |
| Orphaned Inngest functions | **0** — all 24 registered |
| Dead exports in `lib/` | 15 of several hundred, 2 false positives |
| Hardcoded secrets | **0** |
| `'use client'` not first line | **0** (1 hit is a comment explaining why a file is *not* a client component) |

### 3.1 — `.single()` on reads: a non-issue, contrary to the stated rule

`CLAUDE.md` says always use `.maybeSingle()`. There are 59 `.single()` calls — 15 are
`insert(...).select().single()` where the row is guaranteed, and the rest almost all
follow:

```ts
const { data } = await admin.from('t').select(…).eq('id', id).eq('org_id', mb.org_id).single()
if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
```

Discarding `error` and testing `!data` turns PostgREST's `PGRST116` into a clean 404. The
rule is not violated in spirit.

**One real exception:** `app/api/recurring/route.ts:124` is a PATCH that passes the error
through to `dbError(...)` with status **500**. A missing or wrong-org id returns a
database error instead of a 404. Minor; one-line fix.

### 3.2 — Row-cap truncation in cross-org cron jobs  ·  latent

PostgREST silently caps responses at 1000 rows. `lib/supabase/fetchAll.ts` exists to page
around it and is used in 19 files; `chunk()` exists because ~100 UUIDs in a query string
can exceed URL limits and return 414, which reads as "no rows".

73 dynamic `.in(…)` calls were found; **52 are in files that do not page or chunk.**

Most are harmless — bounded by a user's UI selection (`reports/export`) or by a literal
list. The ones that matter are the **cron jobs, because they run across every
organisation**, so their arrays grow with total platform size, not per-tenant size:

- `lib/inngest/functions/dailyReminders.ts` — 4 × `.in('user_id', userIds)`
- `lib/inngest/functions/msmeReminders.ts` — 4 × `.in('org_id', orgIds)`
- `lib/inngest/functions/clientDocReminders.ts` — 4 ×
- `lib/inngest/functions/trialExpiry.ts`, `monthlyDocReminders.ts`, `lib/partner/commission.ts`

At current scale these are under the cap and work. They will begin **silently dropping
recipients** — no error, just fewer emails — as the platform grows past ~1000 users. The
fix pattern already exists in the codebase (`engagementEmails.ts` was fixed exactly this
way, and refuses to send at all when its history read comes back incomplete rather than
risking duplicates).

### 3.3 — Mixed cron timezone conventions

Of 16 cron expressions, 12 use `TZ=Asia/Kolkata` and 4 are bare UTC with an IST
conversion in a trailing comment:

```ts
{ cron: '30 2 * * *' },   // 8:00 AM IST    ← recurringSpawn, dailyReminders,
                          //                   caComplianceSpawn, clientDocReminders
```

Both work. But the four UTC ones are the **oldest and most load-bearing jobs** (recurring
task spawn, CA compliance spawn, daily reminders), and a developer editing a time there
has to remember to subtract 5½ hours. Normalise them to `TZ=Asia/Kolkata`.

---

## 4. Maintainability

### 4.1 — Test coverage is real but narrow

810 tests across 86 suites, all passing. Every single one targets a **pure helper in
`lib/`** — frequency maths, MSME period logic, s.43B(h) interest, permission gates, money
formatting, RFC 8058 headers.

**Nothing in `app/` is tested.** No API route test, no component test, no integration
test. 152 routes and 370 app files have zero automated coverage.

This is the right place to have started — the helpers are where the subtle bugs live, and
testing them without a DB is cheap. But it means the safety net stops at the boundary
where most production incidents happen (auth, org scoping, payload validation). A new
developer changing an API route has only `tsc` and manual testing.

The constraint to know: bare Node cannot resolve the `@/` alias, so a testable module
must import nothing, or only other import-free modules, with explicit `.ts` extensions.
That is why coverage stops at `lib/`.

### 4.2 — 19 files over 1000 lines

| File | Lines |
|---|---|
| `app/(app)/compliance/CAMasterView.tsx` | 3,333 |
| `app/(app)/msme/MsmeView.tsx` | 3,196 |
| `components/tasks/TaskDetailPanel.tsx` | 2,801 |
| `app/(app)/tasks/MyTasksView.tsx` | 2,524 |
| `app/LandingClient.tsx` | 1,961 |
| `app/msme-landing/MsmeLandingClient.tsx` | 1,736 |
| `components/walkthrough/WalkthroughOverlay.tsx` | 1,648 |
| …12 more | 1,000–1,500 |

These are the four or five screens that carry the product. They are navigable — state is
declared at the top, handlers are grouped — but a 3,300-line component is where a new
developer will lose the most time. Not worth a speculative refactor; worth knowing before
you open one.

### 4.3 — Type safety is weaker than `tsc` exit 0 suggests

- **510 `as any` casts**, 321 `: any` annotations, 69 `any[]`.
- `next.config.ts` sets **`typescript: { ignoreBuildErrors: true }`** and
  `eslint: { ignoreDuringBuilds: true }`.

The second is less alarming than it reads: `.github/workflows/ci.yml` exists precisely
because of those flags and runs `npm run typecheck` + `npm test` on every push and PR. Its
header comment explains the tradeoff honestly. The gate is real.

But the 510 `as any` casts are each a point where the compiler stopped checking, and most
are around Supabase query results — exactly where a schema change should have produced an
error. A renamed column will type-check and fail at runtime.

Partly deliberate: the codebase uses a structural client type
(`type Admin = { from: (t: string) => any }`) to avoid fighting Supabase's generics, which
is a reasonable trade. The rest is drift.

### 4.4 — ESLint is configured but not installed

`eslint.config.mjs` exists; `package.json` has a `"lint": "next lint"` script;
`CLAUDE.md` lists `npm run lint` as one of the project's checks. Actually running it:

```
⨯ ESLint must be installed: npm install --save-dev eslint
```

ESLint is in neither `dependencies` nor `devDependencies`. The documented check has never
worked. Separately, `next lint` is deprecated and **removed in Next 16**, so the script
needs replacing regardless.

So the real static gate is `tsc` + tests. Nothing enforces style, import hygiene, unused
variables, or exhaustive-deps on the 300+ hooks in this codebase.

### 4.5 — Three org resolvers, one documented

Covered in §1.1. Beyond the documentation problem, having `activeOrg.ts`,
`apiActiveOrg.ts` and `cached.ts` all answer "which org is this user in" is the main piece
of genuine architectural duplication in the codebase. The split between server-component
and API-route variants is justified (different cookie access). The third is dead and
should be deleted.

### 4.6 — Mutation patterns: three, not one

`CLAUDE.md` describes a single convention — optimistic update, then `patch()` with a
`rollback` callback. In practice:

- 18 files import the `mutate`/`patch` helpers
- **67 files** issue raw `fetch(…, { method: 'PATCH' | 'POST' | 'DELETE' })` from views

The helper is the better pattern and is what the doc describes; it just isn't what most
of the code does. A new developer should not assume rollback-on-failure is present —
check the call site.

### 4.7 — 3,078 hardcoded hex colours

`CLAUDE.md` critical rule #1 is "never hardcode hex colors — use `rgba()` or CSS vars for
dark mode safety." There are 3,078 hex literals outside the intentionally light-only
public pages, concentrated in `WalkthroughOverlay` (384), `MsmeView` (224),
`ReportsCharts` (144) and `MyTasksView` (93).

Most are status-chip palettes:

```ts
pending:   { bg: '#f1f5f9', text: '#64748b' },
emailed:   { bg: '#fff7ed', text: '#ea580c' },
```

Effect is **cosmetic** — light chips on a dark page, not invisible text — and it is
concentrated in a handful of files. The rule is widely ignored; treat it as aspirational
rather than as a description of the codebase.

---

## 5. What is genuinely good

Worth stating plainly, because an audit otherwise reads as if nothing works:

- **Comment quality.** Routinely explains the reasoning and the incident behind a
  decision. `app/api/health/route.ts` explains why it reads one row instead of
  `count: 'exact'`; `close_anon_grants_on_rls_disabled_tables.sql` explains exactly what
  leaked and why the fix is safe; `ci.yml` explains why it does not run `next build`.
  This is better than most funded startups.
- **Auth discipline.** 152/152 routes authenticate. Every public route is deliberate and
  defensible.
- **Observability is wired end to end.** Sentry on server, edge *and* client
  (`SentryInit.tsx`, mounted in the root layout — correct for Next 15.1); error boundaries
  at root, app-group and global level; 19 `loading.tsx` states; `onFunctionFailed` Inngest
  handler; `/api/health` for uptime monitors. All inert until `NEXT_PUBLIC_SENTRY_DSN` is
  set — **confirm it is set in production.**
- **The MSME module is the strongest part of the codebase** — well-factored into testable
  helpers (`periods`, `section43b`, `presumption`, `form1`, `sendEligibility`, `slots`,
  `packGrant`), which is why it carries most of the 810 tests.
- **Operational hygiene:** daily database backup job, weekly data-retention sweep, bounded
  timeouts on every outbound call, rate limiting in middleware, RFC 8058 one-click
  unsubscribe done properly.

---

## 6. Verification queries to run against production

Nothing below changes data. Run in the Supabase SQL editor.

**Which tables are missing RLS** (§2.2 — the one question static analysis cannot answer):

```sql
select c.relname  as table_name,
       c.relrowsecurity as rls_enabled,
       (select count(*) from pg_policies p
         where p.schemaname = 'public' and p.tablename = c.relname) as policy_count
from   pg_class c
join   pg_namespace n on n.oid = c.relnamespace
where  n.nspname = 'public' and c.relkind = 'r'
order  by c.relrowsecurity, c.relname;
```

**Anything still granted to `anon`** (should return zero rows):

```sql
select table_name, privilege_type
from   information_schema.role_table_grants
where  grantee = 'anon' and table_schema = 'public'
order  by table_name;
```

**Schema drift** — run in dev and prod, diff the output:

```sql
select table_name, column_name, data_type
from   information_schema.columns
where  table_schema = 'public'
order  by table_name, ordinal_position;
```

**Adopt a migration tracker** (§1.2 — the one schema change this audit recommends):

```sql
create table if not exists schema_migrations (
  filename    text primary key,
  applied_at  timestamptz not null default now(),
  applied_by  text        not null default current_user
);
```

Then back-fill what is already applied, and end every future migration with
`insert into schema_migrations (filename) values ('<file>.sql') on conflict do nothing;`.

---

## 7. Recommended order of work

**Done in this pass (2026-12-17):** ~~fail-closed `EMAIL_ACTION_SECRET`~~ (§2.3),
~~`report-issue` recipient + HTML escaping~~ (§1.5), ~~drop the `crypto` shim~~ (§2.4),
~~`CLAUDE.md` resolver pattern~~ (§1.1), ~~`.env.example`~~ (§1.3).

| # | Item | Why first | Effort |
|---|---|---|---|
| 0 | **Confirm `EMAIL_ACTION_SECRET` is set in Vercel production** | Now fails closed, so an unset value stops task emails; §2.3. Cannot be checked from the repo | S |
| 1 | Repoint `GHOST_ADMIN_USER_ID`; add an audit log for ghost access | Silent cross-org data access; §1.6 | S / M |
| 2 | `npm audit fix`, then build + test | Clears `next` + Sentry + protobufjs criticals | S |
| 3 | Run the §6 RLS and `anon`-grant queries | Only open question static analysis cannot close | S |
| 4 | Adopt `schema_migrations`, back-fill, verify drift | Most frequent production failure mode | M |
| 5 | Install ESLint, replace `next lint` (removed in Next 16) | Restores a documented-but-dead gate | S |
| 6 | Decide on `xlsx` (CDN build or migrate to `exceljs`) | Only reachable unpatched vulnerability | M |
| 7 | Page the cross-org cron `.in()` calls | Silent recipient loss past ~1000 users | M |
| 8 | Rename `lib/email/resend.ts`; drop the `resend` dependency | Removes the worst debugging trap | S |
| 9 | Point `email-action/route.ts` at `lib/email/escapeHtml.ts` | Removes the last duplicated copy; §1.5 | S |
| 10 | Delete dead `getOrgMembership`; normalise cron timezones | Tidy-up | S |
| 11 | First API-route test (suggest `/api/tasks/[id]` org scoping) | Starts coverage where incidents happen | M |

Items 0–3 are worth doing before handing the keys to anyone. Everything below 5 can wait.

---

## 8. What this audit did not cover

Stated so the next reader knows the edges:

- **No runtime verification.** No `.env` locally, so no request was ever executed. Every
  finding is from reading code, config and the dependency tree.
- **Production database state is unknown.** RLS coverage, applied migrations and whether
  `NEXT_PUBLIC_SENTRY_DSN` is set are all open — hence §6.
- **No performance profiling.** No query plans, no bundle analysis, no Core Web Vitals.
  `tsconfig.tsbuildinfo` and prior session notes suggest earlier perf work was done.
- **No UI/UX or accessibility review.**
- **No review of `n8n-flows/`, `scripts/`, or the loose `.html` and `.xlsx` files at the
  repo root** (marketing collateral, not application code — though they should probably
  move to a `marketing/` folder or out of the repo).
