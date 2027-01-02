'use client'
import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import MsmeWalkthrough from './MsmeWalkthrough'
import MsmeTour        from './MsmeTour'
import MsmePresumptionPack from './MsmePresumptionPack'
import MsmeReports from './MsmeReports'
import { buildPresumptionPack } from '@/lib/msme/presumption'
import { classifyBounce, bounceCopy } from '@/lib/msme/bounceKind'
import type { BounceKind } from '@/lib/msme/bounceKind'
import { msmeToday } from '@/lib/msme/today'
import { describePeriod } from '@/lib/msme/periods'
import { planSends, summarisePlan } from '@/lib/msme/sendEligibility'
import type { PresumptionPack } from '@/lib/msme/presumption'
import * as XLSX from 'xlsx'
import { MSME_PACKS, selectableFinancialYears } from '@/lib/msme/packs'
import { createClient } from '@/lib/supabase/client'
import { RecordOfflineModal } from './RecordOfflineModal'
import { confirmAction } from '@/store/appStore'
import { mutateJson } from '@/lib/http/mutate'

const ACCENT = '#0d9488'

interface Vendor {
  id: string
  vendor_name: string
  vendor_email: string
  gstin: string | null
  pan: string | null
  status: 'pending' | 'emailed' | 'submitted' | 'not_msme'
  payment_status: 'free' | 'unpaid' | 'paid'
  udyam_number: string | null
  udyam_registered_on: string | null
  msme_category: 'micro' | 'small' | 'medium' | null
  nature_of_business: 'manufacturer' | 'service_provider' | 'trader' | null
  outstanding_amount: number | null
  cert_url: string | null
  /** Supporting document for THIS half-year's balance. Per period and never
   *  carried forward, unlike the Udyam certificate. */
  proof_url: string | null
  is_not_msme: boolean
  declarant_name: string | null
  declared_at: string | null
  submitted_at: string | null
  // Chases sent for the SELECTED half-year — what "3/5 sent" means on screen.
  email_count: number
  last_emailed_at: string | null
  /** 'form' when the vendor filled it in themselves, 'offline' when the firm
   *  keyed in a reply that arrived by email or on paper. */
  source: 'form' | 'offline'
  offline_note: string | null
  /** When a link for this half-year was copied to be shared by hand instead
   *  of emailed. Not a chase — it never moves email_count — but it is the
   *  only thing that explains a vendor who answered with 0 emails sent. */
  link_copied_at: string | null
  /** Set while chasing is paused for THIS half-year. Null means it runs. */
  reminders_stopped_at: string | null
  /**
   * Lifetime emails ever sent to this vendor: the billing slot ledger, which
   * never resets.
   *
   * Distinct from email_count because the two answer different questions.
   * "Has this vendor consumed a slot?" is lifetime; "how many times have we
   * chased them this cycle?" is per-period. Reading the per-period count as a
   * slot would show a returning vendor as locked although they are paid for.
   */
  lifetime_email_count: number
  /**
   * Whether this vendor's slot is already paid for in the CURRENT financial
   * year. Not derivable from lifetime_email_count — a vendor emailed last
   * year has a lifetime count but still costs a slot now — and the bulk
   * button needs the exact answer to say how many it can really send.
   */
  counted_this_year: boolean
  declaration_id: string | null
  period_end: string
  /** The client company whose supplier this is; null = held at firm level. */
  client_id: string | null
  is_paid: boolean
  created_at: string
  email_bounced: boolean
  bounce_reason: string | null
}

/** One MSME-1 reporting half-year, as the API describes it. */
interface Period {
  period_end:   string
  label:        string
  short_label:  string
  as_on:        string
  range_label:  string
  due_date:     string
  half:         'H1' | 'H2'
  // Only present on the selected period. The half-year arithmetic lives
  // server-side in lib/msme/periods.ts, so these are given rather than
  // derived here — one calendar, one implementation.
  financial_year?:  string
  prev_period_end?: string
  next_period_end?: string
  is_current?:      boolean
}

const STATUS_LABEL: Record<Vendor['status'], string> = {
  pending:   'Not contacted',
  emailed:   'Awaited reply',
  submitted: 'Submitted ✓',
  not_msme:  'Non-MSME ✓',
}
const STATUS_COLOR: Record<Vendor['status'], { bg: string; text: string }> = {
  pending:   { bg: '#f1f5f9', text: '#64748b' },
  emailed:   { bg: '#fff7ed', text: '#ea580c' },
  submitted: { bg: '#f0fdf4', text: '#16a34a' },
  not_msme:  { bg: '#f0f9ff', text: '#0284c7' },
}
const CAT_LABEL: Record<string, string>  = { micro: 'Micro', small: 'Small', medium: 'Medium' }
const NAT_LABEL: Record<string, string>  = { manufacturer: 'Manufacturer', service_provider: 'Service Provider', trader: 'Trader' }

interface Toast { id: number; message: string; type: 'success' | 'error' | 'info' }
interface ImportRow { vendor_name: string; vendor_email: string; gstin?: string }

interface Props { userRole: string; orgName?: string }

