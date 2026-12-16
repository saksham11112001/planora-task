'use client'

/**
 * Marketing leads captured on the public MSME landing page.
 *
 * Before this the capture form would have written to a table nobody could
 * read, which is the same as not capturing anything. Status is editable here
 * so a lead can be worked rather than just counted.
 */
import { useCallback, useEffect, useState } from 'react'

const TEAL   = '#0d9488'
const DARK   = '#0f172a'
const MUTED  = '#64748b'
const BORDER = '#e2e8f0'

const STATUSES = ['new', 'contacted', 'converted', 'junk'] as const
type Status = typeof STATUSES[number]

const STATUS_STYLE: Record<Status, { bg: string; fg: string }> = {
  new:       { bg: '#ecfdf5', fg: '#047857' },
  contacted: { bg: '#eff6ff', fg: '#1d4ed8' },
  converted: { bg: '#f0fdfa', fg: TEAL },
  junk:      { bg: '#f8fafc', fg: MUTED },
}

interface Lead {
  id: string; email: string; name: string | null; firm_name: string | null
  phone: string | null; source: string | null
  utm_source: string | null; utm_campaign: string | null
  status: Status; created_at: string
}

export function MarketingLeadsPanel() {
  const [leads, setLeads]   = useState<Lead[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [copied, setCopied]   = useState(false)

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    fetch('/api/admin/marketing-leads')
      .then(r => r.json())
      .then(d => {
        if (d.error) { setError(d.error); return }
        setLeads(d.leads ?? [])
        setCounts(d.counts ?? {})
        setTruncated(!!d.truncated)
      })
      .catch(() => setError('Could not load leads.'))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => { load() }, [load])

  /** Optimistic, with rollback — the house pattern for mutations. */
  async function setStatus(id: string, status: Status) {
    const before = leads
    setLeads(ls => ls.map(l => (l.id === id ? { ...l, status } : l)))
    try {
      const res = await fetch('/api/admin/marketing-leads', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, status }),
      })
      if (!res.ok) throw new Error()
      // Counts are derived server-side, so refresh them rather than recompute.
      const d = await fetch('/api/admin/marketing-leads').then(r => r.json()).catch(() => null)
      if (d?.counts) setCounts(d.counts)
    } catch {
      setLeads(before)
      setError('Could not save that change.')
    }
  }

  /** Addresses of everyone still worth writing to, ready to paste into a
   *  mail client's BCC field. Junk and already-converted are left out. */
  async function copyAddresses() {
    const list = leads
      .filter(l => l.status === 'new' || l.status === 'contacted')
      .map(l => l.email).join(', ')
    try {
      await navigator.clipboard.writeText(list)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setError('Could not copy to clipboard.')
    }
  }

  const th: React.CSSProperties = {
    padding: '8px 14px', textAlign: 'left', fontSize: 11, fontWeight: 700,
    color: MUTED, textTransform: 'uppercase', letterSpacing: '0.04em',
    borderBottom: `1px solid ${BORDER}`,
  }
  const td: React.CSSProperties = {
    padding: '10px 14px', fontSize: 13, color: DARK, borderBottom: `1px solid ${BORDER}`,
  }

  return (
    <div style={{ marginTop: 32 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, marginBottom: 12 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 16, fontWeight: 800, color: DARK }}>Marketing leads</h2>
          <p style={{ margin: '3px 0 0', fontSize: 12, color: MUTED }}>
            Captured on the public landing page &middot; consent recorded per lead
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {STATUSES.map(s => (
            <span key={s} style={{
              fontSize: 11, fontWeight: 600, borderRadius: 5, padding: '3px 8px',
              background: STATUS_STYLE[s].bg, color: STATUS_STYLE[s].fg,
            }}>{s}: {counts[s] ?? 0}</span>
          ))}
          <button onClick={copyAddresses} disabled={!leads.length} style={{
            fontSize: 12, fontWeight: 600, border: `1px solid ${BORDER}`, borderRadius: 7,
            padding: '5px 11px', background: '#fff', color: leads.length ? TEAL : MUTED,
            cursor: leads.length ? 'pointer' : 'not-allowed', fontFamily: 'inherit',
          }}>{copied ? 'Copied' : 'Copy addresses'}</button>
        </div>
      </div>

      {truncated && (
        <div style={{ background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, padding: '9px 12px', marginBottom: 10, fontSize: 12, color: '#92400e' }}>
          More leads exist than are shown — the list hit its row ceiling.
        </div>
      )}

      {error && (
        <div style={{ background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8, padding: '9px 12px', marginBottom: 10, fontSize: 12, color: '#991b1b', display: 'flex', justifyContent: 'space-between', gap: 10 }}>
          <span>{error}</span>
          <button onClick={load} style={{ border: 'none', background: 'none', color: '#991b1b', fontWeight: 700, cursor: 'pointer', fontSize: 12, fontFamily: 'inherit' }}>Try again</button>
        </div>
      )}

      <div style={{ border: `1px solid ${BORDER}`, borderRadius: 10, overflow: 'hidden', background: '#fff' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead style={{ background: '#f8fafc' }}>
            <tr>
              <th style={th}>Email</th>
              <th style={th}>Name / Firm</th>
              <th style={th}>Came from</th>
              <th style={th}>When</th>
              <th style={th}>Status</th>
            </tr>
          </thead>
          <tbody>
            {leads.map(l => (
              <tr key={l.id}>
                <td style={td}>
                  <a href={`mailto:${l.email}`} style={{ color: TEAL, textDecoration: 'none' }}>{l.email}</a>
                </td>
                <td style={{ ...td, color: MUTED }}>
                  {l.name ?? '—'}{l.firm_name ? ` · ${l.firm_name}` : ''}
                </td>
                <td style={{ ...td, color: MUTED, fontSize: 12 }}>
                  {l.utm_campaign ?? l.utm_source ?? l.source ?? '—'}
                </td>
                <td style={{ ...td, color: MUTED, fontSize: 12 }}>
                  {new Date(l.created_at).toLocaleDateString('en-IN')}
                </td>
                <td style={td}>
                  <select value={l.status} onChange={e => setStatus(l.id, e.target.value as Status)}
                    style={{
                      fontSize: 12, fontWeight: 600, borderRadius: 6, padding: '3px 7px',
                      border: `1px solid ${BORDER}`, background: STATUS_STYLE[l.status].bg,
                      color: STATUS_STYLE[l.status].fg, cursor: 'pointer', fontFamily: 'inherit',
                    }}>
                    {STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
                  </select>
                </td>
              </tr>
            ))}
            {!loading && !leads.length && !error && (
              <tr><td colSpan={5} style={{ padding: 24, textAlign: 'center', color: MUTED, fontSize: 13 }}>
                No leads yet. They appear here as visitors request the 43B(h) checklist.
              </td></tr>
            )}
            {loading && (
              <tr><td colSpan={5} style={{ padding: 24, textAlign: 'center', color: MUTED, fontSize: 13 }}>Loading…</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
