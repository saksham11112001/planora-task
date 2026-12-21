import { inngest }           from '../client'
import { createAdminClient } from '@/lib/supabase/admin'
import { resend, MARKETING_FROM } from '@/lib/email/resend'
import { selectNextItem }    from '@/lib/email/engagementContent'
import { engagementEmailHtml, engagementEmailText, engagementEmailSubject } from '@/lib/email/templates/engagementEmail'
import { marketingUnsubUrl } from '@/lib/email/marketingToken'
import { unsubscribeHeaders } from '@/lib/email/unsubscribeHeaders'
import { chunk, fetchAllRows } from '@/lib/supabase/fetchAll'
import { localCronTriggers, orgScopeAtLocalTime } from '../orgClock'

/**
 * Weekly engagement email — Tuesday 10:30 AM in each org's own timezone (good
 * open-rate slot, clear of the Monday scramble and the 8:15 digest).
 *
 * Tuesday means Tuesday where the reader is. At 10:30 on a Sydney Tuesday it
 * is still Monday evening in UTC, so one fixed cron reaches half the world on
 * the wrong day — which for a marketing send is most of the point of picking
 * Tuesday at all.
 *
 * Behaviour:
 *  - Recipients: active owners/admins of any org (the decision makers),
 *    deduped across orgs, excluding marketing_opt_out users.
 *  - Each user gets the FIRST catalogue item they haven't received yet
 *    (marketing_email_log tracks per-user history), so two users who joined
 *    at different times are simply at different points of the same journey —
 *    and nobody ever gets a repeat. 102 items ≈ two years of weekly content.
 *  - Cadence: ENGAGEMENT_CADENCE_WEEKS env (default 1 = weekly; set 2 for
 *    biweekly — odd ISO weeks are skipped).
 *  - Sends are error-checked (the Brevo wrapper RETURNS errors); a failed
 *    send is not logged, so it retries next run.
 */
