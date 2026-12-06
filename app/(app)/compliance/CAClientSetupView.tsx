'use client'
import { useState, useEffect, useCallback } from 'react'
import {
  Search, Plus, ChevronDown, ChevronRight, Building2, X,
} from 'lucide-react'
import { toast } from '@/store/appStore'
import { financialYearOf } from '@/lib/ca/financialYear'
import { todayInCountry } from '@/lib/locale/countries'
import { trackEvent } from '@/components/analytics/PostHogProvider'
import { EVENTS, safeProps } from '@/lib/analytics/events'
import { useEscapeToClose } from '@/lib/hooks/useEscapeToClose'

/* ─── Types ───────────────────────────────────────────────────── */

interface Client { id: string; name: string; color: string }
interface Member { id: string; name: string; role: string }
interface CAMasterTask {
  id: string; code: string; name: string; group_name: string; task_type: string
  dates: Record<string, string>; days_before_due: number; priority: string
}
interface Assignment {
  id: string; master_task_id: string; client_id: string
  assignee_id: string | null; approver_id: string | null
  master_task?: CAMasterTask
}
interface TaskSelection {
  checked: boolean; assignee_id: string; approver_id: string
  start_date: string; end_date: string
}

/* ─── Group colors ────────────────────────────────────────────── */

const GROUP_COLORS: Record<string, string> = {
  'GST':               '#1B5E20',
  'TDS / TCS':         '#0D47A1',
  'Income Tax':        '#4A148C',
  'ROC / Company Law': '#BF360C',
  'Accounting & MIS':  '#006064',
  'Audit':             '#37474F',
  'Labour & Payroll':  '#E65100',
  'NGO / FCRA':        '#880E4F',
  'Other':             '#455A64',
}

function groupColor(name: string): string {
  return GROUP_COLORS[name] ?? '#455A64'
}

/* ─── Add Client Modal ────────────────────────────────────────── */

const PRESET_COLORS = [
  '#6366f1','#0ea5e9','#10b981','#f59e0b','#ef4444',
  '#8b5cf6','#ec4899','#14b8a6','#f97316','#64748b',
]

/* Inputs and selects in the bulk-assign modal. CSS vars rather than literals so
   the modal follows dark mode like the rest of the module. */
const bulkFieldStyle: React.CSSProperties = {
  width: '100%', padding: '6px 8px', borderRadius: 7,
  border: '1px solid var(--border)', background: 'var(--surface-subtle)',
  color: 'var(--text-primary)', fontSize: 12, fontFamily: 'inherit',
  outline: 'none', colorScheme: 'light dark',
}

interface AddClientModalProps {
  onClose: () => void
  onCreated: (client: Client) => void
}

