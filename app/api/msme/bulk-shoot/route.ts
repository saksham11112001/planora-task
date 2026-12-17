// Bulk email sender — fires all vendor emails in parallel server-side.
// Auth + pack-limit check happens once, then all eligible vendors are emailed concurrently.
// Returns immediately with { sent, failed, errors[] } — no sequential blocking.
import { NextRequest, NextResponse } from 'next/server'
import { createClient }             from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/supabase/authUser'
import { createAdminClient }        from '@/lib/supabase/admin'
import { getApiOrgMembership }      from '@/lib/supabase/apiActiveOrg'
import { sendMsmeVendorEmail }      from '@/lib/email/send'
import { DEFAULT_EMAIL_SCHEDULE }   from '@/lib/msme/emailSchedule'
import { getSlotUsage }             from '@/lib/msme/slots'
import { currentPeriod, isValidPeriodEnd, describePeriod } from '@/lib/msme/periods'
import { msmeToday }            from '@/lib/msme/today'
import { ensureDeclarations, getPreviousDeclarations } from '@/lib/msme/declarations'
import { planSends, sendSkipText }  from '@/lib/msme/sendEligibility'
import { chunk }                    from '@/lib/supabase/fetchAll'
import crypto                       from 'node:crypto'

const APP_URL = process.env.NEXT_PUBLIC_APP_URL ?? 'https://upfloat.co'

