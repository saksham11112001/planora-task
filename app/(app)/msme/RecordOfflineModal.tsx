'use client'

import { useState } from 'react'
import { useEscapeToClose } from '@/lib/hooks/useEscapeToClose'
import { useDismissGuard } from '@/lib/hooks/useDismissGuard'

/**
 * Record a declaration the vendor sent outside the form.
 *
 * Vendors routinely reply to the request by email — "here is our Udyam
 * certificate" — instead of opening the magic link. The firm then has what it
 * needs for Form MSME-1, but the row still reads "emailed", so the daily cron
 * keeps chasing someone who already answered.
 *
 * This is where that gets written down. It records exactly what the vendor
 * said, marks the period answered, and the chase stops as a consequence rather
 * than as a special case.
 *
 * The form mirrors the vendor's own form deliberately: the same fields, the
 * same rules, so there is no second idea of what a valid declaration is. The
 * server validates with the same function either way.
 */

const ACCENT = '#0d9488'

export interface OfflineVendor {
  id:           string
  vendor_name:  string
  vendor_email: string
  /** Pre-fills the form when a previous half-year carried details forward. */
  udyam_number:        string | null
  msme_category:       'micro' | 'small' | 'medium' | null
  nature_of_business:  'manufacturer' | 'service_provider' | 'trader' | null
}

interface Props {
  vendor:     OfflineVendor
  periodEnd:  string | null
  periodLabel?: string
  onClose:    () => void
  /** Called after a successful save so the list can refresh. */
  onSaved:    (message: string) => void
  onError:    (message: string) => void
}

