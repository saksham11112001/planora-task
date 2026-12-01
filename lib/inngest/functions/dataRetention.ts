import { inngest }           from '../client'
import { createAdminClient } from '@/lib/supabase/admin'
import { chunk, PAGE_SIZE }  from '@/lib/supabase/fetchAll'

/**
 * Weekly retention sweep — Sunday 03:00 IST.
 *
 * Two tables grow for ever and nothing has ever trimmed them:
 *
 *   activity_log       — written on every task and invoice change, and only
 *                        ever read back as a recent feed (200 rows on the
 *                        page, 500 at most through the API). Nothing
 *                        aggregates it, so rows past the window are storage
 *                        with no reader.
 *   notification_queue — the digest clears UNSENT rows that went stale, but a
 *                        successfully sent row is only marked, never removed.
 *                        Every notification the product has ever sent is still
 *                        in there.
 *
 * On a plan where database size decides the bill, an append-only table nobody
 * reads is money spent on nothing.
 *
 * SAFETY
 * ------
 * Deliberately conservative. Both windows are generous, both are
 * env-overridable without a deploy, and the sweep is bounded per run so it can
 * never become the long-running job that saturates the database — which is
 * exactly how the evening digest took the site down.
 *
 * A backlog larger than one run's ceiling drains over the following weeks
 * rather than in one statement.
 */

/** Read ids first, delete by primary key. An open-ended DELETE over a large
 *  table is itself unbounded work, and this job exists to bound things. */
const MAX_DELETE_PER_TABLE = 5_000

function envDays(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  // A typo must not silently shorten retention — fall back instead.
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback
}

async function sweep(
  table: 'activity_log' | 'notification_queue',
  column: string,
  cutoffIso: string,
  extra?: (q: any) => any,
): Promise<number> {
  const admin = createAdminClient()

  let q = admin.from(table).select('id').lt(column, cutoffIso)
  if (extra) q = extra(q)

  const { data: rows, error } = await q
    .order(column, { ascending: true })
    .limit(Math.min(MAX_DELETE_PER_TABLE, PAGE_SIZE))

  if (error) {
    console.error(`[retention] ${table}: could not read expired rows —`, error.message)
    return 0
  }
  if (!rows?.length) return 0

  let deleted = 0
  for (const ids of chunk(rows.map(r => r.id))) {
    const { error: delErr } = await admin.from(table).delete().in('id', ids)
    if (delErr) {
      // Stop rather than hammer a failing table; next week picks it up.
      console.error(`[retention] ${table}: delete failed —`, delErr.message)
      break
    }
    deleted += ids.length
  }

  console.log(`[retention] ${table}: removed ${deleted} row(s) older than ${cutoffIso}`)
  return deleted
}

export const dataRetention = inngest.createFunction(
  {
    id:   'data-retention',
    name: 'Weekly: trim append-only tables',
    concurrency: { limit: 1 },
  },
  // Sunday 03:00 IST — the quietest slot, and clear of every other job.
  { cron: 'TZ=Asia/Kolkata 0 3 * * 0' },

  async ({ step }) => {
    // A full year of audit history. Long enough that "who changed this in
    // January" is still answerable, short enough to bound the table.
    const activityDays = envDays('ACTIVITY_LOG_RETENTION_DAYS', 365)
    // A sent digest is delivered mail. The row is a receipt, not a record.
    const queueDays    = envDays('NOTIFICATION_QUEUE_RETENTION_DAYS', 30)

    const iso = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()

    const activity = await step.run('trim-activity-log', () =>
      sweep('activity_log', 'created_at', iso(activityDays)))

    const queue = await step.run('trim-notification-queue', () =>
      // Only rows that actually went out. An unsent row is the digest's
      // business, and it has its own staleness rule.
      sweep('notification_queue', 'sent_at', iso(queueDays), q => q.not('sent_at', 'is', null)))

    return {
      activity_log_removed:       activity,
      notification_queue_removed: queue,
      activity_retention_days:    activityDays,
      queue_retention_days:       queueDays,
    }
  }
)