export async function POST(req: NextRequest) {
  const supabase = await createClient()
  const user = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorised' }, { status: 401 })

  const mb = await getApiOrgMembership(supabase, user.id, req, 'org_id, role, organisations(name)')
  if (!mb) return NextResponse.json({ error: 'Not a member' }, { status: 403 })
  if (!['owner', 'admin', 'manager'].includes(mb.role)) {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 })
  }

  const body = await req.json()
  const { vendor_ids, period_end: rawPeriod } = body as { vendor_ids?: string[]; period_end?: string }
  if (!Array.isArray(vendor_ids) || vendor_ids.length === 0) {
    return NextResponse.json({ error: 'vendor_ids array required' }, { status: 400 })
  }
  if (vendor_ids.length > 500) {
    return NextResponse.json({ error: 'Maximum 500 vendors per bulk send' }, { status: 400 })
  }

  // Which half-year this batch chases. The UI sends the selected period.
  const periodEnd = isValidPeriodEnd(rawPeriod)
    ? rawPeriod
    : currentPeriod(msmeToday()).periodEnd
  const period = describePeriod(periodEnd)

  const admin   = createAdminClient()
  const orgName = (mb.organisations as any)?.name ?? 'Your firm'

  // Fetch all settings in parallel — one DB round-trip for the whole batch
  const [
    { data: scheduleRow },
    { data: ccRow },
    { data: contactRow },
    slots,
  ] = await Promise.all([
    admin.from('org_feature_settings').select('config').eq('org_id', mb.org_id).eq('feature_key', 'msme_email_schedule').maybeSingle(),
    admin.from('org_feature_settings').select('config').eq('org_id', mb.org_id).eq('feature_key', 'msme_cc_email').maybeSingle(),
    admin.from('org_feature_settings').select('config').eq('org_id', mb.org_id).eq('feature_key', 'msme_contact_person').maybeSingle(),
    getSlotUsage(admin, mb.org_id, period.financialYear),
  ])

  const intervalDays: number[] = (scheduleRow?.config?.days as number[] | undefined) ?? DEFAULT_EMAIL_SCHEDULE
  const maxEmails               = intervalDays.length + 1
  // Slots belong to the financial year of the period being sent for, and a
  // year with no pack falls back to the free allowance. getSlotUsage owns both
  // rules so this gate cannot drift from the meter the vendor list shows.
  const vendorLimit             = slots.entitlement.vendorLimit
  const slotsRemaining          = slots.slotsRemaining
  const cc                      = (ccRow?.config as { email?: string } | null)?.email || undefined
  const contactPerson           = (contactRow?.config as { name?: string; email?: string; phone?: string } | null) ?? null

  // Fetch the requested vendors, CHUNKED.
  //
  // This was one .in() over the whole batch. At the 500-id cap that is about
  // 20 KB of query string — PostgREST reads a select as a GET — and the
  // proxies in front of Postgres answer a URL that long with 414. A 414 comes
  // back as no rows, so the largest sends, the ones a firm runs at the
  // deadline, would have reported "0 sent" with no error and no explanation.
  // lib/supabase/fetchAll.ts carries this exact warning; the CA spawn job hit
  // it first.
  const vendors: Array<{
    id: string; vendor_name: string; vendor_email: string; status: string
    email_count: number; email_bounced: boolean; bounce_reason: string | null
  }> = []
  for (const part of chunk(vendor_ids)) {
    const { data, error } = await admin
      .from('msme_vendors')
      .select('id, vendor_name, vendor_email, status, email_count, email_bounced, bounce_reason')
      .eq('org_id', mb.org_id)
      .eq('is_deleted', false)
      // Deliberately NOT filtered on email_bounced here. That filter could not
      // tell an opt-out from a mailbox that was full for an hour, so it silenced
      // the second kind for ever; and a vendor dropped by the query vanishes
      // from the response with no reason attached. planSends blocks the ones
      // that must be blocked and reports every skip with its cause.
      .in('id', part)
    if (error) {
      // Refuse the batch rather than send to the part that happened to load.
      // A partial send is the worst outcome here: the firm cannot tell which
      // vendors went, and re-running charges the gate again for the rest.
      console.error('[msme/bulk-shoot] vendor read failed:', error.message)
      return NextResponse.json({ error: 'Could not load the selected vendors. Please try again.' }, { status: 503 })
    }
    if (data) vendors.push(...(data as typeof vendors))
  }

  if (!vendors.length) return NextResponse.json({ sent: 0, failed: 0, errors: [] })

  // Open this period's declaration for each vendor, pre-filled from their
  // previous one. Batched: per-vendor calls would be ~1500 round trips for a
  // 500-vendor batch and would not finish inside the request.
  const [declarations, previous] = await Promise.all([
    ensureDeclarations(admin, { orgId: mb.org_id, vendorIds: vendors.map(v => v.id), periodEnd }),
    getPreviousDeclarations(admin, mb.org_id, vendors.map(v => v.id), periodEnd),
  ])

  // One shared rule for eligibility, with the slot budget drawn down in order.
  //
  // This replaces slicing the never-emailed vendors by the budget and dropping
  // the remainder: that counted returning vendors against a budget they do not
  // consume, and the dropped ones vanished from the response with no reason
  // attached. Now every vendor comes back with its own outcome.
  const plan = planSends(vendors, v => ({
    emailBounced:       !!v.email_bounced,
    bounceReason:       v.bounce_reason,
    // 'none' would restart a cycle the vendor is already mid-way through, so a
    // vendor whose declaration could not be opened is reported, not sent to.
    periodStatus:       declarations.get(v.id)?.status ?? 'none',
    periodEmailCount:   declarations.get(v.id)?.email_count ?? 0,
    lifetimeEmailCount: v.email_count,
    // Slots belong to a financial year, so what decides whether this vendor
    // costs one is whether it has already been counted against this year.
    emailedThisYear:    slots.countedVendorIds.has(v.id),
    maxEmails,
  }), slotsRemaining)

  const eligible    = plan.filter(p => p.decision.send).map(p => p.vendor)
  const skipped     = plan.filter(p => !p.decision.send)
  const skippedSlot = skipped.filter(p => !p.decision.send && p.decision.reason === 'slot_limit').length

  // Skipped vendors are reported with their reason rather than silently
  // dropped, so a firm can see why 12 of 60 were not contacted.
  const skippedErrors = skipped.map(p => ({
    vendor_id:    p.vendor.id,
    vendor_name:  p.vendor.vendor_name,
    vendor_email: p.vendor.vendor_email,
    reason:       p.decision.send ? '' : sendSkipText(p.decision.reason, maxEmails),
  }))

  if (eligible.length === 0) {
    return NextResponse.json({
      sent: 0, failed: 0, skipped_slot_limit: skippedSlot,
      skipped: skippedErrors, period_end: periodEnd, errors: [],
    })
  }

  // Send all emails in parallel
  const results = await Promise.allSettled(
    eligible.map(async vendor => {
      const rawToken  = crypto.randomBytes(32).toString('hex')
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex')
      const expiresAt = new Date(Date.now() + 30 * 86400_000).toISOString()
      const declaration = declarations.get(vendor.id)
      // "Reminder 2 of 5" counts within THIS half-year. The lifetime count
      // would label a returning vendor's first March email as their fourth.
      const attempt   = Math.min((declaration?.email_count ?? 0) + 1, 5) as 1 | 2 | 3 | 4 | 5

      await admin.from('msme_tokens').insert({
        vendor_id: vendor.id,
        org_id:    mb.org_id,
        token_hash: tokenHash,
        expires_at: expiresAt,
        // Binds the link to one half-year, so an old email cannot be reopened
        // to overwrite a later period's declaration.
        period_end: periodEnd,
      })

      const formUrl        = `${APP_URL}/msme/form/${rawToken}`
      const unsubscribeUrl = `${APP_URL}/api/msme/unsubscribe/${rawToken}`

      const { error: sendErr } = await sendMsmeVendorEmail({
        to:             vendor.vendor_email,
        vendorName:     vendor.vendor_name,
        orgName,
        formUrl,
        unsubscribeUrl,
        attemptNo:      attempt,
        totalEmails:    maxEmails,
        cc,
        contactName:    contactPerson?.name,
        contactEmail:   contactPerson?.email,
        contactPhone:   contactPerson?.phone,
        asOn:           period.asOn,
        periodLabel:    period.rangeLabel,
        isReturning:    !!previous.get(vendor.id)?.submitted_at,
      }) ?? {}

      if (sendErr) {
        // Clean up orphan token on failure
        await admin.from('msme_tokens').delete().eq('token_hash', tokenHash)
        throw new Error(typeof sendErr === 'string' ? sendErr : (sendErr as any)?.message ?? 'Email delivery failed')
      }

      const sentAt = new Date().toISOString()

      // All writes for this vendor issued together, and deliberately WITHOUT
      // syncVendorMirror.
      //
      // This loop runs for up to 500 vendors concurrently. Recomputing the
      // mirror would add a read and a write each — and over-fanning out
      // against Supabase is what once saturated the API tier and took the
      // site down (see lib/supabase/fetchAll.ts). The mirror is a derived
      // cache: status is written directly below, and the next submission
      // recomputes it exactly. The single-vendor send, which is not a fan-out,
      // still syncs it properly.
      // The email is GONE. Nothing below can un-send it, so nothing below is
      // allowed to report it as a failure.
      //
      // These writes used to sit in the same Promise.all the send threw from,
      // so a database hiccup after a successful delivery marked the vendor
      // failed. The firm would then press send again and the vendor would get
      // a second copy of a mail they already had — the one outcome this whole
      // module exists to avoid, caused by the bookkeeping rather than the
      // sending.
      try {
        await Promise.all([
        admin.from('msme_vendors').update({
          // The LIFETIME chase counter: incremented, never set to a
          // per-period value and never reset. It is what the list shows as
          // "emailed 7 times, ever", and what tells a vendor who has never
          // been contacted from one who has. Slots are no longer counted from
          // it — that moved to declarations per financial year, see
          // lib/msme/slots.ts — but resetting it would still misreport every
          // returning vendor as new.
          email_count:     vendor.email_count + 1,
          last_emailed_at: sentAt,
          status:          'emailed',
          // Clear a stale reason from a previous soft bounce, as the single
          // send does. Only soft bounces reach here; planSends refuses the
          // blocking kinds, and the webhook writes the reason back if this
          // send fails too.
          ...(vendor.bounce_reason ? { bounce_reason: null } : {}),
        }).eq('id', vendor.id),
        admin.from('msme_email_log').insert({
          vendor_id:  vendor.id,
          org_id:     mb.org_id,
          attempt_no: attempt,
          period_end: periodEnd,
        }),
        // This period's own chase counter — the one the reminder cron reads.
        ...(declaration ? [
          admin.from('msme_declarations').update({
            status:          'emailed',
            email_count:     attempt,
            last_emailed_at: sentAt,
          }).eq('id', declaration.id),
        ] : []),
        ])
      } catch (bookErr) {
        // Logged with the vendor id so the row can be reconciled by hand. The
        // visible consequence of landing here is a chase counter one behind,
        // which the next send or submission corrects.
        console.error(
          '[msme/bulk-shoot] email delivered but bookkeeping failed for vendor',
          vendor.id, (bookErr as Error)?.message ?? bookErr,
        )
      }

      return vendor.id
    })
  )

  const sent   = results.filter(r => r.status === 'fulfilled').length
  const errors = results
    .map((r, i) => r.status === 'rejected' ? { vendor_id: eligible[i].id, vendor_name: eligible[i].vendor_name, vendor_email: eligible[i].vendor_email, reason: (r.reason as Error)?.message ?? 'Unknown error' } : null)
    .filter(Boolean) as { vendor_id: string; vendor_name: string; vendor_email: string; reason: string }[]

  return NextResponse.json({
    sent,
    failed:            errors.length,
    skipped_slot_limit: skippedSlot,
    // Every vendor that was not contacted, with the reason. Previously these
    // were dropped from the response entirely.
    skipped:           skippedErrors,
    period_end:        periodEnd,
    errors,
  })
}
