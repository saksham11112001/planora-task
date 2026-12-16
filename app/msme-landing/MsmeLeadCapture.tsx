'use client'

/**
 * Lead capture for the MSME landing page.
 *
 * The page had exactly one route forward — sign up now — plus a mailto and a
 * phone number. A visitor who was interested but not ready left no trace, so
 * there was nobody to follow up with and no way to tell interest from silence.
 * This is the "not yet" path.
 *
 * What it offers is the Section 43B(h) checklist, because a CA weighing up the
 * module wants the statutory ground before the software, and that is also the
 * honest reason to ask for an address.
 */

import { useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { CheckCircle2, Loader2, Mail } from 'lucide-react'
import { C } from './palette'

type State = 'idle' | 'sending' | 'done'

export function MsmeLeadCapture() {
  const searchParams = useSearchParams()
  const [state, setState] = useState<State>('idle')
  const [error, setError] = useState<string | null>(null)
  const [email, setEmail]   = useState('')
  const [name, setName]     = useState('')
  const [firm, setFirm]     = useState('')
  const [consent, setConsent] = useState(false)
  // Honeypot: hidden from people, filled in by bots. Never shown, never read
  // by a human, and a non-empty value makes the server answer 200 and discard.
  const [website, setWebsite] = useState('')

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (state === 'sending') return
    setError(null)

    if (!consent) {
      setError('Please tick the box so we know we may email you.')
      return
    }

    setState('sending')
    try {
      const res = await fetch('/api/marketing/leads', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email, name, firm_name: firm, consent, website,
          source:       'msme_landing',
          // Carried through so the vendor-email footer and any later channel
          // can be told apart in the leads table.
          utm_source:   searchParams.get('utm_source'),
          utm_medium:   searchParams.get('utm_medium'),
          utm_campaign: searchParams.get('utm_campaign'),
          landing_path: typeof window !== 'undefined' ? window.location.pathname : null,
        }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        // The server's message is the useful one — it names the actual problem
        // (invalid address, rate limited) rather than a generic failure.
        setError(data.error ?? 'Could not send that just now. Please try again.')
        setState('idle')
        return
      }
      setState('done')
    } catch {
      setError('Could not reach us just now. Please check your connection and try again.')
      setState('idle')
    }
  }

  if (state === 'done') {
    return (
      <section id="checklist" style={{ background: C.surface, padding: '64px 24px 24px' }}>
        <div style={{
          maxWidth: 680, margin: '0 auto', borderRadius: 18, padding: 'clamp(26px, 5vw, 40px)',
          border: `1px solid ${C.border}`, background: C.bgLight, textAlign: 'center',
        }}>
          <CheckCircle2 size={38} color={C.emerald} style={{ marginBottom: 12 }} />
          <h2 style={{ fontSize: 'clamp(1.2rem, 2.4vw, 1.5rem)', fontWeight: 800, color: C.text, margin: '0 0 8px' }}>
            On its way.
          </h2>
          <p style={{ fontSize: 15, color: C.muted, margin: 0, lineHeight: 1.6 }}>
            Check your inbox for the 43B(h) checklist. We send occasional notes on
            MSME compliance — never more than one a week, and you can stop them
            from any email with one click.
          </p>
        </div>
      </section>
    )
  }

  const field: React.CSSProperties = {
    width: '100%', padding: '11px 13px', borderRadius: 9,
    border: `1px solid ${C.border}`, fontSize: 15, color: C.text,
    background: C.surface, outline: 'none', fontFamily: 'inherit',
  }
  const label: React.CSSProperties = {
    display: 'block', fontSize: 13, fontWeight: 600, color: C.text, margin: '0 0 6px',
  }

  return (
    <section id="checklist" style={{ background: C.surface, padding: '64px 24px 24px' }}>
      <div style={{
        maxWidth: 680, margin: '0 auto', borderRadius: 18, padding: 'clamp(26px, 5vw, 40px)',
        border: `1px solid ${C.border}`, background: C.bgLight,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <Mail size={20} color={C.teal} />
          <h2 style={{ fontSize: 'clamp(1.25rem, 2.4vw, 1.6rem)', fontWeight: 800, color: C.text, margin: 0 }}>
            Not ready to sign up?
          </h2>
        </div>
        <p style={{ fontSize: 15, color: C.muted, margin: '0 0 22px', lineHeight: 1.6 }}>
          Get the Section 43B(h) checklist — the 45-day rule, what counts as a
          registered supplier, and the documents to collect before year-end. Free,
          and useful whether or not you ever use upFloat.
        </p>

        <form onSubmit={submit} noValidate>
          {/* Honeypot. Hidden from people; bots fill it in and are discarded. */}
          <div style={{ position: 'absolute', left: -9999, width: 1, height: 1, overflow: 'hidden' }} aria-hidden="true">
            <label htmlFor="website">Website</label>
            <input id="website" name="website" type="text" tabIndex={-1} autoComplete="off"
              value={website} onChange={e => setWebsite(e.target.value)} />
          </div>

          <div style={{ marginBottom: 14 }}>
            <label htmlFor="lead-email" style={label}>Email address <span style={{ color: C.red }}>*</span></label>
            <input id="lead-email" type="email" required autoComplete="email" style={field}
              placeholder="you@yourfirm.co.in" value={email}
              onChange={e => setEmail(e.target.value)} />
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, marginBottom: 16 }}>
            <div style={{ flex: '1 1 200px' }}>
              <label htmlFor="lead-name" style={label}>Your name</label>
              <input id="lead-name" type="text" autoComplete="name" style={field}
                placeholder="Optional" value={name} onChange={e => setName(e.target.value)} />
            </div>
            <div style={{ flex: '1 1 200px' }}>
              <label htmlFor="lead-firm" style={label}>Firm</label>
              <input id="lead-firm" type="text" autoComplete="organization" style={field}
                placeholder="Optional" value={firm} onChange={e => setFirm(e.target.value)} />
            </div>
          </div>

          <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer', marginBottom: 18 }}>
            <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)}
              style={{ marginTop: 3, width: 16, height: 16, accentColor: C.teal, flexShrink: 0 }} />
            <span style={{ fontSize: 13, color: C.muted, lineHeight: 1.55 }}>
              Send me the checklist and occasional notes on MSME compliance. I can
              unsubscribe from any email with one click.
            </span>
          </label>

          {error && (
            <p role="alert" style={{
              fontSize: 13, color: C.red, margin: '0 0 14px', padding: '10px 12px',
              borderRadius: 8, background: 'rgba(239,68,68,0.07)',
              border: '1px solid rgba(239,68,68,0.25)',
            }}>{error}</p>
          )}

          <button type="submit" disabled={state === 'sending'} style={{
            display: 'inline-flex', alignItems: 'center', gap: 8,
            background: C.teal, color: C.surface, border: 'none', borderRadius: 10,
            padding: '12px 24px', fontSize: 15, fontWeight: 700,
            cursor: state === 'sending' ? 'wait' : 'pointer',
            opacity: state === 'sending' ? 0.75 : 1, fontFamily: 'inherit',
          }}>
            {state === 'sending'
              ? <><Loader2 size={16} className="animate-spin" /> Sending…</>
              : <>Send me the checklist</>}
          </button>

          <p style={{ fontSize: 12, color: C.muted, margin: '14px 0 0', lineHeight: 1.5 }}>
            We never share your address. See our{' '}
            <a href="/msme/privacy" style={{ color: C.teal }}>privacy policy</a>.
          </p>
        </form>
      </div>
    </section>
  )
}
