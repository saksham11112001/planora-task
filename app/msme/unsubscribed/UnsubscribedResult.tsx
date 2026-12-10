'use client'
import { useState } from 'react'
import { useSearchParams } from 'next/navigation'

/**
 * Three states, not two.
 *
 * `confirm` exists because the opt-out must not happen on a GET. Links in
 * email are followed by mail gateways, link scanners and preview fetchers
 * long before the recipient sees them, so a GET that opted the vendor out
 * would do it for vendors who never clicked — and the firm would be left
 * unable to chase them, with no way to find out why. The button below POSTs,
 * which none of those things issue.
 */
export default function UnsubscribedResult() {
  const params  = useSearchParams()
  const initial = params.get('status')
  const name    = params.get('name') ?? ''
  const token   = params.get('token') ?? ''

  const [done,    setDone]    = useState(initial === 'ok')
  const [busy,    setBusy]    = useState(false)
  const [failed,  setFailed]  = useState<string | null>(null)

  const needsConfirm = initial === 'confirm' && !!token && !done
  const invalid      = initial !== 'ok' && initial !== 'confirm'

  async function confirm() {
    setBusy(true)
    setFailed(null)
    try {
      const res  = await fetch(`/api/msme/unsubscribe/${encodeURIComponent(token)}`, { method: 'POST' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setFailed(data.error ?? 'Something went wrong. Please reply to the email and ask to be removed.')
        return
      }
      setDone(true)
    } catch {
      setFailed('We could not reach the server. Please check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  const heading =
    done         ? 'You\u2019ve been unsubscribed'
    : needsConfirm ? 'Stop receiving these emails?'
    :                'Invalid link'

  const body =
    done ? 'We\u2019ve removed your email address from this MSME compliance list. You won\u2019t receive any more emails from us about this request.'
    : needsConfirm ? 'You\u2019ll no longer be asked to confirm your MSME registration status for this supplier relationship. The business that contacted you may follow up by phone or post instead.'
    : 'This unsubscribe link is no longer valid. If you still wish to opt out, please reply to the email and ask to be removed.'

  return (
    <div style={{
      minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: '#f8fafc', fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
      padding: '24px 16px',
    }}>
      <div style={{
        maxWidth: 440, width: '100%', background: '#fff',
        borderRadius: 16, border: '1px solid #e2e8f0',
        boxShadow: '0 4px 24px rgba(0,0,0,0.06)', padding: '40px 32px',
        textAlign: 'center',
      }}>
        <div style={{ fontSize: 44, marginBottom: 16 }}>
          {done ? '\u2705' : needsConfirm ? '\u2709\uFE0F' : '\u26A0\uFE0F'}
        </div>
        <h1 style={{ margin: '0 0 8px', fontSize: 20, fontWeight: 700, color: '#0f172a' }}>
          {heading}
        </h1>
        {name && !invalid && (
          <p style={{ margin: '0 0 16px', fontSize: 14, color: '#64748b' }}>
            <strong>{name}</strong>
          </p>
        )}
        <p style={{ margin: '0 0 28px', fontSize: 14, color: '#64748b', lineHeight: 1.6 }}>
          {body}
        </p>

        {needsConfirm && (
          <>
            <button
              onClick={confirm}
              disabled={busy}
              style={{
                width: '100%', padding: '12px 18px', borderRadius: 10, border: 'none',
                background: busy ? '#94a3b8' : '#0d9488', color: '#fff',
                fontSize: 14, fontWeight: 700, cursor: busy ? 'default' : 'pointer',
                marginBottom: 12,
              }}
            >
              {busy ? 'Unsubscribing\u2026' : 'Yes, unsubscribe me'}
            </button>
            <p style={{ margin: '0 0 24px', fontSize: 12, color: '#94a3b8', lineHeight: 1.5 }}>
              Nothing has changed yet. You are only unsubscribed once you press the button above.
            </p>
          </>
        )}

        {failed && (
          <p style={{ margin: '0 0 20px', fontSize: 13, color: '#b91c1c', lineHeight: 1.5 }}>
            {failed}
          </p>
        )}

        <p style={{ margin: 0, fontSize: 12, color: '#94a3b8' }}>
          Powered by upFloat
        </p>
      </div>
    </div>
  )
}