function AddClientModal({ onClose, onCreated }: AddClientModalProps) {
  const [name, setName]       = useState('')
  const [color, setColor]     = useState(PRESET_COLORS[0])
  const [saving, setSaving]   = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    try {
      const res = await fetch('/api/clients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), color }),
      })
      if (!res.ok) throw new Error('Failed to create client')
      const json = await res.json()
      const client: Client = json.data ?? json
      trackEvent(EVENTS.CLIENT_CREATED, safeProps({ source: 'ca_client_setup' }))
      toast.success('Client created')
      onCreated(client)
    } catch {
      toast.error('Could not create client')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      style={{
        position: 'fixed', inset: 0, zIndex: 1000,
        background: 'rgba(0,0,0,0.4)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: 'var(--surface)', borderRadius: 12, padding: 24,
          width: 360, boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
          border: '1px solid var(--border)',
        }}
        onClick={e => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
          <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>Add new client</span>
          <button aria-label="Close" title="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', alignItems: 'center' }}>
            <X style={{ width: 18, height: 18 }} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <label style={{ display: 'block', marginBottom: 16 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', display: 'block', marginBottom: 6 }}>
              Client name
            </span>
            <input
              autoFocus
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="e.g. Acme Pvt Ltd"
              style={{
                width: '100%', boxSizing: 'border-box',
                padding: '8px 12px', borderRadius: 8, fontSize: 14,
                border: '1px solid var(--border)', background: 'var(--surface-subtle)',
                color: 'var(--text-primary)', outline: 'none',
              }}
            />
          </label>

          <label style={{ display: 'block', marginBottom: 24 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', display: 'block', marginBottom: 8 }}>
              Color
            </span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {PRESET_COLORS.map(c => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  style={{
                    width: 28, height: 28, borderRadius: '50%', background: c,
                    border: color === c ? '3px solid var(--text-primary)' : '2px solid transparent',
                    cursor: 'pointer', padding: 0, boxSizing: 'border-box',
                  }}
                />
              ))}
            </div>
          </label>

          <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
            <button
              type="button"
              onClick={onClose}
              style={{
                padding: '8px 16px', borderRadius: 8,
                border: '1px solid var(--border)', background: 'var(--surface-alt)',
                color: 'var(--text-secondary)', fontSize: 13, fontWeight: 600, cursor: 'pointer',
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!name.trim() || saving}
              style={{
                padding: '8px 18px', borderRadius: 8, border: 'none',
                background: 'var(--brand)', color: '#fff',
                fontSize: 13, fontWeight: 600,
                cursor: (!name.trim() || saving) ? 'not-allowed' : 'pointer',
                opacity: (!name.trim() || saving) ? 0.6 : 1,
              }}
            >
              {saving ? 'Creating…' : 'Create client'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/* ─── Task Group Section ──────────────────────────────────────── */

interface TaskGroupProps {
  groupName: string
  tasks: CAMasterTask[]
  selections: Record<string, TaskSelection>
  members: Member[]
  onToggle: (taskId: string) => void
  onSelectChange: (taskId: string, field: 'assignee_id' | 'approver_id' | 'start_date' | 'end_date', value: string) => void
}

function TaskGroup({ groupName, tasks, selections, members, onToggle, onSelectChange }: TaskGroupProps) {
  const [open, setOpen] = useState(true)
  const color = groupColor(groupName)
  const checkedCount = tasks.filter(t => selections[t.id]?.checked).length

  return (
    <div style={{ marginBottom: 2 }}>
      {/* Group header */}
      <button
        onClick={() => setOpen(v => !v)}
        style={{
          width: '100%', display: 'flex', alignItems: 'center', gap: 10,
          padding: '10px 20px', background: 'var(--surface-subtle)',
          border: 'none', borderBottom: '1px solid var(--border)',
          cursor: 'pointer', textAlign: 'left',
        }}
      >
        {open
          ? <ChevronDown style={{ width: 15, height: 15, color: 'var(--text-muted)', flexShrink: 0 }} />
          : <ChevronRight style={{ width: 15, height: 15, color: 'var(--text-muted)', flexShrink: 0 }} />
        }
        <div style={{ width: 10, height: 10, borderRadius: '50%', background: color, flexShrink: 0 }} />
        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)', flex: 1, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
          {groupName}
        </span>
        <span style={{
          fontSize: 11, fontWeight: 600, padding: '1px 8px', borderRadius: 99,
          background: checkedCount > 0 ? color + '22' : 'var(--surface-alt)',
          color: checkedCount > 0 ? color : 'var(--text-muted)',
          border: '1px solid ' + (checkedCount > 0 ? color + '44' : 'var(--border)'),
        }}>
          {checkedCount}/{tasks.length}
        </span>
      </button>

      {/* Task rows — checked tasks float to the top */}
      {open && [...tasks].sort((a, b) => {
        const aChecked = selections[a.id]?.checked ? 0 : 1
        const bChecked = selections[b.id]?.checked ? 0 : 1
        return aChecked - bChecked
      }).map(task => {
        const sel = selections[task.id] ?? { checked: false, assignee_id: '', approver_id: '' }
        return (
          <div
            key={task.id}
            style={{
              display: 'flex', alignItems: 'center', gap: 12,
              padding: '10px 20px 10px 48px',
              borderBottom: '1px solid var(--border)',
              background: sel.checked ? 'var(--surface-alt)' : 'var(--surface)',
              transition: 'background 0.1s',
            }}
          >
            {/* Checkbox */}
            <button
              onClick={() => onToggle(task.id)}
              style={{
                width: 18, height: 18, borderRadius: 5, flexShrink: 0,
                border: sel.checked ? 'none' : '2px solid var(--border)',
                background: sel.checked ? 'var(--brand)' : 'transparent',
                cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center',
                padding: 0,
              }}
            >
              {sel.checked && (
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                  <path d="M1.5 5L4 7.5L8.5 2.5" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                </svg>
              )}
            </button>

            {/* Task info */}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {task.name}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 1 }}>
                {task.task_type}
              </div>
            </div>

            {/* Assignee + Approver + Dates (only when checked) */}
            {sel.checked && (
              <>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 120 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 600 }}>Assignee</span>
                  <select
                    value={sel.assignee_id}
                    onChange={e => onSelectChange(task.id, 'assignee_id', e.target.value)}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', cursor: 'pointer', outline: 'none' }}
                  >
                    <option value="">Unassigned</option>
                    {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </select>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 120 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 600 }}>Approver</span>
                  <select
                    value={sel.approver_id}
                    onChange={e => onSelectChange(task.id, 'approver_id', e.target.value)}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', cursor: 'pointer', outline: 'none' }}
                  >
                    <option value="">None</option>
                    {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </select>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 600 }}>Start date</span>
                  <input
                    type="date"
                    value={sel.start_date}
                    onChange={e => onSelectChange(task.id, 'start_date', e.target.value)}
                    style={{ fontSize: 11, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', outline: 'none', colorScheme: 'light dark' }}
                  />
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 600 }}>End date</span>
                  <input
                    type="date"
                    value={sel.end_date}
                    onChange={e => onSelectChange(task.id, 'end_date', e.target.value)}
                    style={{ fontSize: 11, padding: '4px 6px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', outline: 'none', colorScheme: 'light dark' }}
                  />
                </div>
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}

/* ─── Main Component ──────────────────────────────────────────── */

interface PropagateChange {
  masterTaskName: string
  clientId: string
  assignee_id: string | null
  approver_id: string | null
}

interface Props { userRole: string; financialYear?: string }

export function CAClientSetupView({ userRole, financialYear = financialYearOf(todayInCountry(null)) }: Props) {
  const canEdit = ['owner', 'admin', 'manager'].includes(userRole)

  /* State */
  const [clients,        setClients]        = useState<Client[]>([])
  const [members,        setMembers]        = useState<Member[]>([])
  const [masterTasks,    setMasterTasks]    = useState<CAMasterTask[]>([])
  const [selectedClient, setSelectedClient] = useState<Client | null>(null)
  const [assignments,    setAssignments]    = useState<Assignment[]>([])
  const [selections,     setSelections]     = useState<Record<string, TaskSelection>>({})
  const [clientSearch,   setClientSearch]   = useState('')
  const [showAddModal,   setShowAddModal]   = useState(false)
  const [saving,         setSaving]         = useState(false)
  const [loadingTasks,   setLoadingTasks]   = useState(false)
  const [propagateModal, setPropagateModal] = useState<PropagateChange[] | null>(null)
  const [propagating,    setPropagating]    = useState(false)
  useEscapeToClose(!!propagateModal && !propagating, () => setPropagateModal(null))

  /* Bulk fields */
  const [bulkAssignee,   setBulkAssignee]   = useState('')
  const [bulkApprover,   setBulkApprover]   = useState('')
  const [bulkStartDate,  setBulkStartDate]  = useState('')
  const [bulkEndDate,    setBulkEndDate]    = useState('')

  /* Assignment count per client */
  const [assignmentCounts, setAssignmentCounts] = useState<Record<string, number>>({})

  /* ── Bulk assign: one task (or several) across many clients at once ──────
     The panel on the right answers "what does THIS client file?". This answers
     the other direction — "who files ITR?" — which is how firms actually roll
     a new obligation out at the start of a year. */
  const [checkedClients, setCheckedClients] = useState<Set<string>>(new Set())
  const [showBulkAssign, setShowBulkAssign] = useState(false)
  const [bulkTaskIds,    setBulkTaskIds]    = useState<Set<string>>(new Set())
  const [bulkTaskSearch, setBulkTaskSearch] = useState('')
  const [bulkAssigning,  setBulkAssigning]  = useState(false)
  useEscapeToClose(showBulkAssign && !bulkAssigning, () => setShowBulkAssign(false))
  /* Defaults applied to every row created by the bulk assign. Left blank they
     stay unset, which is the safe reading of "just give them the task". */
  const [bulkAsgAssignee,  setBulkAsgAssignee]  = useState('')
  const [bulkAsgApprover,  setBulkAsgApprover]  = useState('')
  const [bulkAsgStartDate, setBulkAsgStartDate] = useState('')
  const [bulkAsgEndDate,   setBulkAsgEndDate]   = useState('')

  function toggleClientChecked(clientId: string) {
    setCheckedClients(prev => {
      const next = new Set(prev)
      if (next.has(clientId)) next.delete(clientId); else next.add(clientId)
      return next
    })
  }

  /** Recompute every client's badge from the server. Called after a bulk assign
   *  so the counts reflect what actually landed rather than what we hoped for. */
  const refreshAssignmentCounts = useCallback(async () => {
    try {
      const res = await fetch('/api/ca/assignments')
      if (!res.ok) return
      const json = await res.json()
      const rows: { client_id: string }[] = Array.isArray(json) ? json : (json.data ?? [])
      const counts: Record<string, number> = {}
      rows.forEach(r => { counts[r.client_id] = (counts[r.client_id] ?? 0) + 1 })
      setAssignmentCounts(counts)
    } catch { /* badges are cosmetic — never block the save on them */ }
  }, [])

  async function handleBulkAssign() {
    if (checkedClients.size === 0 || bulkTaskIds.size === 0) return
    setBulkAssigning(true)
    try {
      const rows = [...checkedClients].flatMap(clientId =>
        [...bulkTaskIds].map(master_task_id => ({
          master_task_id,
          client_id:   clientId,
          assignee_id: bulkAsgAssignee  || null,
          approver_id: bulkAsgApprover  || null,
          start_date:  bulkAsgStartDate || null,
          end_date:    bulkAsgEndDate   || null,
        })),
      )
      const res = await fetch('/api/ca/assignments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        /* Additive: clients who already have the task keep the assignee and
           approver they were given. Without this the upsert would blank them. */
        body: JSON.stringify({ assignments: rows, skip_existing: true }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error ?? 'Bulk assign failed')

      const created  = json.created  ?? 0
      const restored = json.restored ?? 0
      const skipped  = json.skipped  ?? 0
      const parts = [`${created + restored} assignment${created + restored === 1 ? '' : 's'} created`]
      if (skipped > 0) parts.push(`${skipped} already had it`)
      toast.success(parts.join(' · '))

      await refreshAssignmentCounts()
      /* If the open client was part of the batch, reload its panel so the new
         rows are ticked rather than sitting there looking unchanged. */
      if (selectedClient && checkedClients.has(selectedClient.id)) {
        await loadAssignments(selectedClient.id)
      }
      setShowBulkAssign(false)
      setBulkTaskIds(new Set())
      setCheckedClients(new Set())
      setBulkAsgAssignee(''); setBulkAsgApprover(''); setBulkAsgStartDate(''); setBulkAsgEndDate('')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Bulk assign failed')
    } finally {
      setBulkAssigning(false)
    }
  }

  /* Per-client service date range */
  const [clientDates, setClientDates] = useState<Record<string, { start_date: string; end_date: string }>>({})

  useEffect(() => {
    try {
      const stored = localStorage.getItem('ca_client_service_dates')
      if (stored) setClientDates(JSON.parse(stored))
    } catch {}
  }, [])

  function saveClientDate(clientId: string, field: 'start_date' | 'end_date', value: string) {
    setClientDates(prev => {
      const next = { ...prev, [clientId]: { ...(prev[clientId] ?? { start_date: '', end_date: '' }), [field]: value } }
      try { localStorage.setItem('ca_client_service_dates', JSON.stringify(next)) } catch {}
      return next
    })
  }

  /* Initial fetch */
  useEffect(() => {
    async function load() {
      try {
        const [cRes, mRes, mtRes] = await Promise.all([
          fetch('/api/clients'),
          fetch('/api/team'),
          fetch(`/api/ca/master?fy=${encodeURIComponent(financialYear)}`),
        ])
        const [cJson, mJson, mtJson] = await Promise.all([
          cRes.ok  ? cRes.json()  : { data: [] },
          mRes.ok  ? mRes.json()  : { data: [] },
          mtRes.ok ? mtRes.json() : { data: [] },
        ])
        setClients(Array.isArray(cJson) ? cJson : (cJson.data ?? []))
        const rawMembers = Array.isArray(mJson) ? mJson : (mJson.data ?? [])
        setMembers(rawMembers.map((m: any) => ({
          id: (m.users as any)?.id ?? m.user_id,
          name: (m.users as any)?.name ?? 'Unknown',
          role: m.role ?? 'member',
        })))
        setMasterTasks(Array.isArray(mtJson) ? mtJson : (mtJson.data ?? []))
      } catch {
        toast.error('Failed to load data')
      }
    }
    void load()
  }, [financialYear])

  /* When a client is selected, load existing assignments */
  const loadAssignments = useCallback(async (clientId: string) => {
    setLoadingTasks(true)
    try {
      const res = await fetch(`/api/ca/assignments?client_id=${clientId}`)
      if (!res.ok) throw new Error('Failed to load assignments')
      const json = await res.json()
      const data: Assignment[] = Array.isArray(json) ? json : (json.data ?? [])
      setAssignments(data)

      /* Build selections from existing assignments */
      const sel: Record<string, TaskSelection> = {}
      data.forEach(a => {
        sel[a.master_task_id] = {
          checked: true,
          assignee_id: a.assignee_id ?? '',
          approver_id: a.approver_id ?? '',
          start_date: (a as any).start_date ?? '',
          end_date: (a as any).end_date ?? '',
        }
      })
      setSelections(sel)
    } catch {
      toast.error('Failed to load assignments for this client')
    } finally {
      setLoadingTasks(false)
    }
  }, [])

  function handleSelectClient(client: Client) {
    setSelectedClient(client)
    void loadAssignments(client.id)
  }

  /* Toggle task inclusion */
  function handleToggle(taskId: string) {
    setSelections(prev => {
      const existing = prev[taskId]
      if (existing?.checked) {
        return { ...prev, [taskId]: { checked: false, assignee_id: '', approver_id: '', start_date: '', end_date: '' } }
      }
      return {
        ...prev,
        [taskId]: {
          checked: true,
          assignee_id: existing?.assignee_id ?? bulkAssignee,
          approver_id: existing?.approver_id ?? bulkApprover,
          start_date: existing?.start_date ?? bulkStartDate,
          end_date: existing?.end_date ?? bulkEndDate,
        },
      }
    })
  }

  /* Update a field in a selection */
  function handleSelectChange(taskId: string, field: 'assignee_id' | 'approver_id' | 'start_date' | 'end_date', value: string) {
    setSelections(prev => ({
      ...prev,
      [taskId]: { ...(prev[taskId] ?? { checked: true, assignee_id: '', approver_id: '', start_date: '', end_date: '' }), [field]: value },
    }))
  }

  /* Apply bulk fields to all checked tasks */
  function applyBulkFields() {
    setSelections(prev => {
      const next = { ...prev }
      Object.keys(next).forEach(id => {
        if (next[id]?.checked) {
          next[id] = {
            ...next[id],
            ...(bulkAssignee  ? { assignee_id: bulkAssignee }  : {}),
            ...(bulkApprover  ? { approver_id: bulkApprover }  : {}),
            ...(bulkStartDate ? { start_date:  bulkStartDate } : {}),
            ...(bulkEndDate   ? { end_date:    bulkEndDate }   : {}),
          }
        }
      })
      return next
    })
  }

  /* Propagate assignee/approver changes to incomplete triggered tasks */
  async function handlePropagate() {
    if (!propagateModal) return
    setPropagating(true)
    try {
      let totalUpdated = 0
      await Promise.all(propagateModal.map(async change => {
        const res = await fetch('/api/ca/propagate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            old_name: change.masterTaskName,
            client_id: change.clientId,
            fields: {
              assignee_id: change.assignee_id,
              approver_id: change.approver_id,
            },
          }),
        })
        if (res.ok) {
          const json = await res.json()
          totalUpdated += json.updated ?? 0
        }
      }))
      toast.success(`Updated ${totalUpdated} pending task${totalUpdated !== 1 ? 's' : ''}`)
    } catch {
      toast.error('Failed to propagate some changes')
    } finally {
      setPropagating(false)
      setPropagateModal(null)
    }
  }

  /* Save assignments */
  async function handleSave() {
    if (!selectedClient || !canEdit) return
    setSaving(true)
    try {
      /* Determine which tasks to add and which assignments to remove */
      const toAdd: { master_task_id: string; client_id: string; assignee_id: string | null; approver_id: string | null; start_date: string | null; end_date: string | null }[] = []
      const toRemove: string[] = []

      /* Existing assignment ids keyed by master_task_id */
      const existingByTaskId: Record<string, Assignment> = {}
      assignments.forEach(a => { existingByTaskId[a.master_task_id] = a })

      /* Collect assignee/approver changes for propagation (existing assignments only) */
      const propagatableChanges: PropagateChange[] = []

      masterTasks.forEach(task => {
        const sel = selections[task.id]
        const existing = existingByTaskId[task.id]

        if (sel?.checked) {
          if (!existing) {
            /* New assignment */
            toAdd.push({
              master_task_id: task.id,
              client_id: selectedClient.id,
              assignee_id: sel.assignee_id || null,
              approver_id: sel.approver_id || null,
              start_date:  sel.start_date  || null,
              end_date:    sel.end_date    || null,
            })
          } else {
            /* Update if changed — delete + re-add */
            const assigneeChanged = (sel.assignee_id || null) !== existing.assignee_id
            const approverChanged = (sel.approver_id || null) !== existing.approver_id
            const startDateChanged = (sel.start_date || null) !== ((existing as any).start_date ?? null)
            /* End date was absent from BOTH this comparison and the payload
               below. Editing only the end date therefore produced no request at
               all, while the handler still reported "Assignments saved" — the
               exact "saves but doesn't save" report from firms winding a client
               down. It has to be here, or the change is dropped before it ever
               reaches the server. */
            const endDateChanged = (sel.end_date || null) !== ((existing as any).end_date ?? null)
            const changed = assigneeChanged || approverChanged || startDateChanged || endDateChanged
            if (changed) {
              toRemove.push(existing.id)
              toAdd.push({
                master_task_id: task.id,
                client_id: selectedClient.id,
                assignee_id: sel.assignee_id || null,
                approver_id: sel.approver_id || null,
                start_date:  sel.start_date  || null,
                end_date:    sel.end_date    || null,
              })
              /* Only propagate assignee/approver changes, not the date bounds */
              if (assigneeChanged || approverChanged) {
                propagatableChanges.push({
                  masterTaskName: task.name,
                  clientId: selectedClient.id,
                  assignee_id: sel.assignee_id || null,
                  approver_id: sel.approver_id || null,
                })
              }
            }
          }
        } else if (existing) {
          /* Unchecked but had assignment — remove */
          toRemove.push(existing.id)
        }
      })

      /* Execute deletes */
      await Promise.all(
        toRemove.map(id =>
          fetch(`/api/ca/assignments/${id}`, { method: 'DELETE' }).then(r => {
            if (!r.ok) throw new Error(`Failed to remove assignment ${id}`)
          })
        )
      )

      /* Execute adds */
      if (toAdd.length > 0) {
        const res = await fetch('/api/ca/assignments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ assignments: toAdd }),
        })
        if (!res.ok) throw new Error('Failed to save assignments')
      }

      /* Say what actually happened. This reported success unconditionally, so
         when a field was silently dropped before the payload was built the user
         got a green "saved" for a request that was never sent. Distinguishing
         the two makes the next dropped field visible instead of invisible. */
      if (toAdd.length === 0 && toRemove.length === 0) {
        toast.info('No changes to save')
      } else {
        toast.success('Assignments saved')
      }

      /* Reload to get fresh data + update assignment counts */
      await loadAssignments(selectedClient.id)
      const checkedCount = Object.values(selections).filter(s => s.checked).length
      setAssignmentCounts(prev => ({ ...prev, [selectedClient.id]: checkedCount }))

      /* Offer to propagate assignee/approver changes to already-triggered tasks */
      if (propagatableChanges.length > 0) {
        setPropagateModal(propagatableChanges)
      }
    } catch {
      toast.error('Failed to save assignments')
    } finally {
      setSaving(false)
    }
  }

  /* Group master tasks by group_name */
  const grouped = masterTasks.reduce<Record<string, CAMasterTask[]>>((acc, task) => {
    const g = task.group_name || 'Other'
    ;(acc[g] ??= []).push(task)
    return acc
  }, {})

  /* Filtered clients */
  const filteredClients = clients.filter(c =>
    c.name.toLowerCase().includes(clientSearch.toLowerCase())
  )

  /* Add new client */
  function handleClientCreated(client: Client) {
    setClients(prev => [...prev, client])
    setShowAddModal(false)
    handleSelectClient(client)
  }

  return (
    <div style={{ display: 'flex', flex: 1, height: '100%', overflow: 'hidden' }}>

      {/* ── Left panel: Client list ─────────────────────────────── */}
      <div style={{
        width: 260, flexShrink: 0, display: 'flex', flexDirection: 'column',
        borderRight: '1px solid var(--border)', background: 'var(--surface)',
        overflow: 'hidden',
      }}>
        {/* Search + Add */}
        <div style={{ padding: '14px 12px 10px', borderBottom: '1px solid var(--border)', flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', flex: 1 }}>Clients</span>
            {canEdit && (
              <button
                onClick={() => setShowAddModal(true)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 4,
                  padding: '5px 10px', borderRadius: 7, border: 'none',
                  background: 'var(--brand)', color: '#fff',
                  fontSize: 11, fontWeight: 600, cursor: 'pointer',
                }}
              >
                <Plus style={{ width: 12, height: 12 }} />
                Add
              </button>
            )}
          </div>
          <div style={{
            display: 'flex', alignItems: 'center', gap: 8,
            background: 'var(--surface-subtle)', border: '1px solid var(--border)',
            borderRadius: 8, padding: '6px 10px',
          }}>
            <Search style={{ width: 13, height: 13, color: 'var(--text-muted)', flexShrink: 0 }} />
            <input
              value={clientSearch}
              onChange={e => setClientSearch(e.target.value)}
              placeholder="Search clients…"
              style={{
                flex: 1, border: 'none', background: 'none', outline: 'none',
                fontSize: 12, color: 'var(--text-primary)',
              }}
            />
            {clientSearch && (
              <button onClick={() => setClientSearch('')} style={{ border: 'none', background: 'none', cursor: 'pointer', display: 'flex', padding: 0 }}>
                <X style={{ width: 12, height: 12, color: 'var(--text-muted)' }} />
              </button>
            )}
          </div>

          {/* Bulk selection controls. "Select all" follows the search box, so
              searching "Pvt Ltd" and ticking all is the fast path to assigning
              one obligation across a whole segment. */}
          {canEdit && filteredClients.length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
              <button
                onClick={() => {
                  const visibleIds = filteredClients.map(c => c.id)
                  const allChecked = visibleIds.every(id => checkedClients.has(id))
                  setCheckedClients(prev => {
                    const next = new Set(prev)
                    // Only ever touches the clients currently visible, so a
                    // selection made under one search survives the next one.
                    visibleIds.forEach(id => { allChecked ? next.delete(id) : next.add(id) })
                    return next
                  })
                }}
                style={{ background: 'none', border: 'none', padding: 0, fontSize: 11, fontWeight: 600, color: 'var(--brand)', cursor: 'pointer' }}
              >
                {filteredClients.every(c => checkedClients.has(c.id)) ? 'Clear all' : 'Select all'}
                {clientSearch ? ' shown' : ''}
              </button>
              {checkedClients.size > 0 && (
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {checkedClients.size} selected
                </span>
              )}
            </div>
          )}
        </div>

        {/* Bulk assign bar — only once something is actually selected */}
        {canEdit && checkedClients.size > 0 && (
          <div style={{
            padding: '10px 12px', borderBottom: '1px solid var(--border)',
            background: 'rgba(13,148,136,0.08)', flexShrink: 0,
            display: 'flex', flexDirection: 'column', gap: 6,
          }}>
            <button
              onClick={() => setShowBulkAssign(true)}
              style={{
                width: '100%', padding: '7px 10px', borderRadius: 7, border: 'none',
                background: 'var(--brand)', color: '#fff', fontSize: 12, fontWeight: 700, cursor: 'pointer',
              }}
            >
              Assign tasks to {checkedClients.size} client{checkedClients.size === 1 ? '' : 's'}
            </button>
            <button
              onClick={() => setCheckedClients(new Set())}
              style={{ background: 'none', border: 'none', padding: 0, fontSize: 11, color: 'var(--text-muted)', cursor: 'pointer' }}
            >
              Clear selection
            </button>
          </div>
        )}

        {/* Client rows */}
        <div style={{ flex: 1, overflowY: 'auto' }}>
          {filteredClients.length === 0 && (
            <div style={{ padding: 20, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
              {clients.length === 0 ? 'No clients yet' : 'No matches'}
            </div>
          )}
          {filteredClients.map(client => {
            const isSelected = selectedClient?.id === client.id
            const count = assignmentCounts[client.id] ?? 0
            /* Row is a div, not a button, so the tick box can sit beside the
               name without nesting one control inside another. The name area
               is still its own button and still opens the client. */
            return (
              <div
                key={client.id}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: 6,
                  padding: '0 14px 0 8px',
                  background: isSelected ? 'var(--surface-alt)' : 'transparent',
                  borderLeft: isSelected ? '3px solid var(--brand)' : '3px solid transparent',
                }}
              >
                {canEdit && (
                  <input
                    type="checkbox"
                    checked={checkedClients.has(client.id)}
                    onChange={() => toggleClientChecked(client.id)}
                    aria-label={`Select ${client.name} for bulk assignment`}
                    style={{ width: 14, height: 14, accentColor: 'var(--brand)', cursor: 'pointer', flexShrink: 0 }}
                  />
                )}
                <button
                  onClick={() => handleSelectClient(client)}
                  style={{
                    flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 10,
                    padding: '10px 0', border: 'none', textAlign: 'left',
                    background: 'transparent', cursor: 'pointer',
                  }}
                >
                  <div style={{
                    width: 10, height: 10, borderRadius: '50%',
                    background: client.color, flexShrink: 0,
                  }} />
                  <span style={{
                    flex: 1, fontSize: 13, fontWeight: isSelected ? 600 : 400,
                    color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {client.name}
                  </span>
                  {count > 0 && (
                    <span style={{
                      fontSize: 10, fontWeight: 600, padding: '1px 6px', borderRadius: 99,
                      background: 'var(--brand)', color: '#fff', flexShrink: 0,
                    }}>
                      {count}
                    </span>
                  )}
                </button>
              </div>
            )
          })}
        </div>
      </div>

      {/* ── Right panel: Task assignments ────────────────────────── */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: 'var(--surface)' }}>

        {!selectedClient ? (
          /* Empty state */
          <div style={{
            flex: 1, display: 'flex', flexDirection: 'column',
            alignItems: 'center', justifyContent: 'center',
            gap: 12, color: 'var(--text-muted)',
          }}>
            <Building2 style={{ width: 36, height: 36, opacity: 0.35 }} />
            <p style={{ fontSize: 14, margin: 0 }}>Select a client to manage their compliance tasks</p>
          </div>
        ) : (
          <>
            {/* Right panel header */}
            <div style={{
              padding: '12px 20px', borderBottom: '1px solid var(--border)',
              flexShrink: 0, background: 'var(--surface)',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
                <div style={{ width: 12, height: 12, borderRadius: '50%', background: selectedClient.color }} />
                <span style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', flex: 1 }}>
                  {selectedClient.name}
                </span>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  FY {financialYear}
                </span>
              </div>
              {/* Bulk controls row */}
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 130 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Bulk Assignee</span>
                  <select
                    value={bulkAssignee}
                    onChange={e => setBulkAssignee(e.target.value)}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', outline: 'none' }}
                  >
                    <option value="">— Unassigned —</option>
                    {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </select>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 130 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Bulk Approver</span>
                  <select
                    value={bulkApprover}
                    onChange={e => setBulkApprover(e.target.value)}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', outline: 'none' }}
                  >
                    <option value="">— None —</option>
                    {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </select>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>Start Date</span>
                  <input
                    type="date"
                    value={bulkStartDate}
                    onChange={e => setBulkStartDate(e.target.value)}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', outline: 'none', colorScheme: 'light dark' }}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em' }}>End Date</span>
                  <input
                    type="date"
                    value={bulkEndDate}
                    onChange={e => setBulkEndDate(e.target.value)}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface-subtle)', color: 'var(--text-primary)', outline: 'none', colorScheme: 'light dark' }}
                  />
                </div>
                <button
                  onClick={applyBulkFields}
                  style={{
                    padding: '5px 14px', borderRadius: 7, border: 'none',
                    background: 'var(--brand)', color: '#fff',
                    fontSize: 12, fontWeight: 600, cursor: 'pointer', alignSelf: 'flex-end',
                  }}
                >
                  Apply to checked
                </button>
              </div>
            </div>

            {/* Task groups — scrollable */}
            <div style={{ flex: 1, overflowY: 'auto' }}>
              {loadingTasks ? (
                <div style={{ padding: 32, textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                  Loading tasks…
                </div>
              ) : masterTasks.length === 0 ? (
                /* Said "No master tasks found for FY 2026-27" — true, and no
                   use to anyone. It did not say WHY there were none, that the
                   calendar is a prerequisite rather than something broken, or
                   who can do anything about it. A manager landing here on a
                   fresh org had an empty screen and no next move. */
                <div style={{ padding: '28px 24px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, lineHeight: 1.7 }}>
                  <p style={{ margin: 0, fontWeight: 700, color: 'var(--text-primary)', fontSize: 14 }}>
                    The compliance calendar for FY {financialYear} is empty
                  </p>
                  <p style={{ margin: '6px auto 0', maxWidth: 420 }}>
                    There are no statutory tasks to assign yet. The calendar — which tasks
                    exist and when they fall due — has to be loaded once per financial year
                    before clients can be set up.
                  </p>
                  <p style={{ margin: '10px 0 0', fontSize: 12 }}>
                    {['owner', 'admin'].includes(userRole)
                      ? 'Open the CA Calendar tab and choose "Load defaults from template".'
                      : 'Ask an owner or admin to load it on the CA Calendar tab.'}
                  </p>
                </div>
              ) : (
                Object.entries(grouped).map(([groupName, tasks]) => (
                  <TaskGroup
                    key={groupName}
                    groupName={groupName}
                    tasks={tasks}
                    selections={selections}
                    members={members}
                    onToggle={handleToggle}
                    onSelectChange={handleSelectChange}
                  />
                ))
              )}
            </div>

            {/* Sticky Save button */}
            {canEdit && (
              <div style={{
                padding: '12px 20px', borderTop: '1px solid var(--border)',
                background: 'var(--surface)', flexShrink: 0,
                display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 12,
              }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {Object.values(selections).filter(s => s.checked).length} tasks selected
                </span>
                <button
                  onClick={handleSave}
                  disabled={saving}
                  style={{
                    padding: '9px 22px', borderRadius: 8, border: 'none',
                    background: 'var(--brand)', color: '#fff',
                    fontSize: 13, fontWeight: 700,
                    cursor: saving ? 'not-allowed' : 'pointer',
                    opacity: saving ? 0.7 : 1,
                  }}
                >
                  {saving ? 'Saving…' : 'Save assignments'}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Add client modal */}
      {showAddModal && (
        <AddClientModal
          onClose={() => setShowAddModal(false)}
          onCreated={handleClientCreated}
        />
      )}

      {/* ── Bulk assign modal: pick the tasks, apply to every ticked client ── */}
      {showBulkAssign && (
        <div
          onMouseDown={() => !bulkAssigning && setShowBulkAssign(false)}
          style={{
            position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(0,0,0,0.35)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
          }}
        >
          <div
            onMouseDown={e => e.stopPropagation()}
            style={{
              background: 'var(--surface)', borderRadius: 14, border: '1px solid var(--border)',
              boxShadow: '0 8px 40px rgba(0,0,0,0.18)', width: 520, maxWidth: '100%',
              maxHeight: '85vh', display: 'flex', flexDirection: 'column', overflow: 'hidden',
            }}
          >
            <div style={{ padding: '20px 22px 12px', borderBottom: '1px solid var(--border)', flexShrink: 0 }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>
                Assign tasks to {checkedClients.size} client{checkedClients.size === 1 ? '' : 's'}
              </div>
              <p style={{ margin: '6px 0 0', fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
                Pick the compliance tasks every selected client should file. Clients who
                already have a task keep their existing assignee and dates — nothing is
                overwritten.
              </p>
            </div>

            {/* Task picker */}
            <div style={{ padding: '12px 22px 0', flexShrink: 0 }}>
              <div style={{
                display: 'flex', alignItems: 'center', gap: 8,
                background: 'var(--surface-subtle)', border: '1px solid var(--border)',
                borderRadius: 8, padding: '6px 10px',
              }}>
                <Search style={{ width: 13, height: 13, color: 'var(--text-muted)', flexShrink: 0 }} />
                <input
                  value={bulkTaskSearch}
                  onChange={e => setBulkTaskSearch(e.target.value)}
                  placeholder="Search tasks — e.g. ITR, GSTR, TDS…"
                  style={{ flex: 1, border: 'none', background: 'none', outline: 'none', fontSize: 12, color: 'var(--text-primary)' }}
                />
              </div>
            </div>

            <div style={{ flex: 1, overflowY: 'auto', padding: '10px 22px' }}>
              {(() => {
                const q = bulkTaskSearch.trim().toLowerCase()
                const shown = masterTasks.filter(t =>
                  !q || t.name.toLowerCase().includes(q) || (t.group_name ?? '').toLowerCase().includes(q))
                if (shown.length === 0) {
                  return <div style={{ padding: 16, textAlign: 'center', fontSize: 12.5, color: 'var(--text-muted)' }}>No matching tasks</div>
                }
                return shown.map(t => (
                  <label
                    key={t.id}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 9, padding: '7px 4px',
                      cursor: 'pointer', borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={bulkTaskIds.has(t.id)}
                      onChange={() => setBulkTaskIds(prev => {
                        const next = new Set(prev)
                        if (next.has(t.id)) next.delete(t.id); else next.add(t.id)
                        return next
                      })}
                      style={{ width: 14, height: 14, accentColor: 'var(--brand)', cursor: 'pointer', flexShrink: 0 }}
                    />
                    <span style={{ flex: 1, fontSize: 12.5, color: 'var(--text-primary)' }}>{t.name}</span>
                    <span style={{ fontSize: 10.5, color: 'var(--text-muted)', flexShrink: 0 }}>{t.group_name}</span>
                  </label>
                ))
              })()}
            </div>

            {/* Optional defaults */}
            <div style={{ padding: '12px 22px', borderTop: '1px solid var(--border)', flexShrink: 0 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                Apply to new assignments (optional)
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <select value={bulkAsgAssignee} onChange={e => setBulkAsgAssignee(e.target.value)} style={bulkFieldStyle}>
                  <option value="">Assignee — unassigned</option>
                  {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
                <select value={bulkAsgApprover} onChange={e => setBulkAsgApprover(e.target.value)} style={bulkFieldStyle}>
                  <option value="">Approver — any manager</option>
                  {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>Start date</span>
                  <input type="date" value={bulkAsgStartDate} onChange={e => setBulkAsgStartDate(e.target.value)} style={bulkFieldStyle} />
                </label>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>End date</span>
                  <input type="date" value={bulkAsgEndDate} onChange={e => setBulkAsgEndDate(e.target.value)} style={bulkFieldStyle} />
                </label>
              </div>
            </div>

            <div style={{ padding: '12px 22px 18px', display: 'flex', gap: 10, justifyContent: 'flex-end', flexShrink: 0 }}>
              <button
                onClick={() => setShowBulkAssign(false)}
                disabled={bulkAssigning}
                style={{
                  padding: '8px 18px', borderRadius: 8, border: '1px solid var(--border)',
                  background: 'var(--surface)', color: 'var(--text-secondary)', fontSize: 13,
                  cursor: bulkAssigning ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleBulkAssign}
                disabled={bulkAssigning || bulkTaskIds.size === 0}
                style={{
                  padding: '8px 20px', borderRadius: 8, border: 'none',
                  background: bulkTaskIds.size === 0 ? '#cbd5e1' : 'var(--brand)',
                  color: '#fff', fontSize: 13, fontWeight: 600, fontFamily: 'inherit',
                  cursor: bulkAssigning || bulkTaskIds.size === 0 ? 'not-allowed' : 'pointer',
                  opacity: bulkAssigning ? 0.7 : 1,
                }}
              >
                {bulkAssigning
                  ? 'Assigning…'
                  : `Assign ${bulkTaskIds.size || ''} task${bulkTaskIds.size === 1 ? '' : 's'}`.replace('  ', ' ')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Propagation modal */}
      {propagateModal && (
        <div
          style={{
            position: 'fixed', inset: 0, zIndex: 1100,
            background: 'rgba(0,0,0,0.45)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
        >
          <div
            style={{
              background: 'var(--surface)', borderRadius: 14, padding: 28,
              width: 440, maxWidth: '92vw',
              boxShadow: '0 24px 64px rgba(0,0,0,0.35)',
              border: '1px solid var(--border)',
            }}
          >
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 10 }}>
              Apply changes to pending tasks?
            </div>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: '0 0 16px' }}>
              The following assignments were updated. Would you like to apply the new assignee/approver
              to all already-triggered, incomplete tasks for this client?
            </p>
            <div style={{
              background: 'var(--surface-subtle)', borderRadius: 8,
              border: '1px solid var(--border)', padding: '10px 14px',
              marginBottom: 22, display: 'flex', flexDirection: 'column', gap: 8,
              maxHeight: 200, overflowY: 'auto',
            }}>
              {propagateModal.map((c, i) => {
                const assigneeName = members.find(m => m.id === c.assignee_id)?.name ?? 'Unassigned'
                const approverName = members.find(m => m.id === c.approver_id)?.name ?? 'None'
                return (
                  <div key={i} style={{ fontSize: 12, color: 'var(--text-primary)' }}>
                    <span style={{ fontWeight: 600 }}>{c.masterTaskName}</span>
                    <span style={{ color: 'var(--text-muted)', marginLeft: 8 }}>
                      Assignee: {assigneeName} · Approver: {approverName}
                    </span>
                  </div>
                )
              })}
            </div>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button
                onClick={() => setPropagateModal(null)}
                disabled={propagating}
                style={{
                  padding: '8px 18px', borderRadius: 8,
                  border: '1px solid var(--border)', background: 'var(--surface-alt)',
                  color: 'var(--text-secondary)', fontSize: 13, fontWeight: 600,
                  cursor: propagating ? 'not-allowed' : 'pointer', opacity: propagating ? 0.6 : 1,
                }}
              >
                Skip
              </button>
              <button
                onClick={handlePropagate}
                disabled={propagating}
                style={{
                  padding: '8px 20px', borderRadius: 8, border: 'none',
                  background: 'var(--brand)', color: '#fff',
                  fontSize: 13, fontWeight: 700,
                  cursor: propagating ? 'not-allowed' : 'pointer',
                  opacity: propagating ? 0.7 : 1,
                }}
              >
                {propagating ? 'Updating…' : 'Yes, update pending tasks'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
