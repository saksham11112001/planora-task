import { createAdminClient } from '@/lib/supabase/admin'
import { istDate, slotRow, ceilingVerdict, insertVerdict } from './gateRules'

function envInt(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  // A typo must not silently stop the firm's mail, nor uncap it.
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : fallback
}

/**
 * Most emails one person may receive in a day, across every event type.
 *
 * This is a safety ceiling, not the dedup rule. Dedup is the unique key on
 * (user_id, event_type, sent_date), and that key is deliberately per task:
 * dailyReminders passes `daily_reminder_${task.id}`, so somebody with forty
 * tasks due inside the three-day window has forty distinct keys and nothing
 * else would stand between them and forty emails.
 *
 * Brevo's free plan allows 300 sends a day for the whole product, and a 402
 * drops EVERY later email that day, transactional mail included — see
 * lib/email/resend.ts. One busy person must not be able to spend the firm's
 * entire quota, so the ceiling is per user and the overflow is held.
 */
const MAX_PER_USER_PER_DAY = envInt('EMAIL_MAX_PER_USER_PER_DAY', 10)

/**
 * Returns true when this user may be sent THIS TYPE of email today, and
 * records the slot as taken.
 *
 * Two independent gates:
 *
 *   1. Dedup — the unique key (user_id, event_type, sent_date). The same event
 *      type cannot reach the same person twice in one IST day. How coarse that
 *      is, is the caller's choice: 'task_commented' is one a day, while
 *      `daily_reminder_${task.id}` is one per task per day.
 *   2. Ceiling — MAX_PER_USER_PER_DAY across all event types, so a person with
 *      a lot of due work cannot drain the daily sending quota.
 *
 * Fails OPEN on a database error: a notification that never went out is worse
 * than one that went out twice. It fails CLOSED on the ceiling, because there
 * not sending is the entire point.
 *
 * The decisions live in `gateRules.ts`, which imports nothing and is tested.
 * What is left here is the two queries.
 *
 * SCHEMA THIS DEPENDS ON
 * ----------------------
 * `create_email_log.sql` built this table with a column `email_type` and a
 * narrow unique key of (user_id, sent_date). Neither matches what this
 * function writes. `fix_email_daily_log_event_type.sql` converges the table to
 * the shape used here, and it has to be applied BY HAND — there is no
 * migration runner (see supabase/migrations/README). Until it is applied this
 * function either fails open on every call, because `event_type` does not
 * exist, or allows exactly one email per person per day, because the narrow
 * key gives the first send the only slot. Neither is what the callers expect.
 */
export async function acquireEmailSlot(
  userId: string,
  eventType: string = 'general'
): Promise<boolean> {
  const admin = createAdminClient()
  const nowMs = Date.now()

  // Ceiling first: somebody already at the limit costs one counted read
  // instead of an insert whose outcome then has to be unpicked.
  const { count, error: countErr } = await admin
    .from('email_daily_log')
    .select('id', { count: 'exact', head: true })
    .eq('user_id',   userId)
    .eq('sent_date', istDate(nowMs))

  if (countErr) {
    // Fail open, but loudly. A ceiling that stops working quietly is how a
    // sending quota gets drained.
    console.error('[email-gate] could not count sends for today, allowing:', countErr.message)
  }

  if (ceilingVerdict(count, Boolean(countErr), MAX_PER_USER_PER_DAY) === 'hold') {
    console.warn(
      `[email-gate] ${userId} is at the ${MAX_PER_USER_PER_DAY}/day ceiling — holding ${eventType}`,
    )
    return false
  }

  // The insert IS the dedup check. The unique key decides, not a read taken
  // beforehand, so two concurrent runs cannot both win the same slot.
  const { error } = await admin
    .from('email_daily_log')
    .insert(slotRow(userId, eventType, nowMs))

  if (error) {
    if (insertVerdict(error.code) === 'already-sent') return false
    console.error(
      '[email-gate] gate unusable, allowing send:',
      error.code ?? '?', error.message,
    )
    return true
  }

  return true
}
