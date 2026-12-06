'use client'
import { useState, useEffect, useRef }  from 'react'
import { useRouter } from 'next/navigation'
import Link          from 'next/link'
import { ArrowLeft } from 'lucide-react'
import { toast, confirmAction}     from '@/store/appStore'

const COLORS = ['#0d9488','#7c3aed','#dc2626','#ca8a04','#0891b2','#16a34a','#db2777','#ea580c','#64748b']
const STATUSES = ['active','inactive','prospect']

export function ClientEditForm({ client }: { client: any }) {
  const router = useRouter()
  const [saving, setSaving] = useState(false)
  const [form, setForm] = useState({
    name:             client.name             ?? '',
    email:            client.email            ?? '',
    phone:            client.phone            ?? '',
    company:          client.company          ?? '',
    website:          client.website          ?? '',
    industry:         client.industry         ?? '',
    notes:            client.notes            ?? '',
    status:           client.status           ?? 'active',
    color:            client.color            ?? '#0d9488',
    gstin:            client.gstin            ?? '',
    pan:              client.pan              ?? '',
    dsc_holder_name:  client.dsc_holder_name  ?? '',
    dsc_expiry_date:  client.dsc_expiry_date  ?? '',
  })

  const initialForm = useRef(form)

  // Warn before navigating away with unsaved changes
  useEffect(() => {
    const isDirty = JSON.stringify(form) !== JSON.stringify(initialForm.current)
    if (!isDirty) return
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [form])

  function set(k: string, v: string) { setForm(f => ({ ...f, [k]: v })) }

  async function save(e: React.FormEvent) {
    e.preventDefault()
    if (!form.name.trim()) { toast.error('Name required'); return }

    // Marking a client inactive archives their open tasks and stops their
    // compliance spawning. Ask the server what that amounts to and say so
    // before doing it -- a count of real work disappearing is not something to
    // spring on someone after the fact.
    const goingInactive = form.status === 'inactive' && client.status !== 'inactive'
    if (goingInactive) {
      setSaving(true)
      let preview: { tasksArchived?: number; assignmentsDeactivated?: number } | null = null
      try {
        const pv = await fetch(`/api/clients/${client.id}?preview=1`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'inactive' }),
        })
        preview = pv.ok ? (await pv.json().catch(() => ({ preview: null }))).preview : null
      } catch {
        // The preview only decides what the confirmation says. A failure here
        // must not block the save or strand the button — the confirmation
        // falls back to the generic wording below.
        preview = null
      } finally {
        setSaving(false)
      }
      const tasks = preview?.tasksArchived ?? 0
      const asg   = preview?.assignmentsDeactivated ?? 0
      const parts = [
        tasks ? `archive ${tasks} open task${tasks === 1 ? '' : 's'}` : null,
        asg   ? `stop ${asg} compliance task${asg === 1 ? '' : 's'} from spawning` : null,
      ].filter(Boolean)
      const detail = parts.length
        ? `This will ${parts.join(' and ')}.`
        : 'This client has no open tasks or compliance assignments.'
      if (!(await confirmAction({
        title: `Mark ${client.name} inactive?`,
        body: `${detail} Nothing is deleted — archived tasks go to Trash, and making the client active again restores exactly these.`,
        confirmLabel: 'Mark inactive',
      }))) return
    }

    setSaving(true)
    try {
      const res = await fetch(`/api/clients/${client.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      })
      if (res.ok) {
        const { effect } = await res.json().catch(() => ({ effect: null }))
        if (effect?.tasksArchived)  toast.success(`Client marked inactive \u2014 ${effect.tasksArchived} task(s) archived`)
        else if (effect?.tasksRestored) toast.success(`Client reactivated \u2014 ${effect.tasksRestored} task(s) restored`)
        else toast.success('Client updated')
        router.push(`/clients/${client.id}`)
      }
      else { const d = await res.json().catch(() => ({})); toast.error(d.error ?? 'Failed') }
    } catch {
      // Says "not saved" rather than "something went wrong": a request that
      // never reached the server changed nothing, and on a form that can
      // archive a client's open work, the person needs to know which.
      toast.error('Could not reach the server \u2014 nothing was saved. Please try again.')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!(await confirmAction({
      title: `Delete ${client.name}?`,
      body: 'This cannot be undone. To keep their history instead, mark the client inactive.',
      confirmLabel: 'Delete client',
      destructive: true,
    }))) return
    const res = await fetch(`/api/clients/${client.id}`, { method: 'DELETE' })
    if (res.ok) { toast.success('Client deleted'); router.push('/clients') }
    else { const d = await res.json(); toast.error(d.error ?? 'Failed') }
  }

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: 24, background:'var(--surface-subtle)' }}>
      <div style={{ maxWidth: 680, margin: '0 auto' }}>
        <Link href={`/clients/${client.id}`}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color:'var(--text-muted)', marginBottom: 20, textDecoration: 'none' }}>
          <ArrowLeft style={{ width: 14, height: 14 }}/> Back to client
        </Link>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
          <h1 style={{ fontSize: 22, fontWeight: 700 }}>Edit client</h1>
          <button onClick={handleDelete}
            style={{ fontSize: 13, color: '#dc2626', background: 'none', border: '1px solid #fecaca', padding: '6px 14px', borderRadius: 7, cursor: 'pointer' }}>
            Delete client
          </button>
        </div>

        <form onSubmit={save}>
          <div className="card-elevated" style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 18 }}>

            {/* Color picker */}
            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color:'var(--text-secondary)', display: 'block', marginBottom: 8 }}>Colour</label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {COLORS.map(c => (
                  <button type="button" key={c} onClick={() => set('color', c)}
                    style={{ width: 28, height: 28, borderRadius: '50%', background: c, border: c === form.color ? '3px solid #0f172a' : '2px solid transparent', cursor: 'pointer' }}/>
                ))}
              </div>
            </div>

            {[
              { k: 'name',     l: 'Client name *', type: 'text',  required: true },
              { k: 'company',  l: 'Company',        type: 'text' },
              { k: 'email',    l: 'Email',           type: 'email' },
              { k: 'phone',    l: 'Phone',           type: 'tel' },
              { k: 'website',  l: 'Website',         type: 'url' },
              { k: 'industry', l: 'Industry',        type: 'text' },
              { k: 'gstin',    l: 'GSTIN',           type: 'text' },
              { k: 'pan',      l: 'PAN',             type: 'text' },
            ].map(({ k, l, type, required }) => (
              <div key={k}>
                <label style={{ fontSize: 12, fontWeight: 600, color:'var(--text-secondary)', display: 'block', marginBottom: 5 }}>{l}</label>
                <input type={type} value={(form as any)[k]} onChange={e => set(k, e.target.value)} required={required}
                  style={{ width: '100%', padding: '9px 12px', border: '1.5px solid #e2e8f0', borderRadius: 8, fontSize: 13, outline: 'none', boxSizing: 'border-box' }}
                  onFocus={e => e.target.style.borderColor = '#0d9488'}
                  onBlur={e  => e.target.style.borderColor = '#e2e8f0'}
                />
              </div>
            ))}

            {/* DSC section */}
            <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: 16 }}>
              <p style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 12, letterSpacing: '0.05em', textTransform: 'uppercase' }}>
                DSC (Digital Signature Certificate)
              </p>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600, color:'var(--text-secondary)', display: 'block', marginBottom: 5 }}>DSC Holder Name</label>
                  <input type="text" value={form.dsc_holder_name} onChange={e => set('dsc_holder_name', e.target.value)}
                    placeholder="e.g. Ramesh Kumar"
                    style={{ width: '100%', padding: '9px 12px', border: '1.5px solid #e2e8f0', borderRadius: 8, fontSize: 13, outline: 'none', boxSizing: 'border-box' }}
                    onFocus={e => e.target.style.borderColor = '#0d9488'}
                    onBlur={e  => e.target.style.borderColor = '#e2e8f0'}
                  />
                </div>
                <div>
                  <label style={{ fontSize: 12, fontWeight: 600, color:'var(--text-secondary)', display: 'block', marginBottom: 5 }}>DSC Expiry Date</label>
                  <input type="date" value={form.dsc_expiry_date} onChange={e => set('dsc_expiry_date', e.target.value)}
                    style={{ width: '100%', padding: '9px 12px', border: '1.5px solid #e2e8f0', borderRadius: 8, fontSize: 13, outline: 'none', boxSizing: 'border-box' }}
                    onFocus={e => e.target.style.borderColor = '#0d9488'}
                    onBlur={e  => e.target.style.borderColor = '#e2e8f0'}
                  />
                </div>
              </div>
            </div>

            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color:'var(--text-secondary)', display: 'block', marginBottom: 5 }}>Status</label>
              <select value={form.status} onChange={e => set('status', e.target.value)}
                style={{ width: '100%', padding: '9px 12px', border: '1.5px solid #e2e8f0', borderRadius: 8, fontSize: 13, outline: 'none', background:'var(--surface)' }}>
                {STATUSES.map(s => <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>)}
              </select>
            </div>

            <div>
              <label style={{ fontSize: 12, fontWeight: 600, color:'var(--text-secondary)', display: 'block', marginBottom: 5 }}>Notes</label>
              <textarea value={form.notes} onChange={e => set('notes', e.target.value)} rows={3}
                style={{ width: '100%', padding: '9px 12px', border: '1.5px solid #e2e8f0', borderRadius: 8, fontSize: 13, outline: 'none', resize: 'vertical', boxSizing: 'border-box' }}/>
            </div>

            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <Link href={`/clients/${client.id}`} style={{ padding: '9px 18px', borderRadius: 8, border: '1.5px solid #e2e8f0', fontSize: 13, fontWeight: 500, textDecoration: 'none', color:'var(--text-secondary)' }}>
                Cancel
              </Link>
              <button type="submit" disabled={saving}
                style={{ padding: '9px 20px', background: '#0d9488', color: '#fff', border: 'none', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.6 : 1 }}>
                {saving ? 'Saving…' : 'Save changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  )
}
