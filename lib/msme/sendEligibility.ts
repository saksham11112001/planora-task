/**
 * The single rule that decides whether a vendor may be emailed for a given
 * half-year.
 *
 * WHY THIS EXISTS
 * ---------------
 * Three places asked the same question and answered it differently:
 *
 *   - "Shoot email"            (app/api/msme/vendors/[id]/shoot-email)
 *   - bulk send                (app/api/msme/bulk-shoot)
 *   - the nightly reminder     (lib/inngest/functions/msmeReminders.ts)
 *
 * They already disagreed before half-yearly periods existed: bulk-shoot
 * silently dropped a vendor whose cap was reached, shoot-email returned a 422
 * explaining it, and the cron applied its own cap again. Making all three
 * period-aware by editing each one separately would have multiplied that
 * divergence by two cycles.
 *
 * Everything here is pure, so the rules are testable without a database, and
 * nothing reads a clock.
 *
 * THE TWO COUNTERS
 * ----------------
 * Read lib/msme/declarations.ts first. In short:
 *   lifetimeEmailCount — msme_vendors.email_count. Monotonic, never reset.
 *                        Says whether this vendor has ever been emailed.
 *   periodEmailCount   — msme_declarations.email_count. Reminders sent for the
 *                        half-year being chased. Restarts each cycle.
 *
 * Neither is the slot ledger any more. Slots are per PACK TERM: the question
 * is whether this vendor was emailed since the term began, which is
 * last_emailed_at against PackEntitlement.termStart. Counting slots over a
 * lifetime while selling the pack annually meant a renewal bought no new
 * allowance at all.
 *
 * The cap applies to the period count. Applying it to the lifetime count is
 * what would make a vendor chased four times in September unreachable in
 * March — i.e. it would break the feature outright.
 */
import { isBlockingBounce } from './bounceKind.ts'

export type SendSkipReason =
  | 'bounced'            // unsubscribed, or the address hard-bounced
  | 'already_declared'   // they have already answered FOR THIS PERIOD
  | 'max_emails'         // the cap for THIS PERIOD is reached
  | 'slot_limit'         // no vendor slot left in the org's pack

export type SendDecision =
  | { send: true;  consumesSlot: boolean; attemptNo: number }
  | { send: false; reason: SendSkipReason }

/** A declaration's status for the period being chased. 'none' means no
 *  declaration row exists yet, i.e. this cycle has not started for them. */
export type PeriodStatus = 'none' | 'pending' | 'emailed' | 'submitted' | 'not_msme'

export interface SendInput {
  /** msme_vendors.email_bounced — unsubscribed or bounced. */
  emailBounced:       boolean
  /**
   * msme_vendors.bounce_reason. Decides whether the bounce actually blocks:
   * a full mailbox is not an opt-out, and treating it as one made a vendor
   * permanently unreachable. See lib/msme/bounceKind.ts.
   *
   * Optional so a caller that cannot supply it keeps the old, stricter
   * behaviour — omitting it blocks, which is the safe direction.
   */
  bounceReason?:      string | null
  /** Status of the declaration for the period being chased. */
  periodStatus:       PeriodStatus
  /** Emails already sent for THIS period. */
  periodEmailCount:   number
  /** Lifetime emails ever sent to this vendor. The slot ledger. */
  lifetimeEmailCount: number
  /**
   * msme_vendors.last_emailed_at — when this vendor was last emailed, ever.
   *
   * Written by all three send paths alongside email_count, so "emailed at
   * some point during the current term" is exactly `last_emailed_at >=
   * termStart`: it is the most recent send, and a maximum is inside the
   * window precisely when at least one send is.
   */
  lastEmailedAt?:     string | null
  /**
   * PackEntitlement.termStart. Absent or null counts slots over all time,
   * which is the free tier, an expired pack, and the behaviour every caller
   * had before packs became annual.
   */
  termStart?:         string | null
  /** 1 (immediate) + the number of configured follow-up intervals. */
  maxEmails:          number
  /** Vendor slots still available in the org's pack. */
  slotsRemaining:     number
}

/**
 * Order matters.
 *
 * Bounce is first: it is an opt-out, and every send to a dead address chips
 * away at sender reputation, pushing ALL of the firm's vendor mail towards
 * spam. Nothing justifies overriding it.
 *
 * "Already declared" comes before the cap so a vendor who answered on the
 * first email is reported as done rather than as having emails remaining.
 *
 * The slot check is LAST, because it is the only one that depends on
 * org-level budget rather than the vendor, and a vendor who is ineligible
 * anyway must not be counted against that budget.
 */