export function RecordOfflineModal({ vendor, periodEnd, periodLabel, onClose, onSaved, onError }: Props) {
  const [isMsme, setIsMsme]         = useState(true)
  const [udyam, setUdyam]           = useState(vendor.udyam_number ?? '')
  const [category, setCategory]     = useState<string>(vendor.msme_category ?? '')
  const [nature, setNature]         = useState<string>(vendor.nature_of_business ?? '')
  const [amount, setAmount]         = useState('')
  const [declarant, setDeclarant]   = useState('')
  const [note, setNote]             = useState('')
  const [saving, setSaving]         = useState(false)

  // Not while saving: this is the one place a half-written declaration exists
  // only on screen, and a stray Escape mid-write would discard what the office
  // just keyed in from the vendor's email.
  // Three of these fields arrive pre-filled from the vendor, so "typed
  // something" means differing from what was there, not merely non-empty.
  const dirty = !!(
    amount.trim() || declarant.trim() || note.trim() || !isMsme ||
    udyam    !== (vendor.udyam_number ?? '') ||
    category !== (vendor.msme_category ?? '') ||
    nature   !== (vendor.nature_of_business ?? '')
  )
  const requestClose = useDismissGuard(dirty, onClose)
  useEscapeToClose(!saving, requestClose)

  async function save() {
    if (!periodEnd) { onError('No reporting period selected'); return }
    setSaving(true)

    const record_offline = isMsme
      ? {
          is_not_msme:        false,
          udyam_number:       udyam,
          msme_category:      category,
          nature_of_business: nature,
          // Sent as typed. The server treats empty as "not stated", which is
          // deliberately different from zero.
          outstanding_amount: amount,
          note,
        }
      : { is_not_msme: true, declarant_name: declarant, note }

    let res: Response, data: Record<string, unknown>
    try {
      res = await fetch('/api/msme/declarations', {
        method:  'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ vendor_id: vendor.id, period_end: periodEnd, record_offline }),
      })
      data = await res.json().catch(() => ({}))
    } catch {
      setSaving(false)
      onError('Network error — please try again')
      return
    }
    setSaving(false)

    if (!res.ok) {
      onError(String(data.error ?? 'Could not record the declaration'))
      return
    }
    onSaved(`Recorded for ${vendor.vendor_name} — reminders stopped`)
  }

  return (
    <div
      onClick={requestClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,0.45)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
      }}
    >
      <div
        onClick={e => e.stopPropagation()}
        style={{
          background: '#fff', borderRadius: 14, width: '100%', maxWidth: 520,
          maxHeight: '90vh', overflowY: 'auto', padding: 24,
          boxShadow: '0 20px 50px rgba(15,23,42,0.25)',
        }}
      >
        <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: '#0f172a' }}>
          Record a reply received outside the form
        </h2>
        <p style={{ margin: '6px 0 2px', fontSize: 13, color: '#475569', lineHeight: 1.5 }}>
          {vendor.vendor_name} · {vendor.vendor_email}
        </p>
        <p style={{ margin: '0 0 18px', fontSize: 12, color: '#64748b', lineHeight: 1.5 }}>
          Use this when the vendor emailed their certificate instead of filling the form.
          It saves their declaration for {periodLabel ?? 'this period'} and stops the reminder emails.
        </p>

        {/* MSME or not */}
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          {[{ v: true, label: 'Is an MSME' }, { v: false, label: 'Not an MSME' }].map(o => (
            <button
              key={String(o.v)}
              onClick={() => setIsMsme(o.v)}
              style={{
                flex: 1, padding: '9px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600,
                cursor: 'pointer',
                border: `1px solid ${isMsme === o.v ? ACCENT : '#cbd5e1'}`,
                background: isMsme === o.v ? `${ACCENT}12` : '#fff',
                color: isMsme === o.v ? ACCENT : '#475569',
              }}
            >
              {o.label}
            </button>
          ))}
        </div>

        {isMsme ? (
          <>
            <Field label="Udyam Registration Number" required>
              <input
                autoFocus
                value={udyam}
                onChange={e => setUdyam(e.target.value)}
                placeholder="UDYAM-MH-15-0012345"
                style={inputStyle}
              />
            </Field>
            <Field label="Category" required>
              <select value={category} onChange={e => setCategory(e.target.value)} style={inputStyle}>
                <option value="">Select…</option>
                <option value="micro">Micro</option>
                <option value="small">Small</option>
                <option value="medium">Medium</option>
              </select>
            </Field>
            <Field label="Nature of business" required>
              <select value={nature} onChange={e => setNature(e.target.value)} style={inputStyle}>
                <option value="">Select…</option>
                <option value="manufacturer">Manufacturer</option>
                <option value="service_provider">Service provider</option>
                <option value="trader">Trader</option>
              </select>
            </Field>
            <Field label={`Outstanding amount as on ${periodLabel ?? 'period end'}`}>
              <input
                value={amount}
                onChange={e => setAmount(e.target.value)}
                inputMode="decimal"
                placeholder="Leave blank if not stated"
                style={inputStyle}
              />
            </Field>
          </>
        ) : (
          <Field label="Name of the person declaring" required>
            <input
              value={declarant}
              onChange={e => setDeclarant(e.target.value)}
              placeholder="As written in their email"
              style={inputStyle}
            />
          </Field>
        )}

        <Field label="Where did this come from?">
          <input
            value={note}
            onChange={e => setNote(e.target.value)}
            placeholder="e.g. Udyam certificate emailed by Ravi on 12 Nov"
            style={inputStyle}
          />
        </Field>

        <p style={{ margin: '4px 0 18px', fontSize: 11, color: '#64748b', lineHeight: 1.5 }}>
          This is saved as entered by your firm, not as the vendor&apos;s own submission,
          and the audit trail records who entered it.
        </p>

        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button onClick={onClose} disabled={saving} style={ghostBtn}>Cancel</button>
          <button
            onClick={save}
            disabled={saving}
            style={{
              ...ghostBtn, background: ACCENT, color: '#fff', border: `1px solid ${ACCENT}`,
              opacity: saving ? 0.7 : 1,
            }}
          >
            {saving ? 'Saving…' : 'Record and stop reminders'}
          </button>
        </div>
      </div>
    </div>
  )
}

function Field({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 14 }}>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 5 }}>
        {label}{required && <span style={{ color: '#dc2626' }}> *</span>}
      </label>
      {children}
    </div>
  )
}

const inputStyle: React.CSSProperties = {
  width: '100%', padding: '9px 11px', borderRadius: 8, border: '1px solid #cbd5e1',
  fontSize: 13, color: '#0f172a', background: '#fff', boxSizing: 'border-box',
}

const ghostBtn: React.CSSProperties = {
  padding: '9px 16px', borderRadius: 8, border: '1px solid #cbd5e1', background: '#fff',
  fontSize: 13, fontWeight: 600, color: '#475569', cursor: 'pointer',
}
