import { inngest }                  from '../client'
import { createAdminClient }        from '@/lib/supabase/admin'
import { fetchAllRows, PAGE_SIZE }  from '@/lib/supabase/fetchAll'
import {
  R2_CONFIGURED,
  uploadToR2,
  listR2Keys,
  deleteFromR2,
} from '@/lib/storage/r2'
import { gzipSync } from 'node:zlib'

/**
 * Daily logical backup of the whole database to Cloudflare R2 — 03:30 IST.
 *
 * WHY THIS EXISTS
 * ---------------
 * Supabase's Free plan includes no automated backups at all ("Automated
 * backups: Not included"), and Pro's daily backups do not follow a project
 * that downgrades. This database holds statutory compliance data for client
 * firms — GST/ITR/TDS filings, PAN and GSTIN numbers, DSC expiry — plus MSME
 * declarations carrying DPDP Act 2023 consent records. Losing it is not a bad
 * week; it is an unrecoverable obligation to other people.
 *
 * So the backup has to be ours, in version control, independent of the billing
 * tier. The same reasoning as onFunctionFailed: alerting and recovery we own
 * beat a dashboard toggle whose availability depends on what we are paying.
 *
 * WHAT THIS IS NOT
 * ----------------
 * This is NOT `pg_dump`. There is no Postgres binary in Vercel's runtime, so
 * this is a logical row export over PostgREST. Three consequences, all of
 * which matter when you actually restore:
 *
 *   1. NO SCHEMA. Only rows. Rebuild the structure from
 *      `supabase/MASTER_SCHEMA.sql` plus `supabase/migrations/` — which is
 *      exactly why those live in git — and then load these files.
 *   2. NO PASSWORDS. `auth.admin.listUsers()` returns user records without
 *      their password hashes. A restore therefore recreates identities (so
 *      every `user_id` foreign key still resolves) but every user must reset
 *      their password. Say so in the incident email; do not discover it then.
 *   3. NO RLS POLICIES, FUNCTIONS OR TRIGGERS. Also from the migrations.
 *
 * It is a complete copy of the *data*, which is the part that cannot be
 * rebuilt from this repository. That is the part worth protecting.
 *
 * RESTORE, IN ORDER
 * -----------------
 *   1. Fetch the newest `backups/<stamp>/_manifest.json` and check
 *      `total_rows` looks like a live database, not a half-written run.
 *   2. Apply `MASTER_SCHEMA.sql`, then every file in `migrations/`.
 *   3. Load `auth_users.ndjson.gz` through `auth.admin.createUser()`,
 *      preserving each `id`.
 *   4. Load the remaining `*.ndjson.gz` with the service role, parents before
 *      children, so foreign keys resolve.
 *
 * EGRESS
 * ------
 * A full read is egress, and on Free the whole budget is 5 GB a month. At the
 * database's measured 43 MB that is ~1.3 GB a month to run daily — real, but
 * affordable. If egress turns out to be the binding constraint, change the
 * cron below to weekly (`30 3 * * 0`) and accept a seven-day loss window.
 * Daily is the default because a week of a CA firm's filings is too much to
 * lose, and because the arithmetic is cheap to revisit and a lost week is not.
 *
 * FAILS LOUDLY
 * ------------
 * Every failure path throws. A backup job that logs a warning and reports
 * success is worse than no backup at all, because it buys false confidence.
 * Throwing reaches `inngest/function.failed`, which emails the super admins.
 */

/**
 * How many dated backups to keep in R2.
 *
 * Twelve daily runs is under a fortnight of history for a few MB a copy.
 * Deliberately short: this guards against "the database is gone", not against
 * "someone corrupted a row last spring" — the second needs point-in-time
 * recovery, which Free does not have at any retention.
 */
const KEEP_BACKUPS = envInt('DB_BACKUP_KEEP', 12)

/**
 * Most rows one table may contribute to one backup.
 *
 * A guard on memory, not on ambition: rows are serialised in the worker before
 * being gzipped, and the largest table today holds 13,834. This leaves roughly
 * fourteen times that headroom and still cannot be the thing that exhausts the
 * function. Crossing it THROWS rather than truncating — a silently partial
 * backup is the precise failure this job exists to prevent.
 */
const MAX_ROWS_PER_TABLE = 200_000

/** Where backups live in the bucket. One directory per run. */
const PREFIX = 'backups/'

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  // A typo must not silently shorten how much history we keep.
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback
}

const errMsg = (e: unknown): string =>
  (e as { message?: string } | null)?.message ?? String(e)

/**
 * Every table PostgREST exposes, read from the live API rather than from a
 * hardcoded list.
 *
 * A hardcoded list is the wrong shape for a backup. It drifts the moment a
 * migration adds a table, and it drifts SILENTLY — the new table is simply
 * absent from every backup from then on, and nothing says so until a restore.
 * This project already has a documented history of migrations landing out of
 * step with code (see `supabase/migrations/README`), and a new SQL function
 * would have to be applied by hand to work at all.
 *
 * Asking PostgREST what exists costs one request and cannot drift.
 */