export function MsmeView({ userRole, orgName }: Props) {
  const [vendors,       setVendors]       = useState<Vendor[]>([])
  const [total,         setTotal]         = useState(0)
  const [slotsUsed,     setSlotsUsed]     = useState(0)
  const [vendorsTotal,  setVendorsTotal]  = useState(0)
  /* The financial year the slot figures above describe. Slots belong to a
     year, so a bare "66/250" would not say which year it had counted — and
     the answer changes as soon as the period selector moves. */
  const [slotYear,      setSlotYear]      = useState('')
  /* The tier covering slotYear — the single source for every plan name on
     this page. A firm viewing last year's period may hold a pack for that
     year and nothing for this one, or the reverse, so "which plan" is only
     answerable once you say which year you mean. */
  const [slotYearTier,  setSlotYearTier]  = useState('free')
  /* The year a purchase is FOR. Defaults to the year on screen, so a firm
     working on 2026-27 is buying 2026-27 without having to think about it. */
  const [upgradeFy,     setUpgradeFy]     = useState('')
  const [loading,       setLoading]       = useState(true)
  /* A failed vendor load used to show an EMPTY LIST and say nothing — the
     console got the error, the user got "no vendors". For a firm with 250 of
     them that reads as data loss, and the obvious reaction is to start adding
     vendors back. */
  const [loadError,     setLoadError]     = useState('')
  const [showAdd,       setShowAdd]       = useState(false)
  const [showImport,    setShowImport]    = useState(false)
  const [showCerts,     setShowCerts]     = useState(false)
  const [selectedId,    setSelectedId]    = useState<string | null>(null)
  const [vendorLimit,   setVendorLimit]   = useState<number>(5)
  /* Whether a PAID pack covers slotYear. Distinct from the limit: a year
     with no pack still has the free 5, so "66/5" alone cannot say whether
     the firm is over a pack it bought or has not bought one at all — and
     those two need completely different words on screen. */
  const [slotYearPaid,  setSlotYearPaid]  = useState(false)
  const [showUpgrade,   setShowUpgrade]   = useState(false)
  const [upgradeBusy,   setUpgradeBusy]   = useState<string | null>(null)
  const [shootingId,    setShootingId]    = useState<string | null>(null)
  const [deletingId,    setDeletingId]    = useState<string | null>(null)
  // The vendor whose emailed reply is being written down, or null.
  const [recordingFor,  setRecordingFor]  = useState<Vendor | null>(null)
  // The vendor whose chase is mid pause/resume, so the button can show it.
  const [pausingId,     setPausingId]     = useState<string | null>(null)
  const [filterStatus,  setFilterStatus]  = useState<string>('all')
  const [showBounced,   setShowBounced]   = useState(false)
  const [search,        setSearch]        = useState('')
  const [toasts,        setToasts]        = useState<Toast[]>([])
  const [showTour,      setShowTour]      = useState(false)
  const [copyingId,     setCopyingId]     = useState<string | null>(null)
  const [exporting,     setExporting]     = useState(false)
  const [editingEmail,  setEditingEmail]  = useState<string | null>(null)
  const [editEmailVal,  setEditEmailVal]  = useState('')
  const [savingEmail,   setSavingEmail]   = useState(false)
  const [checkedIds,    setCheckedIds]    = useState<Set<string>>(new Set())
  const [bulkShooting,  setBulkShooting]  = useState(false)
  const [bulkProgress,  setBulkProgress]  = useState<{ sent: number; total: number } | null>(null)
  const [bulkErrors,    setBulkErrors]    = useState<Array<{ vendor_name: string; vendor_email: string; reason: string }> | null>(null)
  const [viewingCert,   setViewingCert]   = useState<string | null>(null)
  // Which half-year is on screen. null until the first fetch tells us which
  // period is current — asking the browser would use the viewer's clock.
  const [periodEnd,     setPeriodEnd]     = useState<string | null>(null)
  const [period,        setPeriod]        = useState<Period | null>(null)
  const [periods,       setPeriods]       = useState<Period[]>([])
  // Which client company's suppliers are on screen. 'all' keeps the page
  // behaving exactly as it did before vendors could belong to a client.
  const [clientId,      setClientId]      = useState<string>('all')
  const [clients,       setClients]       = useState<Array<{ id: string; name: string }>>([])
  const [clientCounts,  setClientCounts]  = useState<Record<string, number>>({})
  const [presumption,   setPresumption]   = useState<PresumptionPack | null>(null)
  const [buildingPack,  setBuildingPack]  = useState(false)
  const [showReports,   setShowReports]   = useState(false)
  // ── Resetting a cycle ──
  // Rare and destructive, so it is deliberately a two-step action: the dialog
  // asks the server how many rows would go, and the confirm sends that number
  // back for the server to re-check.
  const [showReset,     setShowReset]     = useState(false)
  const [resetInfo,     setResetInfo]     = useState<{ count: number; range_label: string } | null>(null)
  const [resetBusy,     setResetBusy]     = useState(false)
  const [resetWord,     setResetWord]     = useState('')
  // Creditors-ledger import: bill-wise outstanding from the firm's own books,
  // which is what makes the 43B(h) test exact rather than an estimate.
  const [showLedger,    setShowLedger]    = useState(false)
  const [ledgerBusy,    setLedgerBusy]    = useState(false)
  const [ledgerResult,  setLedgerResult]  = useState<{
    imported: number; matchedByGstin: number; matchedByName: number
    skipped: Array<{ rowNo: number; partyName: string; reason_text: string; candidates?: string[] }>
    partialFailures?: string[]
  } | null>(null)
  const [ledgerError,   setLedgerError]   = useState<string | null>(null)
  const toastRef = useRef(0)

  // Add vendor form
  const [vendorName,  setVendorName]  = useState('')
  const [vendorEmail, setVendorEmail] = useState('')
  const [gstin,       setGstin]       = useState('')
  const [addError,    setAddError]    = useState<string | null>(null)
  const [adding,      setAdding]      = useState(false)

  // Import state
  const [importRows,    setImportRows]    = useState<ImportRow[]>([])
  const [importPreview, setImportPreview] = useState<ImportRow[]>([])
  const [importError,   setImportError]   = useState<string | null>(null)
  const [importing,     setImporting]     = useState(false)
  const [importProgress, setImportProgress] = useState<{ done: number; total: number } | null>(null)
  const [importResult,  setImportResult]  = useState<{ inserted: number; skipped: Array<{row:number;name:string;reason:string}>; paid_slots: number } | null>(null)

  const canManage  = ['owner', 'admin', 'manager'].includes(userRole)
  const canAdmin   = ['owner', 'admin'].includes(userRole)

  // Derive current pack label and whether a higher pack is available
  /* The years a purchase may be filed under — the same three the server will
     accept, so the selector can never offer a year the POST would refuse.
     Not rendered during SSR: the selector lives inside a modal that only
     exists once the user has clicked. */
  const fyChoices     = useMemo(() => selectableFinancialYears(new Date().toISOString()), [])
  /* The year the selector shows as chosen. Mirrors the fallback chain in
     _doUpgrade exactly, so the highlighted pill is always the year that would
     actually be bought if Purchase were clicked right now. */
  const buyFyUi       = upgradeFy || slotYear || fyChoices[1]
  /* Everything on this page is scoped to the financial year being viewed, so
     the plan it names has to be too. This used to read the account's tier as
     of TODAY, from /api/msme/settings, which put the header chip on a
     different clock from the meter directly beneath it: a firm viewing
     2025-26 with no pack for that year saw "Professional Plan" sitting above
     "66/5 email slots used in FY 2025-26". */
  const currentPack   = MSME_PACKS.find(p => p.tier === slotYearTier)
  const packLabel     = currentPack?.label ?? 'Free'
  const highestTier   = MSME_PACKS[MSME_PACKS.length - 1].tier
  const canUpgrade    = slotYearTier !== highestTier

  // A vendor is "unlocked" if it has already been emailed (slot consumed) OR if there are
  // still free email slots available. Locking is based on email slots, not import order.
  //
  // Uses the LIFETIME count, not this period's: a vendor emailed in a previous
  // half-year has their slot already paid for, and reading the per-period count
  // here would re-lock every returning vendor at the start of each cycle.
  const unlockedIds = useMemo(() => {
    const canEmailMore = slotsUsed < vendorLimit
    return new Set(vendors.filter(v => v.lifetime_email_count > 0 || canEmailMore).map(v => v.id))
  }, [vendors, vendorLimit, slotsUsed])

  // ── GST details modal (shown before MSME pack payment) ───────────────────
  const [showGstModal,   setShowGstModal]   = useState(false)
  const [pendingPackTier,setPendingPackTier] = useState<string | null>(null)
  const [gstFetched,     setGstFetched]     = useState(false)
  const [savingGst,      setSavingGst]      = useState(false)
  const [gstDraft, setGstDraft] = useState({ gstin: '', legal_name: '', address_line1: '', city: '', state_name: '', pincode: '' })

  // ── Email schedule config ──────────────────────────────────────────────────
  // intervalDays[i] = days to wait after email i before sending email i+1
  // e.g. [7,14,21,30] means 5 total emails: immediate + after 7, 14, 21, 30 days
  const [intervalDays,    setIntervalDays]    = useState<number[]>([7, 14, 21, 30])
  const maxEmails  = intervalDays.length + 1

  // ── What a bulk send would ACTUALLY do with the current selection ─────────
  //
  // Run the server's own planner over the ticked vendors before the user
  // clicks. Selecting 160 with 14 slots left used to offer "Email 160
  // selected", send 14, and come back with 146 rows of explanation — which a
  // firm reads as bulk send being broken, and reported as exactly that.
  //
  // planSends and summarisePlan are the functions /api/msme/bulk-shoot uses,
  // given the same inputs, so the label and the outcome cannot drift. The one
  // input the client could not supply before is counted_this_year: slots
  // belong to a financial year, so whether a vendor costs one is not
  // answerable from lifetime_email_count. The vendors API now returns it.
  const bulkPlan = useMemo(() => {
    const chosen = vendors.filter(v => checkedIds.has(v.id))
    const plan = planSends(chosen, v => ({
      emailBounced:       !!v.email_bounced,
      bounceReason:       v.bounce_reason,
      periodStatus:       v.status,
      periodEmailCount:   v.email_count,
      lifetimeEmailCount: v.lifetime_email_count,
      emailedThisYear:    v.counted_this_year,
      maxEmails,
    }), Math.max(0, vendorLimit - slotsUsed))
    return {
      ...summarisePlan(plan),
      // The ids that will really be sent to. The optimistic update marks only
      // these: marking every ticked vendor as emailed showed 160 rows flip to
      // "1/5 · Awaited reply" and snap back seconds later, which is the other
      // half of "the email never went but it says it did".
      sendableIds: new Set(plan.filter(p => p.decision.send).map(p => p.vendor.id)),
    }
  }, [vendors, checkedIds, maxEmails, vendorLimit, slotsUsed])
  const [showSettings,    setShowSettings]    = useState(false)
  const [draftIntervals,  setDraftIntervals]  = useState<number[]>([7, 14, 21, 30])
  const [savingSchedule,  setSavingSchedule]  = useState(false)
  const [ccEmail,         setCcEmail]         = useState<string>('')
  const [draftCcEmail,    setDraftCcEmail]    = useState<string>('')

  // ── Addon purchase ─────────────────────────────────────────────────────────
  const [addonBusy,       setAddonBusy]       = useState<number | null>(null)

  // ── Coupon code ────────────────────────────────────────────────────────────
  const [couponCode,      setCouponCode]      = useState('')
  const [couponDiscount,  setCouponDiscount]  = useState(0)
  /* Pack this coupon is restricted to, or null when it applies to any pack.
     Without it the price preview struck out EVERY plan — BNI is a Starter-only
     code, so all five cards showed ₹0 and the buyer would have been charged
     full price on anything but Starter. */
  const [couponTier,      setCouponTier]      = useState<string | null>(null)
  const [couponError,     setCouponError]     = useState('')
  const [couponBusy,      setCouponBusy]      = useState(false)

  // ── Contact person (shown before first email shoot if not set) ─────────────
  const [contactPerson,   setContactPerson]   = useState<{ name: string; email: string; phone: string } | null>(null)
  const [showContactModal,setShowContactModal] = useState(false)
  const [contactDraft,    setContactDraft]    = useState({ name: '', email: '', phone: '' })
  const [savingContact,   setSavingContact]   = useState(false)
  const [pendingShootId,  setPendingShootId]  = useState<string | null>(null)
  const [pendingShootName,setPendingShootName] = useState<string | null>(null)
  const [pendingBulkShoot,setPendingBulkShoot] = useState(false)
  function parseSendError(raw: string): string {
    try {
      const jsonStr = raw.replace(/^Failed to send email:\s*/, '').replace(/^[^{]*({.*})[^}]*$/, '$1')
      const parsed = JSON.parse(jsonStr)
      const msg: string = parsed.message ?? ''
      if (msg.toLowerCase().includes('email is not valid') || msg.toLowerCase().includes('invalid email')) {
        return 'Invalid email address — click ✎ to correct it'
      }
      return msg || raw
    } catch {
      return raw
    }
  }

  function showToast(message: string, type: Toast['type'] = 'success') {
    const id = ++toastRef.current
    setToasts(t => [...t, { id, message, type }])
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 4000)
  }

  const fetchVendors = useCallback(async (
    silent = false, forPeriod?: string | null, forClient?: string,
  ) => {
    if (!silent) setLoading(true)
    try {
      // period_end is omitted on the first load so the SERVER picks the current
      // period from its own clock. A browser in another timezone could
      // otherwise land a day either side of a period boundary and open the
      // wrong cycle.
      const target = forPeriod !== undefined ? forPeriod : periodEnd
      const client = forClient !== undefined ? forClient : clientId
      const qs = new URLSearchParams()
      if (target) qs.set('period_end', target)
      if (client && client !== 'all') qs.set('client_id', client)
      const res  = await fetch(`/api/msme/vendors${qs.toString() ? `?${qs}` : ''}`)
      const data = await res.json()
      if (!res.ok) {
        setLoadError(data?.error ?? 'Could not load your vendors. Please reload the page.')
        return
      }
      setLoadError('')
      {
        setVendors(data.vendors ?? [])
        setTotal(data.total ?? 0)
        setSlotsUsed(data.slotsUsed ?? 0)
        setVendorsTotal(data.vendorsTotal ?? 0)
        if (data.packFinancialYear) setSlotYear(data.packFinancialYear)
        if (data.packTier) setSlotYearTier(data.packTier)
        setSlotYearPaid(!!data.packIsPaid)
        if (data.vendorLimit) setVendorLimit(data.vendorLimit)
        if (data.period)  { setPeriod(data.period); setPeriodEnd(data.period.period_end) }
        if (data.periods) setPeriods(data.periods)
        if (data.clients) setClients(data.clients)
        if (data.vendorCountByClient) setClientCounts(data.vendorCountByClient)
      }
    } catch (e) {
      console.error('[MsmeView] fetchVendors failed', e)
      setLoadError('Could not reach the server. Please check your connection and reload.')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [periodEnd, clientId])

  // Deliberately not keyed on fetchVendors: it changes identity whenever
  // periodEnd does, which would re-fire this on every period switch and race
  // with the switch's own fetch.
  useEffect(() => { fetchVendors() }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  /* ?upgrade=1 opens the pack panel on arrival.
  
      The abandoned-checkout toast (components/msme/PendingPaymentNudge) offers
      a "Finish payment" button, and a button with that label has to land on the
      thing it names rather than merely on the page that contains it.
  
      Read once from the URL instead of through useSearchParams: this is a
      one-shot instruction, not reactive state, and it keeps the page off the
      hook's static-rendering requirements. The parameter is then stripped so a
      refresh — or the back button — does not reopen the panel over whatever the
      person went on to do. */
  useEffect(() => {
    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    if (url.searchParams.get('upgrade') !== '1') return
    setShowUpgrade(true)
    url.searchParams.delete('upgrade')
    window.history.replaceState({}, '', url.pathname + url.search + url.hash)
  }, [])

  // Switch cycles. Clears the selection and any checked rows: both are keyed
  // to vendors as they stood in the period being left.
  const switchPeriod = useCallback((next: string) => {
    if (next === periodEnd) return
    setPeriodEnd(next)
    setSelectedId(null)
    setCheckedIds(new Set())
    /* Let the purchase year follow the period again. Without this, a year
       picked in an earlier visit to the upgrade modal would stay selected
       after the user moved to a different one — so they would be buying the
       year they were last looking at, not the year they are looking at. */
    setUpgradeFy('')
    fetchVendors(false, next)
  }, [periodEnd, fetchVendors])

  // Switch client company. Same reasoning as switchPeriod: the selection and
  // any ticked rows belong to the list being left.
  const switchClient = useCallback((next: string) => {
    if (next === clientId) return
    setClientId(next)
    setSelectedId(null)
    setCheckedIds(new Set())
    setFilterStatus('all')
    fetchVendors(false, undefined, next)
  }, [clientId, fetchVendors])

  // If user returns to the page after payment (fallback), refresh pack settings
  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    if (params.get('pack_upgraded') === '1') {
      fetch('/api/msme/settings')
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          /* Deliberately NOT setVendorLimit from here. /api/msme/settings
             reports the calendar year in progress; the meter on screen is
             scoped to the period being viewed. Letting both write one piece
             of state made the figure depend on which request landed last.
             Re-reading the vendor list recomputes limit, slots used and year
             together, from the one endpoint that knows which year it means. */
          fetchVendors()
        })
        .catch(() => {})
      // Clean up the URL param without a full reload
      const url = new URL(window.location.href)
      url.searchParams.delete('pack_upgraded')
      window.history.replaceState({}, '', url.toString())
      showToast('Payment received — your pack is now active!', 'success')
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch email schedule + pack tier + cc_email for this org
  useEffect(() => {
    fetch('/api/msme/settings')
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (d?.schedule && Array.isArray(d.schedule)) {
          setIntervalDays(d.schedule)
          setDraftIntervals(d.schedule)
        }
        const cc = d?.cc_email ?? ''
        setCcEmail(cc)
        setDraftCcEmail(cc)
        if (d?.contact_person?.name) {
          setContactPerson(d.contact_person)
          setContactDraft({ name: d.contact_person.name ?? '', email: d.contact_person.email ?? '', phone: d.contact_person.phone ?? '' })
        }
      })
      .catch(() => {})
  }, [])

  // ── Save email schedule + cc_email + contact person ─────────────────────
  async function handleSaveSchedule() {
    if (draftCcEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draftCcEmail)) {
      showToast('Enter a valid CC email address', 'error'); return
    }
    if (contactDraft.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactDraft.email)) {
      showToast('Enter a valid contact email address', 'error'); return
    }
    const contactPayload = contactDraft.name.trim() && contactDraft.email.trim()
      ? { name: contactDraft.name.trim(), email: contactDraft.email.trim(), phone: contactDraft.phone.trim() || undefined }
      : null
    setSavingSchedule(true)
    try {
      const res = await fetch('/api/msme/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ schedule: draftIntervals, cc_email: draftCcEmail || null, contact_person: contactPayload }),
      })
      if (!res.ok) { const d = await res.json(); showToast(d.error ?? 'Failed to save', 'error'); return }
      setIntervalDays(draftIntervals)
      setCcEmail(draftCcEmail)
      if (contactPayload) setContactPerson({ name: contactPayload.name, email: contactPayload.email, phone: contactPayload.phone ?? '' })
      setShowSettings(false)
      showToast('Settings saved')
    } catch { showToast('Network error — please try again', 'error') }
    finally { setSavingSchedule(false) }
  }


  // ── Coupon code apply ─────────────────────────────────────────────────────
  async function handleApplyCoupon() {
    if (!couponCode.trim()) { setCouponError('Enter a coupon code'); return }
    setCouponBusy(true); setCouponError('')
    try {
      const res = await fetch(`/api/msme/coupon?code=${encodeURIComponent(couponCode.trim())}`)
      const data = await res.json()
      if (!res.ok) { setCouponError(data.error ?? 'Invalid coupon'); setCouponDiscount(0); setCouponTier(null); return }
      setCouponDiscount(data.discount_percent)
      // The endpoint has always returned plan_tier; nothing was reading it.
      setCouponTier(data.plan_tier ?? null)
    } catch { setCouponError('Network error — please try again') }
    finally { setCouponBusy(false) }
  }


  // ── Addon purchase ─────────────────────────────────────────────────────────
  async function handleAddon(slots: number, _pricePaise: number) {
    setAddonBusy(slots)
    let res: Response, data: any
    try {
      res = await fetch('/api/msme/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A pack-scoped coupon never applies to an add-on — the server refuses
        // it, so sending it would only produce a price the user did not expect.
        body: JSON.stringify({
          addon_slots: slots,
          ...(couponCode && couponDiscount > 0 && !couponTier ? { coupon_code: couponCode } : {}),
        }),
      })
      data = await res.json()
    } catch { showToast('Network error — please try again', 'error'); setAddonBusy(null); return }
    setAddonBusy(null)
    if (!res.ok) {
      if (res.status === 503) { showToast('Payment gateway not configured. Contact support.', 'info'); return }
      showToast(data.error ?? 'Failed to initiate payment', 'error'); return
    }
    if (data.gateway === 'razorpay' && data.order_id) {
      setShowUpgrade(false)
      const loadRzp = () => new Promise<void>((resolve, reject) => {
        if ((window as any).Razorpay) { resolve(); return }
        const s = document.createElement('script')
        s.src = 'https://checkout.razorpay.com/v1/checkout.js'
        s.onload = () => resolve(); s.onerror = () => reject()
        document.body.appendChild(s)
      })
      try {
        await loadRzp()
        const rzp = new (window as any).Razorpay({
          key:      data.key_id,
          order_id: data.order_id,
          amount:   data.amount,
          currency: 'INR',
          name:     'upFloat',
          description: `MSME Tracker — +${slots} vendor slots`,
          image:    '/favicon.svg',
          prefill: { email: data.email, name: data.org_name },
          theme: { color: '#0d9488' },
          handler: async (response: any) => {
            try {
              const verifyRes = await fetch('/api/msme/pay', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ addon_slots: slots, razorpay_order_id: response.razorpay_order_id, razorpay_payment_id: response.razorpay_payment_id, razorpay_signature: response.razorpay_signature }),
              })
              const verifyData = await verifyRes.json()
              if (!verifyRes.ok) { showToast(verifyData.error ?? 'Verification failed', 'error'); return }
              setVendorLimit(v => v + slots)
              showToast(`+${slots} vendor slots added! 🎉`, 'success')
            } catch { showToast('Network error during payment verification. Your slots will be added shortly via webhook.', 'info') }
          },
          modal: { ondismiss: () => showToast('Payment cancelled', 'info') },
        })
        rzp.open()
      } catch { showToast('Failed to open payment window', 'error') }
    }
  }

  // ── Upgrade pack — Step 1: show GST modal ────────────────────────────────
  async function handleUpgrade(tier: string) {
    if (!gstFetched) {
      try {
        const r = await fetch('/api/settings/billing/gst')
        if (r.ok) {
          const d = await r.json()
          if (d.gst) setGstDraft(g => ({ ...g, ...Object.fromEntries(Object.entries(d.gst).map(([k,v]) => [k, v ?? ''])) }))
        }
      } catch { /* pre-fill is best-effort */ }
      setGstFetched(true)
    }
    setPendingPackTier(tier)
    setShowGstModal(true)
  }

  async function handleGstProceed() {
    if (!gstDraft.legal_name.trim()) { showToast('Legal / company name is required', 'error'); return }
    setSavingGst(true)
    try {
      const r = await fetch('/api/settings/billing/gst', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(gstDraft),
      })
      const d = await r.json()
      if (!r.ok) { showToast(d.error ?? 'Failed to save billing details', 'error'); return }
    } catch { showToast('Network error', 'error'); return }
    finally { setSavingGst(false) }
    setShowGstModal(false)
    if (pendingPackTier) await _doUpgrade(pendingPackTier)
    setPendingPackTier(null)
  }

  // ── Upgrade pack — Step 2: open Razorpay ──────────────────────────────────
  async function _doUpgrade(tier: string) {
    /* The year this purchase is for, settled ONCE here and used for both the
       order and the verify. Reading the state again inside the Razorpay
       callback would let a click on the year selector mid-payment grant a
       different year from the one that was ordered. */
    const buyFy = upgradeFy || slotYear || selectableFinancialYears(new Date().toISOString())[1]
    setUpgradeBusy(tier)
    const res  = await fetch('/api/msme/pay', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      // Only send the code for the pack it is actually scoped to, so the price
      // charged always matches the price shown on the card that was clicked.
      body:    JSON.stringify({
        pack_tier: tier,
        financial_year: buyFy,
        ...(couponCode && couponDiscount > 0 && (!couponTier || couponTier === tier) ? { coupon_code: couponCode } : {}),
      }),
    })
    const data = await res.json()
    setUpgradeBusy(null)

    if (!res.ok) {
      if (res.status === 503) {
        showToast('Payment gateway not yet configured. Contact support to upgrade.', 'info')
      } else {
        showToast(data.error ?? data.message ?? 'Failed to initiate payment', 'error')
      }
      return
    }

    if (data.free_grant) {
      setShowUpgrade(false)
      /* The limit just bought belongs to buyFy, which is not necessarily the
         year on screen — buying next year in March must not change this
         year's meter. Re-reading the list settles limit, slots used and year
         together for whichever year is actually being viewed. */
      fetchVendors()
      showToast(
        buyFy === slotYear
          ? 'Pack activated for free — enjoy! 🎉'
          : `Pack activated for FY ${buyFy} — enjoy! 🎉`,
        'success',
      )
      return
    }

    if (data.gateway === 'razorpay' && data.order_id) {
      setShowUpgrade(false)
      // Load Razorpay checkout script dynamically
      const loadRzp = () => new Promise<void>((resolve, reject) => {
        if ((window as any).Razorpay) { resolve(); return }
        const s = document.createElement('script')
        s.src = 'https://checkout.razorpay.com/v1/checkout.js'
        s.onload = () => resolve()
        s.onerror = () => reject(new Error('Failed to load Razorpay'))
        document.body.appendChild(s)
      })
      try {
        await loadRzp()
        const rzp = new (window as any).Razorpay({
          key:         data.key_id,
          order_id:    data.order_id,
          amount:      data.amount,
          currency:    'INR',
          name:        'upFloat',
          description: `MSME Tracker — ${data.pack_tier} pack`,
          image:       '/favicon.svg',
          prefill: { email: data.email, name: data.org_name },
          theme: { color: '#0d9488' },
          handler: async (response: any) => {
            // Verify signature server-side
            const verifyRes = await fetch('/api/msme/pay', {
              method:  'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                pack_tier:             data.pack_tier,
                // The same year the order was placed for, so the verify grants
                // the year that was paid for rather than today's.
                financial_year:        buyFy,
                razorpay_order_id:    response.razorpay_order_id,
                razorpay_payment_id:  response.razorpay_payment_id,
                razorpay_signature:   response.razorpay_signature,
              }),
            })
            const verifyData = await verifyRes.json()
            if (!verifyRes.ok) {
              showToast(verifyData.error ?? 'Payment verification failed', 'error')
              return
            }
            // Same reasoning as the free-grant path above: the year paid for
            // is buyFy, and the meter belongs to the year being viewed.
            fetchVendors()
            showToast(
              buyFy === slotYear
                ? 'Payment successful — your pack is now active! 🎉'
                : `Payment successful — your FY ${buyFy} pack is now active! 🎉`,
              'success',
            )
          },
          modal: {
            ondismiss: () => showToast('Payment cancelled', 'info'),
          },
        })
        rzp.open()
      } catch {
        showToast('Failed to open payment window. Please try again.', 'error')
      }
      return
    }

  }

  // ── Add single vendor ──────────────────────────────────────────────────────
  async function handleAdd(e: React.FormEvent) {
    e.preventDefault()
    setAddError(null)
    setAdding(true)
    // This is the form lib/http/safeFetch.ts was written for: the raw fetch
    // and the unguarded res.json() both reject on a dropped connection or a
    // 502 HTML page, which skipped setAdding(false) and left the button on
    // "Adding..." with no error at all. Silent because this form shows the
    // reason inline rather than as a toast.
    const res = await mutateJson('/api/msme/vendors', {
      method: 'POST',
      // Lands under the client currently on screen. With 'all' or 'none'
      // selected it is held at firm level and can be assigned later.
      body: { vendor_name: vendorName, vendor_email: vendorEmail, gstin, client_id: clientId },
    }, { silent: true })
    setAdding(false)
    if (!res.ok) { setAddError(res.error ?? 'Could not add the vendor'); return }
    setShowAdd(false)
    setVendorName(''); setVendorEmail(''); setGstin('')
    showToast(`${vendorName} added successfully`)
    fetchVendors(true)
  }

  // ── Shoot email ──────────────────────────────────────────────────────────
  async function handleShootEmail(vendorId: string, vendorName: string) {
    setShootingId(vendorId)
    let res: Response, data: any
    try {
      res  = await fetch(`/api/msme/vendors/${vendorId}/shoot-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Chase the cycle the user is looking at, not whichever one the server
        // would default to.
        body: JSON.stringify({ period_end: periodEnd }),
      })
      data = await res.json()
    } catch { setShootingId(null); showToast('Network error — please try again', 'error'); return }
    setShootingId(null)
    if (!res.ok) {
      const raw = data.error ?? 'Failed to send email'
      const msg = parseSendError(raw)
      showToast(`${vendorName}: ${msg}`, res.status === 403 && raw.includes('slot') ? 'info' : 'error')
      return
    }
    showToast(`Email sent to ${vendorName} (attempt ${data.attempt}/${intervalDays.length + 1})`)
    fetchVendors(true)
  }

  // ── Pause or resume chasing one vendor, without declaring anything ────────
  //
  // Separate from recording a reply on purpose. Here the vendor has said
  // nothing: they promised to send the certificate later, or a partner is
  // handling them by phone. The status stays as it is and the chase resumes
  // the moment it is un-paused.
  async function handleTogglePause(v: Vendor) {
    if (!periodEnd) { showToast('No reporting period selected', 'error'); return }
    const paused = !!v.reminders_stopped_at
    setPausingId(v.id)
    let res: Response, data: any
    try {
      res = await fetch('/api/msme/declarations', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          vendor_id: v.id,
          period_end: periodEnd,
          reminders_stopped: !paused,
        }),
      })
      data = await res.json().catch(() => ({}))
    } catch { setPausingId(null); showToast('Network error — please try again', 'error'); return }
    setPausingId(null)
    if (!res.ok) { showToast(data.error ?? 'Could not update reminders', 'error'); return }
    showToast(paused
      ? `Reminders resumed for ${v.vendor_name}`
      : `Reminders paused for ${v.vendor_name}`)
    fetchVendors(true)
  }

  // ── Bulk shoot email ──────────────────────────────────────────────────────
  async function handleBulkShoot() {
    const ids = Array.from(checkedIds).filter(id => unlockedIds.has(id))
    if (ids.length === 0) return

    // Optimistic update, for the vendors that will actually be emailed.
    //
    // This used to mark EVERY ticked vendor. With 160 ticked and 14 slots
    // left, all 160 flipped to "Awaited reply · 1/5" and snapped back when the
    // refetch landed seconds later — the UI claiming 146 emails that were
    // never sent. bulkPlan.sendableIds is the server's own verdict, so the
    // rows that change here are the rows that change for real.
    //
    // email_count is THIS period's chase count, so a returning vendor whose
    // cycle has not started yet correctly goes from 0 to 1.
    const willSend = bulkPlan.sendableIds
    setVendors(prev => prev.map(v =>
      willSend.has(v.id) && v.email_count === 0
        ? { ...v, status: 'emailed' as const, email_count: 1,
            // The slot ledger only moves on a vendor's very first email ever.
            lifetime_email_count: v.lifetime_email_count + 1 }
        : v
    ))
    setCheckedIds(new Set())
    setBulkShooting(true)
    // The count that will actually be sent, snapshotted BEFORE the selection
    // is cleared below — bulkPlan is derived from checkedIds and collapses to
    // zero the moment that empties.
    setBulkProgress({ sent: 0, total: willSend.size })

    try {
      const res  = await fetch('/api/msme/bulk-shoot', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ vendor_ids: ids, period_end: periodEnd }),
      })
      const data = await res.json()
      setBulkShooting(false)
      setBulkProgress(null)

      if (!res.ok) {
        showToast(data.error ?? 'Bulk send failed', 'error')
        fetchVendors(true)
        return
      }

      const parts: string[] = []
      if (data.sent)               parts.push(`${data.sent} email${data.sent > 1 ? 's' : ''} sent ✓`)
      if (data.failed)             parts.push(`${data.failed} failed`)
      if (data.skipped_slot_limit) parts.push(`${data.skipped_slot_limit} skipped (slot limit)`)

      // Vendors the server declined to contact, each with its reason. These
      // used to be dropped from the response, so a firm saw "40 sent" for a
      // batch of 60 and had no way to find out about the other 20.
      const notSent = (data.skipped ?? []).filter((s: any) => s.reason)
      const failures = [...(data.errors ?? []), ...notSent]

      if (failures.length) {
        setBulkErrors(failures.map((e: any) => ({
          vendor_name:  e.vendor_name,
          vendor_email: e.vendor_email,
          reason:       parseSendError(e.reason),
        })))
        showToast(parts.join(' · ') || 'Send completed with errors', 'info')
      } else {
        setBulkErrors(null)
        showToast(parts.join(' · ') || 'No emails sent', 'success')
      }
    } catch {
      setBulkShooting(false)
      setBulkProgress(null)
      showToast('Network error during bulk send', 'error')
    }
    fetchVendors(true)
  }

  // ── Bulk delete ──────────────────────────────────────────────────────────
  async function handleBulkDelete() {
    const plural = checkedIds.size === 1 ? '' : 's'
    if (!(await confirmAction({
      title: `Remove ${checkedIds.size} vendor${plural}?`,
      body: 'Any that have already been emailed still count toward your slot usage.',
      confirmLabel: `Remove ${checkedIds.size} vendor${plural}`,
      destructive: true,
    }))) return
    const ids = Array.from(checkedIds)
    let deleted = 0, failed = 0
    for (const id of ids) {
      const res = await fetch(`/api/msme/vendors/${id}`, { method: 'DELETE' })
      if (!res.ok) { failed++; continue }
      deleted++
    }
    setCheckedIds(new Set())
    const parts: string[] = []
    if (deleted) parts.push(`${deleted} vendor${deleted > 1 ? 's' : ''} removed`)
    if (failed)  parts.push(`${failed} failed`)
    showToast(parts.join(' · '), failed > 0 ? 'info' : 'success')
    if (selectedId && checkedIds.has(selectedId)) setSelectedId(null)
    fetchVendors(true)
  }

  // ── View a document the vendor uploaded ───────────────────────────────────
  // 'cert' is the Udyam certificate, 'proof' the supporting document for the
  // declared balance. viewingCert keys the spinner, so it carries the kind
  // too — otherwise opening the proof would spin the certificate's button.
  async function handleViewCert(vendorId: string, doc: 'cert' | 'proof' = 'cert') {
    setViewingCert(doc === 'proof' ? `${vendorId}:proof` : vendorId)
    try {
      const res  = await fetch(`/api/msme/vendors/${vendorId}/cert?doc=${doc}`)
      const data = await res.json()
      if (!res.ok || !data.url) { showToast(data.error ?? 'Could not load document', 'error'); return }
      window.open(data.url, '_blank', 'noopener')
    } catch {
      showToast('Failed to open document', 'error')
    } finally {
      setViewingCert(null)
    }
  }

  // ── Delete ─────────────────────────────────────────────────────────────────
  async function handleDelete(vendorId: string) {
    if (!(await confirmAction({
      title: 'Remove this vendor?',
      body: 'This cannot be undone.',
      confirmLabel: 'Remove vendor',
      destructive: true,
    }))) return
    setDeletingId(vendorId)
    // Never throws, so setDeletingId(null) always runs and the row cannot be
    // left permanently disabled. Silent so this screen's own toast is used.
    const res = await mutateJson(`/api/msme/vendors/${vendorId}`, { method: 'DELETE' }, { silent: true })
    setDeletingId(null)
    if (!res.ok) { showToast(res.error ?? 'Could not remove the vendor', 'error'); return }
    setSelectedId(null)
    showToast('Vendor removed')
    fetchVendors(true)
  }

  // ── Reset this cycle ───────────────────────────────────────────────────────
  // The page cannot count what a reset would remove: its vendor list excludes
  // removed vendors, but their declarations are real rows and go too -- on the
  // cycle this was built against, 17 of 66. So the server is asked, and the
  // number it gives is what the firm confirms against.
  async function openReset() {
    if (!periodEnd) { showToast('No reporting period selected', 'error'); return }
    setShowReset(true); setResetInfo(null); setResetWord('')
    const res  = await fetch(`/api/msme/reset-period?period_end=${periodEnd}`)
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      setShowReset(false)
      showToast(data.error ?? 'Could not read this cycle', 'error')
      return
    }
    setResetInfo({ count: data.count, range_label: data.range_label })
  }

  async function handleReset() {
    if (!periodEnd || !resetInfo) return
    setResetBusy(true)
    try {
      const res = await fetch('/api/msme/reset-period', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        // Echoing the count back is the guard: a submission arriving between
        // this dialog opening and the button being pressed makes the server
        // refuse rather than remove a set the firm never saw.
        body: JSON.stringify({ period_end: periodEnd, expected_count: resetInfo.count }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { showToast(data.error ?? 'Could not reset this cycle', 'error'); return }
      setShowReset(false)
      showToast(`${resetInfo.range_label} reset — ${data.deleted} record${data.deleted === 1 ? '' : 's'} cleared`)
      await fetchVendors()
    } finally {
      setResetBusy(false)
    }
  }
  // ── Copy link ──────────────────────────────────────────────────────────────
  async function handleCopyLink(vendorId: string) {
    setCopyingId(vendorId)
    const res  = await fetch(`/api/msme/vendors/${vendorId}/shoot-email`, {
      method: 'POST',
      headers: { 'x-copy-only': '1', 'Content-Type': 'application/json' },
      // The shared link must point at the cycle on screen.
      body: JSON.stringify({ period_end: periodEnd }),
    })
    const data = await res.json()
    setCopyingId(null)
    if (!res.ok) { showToast(data.error ?? 'Could not generate link', 'error'); return }
    await navigator.clipboard.writeText(data.formUrl)
    showToast('Form link copied — paste in WhatsApp or SMS')
  }

  // ── Edit email ─────────────────────────────────────────────────────────────
  async function handleSaveEmail(vendorId: string) {
    if (!editEmailVal.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(editEmailVal)) {
      showToast('Enter a valid email address', 'error'); return
    }
    setSavingEmail(true)
    try {
      const res = await fetch(`/api/msme/vendors/${vendorId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vendor_email: editEmailVal.trim().toLowerCase() }),
      })
      if (!res.ok) {
        // The server's own message, not a generic one. This route explains
        // why a change was refused — "Email cannot be changed after the first
        // email has been sent" is the difference between a person correcting
        // the address and a person staring at "Failed to update email".
        const d = await res.json().catch(() => ({}))
        showToast(d.error ?? 'Failed to update email', 'error')
        return
      }
      setEditingEmail(null)
      showToast('Email updated')
      fetchVendors(true)
    } catch {
      showToast('Could not reach the server — the email was not changed.', 'error')
    } finally {
      setSavingEmail(false)
    }
  }

  // ── Creditors-ledger import ───────────────────────────────────────────────
  //
  // Bill-wise outstanding from the firm's own books. This is what turns the
  // vendor's job from "find and state a figure" into "confirm a figure", and
  // it is also what makes the section 43B(h) test exact: that test runs per
  // invoice against its own date, so a closing balance cannot be assessed.
  //
  // The file is parsed here and matched on the server, which holds the vendor
  // list. Dates are normalised to ISO before sending, because a spreadsheet
  // may hand back a Date object, a serial number or a dd/mm/yyyy string.
  function handleLedgerFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setLedgerError(null); setLedgerResult(null); setLedgerBusy(true)
    const reader = new FileReader()
    reader.onload = async ev => {
      try {
        const data  = new Uint8Array(ev.target!.result as ArrayBuffer)
        // cellDates so a real date cell arrives as a Date rather than a serial.
        const wb    = XLSX.read(data, { type: 'array', cellDates: true })
        const sheet = wb.Sheets[wb.SheetNames[0]]
        const raw   = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })
        if (raw.length === 0) { setLedgerError('No rows found in file'); setLedgerBusy(false); return }

        const normalise = (k: string) => k.toLowerCase().replace(/[\s_.\-/]/g, '')
        const rows = raw.map((row, i) => {
          const entries = Object.entries(row)
          const pick = (...targets: string[]) => {
            for (const t of targets) {
              const hit = entries.find(([k]) => normalise(k) === t)
              if (hit && hit[1] !== '' && hit[1] != null) return hit[1]
            }
            return undefined
          }
          return {
            rowNo:         i + 2,          // +2: header row, and 1-based
            partyName:     String(pick('partyname', 'party', 'vendorname', 'name', 'supplier', 'suppliername', 'ledgername') ?? '').trim(),
            gstin:         String(pick('gstin', 'gst', 'gstno', 'gstnumber') ?? '').trim() || null,
            invoiceNo:     String(pick('invoiceno', 'invoice', 'billno', 'bill', 'voucherno', 'documentno') ?? '').trim() || null,
            invoiceDate:   toIsoDate(pick('invoicedate', 'billdate', 'date', 'voucherdate')),
            amount:        toNumber(pick('amount', 'invoiceamount', 'billamount', 'debit', 'closingbalance', 'balance')),
            paidAmount:    toNumber(pick('paidamount', 'paid', 'credit', 'amountpaid')),
            paymentDate:   toIsoDate(pick('paymentdate', 'paidon', 'settlementdate')),
            agreementDays: toNumber(pick('agreementdays', 'creditdays', 'paymentterms', 'terms')),
          }
        }).filter(r => r.partyName || r.gstin)

        if (rows.length === 0) {
          setLedgerError('Could not find a party name or GSTIN column. Expected something like "Party Name" or "Supplier".')
          setLedgerBusy(false); return
        }

        const res = await fetch('/api/msme/invoices', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Matched only against the selected client's vendors — see the route.
          body: JSON.stringify({ rows, client_id: clientId }),
        })
        const d = await res.json()
        if (!res.ok) { setLedgerError(d.error ?? 'Import failed'); setLedgerBusy(false); return }
        setLedgerResult(d)
        if (d.imported > 0) {
          showToast(`${d.imported} invoice(s) imported`)
          fetchVendors(true)
        }
      } catch {
        setLedgerError('Could not read the file. Please check it is an Excel or CSV export.')
      } finally {
        setLedgerBusy(false)
      }
    }
    reader.readAsArrayBuffer(file)
  }

  // ── Excel/CSV import ───────────────────────────────────────────────────────
  function handleImportFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setImportError(null)
    setImportResult(null)
    const reader = new FileReader()
    reader.onload = ev => {
      try {
        const data   = new Uint8Array(ev.target!.result as ArrayBuffer)
        const wb     = XLSX.read(data, { type: 'array' })
        const sheet  = wb.Sheets[wb.SheetNames[0]]
        const raw    = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })
        if (raw.length === 0) { setImportError('No rows found in file'); return }

        // Normalise column names — accept variations like "Vendor Name", "Name", "VENDOR_NAME"
        const normalise = (key: string) => key.toLowerCase().replace(/[\s_-]/g, '')
        const rows: ImportRow[] = raw.map(row => {
          const entries = Object.entries(row)
          const find = (target: string) => entries.find(([k]) => normalise(k) === target)?.[1]?.toString().trim() ?? ''
          return {
            vendor_name:  find('vendorname') || find('name') || find('company') || find('companyname') || '',
            vendor_email: find('vendoremail') || find('email') || find('emailid') || find('emailaddress') || '',
            gstin:        find('gstin') || find('gst') || undefined,
          }
        }).filter(r => r.vendor_name || r.vendor_email)

        if (rows.length === 0) {
          setImportError('Could not find "Vendor Name" or "Email" columns. Check the template format.')
          return
        }
        setImportRows(rows)
        setImportPreview(rows.slice(0, 5))
      } catch {
        setImportError('Could not read file. Please use the Excel/CSV template provided.')
      }
    }
    reader.readAsArrayBuffer(file)
    e.target.value = ''
  }

  async function handleImportSubmit() {
    const BATCH = 20
    setImporting(true)
    setImportError(null)
    setImportProgress({ done: 0, total: importRows.length })

    let totalInserted = 0
    const allSkipped: Array<{row:number;name:string;reason:string}> = []
    let totalPaidSlots = 0

    for (let i = 0; i < importRows.length; i += BATCH) {
      const batch = importRows.slice(i, i + BATCH)
      const res = await fetch('/api/msme/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Imported under the client on screen, so a firm can load one client
        // company's supplier list at a time.
        body: JSON.stringify({ rows: batch, client_id: clientId }),
      })
      const data = await res.json()
      if (!res.ok) {
        setImporting(false)
        setImportProgress(null)
        setImportError(data.error ?? 'Import failed')
        return
      }
      totalInserted += data.inserted ?? 0
      if (Array.isArray(data.skipped)) {
        // Offset row numbers by batch start so they reflect position in the original file
        allSkipped.push(...data.skipped.map((s: {row:number;name:string;reason:string}) => ({ ...s, row: s.row + i })))
      }
      totalPaidSlots = data.paid_slots ?? totalPaidSlots
      setImportProgress({ done: Math.min(i + BATCH, importRows.length), total: importRows.length })
    }

    setImporting(false)
    setImportProgress(null)
    setImportResult({ inserted: totalInserted, skipped: allSkipped, paid_slots: totalPaidSlots })
    fetchVendors(true)
  }

  function handleDownloadTemplate() {
    const ws  = XLSX.utils.aoa_to_sheet([
      ['Vendor Name', 'Vendor Email', 'GSTIN (optional)'],
      ['Shree Steel Works', 'contact@shreesteel.com', '27AABCU9603R1ZX'],
      ['ABC Services Pvt Ltd', 'accounts@abcservices.in', ''],
    ])
    ws['!cols'] = [{ wch: 30 }, { wch: 30 }, { wch: 20 }]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, 'Vendors')
    XLSX.writeFile(wb, 'msme-vendor-import-template.xlsx')
  }

  // ── Export audit log: vendor data + email history merged ─────────────────
  // ── Non-response presumption pack ─────────────────────────────────────────
  async function handlePresumptionPack() {
    if (buildingPack) return
    setBuildingPack(true)
    try {
      // Send dates come from the email log, which records every individual
      // send; the vendor row only keeps the latest.
      let logs: Array<{ vendor_id: string; sent_at: string; period_end: string | null }> = []
      try {
        const res = await fetch('/api/msme/email-logs')
        if (res.ok) {
          const d = await res.json()
          if (Array.isArray(d.logs)) logs = d.logs
          // The endpoint reports an incomplete read; nothing was reading it.
          // This pack is the evidence that the firm asked — who, at what
          // address, on which dates — so a missing send date is a hole in the
          // document it exists to produce. Said out loud rather than built
          // over quietly.
          if (d.truncated) {
            showToast('Some send dates could not be loaded — the pack may be incomplete', 'error')
          }
        }
      } catch { /* falls back to the declaration's own last_emailed_at below */ }

      const datesByVendor = new Map<string, string[]>()
      for (const log of logs) {
        // Only this period's sends. A log row written before half-yearly
        // tracking has no period and is deliberately NOT assumed to belong
        // here — guessing would put the wrong dates in a signed document.
        if (log.period_end !== periodEnd) continue
        const list = datesByVendor.get(log.vendor_id) ?? []
        list.push(log.sent_at)
        datesByVendor.set(log.vendor_id, list)
      }

      const pack = buildPresumptionPack(vendors.map(v => {
        let emailDates = datesByVendor.get(v.id) ?? []
        // No log row for this period, but the declaration says we emailed:
        // fall back to its own last_emailed_at, which is period-scoped and so
        // authoritative. It names the LAST send rather than the first, which
        // starts the 15-day clock later and can only make the vendor harder to
        // presume about — the safe direction to err in.
        if (emailDates.length === 0 && v.email_count > 0 && v.last_emailed_at) {
          emailDates = [v.last_emailed_at]
        }
        return {
          vendorName:   v.vendor_name,
          vendorEmail:  v.vendor_email,
          status:       v.status,
          emailBounced: !!v.email_bounced,
          emailDates,
          // IST, not the browser's UTC date. toISOString() is UTC, so between
          // midnight and 05:30 IST it returns yesterday — and the 15-day
          // non-response window would be computed a day short on a document
          // the firm signs.
          today:        msmeToday(),
        }
      }))

      setPresumption(pack)
      if (pack.presumed.length === 0) {
        showToast('No vendor meets the 15-day non-response conditions yet — the pack shows why.', 'info')
      }
    } finally {
      setBuildingPack(false)
    }
  }

  async function handleExport() {
    if (exporting) return
    setExporting(true)
    try {
      // Fetch email logs first
      let logs: Array<{ vendor_id: string; attempt_no: number; sent_at: string }> = []
      try {
        const logsRes = await fetch('/api/msme/email-logs')
        if (logsRes.ok) {
          const d = await logsRes.json()
          if (Array.isArray(d.logs)) logs = d.logs
          if (d.truncated) {
            showToast('Some email history could not be loaded — this export is incomplete', 'error')
          }
        }
      } catch { /* best-effort */ }

      // Build a map: vendor_id → email log rows
      const logsByVendor = new Map<string, typeof logs>()
      for (const log of logs) {
        if (!logsByVendor.has(log.vendor_id)) logsByVendor.set(log.vendor_id, [])
        logsByVendor.get(log.vendor_id)!.push(log)
      }

      // Single merged sheet: one row per vendor, emails collapsed into single cells.
      //
      // The vendor rows are scoped to the SELECTED half-year while the email
      // log spans every period, so both columns say which they are. Labelling
      // them the same way would make a lifetime email count look like it
      // belonged to this period's status.
      // A "Filing For" column only when the export spans more than one client
      // — MSME-1 is filed per company, so a single-client export has one
      // answer and repeating it down every row is noise.
      const showClientCol = clientId === 'all' && clients.length > 0

      const header = [
        'Vendor Name', 'Vendor Email', 'GSTIN',
        ...(showClientCol ? ['Filing For'] : []),
        'Current Status',
        'Udyam Number', 'Category', 'Nature of Business',
        period ? `Outstanding as on ${period.as_on} (₹)` : 'Outstanding Amount (₹)',
        'Emails Sent (this period)', 'Email Dates (all periods)',
        'Submitted On', 'Declaration By', 'Date Added',
      ]
      const clientName = (id: string | null) =>
        id ? (clients.find(c => c.id === id)?.name ?? '—') : 'Not assigned'

      const mergedRows: (string | number)[][] = []
      for (const v of vendors) {
        // Chronological, not by attempt number: attempt numbers restart each
        // half-year, so sorting by them interleaves the two cycles' sends.
        const vendorLogs = (logsByVendor.get(v.id) ?? [])
          .slice()
          .sort((a, b) => a.sent_at.localeCompare(b.sent_at))
        const status = v.is_not_msme ? 'Non-MSME Declaration' : STATUS_LABEL[v.status].replace(' ✓', '')

        const emailDates   = vendorLogs.length
          ? vendorLogs.map(l => new Date(l.sent_at).toLocaleDateString('en-IN')).join(' | ')
          : '—'

        mergedRows.push([
          v.vendor_name, v.vendor_email, v.gstin ?? '',
          ...(showClientCol ? [clientName(v.client_id)] : []),
          status,
          v.udyam_number ?? '', v.msme_category ? CAT_LABEL[v.msme_category] : '',
          v.nature_of_business ? NAT_LABEL[v.nature_of_business] : '',
          v.outstanding_amount !== null && v.outstanding_amount !== undefined ? v.outstanding_amount : '',
          // This period's chase count, matching the status beside it.
          v.email_count || '—',
          emailDates,
          v.submitted_at ? new Date(v.submitted_at).toLocaleDateString('en-IN') : '',
          v.declarant_name ?? '',
          new Date(v.created_at).toLocaleDateString('en-IN'),
        ])
      }

      // A title row naming the half-year. An MSME-1 audit file without it
      // cannot be told apart from the other cycle's export six months later.
      const scopeLine = clientId === 'all' ? 'All clients'
        : clientId === 'none'              ? 'Vendors not assigned to a client'
        : clientName(clientId)
      const titleRows: (string | number)[][] = period
        ? [
            [`MSME Form 1 — ${period.label}`],
            [`Filing for: ${scopeLine}`],
            [`Filing due ${period.due_date} · exported ${new Date().toLocaleDateString('en-IN')}`],
            [],
          ]
        : []

      const ws = XLSX.utils.aoa_to_sheet([...titleRows, header, ...mergedRows])
      ws['!cols'] = header.map(() => ({ wch: 22 }))
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'MSME Audit Log')

      XLSX.writeFile(wb, `msme-audit-log-${period?.period_end ?? new Date().toISOString().slice(0,10)}.xlsx`)
      showToast(`Exported audit log — ${vendors.length} vendors${period ? ` for ${period.range_label}` : ''}`)
    } finally {
      setExporting(false)
    }
  }

  // ── Derived values ─────────────────────────────────────────────────────────
  const selected       = vendors.find(v => v.id === selectedId) ?? null
  const searched       = vendors.filter(v =>
    !search ||
    v.vendor_name.toLowerCase().includes(search.toLowerCase()) ||
    v.vendor_email.toLowerCase().includes(search.toLowerCase()) ||
    (v.gstin ?? '').toLowerCase().includes(search.toLowerCase())
  )
  const filtered = (filterStatus === 'all' ? searched : searched.filter(v => v.status === filterStatus))
    .slice()
    .sort((a, b) => {
      const aLocked = !unlockedIds.has(a.id)
      const bLocked = !unlockedIds.has(b.id)
      if (aLocked !== bLocked) return aLocked ? 1 : -1  // unlocked first, locked last
      return new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    })

  // Anything with a delivery problem, blocking or not. A soft bounce no longer
  // sets email_bounced (it is not an opt-out and must not silence the vendor),
  // so filtering on that flag alone would hide the mailbox-full cases entirely.
  const bouncedVendors  = vendors.filter(v => v.email_bounced || !!v.bounce_reason)

  // Grouped by what actually happened, because the single list described all
  // of them as "invalid email addresses ... never received your email", which
  // was untrue of the opt-outs (they read it and unsubscribed) and of the full
  // mailboxes (the address is correct), and sent the firm chasing fixes that
  // were neither needed nor possible.
  const bounceGroups = (() => {
    const order: BounceKind[] = ['unsubscribed', 'spam', 'hard', 'unknown', 'soft']
    const by = new Map<BounceKind, typeof bouncedVendors>()
    for (const v of bouncedVendors) {
      const k = classifyBounce(v.bounce_reason)
      const list = by.get(k)
      if (list) list.push(v); else by.set(k, [v])
    }
    return order.filter(k => by.has(k)).map(k => ({ kind: k, copy: bounceCopy(k), vendors: by.get(k)! }))
  })()

  // Only the ones a corrected address can actually rescue.
  const fixableCount = bounceGroups
    .filter(g => g.copy.action === 'fix_email')
    .reduce((n, g) => n + g.vendors.length, 0)
  const completedCount  = vendors.filter(v => v.status === 'submitted' || v.status === 'not_msme').length
  const exhaustedCount  = vendors.filter(v => v.email_count >= maxEmails && v.status === 'emailed').length
  const completionPct   = total > 0 ? Math.round((completedCount / total) * 100) : 0
  // The page always opens on the most recent FINISHED half-year, because a
  // declaration states its figures "as on" the period end and nobody can
  // answer for a date still in the future (lib/msme/periods.ts -> currentPeriod).
  // That default is right but silent: a firm coming back after filing sees last
  // cycle's answers sitting there and reads them as this cycle's, or as data
  // carried over from last year. Saying so out loud is this flag's whole job --
  // it changes no data, no default, and no query.
  //
  // Named for what it TESTS, which is only that the MSME-1 date is behind us.
  // It was `cycleClosed`, and the banner said "this cycle has closed" -- read
  // by the first firm to see it as "upFloat has stopped chasing these vendors".
  // Nothing stops: lib/inngest/functions/msmeReminders.ts filters on status and
  // email_count and has no period or due-date filter at all, so follow-ups run
  // until a vendor answers, five emails are out, the address bounces, or the
  // firm pauses them. A due date is not one of those.
  const dueDatePassed = !!period && total > 0 && msmeToday() > period.due_date
  const nextCycleEnd = period?.next_period_end ?? null
  const counts = {
    pending:  vendors.filter(v => v.status === 'pending').length,
    emailed:  vendors.filter(v => v.status === 'emailed').length,
    submitted:vendors.filter(v => v.status === 'submitted').length,
    not_msme: vendors.filter(v => v.status === 'not_msme').length,
  }

  return (
    <div style={{ padding: '0', minHeight: '100vh', background: 'linear-gradient(180deg, rgba(13,148,136,0.04) 0%, transparent 200px)', colorScheme: 'light' }}>
    {/* Teal accent strip */}
    <div style={{ height: 3, background: `linear-gradient(90deg, ${ACCENT}, #14b8a6, ${ACCENT})` }} />
    <div style={{ padding: '24px', maxWidth: 1120, margin: '0 auto' }}>

      {/* ── Toasts ── */}
      <div style={{ position: 'fixed', top: 20, right: 20, zIndex: 100, display: 'flex', flexDirection: 'column', gap: 8, pointerEvents: 'none' }}>
        {toasts.map(t => (
          <div key={t.id} style={{
            background: t.type === 'error' ? '#dc2626' : t.type === 'info' ? '#0284c7' : '#0f172a',
            color: '#fff', padding: '10px 16px', borderRadius: 8, fontSize: 13, fontWeight: 500,
            boxShadow: '0 4px 16px rgba(0,0,0,0.18)', maxWidth: 320,
          }}>
            {t.type === 'error' ? '⚠ ' : t.type === 'info' ? 'ℹ ' : '✓ '}{t.message}
          </div>
        ))}
      </div>

      {/* ── Header ── */}
      <div data-tour="msme-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 800, color: ACCENT, letterSpacing: '-0.3px' }}>
              MSME Vendor Tracker
            </h1>
            <span style={{
              fontSize: 11, fontWeight: 700, padding: '3px 10px', borderRadius: 20,
              ...(slotYearTier === 'free'
                ? { background: '#f1f5f9', color: '#64748b', border: '1px solid #e2e8f0' }
                : { background: 'linear-gradient(135deg, #fef3c7, #fde68a)', color: '#92400e', border: '1px solid #d4af37', boxShadow: '0 1px 4px rgba(212,175,55,0.25)' }
              )
            }}>
              {slotYearTier !== 'free' ? `★ ${packLabel} Plan` : `${packLabel} Plan`}
            </span>
          </div>
          <p style={{ margin: '4px 0 0', fontSize: 13, color: '#475569', fontWeight: 500 }}>
            {slotsUsed}/{vendorLimit} email slots used{slotYear ? ` in FY ${slotYear}` : ''}{slotYear && !slotYearPaid ? ' · free allowance' : ''}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {canAdmin && (
            <button data-tour="msme-upgrade-btn" onClick={() => setShowUpgrade(true)} style={{ ...ghostBtn, borderColor: ACCENT, color: ACCENT }}>
              {slotYearTier === 'free' ? '↑ Upgrade Pack' : canUpgrade ? 'Buy Credits →' : `${packLabel} Plan`}
            </button>
          )}
          {canAdmin && (
            <button data-tour="msme-schedule-btn" onClick={() => { setShowSettings(true); setDraftIntervals([...intervalDays]); setDraftCcEmail(ccEmail) }} style={ghostBtn}>
              ⚙ Email schedule
            </button>
          )}
          {canManage && (
            <button data-tour="msme-import-btn" onClick={() => { setShowImport(true); setImportRows([]); setImportPreview([]); setImportResult(null); setImportError(null) }} style={ghostBtn}>
              ↑ Import Vendors
            </button>
          )}
          {vendors.length > 0 && (
            <button onClick={handleExport} disabled={exporting} style={{ ...ghostBtn, opacity: exporting ? 0.6 : 1, cursor: exporting ? 'default' : 'pointer' }}>{exporting ? 'Exporting…' : '↓ Export Audit Log'}</button>
          )}
          {/* The audit defence for every vendor who never replied: the dates
              they were asked, and the declaration that silence was taken as
              "not registered". Shown once anyone has actually been emailed —
              before that there is nothing to evidence. */}
          {vendors.some(v => v.email_count > 0) && (
            <button onClick={handlePresumptionPack} disabled={buildingPack}
              style={{ ...ghostBtn, opacity: buildingPack ? 0.6 : 1, cursor: buildingPack ? 'default' : 'pointer' }}>
              {buildingPack ? 'Preparing…' : '⚖ Non-response pack'}
            </button>
          )}
          {canManage && (
            <button onClick={() => { setShowLedger(true); setLedgerResult(null); setLedgerError(null) }} style={ghostBtn}>
              ↑ Import ledger
            </button>
          )}
          {vendors.length > 0 && period && (
            <button onClick={() => setShowReports(true)} style={{ ...primaryBtn, background: '#0f172a' }}>
              📑 Reports
            </button>
          )}
          {canManage && (
            <button onClick={openReset}
              title="Clear every declaration collected for the half-year on screen"
              style={{ ...ghostBtn, color: '#b91c1c', border: '1px solid #fecaca' }}>
              ⟲ Reset this cycle
            </button>
          )}
          {vendors.some(v => v.cert_url) && (
            <button onClick={() => setShowCerts(true)} style={ghostBtn}>📄 Certificates ({vendors.filter(v => v.cert_url).length})</button>
          )}
          {canManage && (
            <button data-tour="msme-add-btn" onClick={() => setShowAdd(true)} style={primaryBtn}>+ Add vendor</button>
          )}
        </div>
      </div>

      {/* ── Reporting period selector ──
          Form MSME-1 is filed twice a year — as on 31 March (due 30 April) and
          as on 30 September (due 31 October). Each vendor therefore has a
          separate status, outstanding balance and chase count per half-year,
          and the whole list below is scoped to whichever is selected here. */}
      {period && (
        <div style={{
          background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 12,
          padding: '12px 16px', marginBottom: 20, display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', flexWrap: 'wrap', gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 10, fontWeight: 700, color: '#94a3b8', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
              Reporting period
            </span>

            {/* Both cycles of the selected financial year, earliest first. */}
            <div style={{ display: 'flex', background: '#f1f5f9', border: '1px solid #e2e8f0', borderRadius: 9, padding: 2, gap: 2 }}>
              {periods.map(p => {
                const active = p.period_end === periodEnd
                return (
                  <button key={p.period_end} onClick={() => switchPeriod(p.period_end)}
                    title={p.label}
                    style={{
                      border: 'none', borderRadius: 7, padding: '6px 12px', cursor: 'pointer',
                      fontSize: 12, fontWeight: 700, transition: 'background 0.15s, color 0.15s',
                      background: active ? '#ffffff' : 'transparent',
                      color:      active ? ACCENT : '#64748b',
                      boxShadow:  active ? '0 1px 3px rgba(15,23,42,0.10)' : 'none',
                    }}>
                    {p.range_label}
                  </button>
                )
              })}
            </div>

            {/* Step a full half-year either way — crosses into the adjacent
                financial year, which the two buttons above cannot reach. */}
            <div style={{ display: 'flex', gap: 4 }}>
              <button onClick={() => period.prev_period_end && switchPeriod(period.prev_period_end)}
                disabled={!period.prev_period_end} title="Previous half-year"
                style={{ ...ghostBtn, padding: '5px 9px', fontSize: 12 }}>‹</button>
              <button onClick={() => period.next_period_end && switchPeriod(period.next_period_end)}
                disabled={!period.next_period_end} title="Next half-year"
                style={{ ...ghostBtn, padding: '5px 9px', fontSize: 12 }}>›</button>
            </div>

            {period.financial_year && (
              <span style={{ fontSize: 12, color: '#64748b', fontWeight: 600 }}>FY {period.financial_year}</span>
            )}
            {period.is_current && (
              <span style={{ fontSize: 10, fontWeight: 700, padding: '3px 8px', borderRadius: 20, background: `${ACCENT}15`, color: ACCENT, border: `1px solid ${ACCENT}30` }}>
                CURRENT
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            {/* Whose suppliers these are. MSME-1 is filed BY a company about
                its own suppliers, so a firm acting for several companies works
                one at a time. Hidden when the firm has no clients set up, so
                nothing changes for a company using this for itself. */}
            {clients.length > 0 && (
              <div>
                <label htmlFor="msme-client" style={{ display: 'block', fontSize: 10, fontWeight: 700, color: '#94a3b8', letterSpacing: '0.06em', textTransform: 'uppercase', marginBottom: 3 }}>
                  Filing for
                </label>
                <select id="msme-client" value={clientId} onChange={e => switchClient(e.target.value)}
                  style={{
                    border: '1px solid #e2e8f0', borderRadius: 8, padding: '6px 10px',
                    fontSize: 12, fontWeight: 600, color: '#0f172a', background: '#fff',
                    cursor: 'pointer', maxWidth: 230,
                  }}>
                  <option value="all">All clients ({Object.values(clientCounts).reduce((a, b) => a + b, 0)})</option>
                  {clients.map(c => (
                    <option key={c.id} value={c.id}>{c.name} ({clientCounts[c.id] ?? 0})</option>
                  ))}
                  {(clientCounts.none ?? 0) > 0 && (
                    <option value="none">Not assigned to a client ({clientCounts.none})</option>
                  )}
                </select>
              </div>
            )}

            <div style={{ textAlign: 'right' }}>
              <p style={{ margin: 0, fontSize: 12, color: '#475569', fontWeight: 600 }}>
                Balances as on <strong style={{ color: '#0f172a' }}>{period.as_on}</strong>
              </p>
              <p style={{ margin: '2px 0 0', fontSize: 11, color: '#64748b' }}>
                MSME-1 due {new Date(`${period.due_date}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── Due-date-passed notice ──
          Shown once the selected half-year's MSME-1 due date has passed. The
          answers on screen are real, and they belong to THIS cycle only --
          without this line a finished cycle is indistinguishable from a fresh
          one that somehow arrived pre-filled. Offers the next half-year rather
          than switching to it, because the default is deliberate.

          It says nothing about chasing having stopped, because it has not --
          see the flag above. The wording is load-bearing, not decorative. */}
      {dueDatePassed && period && (
        <div style={{
          background: '#f0fdfa', border: `1px solid ${ACCENT}35`, borderRadius: 12,
          padding: '14px 16px', marginBottom: 20, display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', flexWrap: 'wrap', gap: 12,
        }}>
          <div style={{ minWidth: 280, flex: 1 }}>
            <p style={{ margin: 0, fontWeight: 700, color: '#0f172a', fontSize: 13.5 }}>
              ✓ Filing date passed — you are viewing {period.range_label}
            </p>
            <p style={{ margin: '3px 0 0', fontSize: 12, color: '#475569', lineHeight: 1.55 }}>
              MSME-1 for this half-year was due{' '}
              {new Date(`${period.due_date}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
              , and {completedCount} of {total} vendors responded. Follow-up emails
              carry on as normal — nothing stops on the due date. Every half-year is
              collected separately, so these answers stay here and a later cycle starts
              everyone at “not contacted”.
            </p>
          </div>
          {nextCycleEnd && (
            <button onClick={() => switchPeriod(nextCycleEnd)}
              style={{ ...primaryBtn, whiteSpace: 'nowrap' }}>
              Go to {describePeriod(nextCycleEnd).rangeLabel} →
            </button>
          )}
        </div>
      )}
      {/* ── Getting started banner (shown when no vendors yet) ── */}
      {/* Keyed on the vendor list, not on slots used. Slots are counted per
          financial year now, so on 1 April a firm reads 0 used and would have
          been shown "Add your vendors" again on top of its 66 vendors. */}
      {!loading && vendors.length === 0 && (
        <div data-tour="msme-getting-started" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12, marginBottom: 24 }}>
          {[
            { step: '1', icon: '➕', title: 'Add your vendors', desc: 'Add vendors manually or bulk-import from Excel', onClick: () => setShowAdd(true) },
            { step: '2', icon: '✉️', title: 'Shoot emails', desc: 'One click sends a branded MSME verification email', onClick: () => { setShowImport(true); setImportRows([]); setImportPreview([]); setImportResult(null); setImportError(null) } },
            { step: '3', icon: '📋', title: 'Track responses', desc: 'Vendors fill the form — you see status in real time', onClick: () => setShowAdd(true) },
          ].map(s => (
            <div key={s.step} onClick={s.onClick} style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 12, padding: '16px 18px', display: 'flex', gap: 14, alignItems: 'flex-start', cursor: 'pointer', transition: 'border-color 0.15s, box-shadow 0.15s' }}
              onMouseEnter={e => { (e.currentTarget as HTMLDivElement).style.borderColor = ACCENT; (e.currentTarget as HTMLDivElement).style.boxShadow = `0 4px 12px ${ACCENT}18` }}
              onMouseLeave={e => { (e.currentTarget as HTMLDivElement).style.borderColor = '#e2e8f0'; (e.currentTarget as HTMLDivElement).style.boxShadow = 'none' }}
            >
              <div style={{ width: 32, height: 32, borderRadius: 8, background: `${ACCENT}15`, border: `1.5px solid ${ACCENT}30`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 16, flexShrink: 0 }}>{s.icon}</div>
              <div>
                <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#0f172a' }}>{s.title}</p>
                <p style={{ margin: '3px 0 0', fontSize: 12, color: '#64748b', lineHeight: 1.5 }}>{s.desc}</p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ── Vendor limit banner ── */}
      {slotsUsed >= vendorLimit && (
        <div style={{ background: '#fff7ed', border: '1px solid #fed7aa', borderRadius: 10, padding: '14px 18px', marginBottom: 20, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div>
            {/* Two different situations wear the same numbers. Over a pack
                you bought is "upgrade"; over the free 5 because this year was
                never bought is "buy a pack for this year" — and telling the
                second firm its limit is reached reads as though the plan it
                is paying for has run out. */}
            <p style={{ margin: 0, fontWeight: 700, color: '#92400e', fontSize: 14 }}>
              {slotYearPaid
                ? `📦 Email limit reached${slotYear ? ` for FY ${slotYear}` : ''} (${slotsUsed}/${vendorLimit})`
                : `📦 No pack for FY ${slotYear} — ${slotsUsed} vendor${slotsUsed === 1 ? '' : 's'} emailed against the free allowance of ${vendorLimit}`}
            </p>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: '#b45309' }}>
              {slotYearPaid
                ? 'Upgrade your pack to email more vendors.'
                : 'Each financial year has its own slots. Buy a pack for this year to email more vendors.'}
            </p>
          </div>
          {canAdmin && (
            <button onClick={() => setShowUpgrade(true)} style={{ ...primaryBtn, padding: '7px 16px', fontSize: 12 }}>
              {slotYearPaid ? 'Upgrade Pack →' : `Get FY ${slotYear} pack →`}
            </button>
          )}
        </div>
      )}

      {/* ── Compliance progress banner ── */}
      {!loading && total > 0 && (() => {
        const emailedCount = vendors.filter(v => v.email_count > 0).length
        const pct = Math.round((completedCount / total) * 100)
        const emailPct = Math.round((emailedCount / total) * 100)

        const catchyLine = completedCount === total
          ? '🎉 All vendors have responded — you\'re fully compliant!'
          : completedCount === 0 && emailedCount === 0
          ? 'Start by shooting emails — one click sends a branded verification request.'
          : completedCount === 0
          ? `${emailedCount} vendor${emailedCount > 1 ? 's' : ''} contacted. Waiting for responses — automated reminders are on the job.`
          : pct >= 75
          ? `Almost there! Just ${total - completedCount} more vendor${total - completedCount > 1 ? 's' : ''} to respond.`
          : pct >= 50
          ? `You're over halfway — ${completedCount} done, ${total - completedCount} more to go. Keep it up!`
          : pct >= 25
          ? `Good progress! ${completedCount} responded. Email the remaining ${total - completedCount} to stay on track.`
          // counts.pending, NOT total - emailedCount. The old sum called every
          // vendor with no emails "not contacted", which swept in the ones who
          // had already answered a link shared by hand — so this line read 164
          // while the NOT CONTACTED card right below it read 160. Two
          // definitions of the same word, four apart, on one screen.
          : `${completedCount} responded so far. ${counts.pending > 0 ? `${counts.pending} vendor${counts.pending > 1 ? 's' : ''} still haven't been contacted.` : 'Hang tight — reminders are going out automatically.'}`

        return (
          <div style={{ background: '#ffffff', border: '1.5px solid #e2e8f0', borderRadius: 12, padding: '18px 22px', marginBottom: 20, boxShadow: '0 1px 4px rgba(0,0,0,0.04)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: '#0f172a' }}>Compliance Progress</span>
              <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                {/* "emailed", not "contacted": this counts vendors who were
                    sent an email. A vendor who answered a link shared on
                    WhatsApp was contacted too, and is counted in responded —
                    calling this one "contacted" made the two look like they
                    disagreed. */}
                {emailedCount > 0 && completedCount < total && (
                  <span style={{ fontSize: 12, color: '#64748b' }}>
                    <span style={{ fontWeight: 700, color: '#ea580c' }}>{emailedCount}</span> emailed
                  </span>
                )}
                <span style={{ fontSize: 13, fontWeight: 800, color: ACCENT }}>
                  {completedCount} / {total} responded
                </span>
              </div>
            </div>

            {/* Two-layer progress bar: emailed (amber) behind, completed (teal) in front */}
            <div style={{ height: 10, background: '#f1f5f9', borderRadius: 99, overflow: 'hidden', marginBottom: 10, position: 'relative' }}>
              {/* emailed layer */}
              <div style={{ position: 'absolute', inset: 0, width: `${emailPct}%`, background: '#fed7aa', borderRadius: 99, transition: 'width 0.5s' }} />
              {/* completed layer */}
              <div style={{ position: 'absolute', inset: 0, width: `${pct}%`, background: `linear-gradient(90deg, ${ACCENT}, #14b8a6)`, borderRadius: 99, transition: 'width 0.5s' }} />
            </div>

            <p style={{ margin: 0, fontSize: 12, color: '#64748b', lineHeight: 1.6 }}>{catchyLine}</p>
          </div>
        )
      })()}

      {/* ── Summary cards ── */}
      {total > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 12, marginBottom: 20 }}>
          <SummaryCard label="COMPLETION" value={`${completedCount}/${total}`} sub={`${completionPct}% responded`} accent={ACCENT} progress={completionPct} icon="✅" onClick={() => setFilterStatus(filterStatus === 'submitted' ? 'all' : 'submitted')} active={filterStatus === 'submitted'} />
          <SummaryCard label="NOT CONTACTED" value={String(counts.pending)} sub="awaiting first email" accent={counts.pending > 0 ? '#64748b' : ACCENT} icon="📭" onClick={() => setFilterStatus(filterStatus === 'pending' ? 'all' : 'pending')} active={filterStatus === 'pending'} />
          <SummaryCard label="AWAITED REPLY" value={String(counts.emailed)} sub="email sent, no response" accent={counts.emailed > 0 ? '#ea580c' : ACCENT} icon="⏳" onClick={() => setFilterStatus(filterStatus === 'emailed' ? 'all' : 'emailed')} active={filterStatus === 'emailed'} />
          {exhaustedCount > 0 && <SummaryCard label="MANUAL FOLLOW-UP" value={String(exhaustedCount)} sub={`${maxEmails} emails sent — call them`} accent="#dc2626" icon="📞" warn onClick={() => {}} active={false} />}
        </div>
      )}

      {/* ── Bounced email alert ── */}
      {bouncedVendors.length > 0 && (
        <div
          onClick={() => setShowBounced(b => !b)}
          style={{ background: '#fef2f2', border: '1.5px solid #fecaca', borderRadius: 10, padding: '12px 16px', marginBottom: 14, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 18 }}>⚠️</span>
            <div>
              <p style={{ margin: 0, fontWeight: 700, color: '#dc2626', fontSize: 14 }}>
                {bouncedVendors.length} email{bouncedVendors.length > 1 ? 's' : ''} did not get through
              </p>
              <p style={{ margin: '2px 0 0', fontSize: 12, color: '#b45309' }}>
                {fixableCount > 0
                  ? `${fixableCount} need${fixableCount === 1 ? 's' : ''} a corrected address — the rest need no action. Click for details.`
                  : 'None of these need an address change. Click to see what happened.'}
              </p>
            </div>
          </div>
          <span style={{ fontSize: 12, fontWeight: 600, color: '#dc2626' }}>{showBounced ? '▲ Hide' : '▼ Show'}</span>
        </div>
      )}

      {/* ── Bounced vendors list (only when expanded) ── */}
      {showBounced && bouncedVendors.length > 0 && (
        <div style={{ background: '#fff5f5', border: '1.5px solid #fecaca', borderRadius: 10, padding: '14px 16px', marginBottom: 16 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {bounceGroups.map(({ kind, copy, vendors: group }) => {
              // Opt-outs and spam complaints are not failures to repair, so
              // they are not dressed in alarm red; a full mailbox is amber,
              // because it clears itself.
              const tone = kind === 'hard' || kind === 'unknown'
                ? { fg: '#dc2626', border: '#fecaca', mark: '✕' }
                : kind === 'soft'
                  ? { fg: '#b45309', border: '#fed7aa', mark: '⏳' }
                  : { fg: '#475569', border: '#e2e8f0', mark: '🚫' }
              return (
                <div key={kind}>
                  <p style={{ margin: '0 0 2px', fontSize: 13, fontWeight: 700, color: tone.fg }}>
                    {copy.title} ({group.length})
                  </p>
                  {/* Fixed slate, not var(--text-secondary): this panel's
                      surfaces (#fff5f5, #fff) are hardcoded light, so a token
                      that inverts in dark mode would put pale grey text on a
                      near-white card. */}
                  <p style={{ margin: '0 0 8px', fontSize: 11.5, color: '#475569', lineHeight: 1.45 }}>
                    {copy.detail}
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {group.map(v => (
                      <div key={v.id} style={{ display: 'flex', alignItems: 'center', gap: 12, background: '#fff', border: `1px solid ${tone.border}`, borderRadius: 8, padding: '10px 14px' }}>
                        <span style={{ fontSize: 14, flexShrink: 0 }}>{tone.mark}</span>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <p style={{ margin: 0, fontWeight: 600, fontSize: 13, color: '#0f172a' }}>{v.vendor_name}</p>
                          <p style={{ margin: '2px 0 0', fontSize: 12, color: tone.fg, wordBreak: 'break-all' }}>{v.vendor_email}</p>
                          {v.bounce_reason && (
                            <p style={{ margin: '1px 0 0', fontSize: 11, color: '#64748b', wordBreak: 'break-word' }}>
                              {v.bounce_reason}
                            </p>
                          )}
                        </div>
                        {copy.action === 'fix_email' && (
                          <button
                            onClick={e => { e.stopPropagation(); setSelectedId(v.id); setEditingEmail(v.id); setEditEmailVal(v.vendor_email) }}
                            style={{ background: '#dc2626', color: '#fff', border: 'none', borderRadius: 6, padding: '5px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer', flexShrink: 0 }}
                          >
                            ✎ Fix email
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Filters + search ── */}
      <div data-tour="msme-filters" style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        {(['all', 'pending', 'emailed', 'submitted', 'not_msme'] as const).map(s => {
          const count  = s === 'all' ? total : counts[s as keyof typeof counts] ?? 0
          const active = filterStatus === s
          return (
            <button key={s} onClick={() => setFilterStatus(s)} style={{
              padding: '6px 12px', borderRadius: 20, fontSize: 12, fontWeight: 600, cursor: 'pointer',
              border: `1.5px solid ${active ? ACCENT : '#e2e8f0'}`,
              background: active ? `${ACCENT}15` : '#ffffff',
              color: active ? ACCENT : '#64748b',
            }}>
              {s === 'all' ? 'All' : STATUS_LABEL[s as Vendor['status']].replace(' ✓', '')} · {count}
            </button>
          )
        })}
        <input
          style={{ marginLeft: 'auto', padding: '7px 12px', border: '1px solid #e2e8f0', borderRadius: 8, fontSize: 13, color: '#0f172a', background: '#ffffff', width: 220, outline: 'none', colorScheme: 'light' }}
          placeholder="Search name / email / GSTIN…"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </div>

      {/* The load failed. Shown ABOVE the table rather than instead of it,
          because a silent refresh can fail while a perfectly good list is
          still on screen — replacing it would throw away data the firm can
          still read. What must not happen is the empty state appearing as if
          the firm had no vendors. */}
      {loadError && (
        <div style={{
          background: 'rgba(220,38,38,0.08)', border: '1px solid rgba(220,38,38,0.3)',
          borderRadius: 10, padding: '11px 14px', marginBottom: 12,
          display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: 'rgb(185,28,28)' }}>{loadError}</span>
          <button
            onClick={() => fetchVendors()}
            style={{
              marginLeft: 'auto', background: 'transparent', cursor: 'pointer',
              border: '1px solid rgba(220,38,38,0.4)', borderRadius: 7,
              padding: '5px 12px', fontSize: 12, fontWeight: 700, color: 'rgb(185,28,28)',
            }}
          >Try again</button>
        </div>
      )}

      {/* ── Main layout ── */}
      <div style={{ display: 'flex', gap: 20, alignItems: 'flex-start' }}>
        {/* Table — shrinks when detail panel is open to avoid overlap */}
        <div style={{ flex: 1, minWidth: 0, marginRight: selected ? 320 : 0, transition: 'margin-right 0.2s' }}>
          {loading ? (
            <div style={{ color: '#64748b', textAlign: 'center', padding: 40 }}>Loading…</div>
          ) : filtered.length === 0 && loadError ? (
            // The banner above already explains it. The empty state here would
            // say "add your first vendor", which is the wrong instruction for a
            // firm whose 250 vendors simply failed to load.
            null
          ) : filtered.length === 0 ? (
            <EmptyState search={search} onAdd={canManage ? () => setShowAdd(true) : undefined} onImport={canManage ? () => setShowImport(true) : undefined} />
          ) : (
            <div data-tour="msme-table">
            {/* ── The way in to bulk send ──────────────────────────────
                The bar below only exists once something is ticked, so a firm
                looking at 160 rows of individual "Shoot" buttons saw no bulk
                option at all and said so. This is the affordance: visible
                whenever there is anyone left to chase, and it does the
                selecting. The honest count on the bar takes over from there.
                Scoped to what is on screen, so it never ticks rows the
                current filter is hiding. */}
            {canManage && checkedIds.size === 0 && (() => {
              const unchased = filtered.filter(v => v.status === 'pending')
              if (unchased.length < 2) return null
              return (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 16px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10, marginBottom: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, color: '#475569' }}>
                    {unchased.length} vendor{unchased.length > 1 ? 's' : ''} {filterStatus === 'all' ? 'in this list have' : 'have'} not been contacted yet.
                  </span>
                  <button
                    onClick={() => setCheckedIds(new Set(unchased.map(v => v.id)))}
                    style={{ ...ghostBtn, padding: '6px 14px', fontSize: 12, borderColor: ACCENT, color: ACCENT }}
                  >
                    ✉ Select all {unchased.length} to email
                  </button>
                </div>
              )
            })()}

            {/* Bulk action bar.
                Stays mounted while the send runs. It used to unmount the
                instant handleBulkShoot cleared the selection, so the
                "Sending…" state was unreachable and a 160-vendor send showed
                no sign of life at all — which is its own reason to conclude
                that bulk send does nothing. */}
            {(checkedIds.size > 0 || bulkShooting) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 16px', background: `${ACCENT}12`, border: `1.5px solid ${ACCENT}40`, borderRadius: 10, marginBottom: 10, flexWrap: 'wrap' }}>
                {!bulkShooting && (
                  <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a' }}>{checkedIds.size} vendor{checkedIds.size > 1 ? 's' : ''} selected</span>
                )}
                <button
                  onClick={handleBulkShoot}
                  disabled={bulkShooting || bulkPlan.sendable === 0}
                  title={bulkPlan.sendable === 0
                    ? 'None of the selected vendors can be emailed right now'
                    : bulkPlan.sendable < checkedIds.size
                    ? `${bulkPlan.sendable} of ${checkedIds.size} can be emailed now`
                    : undefined}
                  style={{ ...primaryBtn, padding: '7px 16px', fontSize: 13,
                    ...(bulkPlan.sendable === 0 ? { opacity: 0.5, cursor: 'not-allowed' } : {}) }}
                >
                  {/* Says what it will do, not how many are ticked. The old
                      label promised the selection and delivered the slot
                      budget. */}
                  {bulkShooting
                    ? `Sending ${bulkProgress?.total ?? 0} email${bulkProgress?.total === 1 ? '' : 's'}… this can take a minute`
                    : bulkPlan.sendable === 0
                    ? '✉ None can be emailed'
                    : bulkPlan.sendable < checkedIds.size
                    ? `✉ Email ${bulkPlan.sendable} of ${checkedIds.size}`
                    : `✉ Email ${checkedIds.size} selected`}
                </button>
                {/* The shortfall, before the click rather than as a list of
                    skipped rows after it. */}
                {!bulkShooting && bulkPlan.blockedBySlots > 0 && (
                  <span style={{ fontSize: 12, color: '#b45309', fontWeight: 600 }}>
                    {bulkPlan.blockedBySlots} need{bulkPlan.blockedBySlots === 1 ? 's' : ''} more slots
                    {canAdmin && (
                      <button
                        onClick={() => setShowUpgrade(true)}
                        style={{ marginLeft: 6, background: 'none', border: 'none', padding: 0, font: 'inherit', color: ACCENT, textDecoration: 'underline', cursor: 'pointer' }}
                      >Buy slots</button>
                    )}
                  </span>
                )}
                {!bulkShooting && bulkPlan.blockedOther > 0 && (
                  <span style={{ fontSize: 12, color: '#64748b' }}>
                    {bulkPlan.blockedOther} already answered or cannot be emailed
                  </span>
                )}
                {/* Hidden, not merely disabled, while a send runs: the
                    selection is already cleared by then, so both would be
                    acting on nothing. */}
                {canAdmin && !bulkShooting && (
                  <button
                    onClick={handleBulkDelete}
                    style={{ ...ghostBtn, padding: '7px 14px', fontSize: 13, color: '#dc2626', borderColor: '#fecaca' }}
                  >
                    🗑 Delete selected
                  </button>
                )}
                {!bulkShooting && (
                  <button onClick={() => setCheckedIds(new Set())} style={{ ...ghostBtn, padding: '7px 12px', fontSize: 12 }}>Clear</button>
                )}
              </div>
            )}

            {/* Bulk send error panel */}
            {bulkErrors && bulkErrors.length > 0 && (
              <div style={{ background: '#fef2f2', border: '1.5px solid #fecaca', borderRadius: 10, padding: '14px 16px', marginBottom: 10 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: '#dc2626' }}>⚠ {bulkErrors.length} email{bulkErrors.length > 1 ? 's' : ''} failed — fix the email addresses below and re-shoot</span>
                  <button onClick={() => setBulkErrors(null)} style={{ background: 'none', border: 'none', color: '#dc2626', cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: '0 2px' }}>×</button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {bulkErrors.map((e, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 12 }}>
                      <span style={{ color: '#dc2626', fontWeight: 700, flexShrink: 0 }}>✕</span>
                      <div>
                        <span style={{ fontWeight: 600, color: '#0f172a' }}>{e.vendor_name}</span>
                        <span style={{ color: '#64748b', marginLeft: 6 }}>{e.vendor_email}</span>
                        <span style={{ color: '#dc2626', marginLeft: 6 }}>— {e.reason}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div style={{ border: '1px solid #e2e8f0', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ background: `${ACCENT}08`, borderBottom: `1.5px solid ${ACCENT}25` }}>
                    <th style={{ padding: '10px 14px', width: 36 }}>
                      <input
                        type="checkbox"
                        style={{ accentColor: ACCENT, cursor: 'pointer' }}
                        checked={checkedIds.size > 0 && filtered.filter(v => unlockedIds.has(v.id) && v.status !== 'submitted' && v.status !== 'not_msme').every(v => checkedIds.has(v.id))}
                        onChange={e => {
                          const shootable = filtered.filter(v => unlockedIds.has(v.id) && v.status !== 'submitted' && v.status !== 'not_msme')
                          if (e.target.checked) setCheckedIds(new Set(shootable.map(v => v.id)))
                          else setCheckedIds(new Set())
                        }}
                      />
                    </th>
                    {['Vendor', 'Status', 'Category', 'Emails', 'Action'].map(h => (
                      <th key={h} style={{ padding: '10px 14px', textAlign: 'left', fontWeight: 700, color: ACCENT, whiteSpace: 'nowrap', fontSize: 12, letterSpacing: '0.03em' }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((v, i) => {
                    const locked    = !unlockedIds.has(v.id)
                    const sc        = STATUS_COLOR[v.status]
                    const sel       = selectedId === v.id
                    const exhausted = v.email_count >= maxEmails && v.status === 'emailed'
                    const isEligible = v.status !== 'submitted' && v.status !== 'not_msme' && v.email_count < maxEmails

                    // Locked row — blurred content with upgrade CTA overlay
                    if (locked) {
                      return (
                        <tr key={v.id} style={{ borderBottom: i < filtered.length - 1 ? '1px solid #e2e8f0' : undefined, background: '#f8fafc' }}>
                          <td colSpan={6} style={{ padding: 0, position: 'relative' }}>
                            {/* Blurred vendor info */}
                            <div style={{ display: 'flex', alignItems: 'center', padding: '12px 14px', gap: 14, filter: 'blur(3px)', userSelect: 'none', pointerEvents: 'none', opacity: 0.5 }}>
                              <div style={{ width: 20, height: 20, borderRadius: 4, background: '#e2e8f0' }} />
                              <div style={{ flex: 1 }}>
                                <div style={{ fontWeight: 600, color: '#0f172a', fontSize: 13 }}>{v.vendor_name}</div>
                                <div style={{ color: '#64748b', fontSize: 11 }}>{v.vendor_email}</div>
                              </div>
                              <span style={{ background: '#f1f5f9', color: '#64748b', padding: '3px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
                                {STATUS_LABEL[v.status]}
                              </span>
                            </div>
                            {/* Lock overlay */}
                            <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
                              <span style={{ fontSize: 13, color: '#64748b', fontWeight: 600 }}>🔒 Locked</span>
                              <button
                                onClick={e => { e.stopPropagation(); setShowUpgrade(true) }}
                                style={{ background: ACCENT, color: '#fff', border: 'none', borderRadius: 6, padding: '5px 12px', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                              >
                                Upgrade to unlock
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    }

                    return (
                      <tr
                        key={v.id}
                        onClick={() => setSelectedId(sel ? null : v.id)}
                        style={{
                          borderBottom: i < filtered.length - 1 ? '1px solid #e2e8f0' : undefined,
                          background: checkedIds.has(v.id) ? `${ACCENT}08` : sel ? `${ACCENT}05` : '#ffffff',
                          cursor: 'pointer',
                        }}
                      >
                        <td style={{ padding: '12px 14px', width: 36 }} onClick={e => e.stopPropagation()}>
                          {v.status !== 'submitted' && v.status !== 'not_msme' && (
                            <input
                              type="checkbox"
                              style={{ accentColor: ACCENT, cursor: 'pointer' }}
                              checked={checkedIds.has(v.id)}
                              onChange={e => {
                                const next = new Set(checkedIds)
                                if (e.target.checked) next.add(v.id)
                                else next.delete(v.id)
                                setCheckedIds(next)
                              }}
                            />
                          )}
                        </td>
                        <td style={{ padding: '12px 14px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span style={{ fontWeight: 600, color: '#0f172a' }}>{v.vendor_name}</span>
                                {v.cert_url && (
                                  <button
                                    onClick={e => { e.stopPropagation(); handleViewCert(v.id) }}
                                    disabled={viewingCert === v.id}
                                    title="View uploaded certificate"
                                    style={{ background: `${ACCENT}15`, border: 'none', borderRadius: 4, padding: '1px 6px', color: ACCENT, fontSize: 10, fontWeight: 700, cursor: 'pointer', lineHeight: 1.6 }}
                                  >
                                    {viewingCert === v.id ? '…' : '📄'}
                                  </button>
                                )}
                              </div>
                              <div style={{ color: '#64748b', fontSize: 11 }}>{v.vendor_email}</div>
                              {v.gstin && <div style={{ color: '#64748b', fontSize: 11 }}>GSTIN: {v.gstin}</div>}
                            </div>
                          </div>
                        </td>
                        <td style={{ padding: '12px 14px' }}>
                          {exhausted ? (
                            <span style={{ background: '#fef2f2', color: '#dc2626', padding: '3px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
                              ⚠ Needs call
                            </span>
                          ) : (
                            <span style={{ background: sc.bg, color: sc.text, padding: '3px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
                              {STATUS_LABEL[v.status]}
                            </span>
                          )}
                          {/* The vendor's own statement and a staff
                              transcription must not look identical. */}
                          {v.source === 'offline' && (
                            <span
                              title={v.offline_note ?? 'Recorded by your firm from a reply received outside the form'}
                              style={{ marginLeft: 6, background: '#f1f5f9', color: '#475569', padding: '3px 8px', borderRadius: 12, fontSize: 10, fontWeight: 700 }}
                            >
                              ✎ Recorded by firm
                            </span>
                          )}
                          {/* Reached by a link shared by hand. Shown whatever
                              the status: before a reply it says the vendor has
                              been approached despite 0 emails, and after one it
                              explains how a response arrived from a vendor the
                              email counters say was never contacted. That gap
                              is what made four answered vendors look like a
                              bug. */}
                          {v.link_copied_at && v.source !== 'offline' && (
                            <span
                              title={`Form link copied on ${new Date(v.link_copied_at).toLocaleDateString('en-IN')} to be shared by hand — no email was sent`}
                              style={{ marginLeft: 6, background: '#eff6ff', color: '#1d4ed8', padding: '3px 8px', borderRadius: 12, fontSize: 10, fontWeight: 700 }}
                            >
                              🔗 Link shared
                            </span>
                          )}
                          {v.reminders_stopped_at && v.status === 'emailed' && (
                            <span
                              title="Reminder emails are paused for this period"
                              style={{ marginLeft: 6, background: '#fff7ed', color: '#c2410c', padding: '3px 8px', borderRadius: 12, fontSize: 10, fontWeight: 700 }}
                            >
                              ⏸ Paused
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '12px 14px', color: '#64748b' }}>
                          {v.msme_category ? CAT_LABEL[v.msme_category] : v.is_not_msme ? 'Not MSME' : '—'}
                        </td>
                        <td style={{ padding: '12px 14px', textAlign: 'center', color: exhausted ? '#dc2626' : '#64748b', fontWeight: exhausted ? 700 : 400 }}>
                          {`${v.email_count}/${maxEmails}`}
                          {/* A bare "0/5" beside "Submitted ✓" is the single
                              thing that read as broken. The count is right —
                              no email was sent — so the cell says why rather
                              than the number being changed. */}
                          {v.email_count === 0 && (v.link_copied_at || v.source === 'offline') && (
                            <span style={{ display: 'block', fontSize: 10, color: '#94a3b8', fontWeight: 400, marginTop: 2 }}>
                              {v.source === 'offline' ? 'recorded by firm' : 'link shared'}
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '12px 14px' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {canManage && v.status !== 'submitted' && v.status !== 'not_msme' && v.email_count < maxEmails && (
                              <button
                                onClick={e => { e.stopPropagation(); handleShootEmail(v.id, v.vendor_name) }}
                                disabled={shootingId === v.id}
                                style={{ ...primaryBtn, padding: '5px 12px', fontSize: 11 }}
                              >
                                {shootingId === v.id ? 'Sending…' : v.email_count === 0 ? '✉ Shoot' : '✉ Re-shoot'}
                              </button>
                            )}
                            {/* Write down a reply that arrived by email. Offered
                                for anyone who has not answered yet — including a
                                vendor never emailed, since firms chase by phone
                                too. Marking the period answered is what stops
                                the chase. */}
                            {canManage && v.status !== 'submitted' && v.status !== 'not_msme' && (
                              <button
                                onClick={e => { e.stopPropagation(); setRecordingFor(v) }}
                                title="Vendor replied by email — record it and stop reminders"
                                style={{ ...primaryBtn, padding: '5px 10px', fontSize: 11,
                                         background: '#fff', color: ACCENT, border: `1px solid ${ACCENT}66` }}
                              >
                                📥 Record reply
                              </button>
                            )}
                            {/* Pause chasing without an answer. Only meaningful
                                once a chase is actually running. */}
                            {canManage && v.status === 'emailed' && (
                              <button
                                onClick={e => { e.stopPropagation(); handleTogglePause(v) }}
                                disabled={pausingId === v.id}
                                title={v.reminders_stopped_at
                                  ? 'Reminders are paused — resume them'
                                  : 'Pause reminders without recording a reply'}
                                style={{ background: 'none', border: 'none', cursor: 'pointer',
                                         fontSize: 13, padding: '2px 4px', lineHeight: 1 }}
                              >
                                {pausingId === v.id ? '…' : v.reminders_stopped_at ? '▶' : '⏸'}
                              </button>
                            )}
                            {(v.status === 'submitted' || v.status === 'not_msme') && (
                              <span style={{ fontSize: 11, color: '#16a34a', fontWeight: 700 }}>✓ Done</span>
                            )}
                            {canAdmin && (
                              <button
                                onClick={e => { e.stopPropagation(); handleDelete(v.id) }}
                                disabled={deletingId === v.id}
                                title="Remove vendor"
                                style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#cbd5e1', fontSize: 14, padding: '2px 4px', lineHeight: 1, borderRadius: 4 }}
                                onMouseEnter={e => (e.currentTarget.style.color = '#dc2626')}
                                onMouseLeave={e => (e.currentTarget.style.color = '#cbd5e1')}
                              >
                                {deletingId === v.id ? '…' : '🗑'}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            </div>
          )}
        </div>

        {/* ── Detail panel — fixed to viewport so it's always visible ── */}
        {selected && (
          <div style={{ position: 'fixed', top: 74, right: 24, width: 300, zIndex: 40, border: `1.5px solid ${ACCENT}40`, borderRadius: 10, overflow: 'hidden', background: '#ffffff', boxShadow: '0 8px 32px rgba(0,0,0,0.14)', maxHeight: 'calc(100vh - 94px)', overflowY: 'auto' }}>
            <div style={{ background: `linear-gradient(135deg, ${ACCENT}, #14b8a6)`, padding: '14px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ color: '#fff', fontSize: 14, fontWeight: 700 }}>
                {selected.vendor_name}
              </span>
              <button onClick={() => setSelectedId(null)} style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.8)', cursor: 'pointer', fontSize: 18, lineHeight: 1 }}>×</button>
            </div>

            <div style={{ padding: 16 }}>
              {/* Email with edit */}
              <div style={{ marginBottom: 12 }}>
                <span style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>EMAIL</span>
                {editingEmail === selected.id ? (
                  <div style={{ marginTop: 4, display: 'flex', gap: 6 }}>
                    <input style={{ flex: 1, padding: '6px 10px', border: '1px solid #e2e8f0', borderRadius: 6, fontSize: 13, color: '#0f172a', background: '#ffffff', outline: 'none' }}
                      value={editEmailVal} onChange={e => setEditEmailVal(e.target.value)} type="email" autoFocus />
                    <button onClick={() => handleSaveEmail(selected.id)} disabled={savingEmail} style={{ ...primaryBtn, padding: '6px 10px', fontSize: 11 }}>Save</button>
                    <button onClick={() => setEditingEmail(null)} style={{ ...ghostBtn, padding: '6px 8px', fontSize: 11 }}>✕</button>
                  </div>
                ) : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
                    <span style={{ fontSize: 13, color: '#0f172a', wordBreak: 'break-all' }}>{selected.vendor_email}</span>
                    {/* Lifetime, not this period: once an email has EVER gone
                        to this address it is part of the audit trail and the
                        slot ledger, so it stays fixed in later cycles too. */}
                    {selected.lifetime_email_count === 0 && canManage && (
                      <button onClick={() => { setEditingEmail(selected.id); setEditEmailVal(selected.vendor_email) }}
                        style={{ background: 'none', border: 'none', color: ACCENT, cursor: 'pointer', fontSize: 11, flexShrink: 0 }}>✎</button>
                    )}
                  </div>
                )}
              </div>

              {/* Whose supplier this is — needed most in the "All clients"
                  view, where the list alone does not say. */}
              {clients.length > 0 && (
                <DetailRow label="Filing for" value={
                  selected.client_id
                    ? (clients.find(c => c.id === selected.client_id)?.name ?? '—')
                    : 'Not assigned to a client'
                } />
              )}
              {selected.gstin && <DetailRow label="GSTIN" value={selected.gstin} />}
              {selected.pan   && <DetailRow label="PAN"   value={selected.pan} />}

              {/* Status */}
              {(
                <div style={{ marginBottom: 12 }}>
                  <span style={{ fontSize: 11, color: '#64748b', fontWeight: 600 }}>STATUS</span>
                  <div style={{ marginTop: 3 }}>
                    {(() => {
                      const sc = STATUS_COLOR[selected.status]
                      const ex = selected.email_count >= maxEmails && selected.status === 'emailed'
                      return <span style={{ background: ex ? '#fef2f2' : sc.bg, color: ex ? '#dc2626' : sc.text, padding: '3px 10px', borderRadius: 12, fontSize: 11, fontWeight: 700 }}>
                        {ex ? `⚠ ${maxEmails} emails sent — contact directly` : STATUS_LABEL[selected.status]}
                      </span>
                    })()}
                  </div>
                </div>
              )}

              {/* Submission details */}
              {selected.status === 'submitted' && (
                <div style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', borderRadius: 8, padding: 12, marginBottom: 12 }}>
                  {selected.udyam_number       && <DetailRow label="Udyam No."        value={selected.udyam_number} />}
                  {selected.udyam_registered_on && <DetailRow label="Registered On"    value={new Date(selected.udyam_registered_on).toLocaleDateString('en-IN')} />}
                  {selected.msme_category      && <DetailRow label="Category"          value={CAT_LABEL[selected.msme_category]} />}
                  {selected.nature_of_business&& <DetailRow label="Nature"      value={NAT_LABEL[selected.nature_of_business]} />}
                  {selected.outstanding_amount !== null && selected.outstanding_amount !== undefined && (
                    <DetailRow label="Outstanding" value={`₹${Number(selected.outstanding_amount).toLocaleString('en-IN')}`} />
                  )}
                  {selected.submitted_at && <DetailRow label="Submitted" value={new Date(selected.submitted_at).toLocaleDateString('en-IN')} />}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                    {selected.cert_url && (
                      <button
                        onClick={() => handleViewCert(selected.id)}
                        disabled={viewingCert === selected.id}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, background: `${ACCENT}12`, border: `1px solid ${ACCENT}40`, borderRadius: 6, padding: '6px 12px', color: ACCENT, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
                      >
                        {viewingCert === selected.id ? '⏳ Opening…' : '📄 View Certificate'}
                      </button>
                    )}
                    {/* The evidence behind the outstanding figure that goes on
                        the return. Vendors have always been able to upload it;
                        until now nothing displayed it, so every one sat unread. */}
                    {selected.proof_url && (
                      <button
                        onClick={() => handleViewCert(selected.id, 'proof')}
                        disabled={viewingCert === `${selected.id}:proof`}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, background: `${ACCENT}0a`, border: `1px solid ${ACCENT}33`, borderRadius: 6, padding: '6px 12px', color: ACCENT, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}
                      >
                        {viewingCert === `${selected.id}:proof` ? '⏳ Opening…' : '🧾 View Balance Proof'}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {selected.status === 'not_msme' && (
                <div style={{ background: '#f0f9ff', border: '1px solid #bae6fd', borderRadius: 8, padding: 12, marginBottom: 12 }}>
                  <p style={{ margin: '0 0 4px', fontSize: 11, fontWeight: 700, color: '#0284c7' }}>NON-MSME DECLARATION</p>
                  {selected.declarant_name && <DetailRow label="Declared by" value={selected.declarant_name} />}
                  {selected.declared_at    && <DetailRow label="Date"        value={new Date(selected.declared_at).toLocaleDateString('en-IN')} />}
                </div>
              )}

              {selected.email_count > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <p style={{ fontSize: 11, color: '#64748b', fontWeight: 600, margin: '0 0 3px' }}>EMAIL HISTORY</p>
                  <p style={{ fontSize: 12, color: '#0f172a', margin: 0 }}>
                    {selected.email_count}/{maxEmails} sent · Last: {selected.last_emailed_at ? new Date(selected.last_emailed_at).toLocaleDateString('en-IN') : '—'}
                  </p>
                </div>
              )}

              {/* Actions */}
              {canManage && selected.status !== 'submitted' && selected.status !== 'not_msme' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {selected.email_count < maxEmails && (
                    <button onClick={() => handleShootEmail(selected.id, selected.vendor_name)} disabled={shootingId === selected.id} style={{ ...primaryBtn, width: '100%' }}>
                      {shootingId === selected.id ? 'Sending…' : selected.email_count === 0 ? '✉ Shoot email' : `✉ Re-shoot (${selected.email_count}/${maxEmails})`}
                    </button>
                  )}
                  <button onClick={() => handleCopyLink(selected.id)} disabled={copyingId === selected.id} style={{ ...ghostBtn, width: '100%' }}>
                    {copyingId === selected.id ? 'Generating…' : '🔗 Copy form link (WhatsApp / SMS)'}
                  </button>
                </div>
              )}

              {canAdmin && (
                <button onClick={() => handleDelete(selected.id)} disabled={deletingId === selected.id}
                  style={{ ...ghostBtn, width: '100%', marginTop: 10, color: '#dc2626', borderColor: '#fecaca', fontSize: 12 }}>
                  {deletingId === selected.id ? 'Removing…' : 'Remove vendor'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* ── Add vendor modal ── */}
      {showAdd && (
        <Modal title="Add vendor" onClose={() => { setShowAdd(false); setAddError(null) }}>
          <form onSubmit={handleAdd}>
            <Field label="Vendor / Company name *">
              <input style={mi} type="text" value={vendorName} onChange={e => setVendorName(e.target.value)} required placeholder="e.g. Shree Steel Works" autoFocus />
            </Field>
            <Field label="Vendor email *" hint="Double-check — wrong email = vendor never gets the form">
              <input style={mi} type="email" value={vendorEmail} onChange={e => setVendorEmail(e.target.value)} required placeholder="vendor@example.com" />
            </Field>
            <Field label="GSTIN (optional)">
              <input style={mi} type="text" value={gstin} onChange={e => setGstin(e.target.value)} placeholder="27AABCU9603R1ZX" />
            </Field>
            {addError && <ErrorBox>{addError}</ErrorBox>}
            <div style={{ display: 'flex', gap: 10 }}>
              <button type="submit" disabled={adding} style={{ ...primaryBtn, flex: 1 }}>{adding ? 'Adding…' : 'Add vendor'}</button>
              <button type="button" onClick={() => { setShowAdd(false); setAddError(null) }} style={{ ...ghostBtn, flex: 1 }}>Cancel</button>
            </div>
          </form>
        </Modal>
      )}

      {/* ── Upgrade Pack modal ── */}
      {showUpgrade && (
        <Modal title={slotYearTier === 'free' ? 'MSME Vendor Packs' : 'Upgrade / Add Vendors'} onClose={() => setShowUpgrade(false)} wide>
          <p style={{ fontSize: 13, color: '#64748b', marginBottom: 20, lineHeight: 1.6 }}>
            {slotYearTier === 'free'
              ? 'Choose a plan that fits your vendor base. All vendors within your limit get full access — automated emails, form links, and compliance tracking.'
              : `You're on the ${packLabel} plan (${vendorLimit} vendor slots). Pick the financial year you're buying for, then choose a plan.`}
          </p>
          {/* Which financial year this purchase is for.
              Packs run 1 April to 31 March and each year carries its own
              vendor slots, so the year has to be part of the purchase rather
              than inferred from the date it was made. It also makes renewal a
              choice: a firm renewing in March picks next year and does not
              have to come back on 1 April.
              Hex rather than CSS variables to match every other colour in this
              modal — a single var-driven control would be the one element
              changing with the theme, which reads as broken in both. */}
          <div style={{ marginBottom: 18, padding: '12px 14px', background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#334155', marginBottom: 8, letterSpacing: 0.2 }}>
              FINANCIAL YEAR
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {fyChoices.map((fy, i) => {
                const active = fy === buyFyUi
                const note   = i === 0 ? 'last year' : i === 1 ? 'current' : 'next year'
                return (
                  <button
                    key={fy}
                    onClick={() => setUpgradeFy(fy)}
                    style={{
                      padding: '7px 12px', borderRadius: 8, cursor: 'pointer',
                      fontSize: 12.5, fontWeight: active ? 700 : 600,
                      border: `1px solid ${active ? '#0d9488' : '#cbd5e1'}`,
                      background: active ? '#0d9488' : '#fff',
                      color: active ? '#fff' : '#475569',
                    }}
                  >
                    FY {fy}
                    <span style={{ fontSize: 10.5, fontWeight: 500, opacity: 0.75, marginLeft: 6 }}>
                      {note}
                    </span>
                  </button>
                )
              })}
            </div>
            <div style={{ fontSize: 11.5, color: '#64748b', marginTop: 9, lineHeight: 1.5 }}>
              Covers 1 April {buyFyUi.slice(0, 4)} to 31 March {Number(buyFyUi.slice(0, 4)) + 1}.
              Each financial year has its own vendor slots, so the count starts
              at zero on 1 April — vendors you emailed last year do not use up
              this year&apos;s slots.
              {buyFyUi === slotYear && slotYearTier !== 'free' && (
                <> You already hold the {MSME_PACKS.find(p => p.tier === slotYearTier)?.label ?? slotYearTier} plan for this year.</>
              )}
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {MSME_PACKS.filter(p => p.tier !== 'free').map(pack => {
              /* "Your plan" is a per-YEAR fact. Compared against the tier
                 covering the year whose figures are loaded, and only while
                 the picker is still on that year — selecting a different year
                 must not mark that year's card as already owned. */
              const isCurrent     = pack.tier === slotYearTier && buyFyUi === slotYear
              const isEnterprise  = pack.tier === 'pack_enterprise'
              const isRecommended = pack.recommended && !isCurrent
              /* Measured against the vendors the firm HOLDS, not against the
                 slots used this year. A year that has just begun has used
                 none, so comparing to that number showed no warning at all to
                 a firm with 66 vendors eyeing a 25-slot plan — precisely when
                 the warning is worth having. */
              const lockedAfter   = Math.max(0, vendorsTotal - pack.vendor_limit)
              /* A coupon scoped to one pack discounts that pack alone. Showing
                 ₹0 on a plan the server will charge in full is the worst kind
                 of wrong — the customer clicks Purchase expecting free. */
              const couponApplies   = couponDiscount > 0 && (!couponTier || couponTier === pack.tier)
              const discountedPaise = couponApplies ? Math.round(pack.price_paise * (1 - couponDiscount / 100)) : pack.price_paise
              const discountedLabel = couponApplies ? `₹${Math.round(discountedPaise / 100).toLocaleString('en-IN')}` : null

              // Gold luxurious style for current paid plan
              /* isCurrent already requires pack.tier === slotYearTier, and
                 the free tier is filtered out of this list, so it cannot be
                 free here. Guarding on the account tier instead would have withheld
                 the badge from a firm that holds a pack for the year being
                 viewed but nothing for today. */
              const isGold = isCurrent
              const cardStyle: React.CSSProperties = isGold ? {
                border: '2px solid #d4af37',
                borderRadius: 10,
                padding: '14px 18px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                background: 'linear-gradient(135deg, #fffbeb 0%, #fef3c7 50%, #fdf6d3 100%)',
                boxShadow: '0 2px 12px rgba(212,175,55,0.18)',
              } : {
                border: `2px solid ${isRecommended ? ACCENT : '#e2e8f0'}`,
                borderRadius: 10,
                padding: '14px 18px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                background: isRecommended ? `${ACCENT}06` : '#ffffff',
              }

              return (
                <div key={pack.tier} style={cardStyle}>
                  <div style={{ flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 700, fontSize: 15, color: isGold ? '#92400e' : '#0f172a' }}>{pack.label}</span>
                      {isCurrent && (
                        <span style={{ fontSize: 11, fontWeight: 700, color: '#92400e', background: '#fde68a', padding: '2px 8px', borderRadius: 10, border: '1px solid #d4af37' }}>
                          ★ Your Plan
                        </span>
                      )}
                      {isRecommended && (
                        <span style={{ fontSize: 11, fontWeight: 700, color: '#fff', background: ACCENT, padding: '2px 8px', borderRadius: 10 }}>
                          Recommended
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 13, color: isGold ? '#78350f' : '#64748b', marginTop: 2 }}>
                      Up to <strong>{isEnterprise ? '500+' : pack.vendor_limit} vendors</strong>
                      {!isEnterprise && <span style={{ marginLeft: 6, fontSize: 11, color: isGold ? '#a16207' : '#94a3b8' }}>· {pack.per_vendor}</span>}
                    </div>
                    {lockedAfter > 0 && (
                      <div style={{ fontSize: 11, color: '#b45309', marginTop: 4 }}>
                        ⚠ {lockedAfter} of your {vendorsTotal} vendors would not fit this plan — a larger plan covers all of them
                      </div>
                    )}
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    {isEnterprise ? (
                      <>
                        <div style={{ fontSize: 13, color: '#64748b', marginBottom: 4 }}>Multi-GSTIN · Custom</div>
                        {!isCurrent && (
                          <a
                            href="mailto:info@upfloat.co?subject=MSME%20Enterprise%20Pack"
                            style={{ ...primaryBtn, marginTop: 4, padding: '6px 16px', fontSize: 12, textDecoration: 'none', display: 'inline-block' }}
                          >
                            Contact sales →
                          </a>
                        )}
                      </>
                    ) : (
                      <>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 4, justifyContent: 'flex-end' }}>
                          {discountedLabel && <s style={{ fontSize: 12, color: '#94a3b8' }}>{pack.price_label}</s>}
                          <span style={{ fontSize: 18, fontWeight: 800, color: isGold ? '#92400e' : '#0f172a' }}>
                            {discountedLabel ?? pack.price_label}
                          </span>
                          <span style={{ fontSize: 12, fontWeight: 500, color: isGold ? '#a16207' : '#64748b' }}>/yr</span>
                        </div>
                        <div style={{ fontSize: 11, color: isGold ? '#a16207' : '#64748b' }}>+ 18% GST</div>
                        <button
                          onClick={() => handleUpgrade(pack.tier)}
                          disabled={upgradeBusy === pack.tier}
                          style={{ ...primaryBtn, marginTop: 8, padding: '6px 16px', fontSize: 12, ...(isCurrent ? { background: '#d4af37', borderColor: '#d4af37' } : {}) }}
                        >
                          {upgradeBusy === pack.tier ? 'Redirecting…' : slotYearTier === 'free' ? 'Purchase →' : 'Buy Credits →'}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          {/* ── Coupon code ── */}
          <div style={{ marginTop: 16, borderTop: '1px solid #e2e8f0', paddingTop: 14 }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                value={couponCode}
                onChange={e => { setCouponCode(e.target.value.toUpperCase()); setCouponDiscount(0); setCouponError('') }}
                placeholder="Coupon code"
                style={{ flex: 1, padding: '8px 12px', border: '1px solid #cbd5e1', borderRadius: 7, fontSize: 13 }}
              />
              <button onClick={handleApplyCoupon} disabled={couponBusy} style={{ ...primaryBtn, padding: '8px 16px', fontSize: 12 }}>
                {couponBusy ? '…' : 'Apply'}
              </button>
            </div>
            {couponDiscount > 0 && (
              <p style={{ fontSize: 12, color: '#16a34a', margin: '6px 0 0' }}>
                ✓ {couponDiscount}% off
                {/* Name the plan when the code is scoped to one, so it is clear
                    before paying which card the discount belongs to. */}
                {couponTier
                  ? ` the ${MSME_PACKS.find(p => p.tier === couponTier)?.label ?? couponTier} plan`
                  : ' — applies to any plan'}
                {couponDiscount >= 100 ? ' · free for 12 months' : ''}
              </p>
            )}
            {couponError && <p style={{ fontSize: 12, color: '#dc2626', margin: '6px 0 0' }}>{couponError}</p>}
          </div>

          <p style={{ fontSize: 11, color: '#64748b', marginTop: 16, lineHeight: 1.5 }}>
            After payment, your plan activates instantly. Payment via UPI, net banking, or cards — powered by Razorpay.
          </p>
          <p style={{ fontSize: 11, color: '#94a3b8', marginTop: 6, lineHeight: 1.5 }}>
            * 18% GST will be added at checkout. Your GST invoice will be emailed after payment.
          </p>
        </Modal>
      )}

      {/* ── Email schedule settings modal ── */}
      {showSettings && (
        <Modal title="Automated email schedule" onClose={() => setShowSettings(false)}>
          <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#0f172a', marginBottom: 10 }}>
              Email sequence ({draftIntervals.length + 1} emails total)
            </div>

            {/* Email 1 row — always fixed */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 8, marginBottom: 8 }}>
              <div style={{ width: 24, height: 24, borderRadius: '50%', background: ACCENT, color: '#fff', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>1</div>
              <div style={{ flex: 1, fontSize: 13, color: '#0f172a' }}>First email — sent immediately when you click "Shoot email"</div>
              <span style={{ fontSize: 12, color: '#64748b' }}>Day 0</span>
            </div>

            {/* Configurable follow-up rows */}
            {draftIntervals.map((days, i) => (
              <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: 8, marginBottom: 8 }}>
                <div style={{ width: 24, height: 24, borderRadius: '50%', background: ACCENT, color: '#fff', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{i + 2}</div>
                <div style={{ flex: 1, fontSize: 13, color: '#0f172a' }}>
                  Reminder email {i + 2}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  <span style={{ fontSize: 12, color: '#64748b' }}>Day</span>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={days}
                    onChange={e => {
                      const val = Math.max(1, Math.min(365, parseInt(e.target.value) || 1))
                      setDraftIntervals(prev => prev.map((d, idx) => idx === i ? val : d))
                    }}
                    style={{ width: 60, padding: '4px 8px', border: '1px solid #e2e8f0', borderRadius: 6, fontSize: 13, background: '#f8fafc', color: '#0f172a', textAlign: 'center' }}
                  />
                  {draftIntervals.length > 1 && (
                    <button
                      onClick={() => setDraftIntervals(prev => prev.filter((_, idx) => idx !== i))}
                      style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', fontSize: 16, padding: '0 4px', lineHeight: 1 }}
                      title="Remove this email"
                    >×</button>
                  )}
                </div>
              </div>
            ))}

            {/* Add email button */}
            {draftIntervals.length < 4 && (
              <button
                onClick={() => setDraftIntervals(prev => [...prev, Math.min(365, (prev[prev.length - 1] ?? 0) + 7)])}
                style={{ width: '100%', padding: '8px', border: '1px dashed #e2e8f0', borderRadius: 8, background: 'none', color: '#64748b', fontSize: 13, cursor: 'pointer', marginTop: 4 }}
              >
                + Add another reminder email
              </button>
            )}
            <p style={{ margin: '8px 0 0', fontSize: 11, color: '#64748b' }}>
              Days are counted from the first email (Day 0). The default sends reminders on
              day 7, 14, 21 and 30.
            </p>
          </div>

          {/* CC email */}
          <div style={{ marginBottom: 20 }}>
            <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: '#0f172a', marginBottom: 6 }}>
              CC email address <span style={{ fontWeight: 400, color: '#64748b' }}>(optional)</span>
            </label>
            <input
              type="email"
              value={draftCcEmail}
              onChange={e => setDraftCcEmail(e.target.value)}
              placeholder="e.g. accounts@yourfirm.com"
              style={mi}
            />
            <p style={{ margin: '4px 0 0', fontSize: 11, color: '#64748b' }}>
              Every vendor email will be CC'd to this address. Leave blank to CC the org owner&apos;s email.
            </p>
          </div>

          {/* Contact person */}
          <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: 18, marginBottom: 20 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#0f172a', marginBottom: 4 }}>Contact person</div>
            <p style={{ fontSize: 12, color: '#64748b', margin: '0 0 12px', lineHeight: 1.5 }}>
              Vendors will see this in the email footer so they know who to reach for queries.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <input
                value={contactDraft.name}
                onChange={e => setContactDraft(d => ({ ...d, name: e.target.value }))}
                placeholder="Contact name *"
                style={mi}
              />
              <input
                type="email"
                value={contactDraft.email}
                onChange={e => setContactDraft(d => ({ ...d, email: e.target.value }))}
                placeholder="Contact email *"
                style={mi}
              />
              <input
                value={contactDraft.phone}
                onChange={e => setContactDraft(d => ({ ...d, phone: e.target.value }))}
                placeholder="Phone (optional)"
                style={mi}
              />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button onClick={() => {
              setShowSettings(false)
              setDraftCcEmail(ccEmail)
              setContactDraft(contactPerson ? { name: contactPerson.name, email: contactPerson.email, phone: contactPerson.phone } : { name: '', email: '', phone: '' })
            }} style={ghostBtn}>Cancel</button>
            <button onClick={handleSaveSchedule} disabled={savingSchedule} style={{ ...primaryBtn, opacity: savingSchedule ? 0.7 : 1 }}>
              {savingSchedule ? 'Saving…' : 'Save settings'}
            </button>
          </div>
        </Modal>
      )}

      {/* ── GST / Billing details modal ── */}
      {showGstModal && (
        <Modal title="Billing details" onClose={() => { setShowGstModal(false); setPendingPackTier(null) }}>
          <p style={{ fontSize: 12, color: '#64748b', marginTop: -12, marginBottom: 18, lineHeight: 1.6 }}>
            Required to generate your GST tax invoice after payment.
          </p>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <Field label="Legal / company name *" hint="As registered with GST / ROC">
              <input value={gstDraft.legal_name} onChange={e => setGstDraft(g => ({ ...g, legal_name: e.target.value }))} placeholder={orgName ?? ''} style={mi} />
            </Field>
            <Field label="GSTIN" hint="15-character GST Identification Number (optional but recommended for credit)">
              <input value={gstDraft.gstin} onChange={e => setGstDraft(g => ({ ...g, gstin: e.target.value.toUpperCase() }))} placeholder="e.g. 27AABCU9603R1ZX" maxLength={15} style={mi} />
            </Field>
            <Field label="Address">
              <input value={gstDraft.address_line1} onChange={e => setGstDraft(g => ({ ...g, address_line1: e.target.value }))} placeholder="Building / street / locality" style={mi} />
            </Field>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <Field label="City">
                <input value={gstDraft.city} onChange={e => setGstDraft(g => ({ ...g, city: e.target.value }))} placeholder="Mumbai" style={mi} />
              </Field>
              <Field label="State">
                <input value={gstDraft.state_name} onChange={e => setGstDraft(g => ({ ...g, state_name: e.target.value }))} placeholder="Maharashtra" style={mi} />
              </Field>
            </div>
            <Field label="PIN code">
              <input value={gstDraft.pincode} onChange={e => setGstDraft(g => ({ ...g, pincode: e.target.value }))} placeholder="400001" maxLength={6} style={mi} />
            </Field>
          </div>
          <p style={{ fontSize: 11, color: '#94a3b8', margin: '14px 0', lineHeight: 1.6 }}>
            A tax invoice (including GST breakdown) will be emailed to your registered address after payment.
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button onClick={() => { setShowGstModal(false); setPendingPackTier(null) }} style={{ ...ghostBtn, flex: 1 }}>Cancel</button>
            <button onClick={handleGstProceed} disabled={savingGst} style={{ ...primaryBtn, flex: 2, opacity: savingGst ? 0.7 : 1 }}>
              {savingGst ? 'Saving…' : 'Proceed to Payment →'}
            </button>
          </div>
        </Modal>
      )}

      {/* ── Walkthrough + spotlight tour ── */}
      <MsmeWalkthrough onUpgrade={() => setShowUpgrade(true)} onStartTour={() => setShowTour(true)} />
      {showReports && period && (
        <MsmeReports
          periodEnd={period.period_end}
          clientId={clientId}
          clientName={clientId !== 'all' && clientId !== 'none'
            ? (clients.find(c => c.id === clientId)?.name ?? null)
            : null}
          firmName={orgName || 'Your firm'}
          onClose={() => setShowReports(false)}
        />
      )}

      {/* ── Creditors-ledger import ── */}
      {showLedger && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,0.55)',
          overflowY: 'auto', padding: '32px 16px',
        }}>
          <div style={{
            maxWidth: 620, margin: '0 auto', background: '#fff', borderRadius: 12,
            padding: '26px 28px',
          }}>
            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: '#0f172a' }}>
              Import creditors ledger
            </h2>
            <p style={{ margin: '6px 0 0', fontSize: 12.5, color: '#475569', lineHeight: 1.7 }}>
              Upload a bill-wise outstanding export from Tally, Busy or any spreadsheet.
              Your own books then supply each balance, so the vendor only has to confirm it
              — and section 43B(h) can be computed per invoice, which a closing balance
              alone cannot support.
            </p>
            {clientId !== 'all' && clientId !== 'none' && (
              <p style={{ margin: '8px 0 0', fontSize: 12, color: ACCENT, fontWeight: 600 }}>
                Matching against {clients.find(c => c.id === clientId)?.name}&apos;s vendors only.
              </p>
            )}
            {clientId === 'all' && clients.length > 0 && (
              <p style={{ margin: '8px 0 0', fontSize: 12, color: '#b45309', lineHeight: 1.6 }}>
                Select a client company first if this ledger belongs to one — matching across
                all clients could attach a balance to the wrong company&apos;s filing.
              </p>
            )}

            <div style={{
              marginTop: 16, background: '#f8fafc', border: '1px solid #e2e8f0',
              borderRadius: 8, padding: '12px 16px',
            }}>
              <p style={{ margin: 0, fontSize: 11.5, color: '#475569', lineHeight: 1.8 }}>
                <strong>Columns it looks for</strong> (any order, names are matched loosely):<br/>
                Party Name or Supplier · GSTIN · Invoice No · Invoice Date · Amount ·
                Paid Amount · Payment Date · Credit Days<br/>
                Dates are read day-first (dd/mm/yyyy). Only Party Name (or GSTIN),
                Invoice Date and Amount are required.
              </p>
            </div>

            {!ledgerResult && (
              <label style={{
                display: 'block', marginTop: 16, border: `2px dashed ${ACCENT}`,
                borderRadius: 10, padding: '22px 16px', textAlign: 'center',
                cursor: ledgerBusy ? 'default' : 'pointer', background: `${ACCENT}06`,
              }}>
                <input type="file" accept=".xlsx,.xls,.csv" disabled={ledgerBusy}
                  onChange={handleLedgerFile} style={{ display: 'none' }} />
                <span style={{ fontSize: 13, fontWeight: 700, color: ACCENT }}>
                  {ledgerBusy ? 'Importing…' : 'Choose an Excel or CSV file'}
                </span>
              </label>
            )}

            {ledgerError && (
              <p style={{ margin: '14px 0 0', fontSize: 12.5, color: '#dc2626', lineHeight: 1.6 }}>{ledgerError}</p>
            )}

            {ledgerResult && (
              <div style={{ marginTop: 16 }}>
                <p style={{ margin: 0, fontSize: 14, fontWeight: 800, color: '#0f172a' }}>
                  {ledgerResult.imported} invoice(s) imported
                </p>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#475569' }}>
                  Matched {ledgerResult.matchedByGstin} by GSTIN and {ledgerResult.matchedByName} by name.
                </p>

                {(ledgerResult.partialFailures ?? []).length > 0 && (
                  <p style={{ margin: '10px 0 0', fontSize: 12, color: '#dc2626', lineHeight: 1.6 }}>
                    Some rows failed to save: {ledgerResult.partialFailures!.join('; ')}
                  </p>
                )}

                {/* Every unmatched row with its reason. A financial import that
                    drops rows quietly is how a balance goes missing. */}
                {ledgerResult.skipped.length > 0 && (
                  <div style={{ marginTop: 14 }}>
                    <p style={{ margin: 0, fontSize: 12.5, fontWeight: 700, color: '#92400e' }}>
                      {ledgerResult.skipped.length} row(s) not imported
                    </p>
                    <div style={{ maxHeight: 220, overflowY: 'auto', marginTop: 6 }}>
                      {ledgerResult.skipped.map(s => (
                        <div key={s.rowNo} style={{
                          borderBottom: '1px solid #f1f5f9', padding: '6px 0', fontSize: 11.5,
                        }}>
                          <strong style={{ color: '#0f172a' }}>Row {s.rowNo}</strong>
                          {s.partyName && <span style={{ color: '#475569' }}> · {s.partyName}</span>}
                          <br/>
                          <span style={{ color: '#64748b' }}>{s.reason_text}</span>
                          {s.candidates && (
                            <span style={{ color: '#b45309' }}> — {s.candidates.join(' / ')}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, marginTop: 20, justifyContent: 'flex-end' }}>
              {ledgerResult && (
                <button onClick={() => { setLedgerResult(null); setLedgerError(null) }} style={ghostBtn}>
                  Import another
                </button>
              )}
              <button onClick={() => setShowLedger(false)} style={primaryBtn}>Done</button>
            </div>
          </div>
        </div>
      )}

      {presumption && period && (
        <MsmePresumptionPack
          pack={presumption}
          firmName={orgName || 'Your firm'}
          clientName={clientId !== 'all' && clientId !== 'none'
            ? (clients.find(c => c.id === clientId)?.name ?? null)
            : null}
          periodLabel={period.label}
          periodAsOn={period.as_on}
          periodDue={period.due_date}
          today={msmeToday()}
          onClose={() => setPresumption(null)}
        />
      )}

      {showTour && (
        <MsmeTour
          onDone={() => setShowTour(false)}
          /* Live counts so the tour can tell when a step's task is genuinely
             done, rather than assuming it because the user clicked something. */
          progress={{
            vendorCount:  vendors.length,
            // Lifetime: the tour step asks "have you sent an email yet",
            // which stays done once done, not per half-year.
            emailedCount: vendors.filter(v => (v.lifetime_email_count ?? 0) > 0).length,
          }}
          /* Any open dialog hides the tour, so its backdrop can never sit on
             top of the form the current step is asking the user to fill in. */
          paused={showAdd || showImport || showUpgrade || showSettings || showGstModal || showContactModal || showCerts || showBounced || !!presumption || showReports || showLedger || !!recordingFor}
        />
      )}

      {/* ── Record a reply that arrived outside the form ── */}
      {recordingFor && (
        <RecordOfflineModal
          vendor={recordingFor}
          periodEnd={periodEnd}
          periodLabel={period?.label}
          onClose={() => setRecordingFor(null)}
          onSaved={msg => { setRecordingFor(null); showToast(msg); fetchVendors(true) }}
          onError={msg => showToast(msg, 'error')}
        />
      )}

      {/* ── Import modal ── */}
      {showImport && (
        <Modal title="Import vendors from Excel / CSV" onClose={() => setShowImport(false)} wide>
          {!importResult ? (
            <>
              <p style={{ fontSize: 13, color: '#64748b', marginBottom: 16, lineHeight: 1.6 }}>
                Upload an Excel (.xlsx) or CSV file with columns: <strong>Vendor Name</strong> and <strong>Vendor Email</strong>.
                GSTIN column is optional. Duplicate emails are skipped automatically.
              </p>

              <div style={{ display: 'flex', gap: 10, marginBottom: 20 }}>
                <label style={{ ...primaryBtn, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <input type="file" accept=".xlsx,.xls,.csv" onChange={handleImportFile} style={{ display: 'none' }} />
                  ↑ Choose file
                </label>
                <button onClick={handleDownloadTemplate} style={ghostBtn}>
                  ↓ Download template
                </button>
              </div>

              {importError && <ErrorBox>{importError}</ErrorBox>}

              {importPreview.length > 0 && (
                <div style={{ marginBottom: 20 }}>
                  <p style={{ fontSize: 13, fontWeight: 600, color: '#0f172a', margin: '0 0 10px' }}>
                    Preview — {importRows.length} rows found{importRows.length > 5 ? ` (showing first 5)` : ''}
                  </p>
                  <div style={{ border: '1px solid #e2e8f0', borderRadius: 8, overflow: 'hidden' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                      <thead>
                        <tr style={{ background: '#f8fafc' }}>
                          {['Vendor Name', 'Email', 'GSTIN'].map(h => <th key={h} style={{ padding: '8px 12px', textAlign: 'left', fontWeight: 600, color: '#64748b' }}>{h}</th>)}
                        </tr>
                      </thead>
                      <tbody>
                        {importPreview.map((r, i) => (
                          <tr key={i} style={{ borderTop: '1px solid #e2e8f0' }}>
                            <td style={{ padding: '8px 12px', color: r.vendor_name ? '#0f172a' : '#dc2626' }}>{r.vendor_name || '(missing)'}</td>
                            <td style={{ padding: '8px 12px', color: r.vendor_email ? '#0f172a' : '#dc2626' }}>{r.vendor_email || '(missing)'}</td>
                            <td style={{ padding: '8px 12px', color: '#64748b' }}>{r.gstin || '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {slotsUsed >= vendorLimit && (
                    <div style={{ marginTop: 12, background: '#fff7ed', border: '1px solid #fed7aa', borderRadius: 8, padding: '10px 14px', fontSize: 12, color: '#92400e' }}>
                      <strong>Heads up:</strong> You&apos;ve used all {vendorLimit} email slots{slotYear ? ` for FY ${slotYear}` : ''}. These vendors will be imported but you&apos;ll need to upgrade your pack before sending them emails.
                    </div>
                  )}
                  {importProgress && (
                    <div style={{ marginTop: 16 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: '#64748b', marginBottom: 6 }}>
                        <span>Importing vendors…</span>
                        <span>{importProgress.done} / {importProgress.total}</span>
                      </div>
                      <div style={{ background: '#e2e8f0', borderRadius: 99, height: 8, overflow: 'hidden' }}>
                        <div style={{ height: '100%', borderRadius: 99, background: 'var(--brand)', width: `${Math.round((importProgress.done / importProgress.total) * 100)}%`, transition: 'width 0.3s ease' }} />
                      </div>
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 10, marginTop: 16 }}>
                    <button onClick={handleImportSubmit} disabled={importing} style={{ ...primaryBtn, flex: 1 }}>
                      {importing ? `Importing… (${importProgress ? Math.round((importProgress.done / importProgress.total) * 100) : 0}%)` : `Import ${importRows.length} vendors`}
                    </button>
                    <button onClick={() => { setImportRows([]); setImportPreview([]) }} disabled={importing} style={{ ...ghostBtn, flex: 1 }}>Clear</button>
                  </div>
                </div>
              )}
            </>
          ) : (
            /* Import result */
            <div>
              <div style={{ textAlign: 'center', fontSize: 40, marginBottom: 12 }}>{importResult.inserted > 0 ? '✅' : '⚠️'}</div>
              <p style={{ textAlign: 'center', fontWeight: 700, fontSize: 16, color: '#0f172a', margin: '0 0 8px' }}>
                {importResult.inserted} vendor{importResult.inserted !== 1 ? 's' : ''} imported
              </p>
              {importResult.skipped.length > 0 && (
                <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: 14, marginBottom: 16 }}>
                  <p style={{ margin: '0 0 8px', fontSize: 13, fontWeight: 700, color: '#dc2626' }}>{importResult.skipped.length} row{importResult.skipped.length !== 1 ? 's' : ''} skipped:</p>
                  {importResult.skipped.map((s, i) => (
                    <p key={i} style={{ margin: '2px 0', fontSize: 12, color: '#991b1b' }}>Row {s.row}: {s.name} — {s.reason}</p>
                  ))}
                </div>
              )}
              <button onClick={() => setShowImport(false)} style={{ ...primaryBtn, width: '100%' }}>Done</button>
            </div>
          )}
        </Modal>
      )}

      {/* ── Reset cycle modal ── */}
      {showReset && (
        <Modal title="Reset this reporting cycle" onClose={() => { if (!resetBusy) setShowReset(false) }}>
          {!resetInfo && (
            <p style={{ margin: 0, fontSize: 13, color: '#64748b' }}>Checking this cycle…</p>
          )}
          {resetInfo && resetInfo.count === 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <p style={{ margin: 0, fontSize: 13, color: '#475569', lineHeight: 1.6 }}>
                {resetInfo.range_label} holds no declarations, so there is nothing to reset.
                Every vendor already reads “not contacted” for this half-year.
              </p>
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button onClick={() => setShowReset(false)} style={ghostBtn}>Close</button>
              </div>
            </div>
          )}
          {resetInfo && resetInfo.count > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 10, padding: '12px 14px' }}>
                <p style={{ margin: 0, fontSize: 13.5, fontWeight: 700, color: '#991b1b' }}>
                  This clears {resetInfo.count} declaration record{resetInfo.count === 1 ? '' : 's'} for {resetInfo.range_label}.
                </p>
                <p style={{ margin: '4px 0 0', fontSize: 12, color: '#7f1d1d', lineHeight: 1.55 }}>
                  Every vendor returns to “not contacted” for this half-year, including the ones
                  who already answered. This cannot be undone from this screen.
                </p>
              </div>

              {/* What a firm needs to know it is NOT losing, so the decision is
                  made on the real consequences rather than on fear of them. */}
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, color: '#475569', lineHeight: 1.8 }}>
                <li>Other reporting periods are untouched.</li>
                <li>No vendor is deleted, and no billing slot is lost.</li>
                <li>The sent-email audit log is kept — what went out stays on record.</li>
                <li>Udyam number, PAN and certificates carry forward. Vendors re-declare only their MSME status.</li>
              </ul>

              <div>
                <label htmlFor="msme-reset-word" style={{ display: 'block', fontSize: 12, fontWeight: 700, color: '#0f172a', marginBottom: 5 }}>
                  Type RESET to confirm
                </label>
                <input id="msme-reset-word" value={resetWord} onChange={e => setResetWord(e.target.value)}
                  placeholder="RESET" autoComplete="off" disabled={resetBusy}
                  style={{
                    width: '100%', border: '1px solid #e2e8f0', borderRadius: 8,
                    padding: '8px 10px', fontSize: 13, fontWeight: 700, color: '#0f172a',
                    letterSpacing: '0.05em',
                  }} />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <button onClick={() => setShowReset(false)} disabled={resetBusy} style={ghostBtn}>Cancel</button>
                <button onClick={handleReset}
                  disabled={resetBusy || resetWord.trim().toUpperCase() !== 'RESET'}
                  style={{
                    ...primaryBtn, background: '#dc2626',
                    opacity: (resetBusy || resetWord.trim().toUpperCase() !== 'RESET') ? 0.5 : 1,
                    cursor:  (resetBusy || resetWord.trim().toUpperCase() !== 'RESET') ? 'default' : 'pointer',
                  }}>
                  {resetBusy ? 'Resetting…' : `Reset ${resetInfo.range_label}`}
                </button>
              </div>
            </div>
          )}
        </Modal>
      )}
      {/* ── Certificates modal ── */}
      {showCerts && (
        <Modal title={`Vendor Certificates (${vendors.filter(v => v.cert_url).length})`} onClose={() => setShowCerts(false)} wide>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {vendors.filter(v => v.cert_url).length === 0 ? (
              <p style={{ color: '#64748b', fontSize: 13 }}>No certificates uploaded yet.</p>
            ) : vendors.filter(v => v.cert_url).map(v => (
              <div key={v.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 14px', background: '#f8fafc', borderRadius: 8, border: '1px solid #e2e8f0', gap: 12 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, color: '#0f172a', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{v.vendor_name}</div>
                  <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>{v.vendor_email}{v.udyam_number ? ` · ${v.udyam_number}` : ''}</div>
                  {v.msme_category && <div style={{ fontSize: 11, color: ACCENT, fontWeight: 600, marginTop: 2 }}>{CAT_LABEL[v.msme_category]}</div>}
                </div>
                <button
                  onClick={() => handleViewCert(v.id)}
                  disabled={viewingCert === v.id}
                  style={{ ...primaryBtn, padding: '6px 14px', fontSize: 12, flexShrink: 0 }}
                >
                  {viewingCert === v.id ? '⏳ Opening…' : '📄 View'}
                </button>
              </div>
            ))}
          </div>
        </Modal>
      )}

      {/* MSME Help Centre */}
      <MsmeHelpButton />

    </div>
    </div>
  )
}

// ── Sub-components ────────────────────────────────────────────────────────────

function SummaryCard({ label, value, sub, accent, progress, warn, icon, onClick, active }: {
  label: string; value: string; sub: string; accent: string; progress?: number; warn?: boolean;
  icon?: string; onClick?: () => void; active?: boolean
}) {
  return (
    <div
      onClick={onClick}
      style={{
        background: warn ? '#fef2f2' : active ? `${accent}10` : '#ffffff',
        border: `1.5px solid ${warn ? '#fecaca' : active ? accent : '#e2e8f0'}`,
        borderTop: `3px solid ${warn ? '#ef4444' : accent}`,
        borderRadius: 12, padding: '16px 16px 14px',
        cursor: onClick ? 'pointer' : 'default',
        transition: 'all 0.15s',
        boxShadow: active ? `0 2px 12px ${accent}25` : '0 1px 3px rgba(0,0,0,0.04)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
        <p style={{ margin: 0, fontSize: 11, fontWeight: 700, color: warn ? '#dc2626' : active ? accent : '#64748b', letterSpacing: '0.04em' }}>{label}</p>
        {icon && <span style={{ fontSize: 16, lineHeight: 1 }}>{icon}</span>}
      </div>
      <span style={{ fontSize: 26, fontWeight: 800, color: active ? accent : warn ? '#dc2626' : accent }}>{value}</span>
      {progress !== undefined && (
        <div style={{ height: 4, background: '#e2e8f0', borderRadius: 2, margin: '8px 0 4px' }}>
          <div style={{ height: 4, background: accent, borderRadius: 2, width: `${progress}%`, transition: 'width 0.4s' }} />
        </div>
      )}
      <p style={{ margin: progress !== undefined ? '2px 0 0' : '4px 0 0', fontSize: 11, color: warn ? '#dc2626' : active ? accent : '#64748b' }}>{sub}</p>
      {onClick && <p style={{ margin: '6px 0 0', fontSize: 10, color: active ? accent : '#64748b', fontWeight: 600 }}>{active ? 'Click to clear filter' : 'Click to filter'}</p>}
    </div>
  )
}

function EmptyState({ search, onAdd, onImport }: { search: string; onAdd?: () => void; onImport?: () => void }) {
  if (search) {
    return (
      <div style={{ textAlign: 'center', padding: '48px 20px', color: '#64748b', border: '1.5px dashed #e2e8f0', borderRadius: 10 }}>
        <div style={{ fontSize: 32, marginBottom: 10 }}>🔍</div>
        <p style={{ margin: 0, fontWeight: 600, color: '#0f172a' }}>No vendors match your search</p>
        <p style={{ margin: '6px 0 0', fontSize: 12, color: '#64748b' }}>Try a different name, email, or GSTIN</p>
      </div>
    )
  }
  return (
    <div style={{ textAlign: 'center', padding: '56px 20px', background: `linear-gradient(135deg, ${ACCENT}05, transparent)`, border: `1.5px dashed ${ACCENT}40`, borderRadius: 12 }}>
      <div style={{ fontSize: 44, marginBottom: 14 }}>🏭</div>
      <p style={{ margin: '0 0 4px', fontSize: 17, fontWeight: 700, color: '#0f172a' }}>No vendors yet</p>
      <p style={{ margin: '0 0 20px', fontSize: 13, color: '#64748b' }}>Add your first MSME vendor to start tracking</p>
      <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' }}>
        {onAdd    && <button onClick={onAdd}    style={primaryBtn}>+ Add vendor</button>}
        {onImport && <button onClick={onImport} style={ghostBtn}>↑ Import from Excel</button>}
      </div>
    </div>
  )
}

function Modal({ title, children, onClose, wide }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: '#ffffff', borderRadius: 12, padding: 28, width: '100%', maxWidth: wide ? 560 : 420, maxHeight: '90vh', overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 }}>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: '#0f172a' }}>{title}</h2>
          <button onClick={onClose} style={{ background: 'none', border: 'none', color: '#64748b', cursor: 'pointer', fontSize: 20 }}>×</button>
        </div>
        {children}
      </div>
    </div>
  )
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <label style={{ display: 'block', fontSize: 13, fontWeight: 600, color: '#0f172a', marginBottom: 6 }}>{label}</label>
      {children}
      {hint && <p style={{ margin: '4px 0 0', fontSize: 11, color: '#64748b' }}>{hint}</p>}
    </div>
  )
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 8, gap: 8 }}>
      <span style={{ color: '#64748b', flexShrink: 0 }}>{label}</span>
      <span style={{ color: '#0f172a', fontWeight: 500, textAlign: 'right', wordBreak: 'break-all' }}>{value}</span>
    </div>
  )
}

function ErrorBox({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '10px 14px', marginBottom: 16 }}>
      <p style={{ color: '#dc2626', fontSize: 13, margin: 0 }}>{children as string}</p>
    </div>
  )
}

// ── MSME Help Centre ─────────────────────────────────────────────────────────

const MSME_FAQ = [
  {
    q: 'How do I change the CC email for vendor reminder emails?',
    a: 'Go to Settings (gear icon) inside the MSME Tracker → Email Settings → enter the CC email address you want on all outgoing vendor reminder emails → Save. By default it uses the org owner\'s email. The CC receives a copy of every email sent to vendors.',
  },
  {
    q: 'How do I change the email frequency or number of reminders?',
    a: 'Settings → Email Settings → Email Schedule. You can set the number of follow-up emails (1–4 reminders, so 2–5 total emails) and the day each one goes out, counted from the first email. For example: Email 1 on day 0, Email 2 on day 7, Email 3 on day 14. Changes apply to new email sequences only — vendors already in progress continue on the old schedule.',
  },
  {
    q: 'What is an email slot and how does it get consumed?',
    a: 'Each pack gives you a fixed number of email slots (e.g. Pack 20 = 20 slots). Importing vendors does NOT consume any slots — slots are only consumed when you send the first email to a vendor. If you delete a vendor after emailing them, the slot stays consumed (the email was already sent). If you delete a vendor before emailing them, no slot was ever used, so nothing changes. Re-adding the same email address after deletion reuses the same slot at no extra cost.',
  },
  {
    q: 'Can I add more vendors than my pack limit?',
    a: 'You can add unlimited vendors to your list, but you can only send emails to vendors within your slot limit. Vendors beyond the limit appear locked (blurred). Upgrade your pack to unlock more slots. To upgrade, click "Buy Credits" in the top-right of the MSME Tracker.',
  },
  {
    q: 'How do I upgrade or buy more credits?',
    a: 'Click the "Buy Credits" or "Upgrade Pack" button in the top-right header of the MSME Tracker. Choose a pack tier, fill in your GST billing details (optional but required for a tax invoice), and complete payment via Razorpay. Your new slot limit is activated instantly after payment.',
  },
  {
    q: 'What happens after a vendor submits the MSME form?',
    a: 'The vendor\'s status changes from Emailed to Submitted. You can see their Udyam number, MSME category, nature of business, and any outstanding amount in the vendor detail panel. If they uploaded a certificate, use the "View Certificate" button to open it. No further emails are sent after submission.',
  },
  {
    q: 'What if a vendor says they are not an MSME?',
    a: 'The vendor form includes a "No, I am not an MSME" option. When selected, the vendor submits a declaration (their name). The status changes to "Not MSME" in your dashboard. This serves as your compliance record that you asked and received a formal declaration.',
  },
  {
    q: 'How do I view a vendor\'s uploaded certificate?',
    a: 'Open the vendor\'s detail panel (click anywhere on their row) → scroll to the bottom → click "View Certificate". This opens a secure link to the uploaded PDF or image in a new tab. The link is valid for 15 minutes.',
  },
  {
    q: 'How do I bulk import vendors?',
    a: 'Click "Import" in the MSME Tracker toolbar → download the Excel template → fill in Vendor Name, Vendor Email, and optional GSTIN → upload. A real-time progress bar shows how many vendors have been imported. Duplicate emails (already in your list) are skipped and reported after import.',
  },
  {
    q: 'How do I export the audit log?',
    a: 'Click "Export Audit Log" in the toolbar. This downloads a single Excel sheet with all vendors and a full email trail — vendor name, email, GSTIN, status, Udyam details, each email\'s sent date, and submission date. Use this for compliance documentation.',
  },
  {
    q: 'How do I send an email to a specific vendor manually?',
    a: 'Open the vendor\'s detail panel → click "Send Email" to trigger the next email in their sequence. Alternatively, use "Copy Form Link" to get their form URL without sending an email — useful if they want to access it via WhatsApp or another channel instead.',
  },
  {
    q: 'Can I re-send the form to a vendor who already submitted?',
    a: 'No — once a vendor has submitted (status: Submitted or Not MSME), the form link is marked as used. You can see all submitted data in the vendor detail panel. If data needs to be corrected, contact support.',
  },
  {
    q: 'What is the outstanding amount field on the vendor form?',
    a: 'This is the amount your firm owes to the vendor as on 31st March (the MSME Act compliance date). If the amount is greater than zero, the vendor must also upload proof of payment or acknowledgement. This information is captured for your MSME disclosure filing.',
  },
  {
    q: 'How long is the vendor\'s form link valid?',
    a: 'Each form link is valid for 30 days from when the email was sent. After 30 days, the link expires and the vendor cannot submit. You can send a fresh email to reactivate them — this creates a new link and counts as a new email in their sequence.',
  },
]

function MsmeHelpButton() {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState<number | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) { setSearch(''); setExpanded(null) }
    else setTimeout(() => (ref.current?.querySelector('input') as HTMLInputElement | null)?.focus(), 60)
  }, [open])

  useEffect(() => {
    if (!open) return
    const fn = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false) }
    document.addEventListener('mousedown', fn)
    return () => document.removeEventListener('mousedown', fn)
  }, [open])

  useEffect(() => {
    if (!open) return
    const fn = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    window.addEventListener('keydown', fn)
    return () => window.removeEventListener('keydown', fn)
  }, [open])

  const filtered = search.trim()
    ? MSME_FAQ.filter(f => f.q.toLowerCase().includes(search.toLowerCase()) || f.a.toLowerCase().includes(search.toLowerCase()))
    : MSME_FAQ

  return (
    <div ref={ref} style={{ position: 'fixed', bottom: 20, right: 20, zIndex: 200, fontFamily: "-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif" }}>
      <button
        onClick={() => setOpen(o => !o)}
        title="Help Centre"
        style={{
          width: 44, height: 44, borderRadius: '50%',
          background: open ? ACCENT : '#fff',
          border: `1.5px solid ${open ? ACCENT : '#e2e8f0'}`,
          boxShadow: '0 4px 16px rgba(0,0,0,0.12)',
          cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: 18, fontWeight: 700, color: open ? '#fff' : '#64748b',
          transition: 'all 0.18s',
        }}
      >
        {open ? '×' : '?'}
      </button>

      {open && (
        <div style={{
          position: 'absolute', bottom: 54, right: 0,
          width: 380, maxHeight: '80vh',
          background: '#fff', border: '1.5px solid #e2e8f0',
          borderRadius: 16, boxShadow: '0 8px 40px rgba(0,0,0,0.16)',
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
          colorScheme: 'light',
        }}>
          {/* Header */}
          <div style={{ padding: '16px 16px 12px', borderBottom: '1px solid #f1f5f9', background: '#f8fafc', flexShrink: 0 }}>
            <div style={{ fontSize: 15, fontWeight: 700, color: '#0f172a', marginBottom: 10 }}>MSME Tracker — Help Centre</div>
            <input
              value={search}
              onChange={e => { setSearch(e.target.value); setExpanded(null) }}
              placeholder={`Search ${MSME_FAQ.length} help articles…`}
              style={{
                width: '100%', padding: '9px 12px', border: '1.5px solid #e2e8f0',
                borderRadius: 8, fontSize: 13, color: '#0f172a', background: '#fff',
                outline: 'none', boxSizing: 'border-box',
              }}
            />
          </div>

          {/* FAQ list */}
          <div style={{ overflowY: 'auto', flex: 1, background: '#fff' }}>
            {filtered.length === 0 ? (
              <div style={{ padding: '32px 16px', textAlign: 'center', color: '#94a3b8', fontSize: 13 }}>
                No results for &ldquo;{search}&rdquo;
              </div>
            ) : filtered.map((item, i) => {
              const isOpen = expanded === i
              return (
                <div key={i} style={{ borderBottom: i < filtered.length - 1 ? '1px solid #f1f5f9' : 'none' }}>
                  <button
                    onClick={() => setExpanded(isOpen ? null : i)}
                    style={{
                      width: '100%', textAlign: 'left', padding: '12px 16px',
                      background: isOpen ? 'rgba(13,148,136,0.07)' : 'transparent',
                      border: 'none', cursor: 'pointer',
                      display: 'flex', alignItems: 'flex-start', gap: 10,
                    }}
                  >
                    <span style={{ fontSize: 11, fontWeight: 700, color: ACCENT, flexShrink: 0, marginTop: 3, display: 'inline-block', transform: isOpen ? 'rotate(90deg)' : 'none', transition: 'transform 0.18s' }}>▶</span>
                    <span style={{ fontSize: 13, fontWeight: 600, color: '#0f172a', lineHeight: 1.45 }}>{item.q}</span>
                  </button>
                  {isOpen && (
                    <div style={{ padding: '0 16px 14px 38px', fontSize: 13, color: '#475569', lineHeight: 1.65, background: 'rgba(13,148,136,0.07)' }}>
                      {item.a}
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {/* Footer */}
          <div style={{ padding: '10px 16px', borderTop: '1px solid #f1f5f9', background: '#f8fafc', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span style={{ fontSize: 12, color: '#94a3b8' }}>Can&apos;t find your answer?</span>
            <a href="mailto:support@upfloat.co" style={{ fontSize: 12, fontWeight: 600, color: ACCENT, textDecoration: 'underline' }}>
              Email support →
            </a>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const primaryBtn: React.CSSProperties = {
  background: ACCENT, color: '#fff', border: 'none', borderRadius: 8,
  padding: '9px 18px', fontSize: 13, fontWeight: 700, cursor: 'pointer',
}
/**
 * A spreadsheet cell to an ISO date, or null.
 *
 * A date cell can arrive as a Date (with cellDates), an ISO string, or the
 * dd/mm/yyyy that Indian accounting software writes. Ambiguous dd/mm vs mm/dd
 * is resolved as DAY FIRST, which is correct for Tally, Busy and every other
 * ledger this will see; a value whose first part exceeds 12 proves day-first
 * anyway, and one that cannot be read at all returns null so the server
 * reports the row rather than guessing.
 */
function toIsoDate(v: unknown): string | null {
  if (v == null || v === '') return null
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    // Built from local parts: the Date came from a date-only cell, and using
    // toISOString would shift it a day west of UTC.
    const p = (n: number) => String(n).padStart(2, '0')
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`
  }
  const s = String(v).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const m = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/.exec(s)
  if (m) {
    const day = Number(m[1]), month = Number(m[2])
    let year  = Number(m[3])
    if (year < 100) year += year < 70 ? 2000 : 1900
    if (day < 1 || day > 31 || month < 1 || month > 12) return null
    const p = (n: number) => String(n).padStart(2, '0')
    return `${year}-${p(month)}-${p(day)}`
  }
  return null
}

/**
 * A spreadsheet cell to a number, or null.
 *
 * Null for an empty cell, NEVER zero: Number('') and Number(null) are both 0,
 * and a blank amount silently becoming a zero-rupee invoice — or a blank
 * credit-days column becoming "due the same day" — is the kind of wrong that
 * looks like data rather than a bug. Indian digit grouping ("1,50,000.00")
 * and a trailing "Dr"/"Cr" are stripped.
 */
function toNumber(v: unknown): number | null {
  if (v == null || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  const s = String(v).replace(/[,\s₹]/g, '').replace(/\b(dr|cr)\b/i, '').trim()
  if (s === '') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

const ghostBtn: React.CSSProperties = {
  background: 'transparent', color: '#64748b', border: '1px solid #e2e8f0',
  borderRadius: 8, padding: '9px 18px', fontSize: 13, fontWeight: 600, cursor: 'pointer',
}
const mi: React.CSSProperties = {
  width: '100%', padding: '9px 12px', border: '1px solid #e2e8f0', borderRadius: 8,
  fontSize: 14, color: '#0f172a', background: '#ffffff', boxSizing: 'border-box', colorScheme: 'light',
}
