'use client'

/**
 * Nudges an owner/admin about an MSME checkout they started and never
 * finished.
 *
 * A row goes into msme_pack_payments with status 'pending' as soon as a
 * gateway order is created, and the webhook flips it to 'paid'. Close the tab
 * at the payment screen and that row stays pending for ever — a customer who
 * meant to buy, didn't, and was never reminded. Nothing in the product
 * mentioned it anywhere.
 *
 * Mounted once in AppShell so the nudge follows the person around the app
 * rather than only appearing if they happen to revisit the MSME page.
 */
import { useEffect } from 'react'
import { usePathname } from 'next/navigation'
import { toast } from '@/store/appStore'

import { describePending, moreSuffix, mostValuable } from '@/lib/msme/pendingPaymentCopy'
import type { PendingPayment } from '@/lib/msme/pendingPaymentCopy'

type Pending = PendingPayment & { id: string; created_at: string }

/** Once a day, per browser.
 *
 *  A toast on every page load would be nagging, and people learn to dismiss
 *  a nag without reading it — which costs us the nudges that matter. One a
 *  day is a reminder; one per navigation is a fault. */
const SEEN_KEY     = 'upfloat_pending_pay_seen'
const REMIND_AFTER = 24 * 60 * 60 * 1000

export function PendingPaymentNudge() {
  const pathname = usePathname()

  useEffect(() => {
    // Don't fire on the MSME page itself: the pack panel is right there, with
    // the same information in a form that doesn't disappear after 12 seconds.
    if (pathname?.startsWith('/msme')) return

    let seen = 0
    try { seen = Number(localStorage.getItem(SEEN_KEY) ?? 0) } catch { /* private mode */ }
    if (Date.now() - seen < REMIND_AFTER) return

    let cancelled = false
    void (async () => {
      try {
        const res = await fetch('/api/msme/pending-payments')
        if (!res.ok) return                       // 401/403 for most users; stay quiet
        const d = await res.json()
        const pending: Pending[] = d.pending ?? []
        if (cancelled || !pending.length) return

        // Largest first — if several were abandoned, the one worth finishing is
        // the one with the most money attached.
        const top = mostValuable(pending)
        if (!top) return

        toast.warning(describePending(top) + moreSuffix(pending.length), {
          label: 'Finish payment',
          // ?upgrade=1 opens the pack panel on arrival, so the button lands on
          // the thing it promises rather than just the page containing it.
          href:  '/msme?upgrade=1',
        })

        try { localStorage.setItem(SEEN_KEY, String(Date.now())) } catch { /* private mode */ }
      } catch { /* a nudge is never worth surfacing an error for */ }
    })()

    return () => { cancelled = true }
  }, [pathname])

  return null
}