async function listPublicTables(): Promise<string[]> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) {
    throw new Error('[backup] NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is missing')
  }

  const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  })
  if (!res.ok) {
    throw new Error(`[backup] could not read the PostgREST schema: ${res.status} ${res.statusText}`)
  }

  const spec = await res.json() as {
    definitions?: Record<string, unknown>
    paths?:       Record<string, unknown>
  }

  // PostgREST emits Swagger 2.0, where every exposed relation is a definition.
  // `paths` is the fallback in case that ever changes shape; its keys are
  // `/table` plus `/rpc/function`, so the RPCs have to come out.
  let names = Object.keys(spec.definitions ?? {})
  if (!names.length) {
    names = Object.keys(spec.paths ?? {})
      .map(p => p.replace(/^\//, ''))
      .filter(p => p && !p.startsWith('rpc/'))
  }

  // `_seeded_vendor_review` and friends are diagnostic views from one-shot
  // cleanup migrations. They duplicate rows that are already backed up from
  // the tables underneath them.
  const tables = names.filter(n => !n.startsWith('_')).sort()

  if (!tables.length) {
    throw new Error('[backup] PostgREST reported no tables — refusing to write an empty backup')
  }
  return tables
}

/** Gzip NDJSON. One JSON object per line — streamable on the way back in. */
function pack(rows: unknown[]): Buffer {
  return gzipSync(Buffer.from(rows.map(r => JSON.stringify(r)).join('\n'), 'utf8'))
}

/**
 * Export one table to `backups/<stamp>/<table>.ndjson.gz`.
 *
 * Paged through `fetchAllRows`, because PostgREST caps every response at 1000
 * rows and says nothing when it truncates — the fault that helper exists for,
 * and one that would otherwise hand us a backup quietly missing most of
 * `tasks`.
 */
async function exportTable(table: string, stamp: string) {
  const admin = createAdminClient()
  let rows: Record<string, unknown>[]

  // Paging needs a deterministic order or Postgres may repeat one row across
  // pages and drop another. `id` is the primary key on every table here.
  const ordered = await fetchAllRows<Record<string, unknown>>(
    (from, to) => admin.from(table).select('*').order('id', { ascending: true }).range(from, to),
    { maxRows: MAX_ROWS_PER_TABLE },
  )

  if (ordered.error) {
    // A relation with no `id` cannot be paged deterministically. It is still
    // safe to export in one read IF it fits inside a single page, because then
    // there is no second page for an order to matter to. Anything bigger is
    // refused rather than half-written.
    const one = await admin.from(table).select('*').limit(PAGE_SIZE)
    if (one.error) {
      throw new Error(`[backup] ${table}: unreadable — ${errMsg(one.error)}`)
    }
    if ((one.data?.length ?? 0) >= PAGE_SIZE) {
      throw new Error(
        `[backup] ${table}: cannot be ordered by \`id\` and fills a whole page, so it ` +
        `cannot be exported completely. Give it a unique column to page by before ` +
        `trusting this backup.`,
      )
    }
    rows = one.data ?? []
  } else {
    if (ordered.truncated) {
      throw new Error(
        `[backup] ${table}: more than ${MAX_ROWS_PER_TABLE} rows. Raise MAX_ROWS_PER_TABLE ` +
        `once the worker has the memory for it — this backup is incomplete and is not being kept.`,
      )
    }
    rows = ordered.data
  }

  const body = pack(rows)
  await uploadToR2(`${PREFIX}${stamp}/${table}.ndjson.gz`, body, 'application/gzip')
  return { table, rows: rows.length, bytes: body.byteLength }
}

/**
 * Export `auth.users`.
 *
 * Separate because it is not in the `public` schema and PostgREST does not
 * expose it, so the admin API is the only way to read it. Skipping it would
 * leave every `user_id` in every other table pointing at nothing — the data
 * would restore and then be unusable.
 */
async function exportAuthUsers(stamp: string) {
  const admin = createAdminClient()
  const users: unknown[] = []
  const perPage = 1000
  let complete = false

  // Capped, but the cap is an error rather than a stopping point: silently
  // backing up the first N users is the same class of bug as a truncated table.
  for (let page = 1; page <= 100; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage })
    if (error) throw new Error(`[backup] auth.users: ${errMsg(error)}`)
    const batch = data?.users ?? []
    users.push(...batch)
    if (batch.length < perPage) { complete = true; break }
  }
  if (!complete) {
    throw new Error('[backup] auth.users: more pages than expected — export would be incomplete')
  }

  const body = pack(users)
  await uploadToR2(`${PREFIX}${stamp}/auth_users.ndjson.gz`, body, 'application/gzip')
  return { rows: users.length, bytes: body.byteLength }
}

