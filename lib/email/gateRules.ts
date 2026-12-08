/**
 * The decisions the once-a-day email gate makes, as pure functions.
 *
 * Deliberately importing nothing. `gate.ts` has to reach for the admin client,
 * which makes it unreachable from the test runner — bare Node cannot resolve
 * the `@/` alias and there is no loader configured. Keeping the rules here
 * means the parts that are easy to get wrong are the parts that are tested,
 * and `gate.ts` is left doing only the two queries.
 *
 * See `gate.ts` for how these fit together and why the gate exists at all.
 */

/**
 * The IST calendar date for a moment in time.
 *
 * The window has to be IST, not UTC. A UTC date rolls over at 05:30 IST and
 * would hand somebody a fresh slot in the middle of their working morning.
 */
export function istDate(nowMs: number): string {
  return new Date(nowMs + 5.5 * 3600 * 1000).toISOString().split('T')[0]
}

/** The row that claims a slot. */
export function slotRow(userId: string, eventType: string, nowMs: number) {
  return {
    user_id:    userId,
    // `event_type`, NOT `email_type`. create_email_log.sql built the column
    // under the other name and nothing reconciled the two for a long time;
    // fix_email_daily_log_event_type.sql is what makes this correct.
    event_type: eventType,
    sent_date:  istDate(nowMs),
  }
}

/**
 * Whether the per-user daily ceiling allows another send.
 *
 * `hold` is a refusal, not an error: the ceiling exists to stop sending, so
 * failing closed is the whole point. A count that could not be read is the
 * opposite case — it tells us nothing, so it must not silence the firm's mail.
 */
export function ceilingVerdict(
  todayCount:  number | null | undefined,
  countFailed: boolean,
  max:         number,
): 'hold' | 'proceed' {
  if (countFailed) return 'proceed'
  return (todayCount ?? 0) >= max ? 'hold' : 'proceed'
}

/**
 * What a failed insert means.
 *
 * `already-sent` is the gate working: the unique key refused a second send of
 * this event type today. Anything else is the gate itself being broken — a
 * missing column arrives as 42703 or PGRST204 — and in that state no daily
 * limit is being applied at all, which is worth knowing about.
 */
export function insertVerdict(code: string | null | undefined): 'already-sent' | 'gate-broken' {
  // 23505 = unique_violation.
  return code === '23505' ? 'already-sent' : 'gate-broken'
}