export const engagementEmails = inngest.createFunction(
  { id: 'engagement-weekly', name: 'Weekly engagement email (Tue 10:30 local)', concurrency: { limit: 1 } },
  localCronTriggers(10, 30, { dayOfWeek: '2' }),
  async ({ step }) => {
    const cadence = Math.max(1, parseInt(process.env.ENGAGEMENT_CADENCE_WEEKS ?? '1', 10) || 1)
    if (cadence > 1) {
      const week = Math.floor(Date.now() / (7 * 86400_000))
      if (week % cadence !== 0) return { skipped: 'off-week', cadence }
    }

    const admin = createAdminClient()

    // Whose Tuesday morning is it? One trigger per timezone, so most runs of
    // this function belong to a zone with nobody in it.
    const scope = await orgScopeAtLocalTime(admin, 10, 30)
    if (!scope) return { sent: 0, skipped: 'no country at 10:30 local' }
    if (scope.onlyOrgIds?.length === 0) return { sent: 0, skipped: `no orgs in ${scope.countries.join(',')}` }

    // 1. Recipients: owners + admins with active memberships, deduped
    const recipients = await step.run('fetch-recipients', async () => {
      const { data } = await admin
        .from('org_members')
        .select('user_id, org_id, users!org_members_user_id_fkey(id, name, email, marketing_opt_out)')
        .in('role', ['owner', 'admin'])
        .eq('is_active', true)
        .limit(2000)
      const seen = new Set<string>()
      const out: { id: string; name: string; email: string }[] = []
      for (const m of data ?? []) {
        const u = (m as any).users
        if (!u?.email || seen.has(u.id)) continue
        seen.add(u.id)
        if (u.marketing_opt_out) continue
        // A person has no timezone of their own, so their FIRST membership
        // decides which Tuesday is theirs — deliberately the same membership
        // the dedupe above already picked. Keying off "any org in this firing"
        // instead would send someone who owns both an Indian and an Australian
        // org two different items in one week, because the content selector
        // hands out the first one they have not had yet.
        if (!scope.includes((m as any).org_id as string)) continue
        out.push({ id: u.id, name: (u.name as string)?.split(' ')[0] || 'there', email: u.email })
      }
      return out
    })
    if (!recipients.length) return { sent: 0 }

    // 2. Sent history for all recipients.
    //
    // CHUNKED AND PAGED, and it has to be. This read is the ONLY thing
    // standing between a user and a repeat of an email they have already had,
    // and it was a single unpaged .in() over every recipient. PostgREST caps a
    // response at 1000 rows in silence, and this table holds one row per user
    // PER TEMPLATE — so once the average recipient had received two pieces,
    // 500 recipients crossed the cap and the history came back short.
    //
    // A short history does not fail loudly. It makes the selector pick an item
    // the user already received, the mail goes out, and only then does the log
    // insert trip the UNIQUE (user_id, template_id) constraint — protecting the
    // log, not the reader, who now has the same email twice.
    //
    // Ordered by sent_at so the LAST item per user is identifiable; the
    // category rotation below needs it.
    const { history, historyIncomplete } = await step.run('fetch-history', async () => {
      const rows: { user_id: string; template_id: string; sent_at: string }[] = []
      let incomplete = false
      for (const part of chunk(recipients.map(r => r.id))) {
        const { data, error, truncated } = await fetchAllRows<{
          user_id: string; template_id: string; sent_at: string
        }>(
          (from, to) => admin
            .from('marketing_email_log')
            .select('user_id, template_id, sent_at')
            .in('user_id', part)
            .order('sent_at', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to),
          { maxRows: 100_000 },
        )
        if (error || truncated) incomplete = true
        if (data) rows.push(...data)
      }
      return { history: rows, historyIncomplete: incomplete }
    })

    // Refuse the whole run rather than send duplicates to an unknown subset.
    // A week with no engagement email costs nothing; a week where part of the
    // list gets a repeat costs trust and unsubscribes.
    if (historyIncomplete) {
      console.error('[engagement] send history incomplete — run skipped to avoid duplicate sends')
      return { sent: 0, skipped: 'incomplete-history' }
    }

    const historyByUser: Record<string, string[]> = {}
    const lastTemplateByUser: Record<string, string> = {}
    for (const row of history) {
      (historyByUser[row.user_id] ??= []).push(row.template_id)
      lastTemplateByUser[row.user_id] = row.template_id   // rows are sent_at ascending
    }

    // 3. Send — capped per run to keep within Brevo daily limits
    const MAX_PER_RUN = 500
    let sent = 0, exhausted = 0

    for (const r of recipients) {
      if (sent >= MAX_PER_RUN) break
      const already = new Set(historyByUser[r.id] ?? [])

      // Next unreceived piece, preferring a different category from their last
      // send. Rules and rationale live with the catalogue in engagementContent.
      const item = selectNextItem(already, lastTemplateByUser[r.id])
      if (!item) { exhausted++; continue }   // finished the whole catalogue

      await step.run(`send-${r.id}-${item.id}`, async () => {
        const unsubscribeUrl = marketingUnsubUrl(r.id)
        const { error } = await resend.emails.send({
          // The promotional identity. Identical to FROM until
          // MARKETING_FROM_EMAIL is set, at which point this campaign stops
          // spending the reputation the vendor chases depend on.
          from:    MARKETING_FROM,
          to:      r.email,
          subject: engagementEmailSubject(item),
          html:    engagementEmailHtml(item, { recipientName: r.name, unsubscribeUrl }),
          text:    engagementEmailText(item, { recipientName: r.name, unsubscribeUrl }),
          // One-click unsubscribe. The URL was only ever in the body, where
          // the recipient has to go looking for it — these headers are what
          // Gmail and Outlook read to put their own Unsubscribe button beside
          // the sender name, and since February 2024 Gmail and Yahoo expect
          // them of bulk senders.
          //
          // This matters more here than on vendor mail. This IS the bulk
          // promotional send, and a recipient who cannot find the opt-out
          // reaches for "report spam" instead — a verdict recorded against
          // upfloat.co, the same domain that carries every customer's vendor
          // chases and every task notification.
          headers: unsubscribeHeaders(unsubscribeUrl),
        }) ?? {}
        if (error) {
          console.error('[engagement] send failed for', r.email, '—', error)
          return // not logged → retries next week
        }
        const { error: logErr } = await admin.from('marketing_email_log')
          .insert({ user_id: r.id, template_id: item.id })
        if (logErr) console.error('[engagement] log insert failed:', logErr.message)
        sent++
      })
    }

    return { recipients: recipients.length, sent, exhausted }
  }
)