/**
 * Whether emailing this vendor spends one of the org's slots.
 *
 * The allowance is per pack term, so what matters is whether this vendor has
 * already been emailed WITHIN the current term — not whether they have ever
 * been emailed. A vendor chased last year is a new slot this year, because
 * this year's 250 is what this year's payment bought.
 *
 * With no term (`termStart` null) it falls back to the old lifetime rule, so
 * the free tier and an expired pack behave exactly as they always did.
 */
export function consumesSlotThisTerm(
  lastEmailedAt:      string | null | undefined,
  lifetimeEmailCount: number,
  termStart:          string | null | undefined,
): boolean {
  // Either column alone is enough to know they have been emailed. They are
  // always written together, but reading both means an inconsistent row
  // cannot be mistaken for a vendor who has never been contacted.
  const everEmailed = lifetimeEmailCount > 0 || !!lastEmailedAt
  if (!everEmailed) return true

  // No term to scope to: slots are counted over all time, so a vendor already
  // emailed costs nothing.
  if (!termStart) return false

  // Emailed at some point, but there is no date to place it. Charge for the
  // slot rather than assume it fell inside this term — guessing the other way
  // gives away allowance that was paid for.
  if (!lastEmailedAt) return true

  return new Date(lastEmailedAt).getTime() < new Date(termStart).getTime()
}

export function decideSend(o: SendInput): SendDecision {
  // Not `if (o.emailBounced)`: that blocked a soft bounce for ever, so one
  // full inbox on one day permanently silenced a vendor whose address was
  // correct all along.
  if (isBlockingBounce(o.emailBounced, o.bounceReason)) {
    return { send: false, reason: 'bounced' }
  }

  // Scoped to the period: a September submission must not block the March
  // chase. That is the whole point of the period dimension.
  if (o.periodStatus === 'submitted' || o.periodStatus === 'not_msme') {
    return { send: false, reason: 'already_declared' }
  }

  if (o.periodEmailCount >= o.maxEmails) return { send: false, reason: 'max_emails' }

  // Per pack term, not per lifetime — see consumesSlotThisTerm. Within one
  // term a vendor chased in an earlier half-year still costs nothing, which is
  // what keeps the September and March cycles from each charging for the same
  // vendor.
  const consumesSlot = consumesSlotThisTerm(o.lastEmailedAt, o.lifetimeEmailCount, o.termStart)
  if (consumesSlot && o.slotsRemaining <= 0) return { send: false, reason: 'slot_limit' }

  return {
    send: true,
    consumesSlot,
    // The attempt number shown in the email ("reminder 2 of 5") is the
    // position within THIS period's sequence, not the vendor's lifetime.
    attemptNo: o.periodEmailCount + 1,
  }
}

/** Why a vendor was skipped, for the bulk send's error list and the 422 the
 *  single send returns. */
export function sendSkipText(reason: SendSkipReason, maxEmails: number): string {
  switch (reason) {
    case 'bounced':          return 'This vendor has unsubscribed or their email bounced — cannot send further emails.'
    case 'already_declared': return 'Vendor has already submitted their details for this period'
    case 'max_emails':       return `Maximum ${maxEmails} emails already sent to this vendor for this period`
    case 'slot_limit':       return 'Email slot limit reached. Upgrade your pack to contact more vendors.'
  }
}

export interface PlanItem<T> {
  vendor:   T
  decision: SendDecision
}

/**
 * Apply decideSend across a batch, drawing down the slot budget as it goes.
 *
 * The budget has to be spent in order rather than pre-sliced: before this,
 * bulk-shoot took the first N never-emailed vendors and dropped the rest, so
 * a batch of 3 new and 40 returning vendors with 2 slots left silently
 * dropped one vendor with no reason attached. Here every vendor gets a
 * decision, and the caller can report exactly why each was skipped.
 */
export function planSends<T>(
  vendors: T[],
  read: (v: T) => Omit<SendInput, 'slotsRemaining'>,
  slotsRemaining: number,
): PlanItem<T>[] {
  let budget = Math.max(0, slotsRemaining)
  return vendors.map(vendor => {
    const decision = decideSend({ ...read(vendor), slotsRemaining: budget })
    if (decision.send && decision.consumesSlot) budget--
    return { vendor, decision }
  })
}