/**
 * Remove old backups, keeping the newest `keep` COMPLETE ones.
 *
 * "Complete" means the run got as far as writing its manifest. That matters
 * twice over: a half-written directory from a failed run must not be counted
 * as one of the copies we are keeping, and it must not survive either.
 *
 * Runs last, after this backup's own manifest is written, so a failed run can
 * never delete a good old backup to make room for a broken new one.
 */
async function pruneOldBackups(keep: number) {
  const keys = await listR2Keys(PREFIX)

  const stampOf  = (k: string) => k.slice(PREFIX.length).split('/')[0]
  const all      = [...new Set(keys.map(stampOf).filter(Boolean))]
  const complete = new Set(
    keys.filter(k => k.endsWith('/_manifest.json')).map(stampOf),
  )

  // Stamps are ISO timestamps, so sorting them as text sorts them by time.
  const survivors = new Set([...complete].sort().slice(-keep))
  const doomed    = all.filter(s => !survivors.has(s)).sort()

  let removed = 0
  for (const s of doomed) {
    for (const k of keys.filter(k => k.startsWith(`${PREFIX}${s}/`))) {
      await deleteFromR2(k)
      removed++
    }
  }

  if (doomed.length) {
    console.log(`[backup] pruned ${doomed.length} old backup(s), ${removed} object(s)`)
  }
  return { pruned: doomed, objects_removed: removed }
}

export const databaseBackup = inngest.createFunction(
  {
    id:   'database-backup',
    name: 'Daily: back up the database to R2',
    concurrency: { limit: 1 },
  },
  // 03:30 IST. Half an hour after the weekly retention sweep, so the backup
  // records what retention left behind rather than racing it, and well clear of
  // the 02:00-02:10 spawn and reminder cluster.
  // Stays on one timezone deliberately. This is platform maintenance, not a
  // per-org notification: there is one database and it needs one backup a
  // night, not one per timezone the customers are in.
  { cron: 'TZ=Asia/Kolkata 30 3 * * *' },

  async ({ step }) => {
    if (!R2_CONFIGURED) {
      throw new Error(
        '[backup] R2 is not configured — set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, ' +
        'R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME. Refusing to report success ' +
        'without having written a backup.',
      )
    }

    // Inside a step, so it is memoised. Computed in the handler it would be
    // recalculated on every retry and resume, scattering one backup across
    // several directories — none of them complete.
    const stamp = await step.run('stamp', () =>
      new Date().toISOString().replace(/[:.]/g, '-'))

    const tables = await step.run('list-tables', listPublicTables)

    // One step per table: each is its own invocation with its own time budget,
    // and a table that fails is retried on its own rather than restarting the
    // whole backup. Step ids are table names, so they stay stable across
    // retries.
    const results: { table: string; rows: number; bytes: number }[] = []
    for (const table of tables) {
      results.push(await step.run(`export-${table}`, () => exportTable(table, stamp)))
    }

    const auth = await step.run('export-auth-users', () => exportAuthUsers(stamp))

    // The manifest is the marker that this backup is whole. Written only after
    // every table and the auth users are safely in the bucket.
    const manifest = await step.run('write-manifest', async () => {
      const doc = {
        version:     1,
        stamp,
        created_at:  new Date().toISOString(),
        project:     (process.env.NEXT_PUBLIC_SUPABASE_URL ?? '').replace(/^https?:\/\//, ''),
        tables:      results,
        auth_users:  auth.rows,
        total_rows:  results.reduce((n, r) => n + r.rows, 0) + auth.rows,
        total_bytes: results.reduce((n, r) => n + r.bytes, 0) + auth.bytes,
        note:
          'Logical NDJSON export, not pg_dump. Schema, RLS policies, functions and ' +
          'triggers are NOT here — rebuild them from supabase/MASTER_SCHEMA.sql and ' +
          'supabase/migrations, then load these files. auth user password hashes are ' +
          'NOT exported: restored users must reset their password.',
      }
      await uploadToR2(
        `${PREFIX}${stamp}/_manifest.json`,
        Buffer.from(JSON.stringify(doc, null, 2), 'utf8'),
        'application/json',
      )
      return doc
    })

    const pruned = await step.run('prune-old-backups', () => pruneOldBackups(KEEP_BACKUPS))

    console.log(
      `[backup] ${stamp}: ${results.length} table(s), ${manifest.total_rows} row(s), ` +
      `${(manifest.total_bytes / 1048576).toFixed(1)} MB compressed`,
    )

    return {
      stamp,
      tables:      results.length,
      total_rows:  manifest.total_rows,
      total_bytes: manifest.total_bytes,
      pruned:      pruned.pruned.length,
      keep:        KEEP_BACKUPS,
    }
  },
)
