'use client'

import {
  useState, useEffect, useCallback, useRef, useMemo,
} from 'react'
import ReactDOM from 'react-dom'
import {
  ChevronDown, ChevronRight, Plus, Trash2, Pencil, Check, X,
  RefreshCw, Calendar, Paperclip, AlertCircle, Save, Search,
  UploadCloud, Download, FileText, ArrowRight,
} from 'lucide-react'
import { MONTH_KEYS, MONTH_LABELS, CA_GROUP_NAMES } from '@/lib/data/caDefaultTasks'
import type { MonthKey } from '@/lib/data/caDefaultTasks'
import { COUNTRY_TASK_SETS } from '@/lib/data/caDefaultTasksByCountry'
import { toast } from '@/store/appStore'
import { financialYearOf, financialYearOptions } from '@/lib/ca/financialYear'
import { todayInCountry } from '@/lib/locale/countries'
import { csvCell } from '@/lib/utils/csv'

/* ─── Types ───────────────────────────────────────────────────── */

interface CAMasterTask {
  id: string
  code: string
  name: string
  group_name: string
  task_type: string
  financial_year: string
  dates: Record<string, string>
  days_before_due: number
  attachment_count: number
  attachment_headers: string[]
  priority: string
  sort_order: number
  is_active: boolean
  is_user_saved: boolean
}

interface Props {
  userRole: string
  financialYear?: string
}

/** One "apply this master-task change to already-spawned tasks?" prompt.
 *  A save can produce several of these, so they are queued rather than shown
 *  one-at-a-time-and-forgotten. `old_name` is what /api/ca/propagate matches
 *  spawned task titles against, so it must be the name BEFORE the edit. */
interface PropagatePrompt {
  old_name: string
  fields: {
    title?:              string
    priority?:           string
    attachment_headers?: { old: string[]; new: string[] }
    due_dates?:          { old: string; new: string }[]
  }
}

/* ─── Constants ───────────────────────────────────────────────── */

/* Derived from today, not listed. The hardcoded ['2025-26','2026-27','2027-28']
   would have stopped containing the CURRENT year in April 2028 — the dropdown
   simply would not have offered the year the firm was working in. */
const FY_OPTIONS = financialYearOptions(todayInCountry(null))
type FYOption = typeof FY_OPTIONS[number]

const PRIORITY_OPTS = ['low', 'medium', 'high', 'urgent'] as const

const PRI_STYLE: Record<string, { bg: string; color: string; border: string }> = {
  low:    { bg: '#f0fdf4', color: '#15803d', border: '#bbf7d0' },
  medium: { bg: '#fffbeb', color: '#b45309', border: '#fde68a' },
  high:   { bg: '#fef2f2', color: '#dc2626', border: '#fecaca' },
  urgent: { bg: '#fdf4ff', color: '#9333ea', border: '#e9d5ff' },
}

const GROUP_FILTER_ALL = 'All'
const GROUP_FILTERS = [GROUP_FILTER_ALL, ...CA_GROUP_NAMES] as const
type GroupFilter = typeof GROUP_FILTERS[number]

const isAdmin = (role: string) => ['admin', 'owner'].includes(role)

/* ─── Searchable select option sets ──────────────────────────── */

interface SelectOption { value: string; label: string; description?: string }

const FY_SELECT_OPTS: SelectOption[] = FY_OPTIONS.map(f => ({ value: f, label: `FY ${f}` }))
const PRIORITY_SELECT_OPTS: SelectOption[] = [
  { value: 'low',    label: 'Low',    description: 'Can be addressed later' },
  { value: 'medium', label: 'Medium', description: 'Normal workflow timeline' },
  { value: 'high',   label: 'High',   description: 'Needs attention soon' },
  { value: 'urgent', label: 'Urgent', description: 'Immediate action required' },
]
const GROUP_SELECT_OPTS: SelectOption[] = CA_GROUP_NAMES.map(g => ({ value: g, label: g }))
const FREQ_SELECT_OPTS: SelectOption[] = [
  { value: 'monthly',     label: 'Monthly',     description: 'Due each month' },
  { value: 'quarterly',   label: 'Quarterly',   description: 'Due every 3 months' },
  { value: 'half_yearly', label: 'Half-yearly', description: 'Due every 6 months' },
  { value: 'annual',      label: 'Annual',      description: 'Due once per year' },
]
const MONTH_SELECT_OPTS: SelectOption[] = [
  { value: 'apr', label: 'Apr' }, { value: 'may', label: 'May' },
  { value: 'jun', label: 'Jun' }, { value: 'jul', label: 'Jul' },
  { value: 'aug', label: 'Aug' }, { value: 'sep', label: 'Sep' },
  { value: 'oct', label: 'Oct' }, { value: 'nov', label: 'Nov' },
  { value: 'dec', label: 'Dec' }, { value: 'jan', label: 'Jan' },
  { value: 'feb', label: 'Feb' }, { value: 'mar', label: 'Mar' },
]

/* ─── Attachment Template types + helpers ─────────────────────── */

interface AttachTemplate {
  id: string
  name: string
  items: string[]
}

const ATT_TMPL_KEY = 'ca_att_templates'
const ATT_SEL_KEY  = 'ca_task_tmpl_sel'  // Record<taskId, templateId[]>

const DEFAULT_TEMPLATES: AttachTemplate[] = [
  { id: 'dflt-1', name: 'Computation',   items: ['Computation Sheet'] },
  { id: 'dflt-2', name: 'Returns',        items: ['Filed Return', 'Acknowledgement'] },
  { id: 'dflt-3', name: 'Challans',       items: ['Challan Copy'] },
  { id: 'dflt-4', name: 'Bank Docs',      items: ['Bank Statement', 'Bank Certificate'] },
  { id: 'dflt-5', name: 'ROC',            items: ['Form MGT-7', 'Form AOC-4', 'Director Report'] },
  { id: 'dflt-6', name: 'Balance Sheet',  items: ['Balance Sheet', 'P&L Account', 'Notes to Accounts'] },
  { id: 'dflt-7', name: 'Income Tax',     items: ['ITR Form', 'Computation', 'Form 26AS'] },
]

function loadAttTemplates(): AttachTemplate[] {
  if (typeof window === 'undefined') return DEFAULT_TEMPLATES
  try {
    const raw = localStorage.getItem(ATT_TMPL_KEY)
    if (!raw) return DEFAULT_TEMPLATES
    return JSON.parse(raw) as AttachTemplate[]
  } catch { return DEFAULT_TEMPLATES }
}
function saveAttTemplates(ts: AttachTemplate[]): void {
  try { localStorage.setItem(ATT_TMPL_KEY, JSON.stringify(ts)) } catch {}
}
function loadTaskSel(): Record<string, string[]> {
  if (typeof window === 'undefined') return {}
  try { return JSON.parse(localStorage.getItem(ATT_SEL_KEY) ?? '{}') as Record<string, string[]> } catch { return {} }
}
function saveTaskSel(m: Record<string, string[]>): void {
  try { localStorage.setItem(ATT_SEL_KEY, JSON.stringify(m)) } catch {}
}
function mergeTemplateItems(templateIds: string[], templates: AttachTemplate[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const id of templateIds) {
    const t = templates.find(t => t.id === id)
    if (!t) continue
    for (const item of t.items) {
      if (!seen.has(item)) { seen.add(item); result.push(item) }
    }
  }
  return result
}

/* ─── Quick-fill helper ───────────────────────────────────────── */

function parseYears(fy: string): [number, number] {
  const parts = fy.split('-')
  const start = parseInt(parts[0])
  const end = parseInt(parts[0].slice(0, 2) + parts[1])
  return [start, end]
}

const FY_MONTH_DEFS = (fy: string) => {
  const [sy, ey] = parseYears(fy)
  return [
    { k: 'apr' as MonthKey, y: sy, m: 4 }, { k: 'may' as MonthKey, y: sy, m: 5 },
    { k: 'jun' as MonthKey, y: sy, m: 6 }, { k: 'jul' as MonthKey, y: sy, m: 7 },
    { k: 'aug' as MonthKey, y: sy, m: 8 }, { k: 'sep' as MonthKey, y: sy, m: 9 },
    { k: 'oct' as MonthKey, y: sy, m: 10 }, { k: 'nov' as MonthKey, y: sy, m: 11 },
    { k: 'dec' as MonthKey, y: sy, m: 12 }, { k: 'jan' as MonthKey, y: ey, m: 1 },
    { k: 'feb' as MonthKey, y: ey, m: 2 }, { k: 'mar' as MonthKey, y: ey, m: 3 },
  ]
}

function fmtDate(year: number, month: number, day: number): string {
  const maxDay = new Date(year, month, 0).getDate()
  const d = Math.min(day, maxDay)
  return `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function autoFillDates(
  freq: string, day: number, startMonth: MonthKey, fy: string
): Record<string, string> {
  const months = FY_MONTH_DEFS(fy)
  const result: Record<string, string> = {}
  const startIdx = months.findIndex(x => x.k === startMonth)
  const base = startIdx >= 0 ? startIdx : 0

  const step = freq === 'monthly' ? 1 : freq === 'quarterly' ? 3 : freq === 'half_yearly' ? 6 : 12

  for (let i = base; i < months.length; i += step) {
    const { k, y, m } = months[i]
    result[k] = fmtDate(y, m, day)
  }
  return result
}

/* ─── Sub-components ──────────────────────────────────────────── */

/** Small pill for task_type */
function TypeBadge({ label }: { label: string }) {
  if (!label) return null
  return (
    <span style={{
      fontSize: 11, padding: '1px 7px', borderRadius: 999,
      background: 'var(--surface-alt)', color: 'var(--text-secondary)',
      border: '1px solid var(--border-light)', whiteSpace: 'nowrap',
      maxWidth: 120, overflow: 'hidden', textOverflow: 'ellipsis', display: 'inline-block',
    }}>
      {label}
    </span>
  )
}

/** Priority badge */
function PriorityBadge({ value }: { value: string }) {
  const s = PRI_STYLE[value] ?? PRI_STYLE.medium
  return (
    <span style={{
      fontSize: 11, padding: '2px 8px', borderRadius: 999, fontWeight: 600,
      background: s.bg, color: s.color, border: `1px solid ${s.border}`,
      textTransform: 'capitalize', whiteSpace: 'nowrap',
    }}>
      {value}
    </span>
  )
}

/** Date cell — teal if set, gray placeholder if empty */
function DateCell({
  monthKey, dateStr, editable, dirty,
  onSave, onClear,
}: {
  monthKey: MonthKey
  dateStr: string | undefined
  editable: boolean
  /**
   * This date has been changed but not yet saved.
   *
   * Without this the cell was the whole problem: typing a date updated it
   * optimistically, so an unsaved value looked exactly like a stored one. The
   * only hint anything was pending was a small Save button appearing in the
   * far-right actions column, several columns away and easy to miss entirely
   * — so people reasonably believed the date had already been saved, or that
   * the app had changed it by itself.
   */
  dirty: boolean
  onSave: (iso: string) => void
  onClear: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [inputVal, setInputVal] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const day = dateStr ? new Date(dateStr).getUTCDate() : null

  function openEdit() {
    if (!editable) return
    setInputVal(dateStr ?? '')
    setEditing(true)
    setTimeout(() => inputRef.current?.focus(), 0)
  }

  function commit() {
    if (inputVal && inputVal !== dateStr) onSave(inputVal)
    setEditing(false)
  }

  function handleKey(e: React.KeyboardEvent) {
    if (e.key === 'Enter') commit()
    if (e.key === 'Escape') setEditing(false)
  }

  if (editing) {
    return (
      <td style={{ padding: '4px 2px', verticalAlign: 'middle', minWidth: 52 }}>
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
          <input
            ref={inputRef}
            type="date"
            value={inputVal}
            onChange={e => setInputVal(e.target.value)}
            onBlur={commit}
            onKeyDown={handleKey}
            style={{
              width: 50, fontSize: 10, padding: '2px 2px', borderRadius: 4,
              border: '1px solid var(--brand)', outline: 'none',
              background: 'var(--surface)', color: 'var(--text-primary)',
            }}
          />
          {dateStr && (
            <button
              onMouseDown={(e) => { e.preventDefault(); onClear(); setEditing(false) }}
              title="Clear date"
              style={{
                display: 'flex', alignItems: 'center', gap: 2,
                fontSize: 10, color: '#dc2626', background: 'none',
                border: 'none', cursor: 'pointer', padding: '1px 4px',
              }}
            >
              <X size={10} /> clear
            </button>
          )}
        </div>
      </td>
    )
  }

  return (
    <td
      onClick={openEdit}
      title={
        dirty ? `${dateStr ?? 'Cleared'} — not saved yet. Press Save on this row.`
        : dateStr ?? `Set ${MONTH_LABELS[monthKey]} date`
      }
      style={{
        padding: '4px 2px', verticalAlign: 'middle', minWidth: 52, textAlign: 'center',
        cursor: editable ? 'pointer' : 'default',
      }}
    >
      {day !== null ? (
        <span style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 28, height: 22, borderRadius: 6, fontSize: 12, fontWeight: 600,
          // Amber and dashed while unsaved, so an edit cannot be mistaken for
          // a stored value. Teal and solid once it is actually saved.
          ...(dirty
            ? { background: '#fffbeb', color: '#b45309', border: '1.5px dashed #f59e0b' }
            : { background: '#f0fdfa', color: '#0d9488', border: '1px solid #99f6e4' }),
        }}>
          {day}
        </span>
      ) : dirty ? (
        // A cleared-but-unsaved date needs to read as pending too, not as the
        // same empty dash a never-set month shows.
        <span style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 28, height: 22, borderRadius: 6, fontSize: 12, fontWeight: 600,
          background: '#fffbeb', color: '#b45309', border: '1.5px dashed #f59e0b',
        }}>
          —
        </span>
      ) : (
        <span style={{
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 28, height: 22, borderRadius: 6, fontSize: 12,
          background: 'var(--surface-subtle)', color: 'var(--text-muted)',
        }}>
          —
        </span>
      )}
    </td>
  )
}

/** Attachment headers popover */
function AttachHeadersCell({
  count, headers, editable,
  onSave,
}: {
  count: number
  headers: string[]
  editable: boolean
  onSave: (h: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const [alignRight, setAlignRight] = useState(false)
  const [draft, setDraft] = useState<string[]>([])
  const ref = useRef<HTMLDivElement>(null)

  function openPopover(e: React.MouseEvent) {
    if (!editable) return
    const td = (e.currentTarget as HTMLElement).closest('td')
    if (td) {
      const r = td.getBoundingClientRect()
      setAlignRight(r.left + 200 > window.innerWidth - 8)
    }
    const filled = Array.from({ length: count }, (_, i) => headers[i] ?? '')
    setDraft(filled)
    setOpen(true)
  }

  function save() {
    onSave(draft)
    setOpen(false)
  }

  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) save()
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open, draft]) // eslint-disable-line react-hooks/exhaustive-deps

  const preview = count === 0
    ? <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>—</span>
    : <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)' }}>{count}</span>

  return (
    <td style={{ padding: '4px 6px', verticalAlign: 'middle', position: 'relative' }}>
      <div
        onClick={openPopover}
        title={
          headers.filter(Boolean).length > 0
            ? `Required attachments:\n${headers.filter(Boolean).map((h, i) => `${i + 1}. ${h}`).join('\n')}`
            : count > 0 ? `${count} attachment${count > 1 ? 's' : ''} required (no labels set)` : undefined
        }
        style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 80, cursor: editable ? 'pointer' : 'default' }}
      >
        <Paperclip size={12} style={{ color: count > 0 ? '#0d9488' : 'var(--text-muted)', flexShrink: 0 }} />
        {preview}
      </div>
      {open && (
        <div ref={ref} style={{
          position: 'absolute', top: '100%', ...(alignRight ? {right:0} : {left:0}), zIndex: 50,
          background: 'var(--surface)', border: '1px solid var(--border)',
          borderRadius: 8, boxShadow: '0 4px 20px rgba(0,0,0,0.12)',
          padding: 12, minWidth: 200,
        }}>
          <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 8, color: 'var(--text-primary)' }}>
            Attachment headers ({count})
          </div>
          {Array.from({ length: count }, (_, i) => (
            <div key={i} style={{ marginBottom: 6 }}>
              <input
                value={draft[i] ?? ''}
                onChange={e => {
                  const next = [...draft]
                  next[i] = e.target.value
                  setDraft(next)
                }}
                placeholder={`Header ${i + 1}`}
                style={{
                  width: '100%', fontSize: 13, padding: '4px 8px',
                  border: '1px solid var(--border)', borderRadius: 6,
                  background: 'var(--surface-alt)', color: 'var(--text-primary)', outline: 'none',
                  boxSizing: 'border-box',
                }}
              />
            </div>
          ))}
          <div style={{ display: 'flex', gap: 6, marginTop: 8, justifyContent: 'flex-end' }}>
            <button onClick={() => setOpen(false)} style={btnGhost}>Cancel</button>
            <button onClick={save} style={btnPrimary}>Save</button>
          </div>
        </div>
      )}
    </td>
  )
}

/** Per-task template selector — multi-check dropdown, portal-rendered to avoid table overflow clipping */
function TemplateSelectCell({
  templates,
  selectedIds,
  editable,
  onSelect,
  onManage,
}: {
  templates: AttachTemplate[]
  selectedIds: string[]
  editable: boolean
  onSelect: (ids: string[]) => void
  onManage?: () => void
}) {
  const [open,      setOpen]      = useState(false)
  const [dropPos,   setDropPos]   = useState<{ top: number; left: number; width: number; maxH: number } | null>(null)
  const [previewId, setPreviewId] = useState<string | null>(null)

  // NOTE: NO useEffect mousedown listener here.
  // The portal backdrop div handles all outside-click closes.
  // A useEffect that checks triggerRef.contains() will always fire for portal content
  // (which lives in document.body, not inside the ref) and instantly close the dropdown.

  const selectedTemplates = selectedIds
    .map(id => templates.find(t => t.id === id))
    .filter((t): t is AttachTemplate => Boolean(t))

  function openDropdown(e: React.MouseEvent) {
    if (!editable) return
    if (open) { setOpen(false); return }
    const rect = (e.currentTarget as HTMLElement).closest('td')?.getBoundingClientRect()
               ?? (e.currentTarget as HTMLElement).getBoundingClientRect()
    const W = 300
    // Horizontal: flip left if overflows right edge
    const left = rect.right + W > window.innerWidth - 8 ? rect.right - W : rect.left
    // Vertical: pick larger of space below/above; cap at 480, floor at 280
    const spaceBelow = window.innerHeight - rect.bottom - 8
    const spaceAbove = rect.top - 8
    const flipUp = spaceBelow < 280 && spaceAbove > spaceBelow
    const maxH   = Math.min(480, Math.max(flipUp ? spaceAbove : spaceBelow, 280))
    const top    = flipUp ? rect.top - maxH : rect.bottom + 4
    setDropPos({ top, left, width: W, maxH })
    setOpen(true)
  }

  function close() { setOpen(false); setPreviewId(null) }

  return (
    <td style={{ padding: '4px 6px', verticalAlign: 'middle', minWidth: 150 }}>
      {/* Trigger chip */}
      <div
        onClick={openDropdown}
        style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', cursor: editable ? 'pointer' : 'default' }}
      >
        {selectedTemplates.length > 0 ? (
          <>
            {selectedTemplates.map(t => (
              <span key={t.id} style={{
                fontSize: 10, padding: '1px 6px', borderRadius: 10,
                background: 'rgba(13,148,136,0.12)', color: '#0d9488',
                border: '1px solid rgba(13,148,136,0.3)', fontWeight: 600, whiteSpace: 'nowrap',
              }}>{t.name}</span>
            ))}
            {editable && <ChevronDown size={9} style={{ color: 'var(--text-muted)', flexShrink: 0 }}/>}
          </>
        ) : editable ? (
          <span style={{
            fontSize: 11, color: 'var(--brand)', display: 'flex', alignItems: 'center', gap: 3,
            padding: '2px 7px', borderRadius: 6,
            border: '1px dashed rgba(13,148,136,0.4)', background: 'rgba(13,148,136,0.04)',
          }}>
            <Plus size={9}/> Templates
          </span>
        ) : (
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>—</span>
        )}
      </div>

      {/* Portal dropdown — rendered in document.body so it's never clipped by table/scroll */}
      {open && editable && dropPos && ReactDOM.createPortal(
        <>
          {/* Full-screen backdrop — clicking anywhere outside the panel closes it */}
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 8000 }}
            onMouseDown={close}
          />
          {/* Panel — stopPropagation prevents backdrop's onMouseDown from firing */}
          <div
            onMouseDown={e => e.stopPropagation()}
            onWheel={e => e.stopPropagation()}
            style={{
              position: 'fixed', top: dropPos.top, left: dropPos.left, width: dropPos.width,
              maxHeight: dropPos.maxH, overflowY: 'scroll',
              zIndex: 8001, background: 'var(--surface)', border: '1px solid var(--border)',
              borderRadius: 12, boxShadow: '0 16px 40px rgba(0,0,0,0.22)', padding: 8,
            }}
          >
            {templates.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '10px 8px', textAlign: 'center' }}>
                No templates yet.<br/>
                {onManage && (
                  <button
                    onClick={() => { close(); onManage!() }}
                    style={{
                      marginTop: 8, fontSize: 11, color: '#0d9488', background: 'rgba(13,148,136,0.08)',
                      border: '1px solid rgba(13,148,136,0.3)', borderRadius: 6,
                      padding: '4px 10px', cursor: 'pointer', fontFamily: 'inherit',
                    }}
                  >+ Create a template</button>
                )}
              </div>
            ) : templates.map(tpl => {
              const checked = selectedIds.includes(tpl.id)
              const isPrev  = previewId === tpl.id
              return (
                <div key={tpl.id}>
                  <div
                    style={{
                      display: 'flex', alignItems: 'center', gap: 8,
                      padding: '8px 8px', borderRadius: 8,
                      background: checked ? 'rgba(13,148,136,0.08)' : 'transparent',
                      cursor: 'pointer',
                    }}
                    onClick={() => {
                      const next = checked ? selectedIds.filter(id => id !== tpl.id) : [...selectedIds, tpl.id]
                      onSelect(next)
                      // Keep open so user can multi-select — don't call close()
                    }}
                  >
                    <input
                      type="checkbox" checked={checked} readOnly
                      style={{ width: 13, height: 13, accentColor: '#0d9488', cursor: 'pointer', flexShrink: 0, pointerEvents: 'none' }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: checked ? '#0d9488' : 'var(--text-primary)' }}>{tpl.name}</div>
                      <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{tpl.items.length} attachment{tpl.items.length !== 1 ? 's' : ''}</div>
                    </div>
                    <button
                      onClick={e => { e.stopPropagation(); setPreviewId(isPrev ? null : tpl.id) }}
                      title="Preview attachments"
                      style={{
                        background: isPrev ? 'rgba(13,148,136,0.12)' : 'none',
                        border: 'none', cursor: 'pointer', padding: '2px 5px',
                        borderRadius: 4, fontSize: 11,
                        color: isPrev ? '#0d9488' : 'var(--text-muted)',
                        flexShrink: 0, fontFamily: 'inherit',
                      }}
                    >👁</button>
                  </div>
                  {isPrev && (
                    <div style={{
                      margin: '2px 8px 6px 28px', padding: '8px 10px',
                      background: 'var(--surface-subtle)', borderRadius: 6,
                      border: '1px solid var(--border)',
                    }}>
                      {tpl.items.length === 0 ? (
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>No attachments defined</span>
                      ) : tpl.items.map((item, idx) => (
                        <div key={idx} style={{ fontSize: 11, color: 'var(--text-secondary)', padding: '1px 0', display: 'flex', gap: 6 }}>
                          <span style={{ color: 'var(--text-muted)', fontSize: 10, minWidth: 14, textAlign: 'right' }}>{idx + 1}.</span>
                          <span>{item}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}

            {/* Merged result summary */}
            {selectedTemplates.length > 0 && (
              <div style={{
                marginTop: 8, padding: '8px 10px',
                background: 'rgba(13,148,136,0.06)', borderRadius: 8,
                border: '1px solid rgba(13,148,136,0.2)',
              }}>
                <div style={{ fontSize: 10, fontWeight: 700, color: '#0d9488', marginBottom: 4, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  Merged — {mergeTemplateItems(selectedIds, templates).length} attachments
                </div>
                {mergeTemplateItems(selectedIds, templates).map((item, i) => (
                  <div key={i} style={{ fontSize: 10, color: 'var(--text-secondary)', padding: '1px 0', display: 'flex', gap: 5 }}>
                    <span style={{ color: 'var(--text-muted)', minWidth: 12, textAlign: 'right' }}>{i + 1}.</span>
                    <span>{item}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Footer: done button + clear + manage link */}
            <div style={{ marginTop: 8, paddingTop: 6, borderTop: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  onClick={close}
                  style={{
                    fontSize: 11, fontWeight: 600, padding: '4px 14px', borderRadius: 6,
                    background: 'rgba(13,148,136,0.10)', color: '#0d9488',
                    border: '1px solid rgba(13,148,136,0.3)', cursor: 'pointer', fontFamily: 'inherit',
                  }}
                >Done</button>
                {selectedIds.length > 0 && (
                  <button
                    onClick={() => { onSelect([]); close() }}
                    title="Remove all templates — no attachments required for this task"
                    style={{
                      fontSize: 11, fontWeight: 600, padding: '4px 10px', borderRadius: 6,
                      background: 'transparent', color: 'var(--text-muted)',
                      border: '1px solid var(--border)', cursor: 'pointer', fontFamily: 'inherit',
                    }}
                  >✕ Clear</button>
                )}
              </div>
              {onManage && templates.length > 0 && (
                <button
                  onClick={() => { close(); onManage!() }}
                  style={{
                    fontSize: 11, color: 'var(--text-muted)', background: 'none',
                    border: 'none', padding: '4px 6px', borderRadius: 6,
                    cursor: 'pointer', fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 4,
                  }}
                  onMouseEnter={e => (e.currentTarget.style.color = '#0d9488')}
                  onMouseLeave={e => (e.currentTarget.style.color = 'var(--text-muted)')}
                >
                  ✎ Manage templates
                </button>
              )}
            </div>
          </div>
        </>,
        document.body
      )}
    </td>
  )
}

/** Inline number input — saves on blur */
function NumberCell({
  value, min, max, editable, onChange,
}: {
  value: number
  min: number
  max: number
  editable: boolean
  onChange: (v: number) => void
}) {
  const [val, setVal] = useState(String(value))
  useEffect(() => setVal(String(value)), [value])

  function commit() {
    const n = parseInt(val, 10)
    if (!isNaN(n) && n >= min && n <= max && n !== value) onChange(n)
    else setVal(String(value))
  }

  return (
    <td style={{ padding: '4px 6px', verticalAlign: 'middle', textAlign: 'center' }}>
      <input
        type="number"
        min={min}
        max={max}
        value={val}
        disabled={!editable}
        onChange={e => setVal(e.target.value)}
        onBlur={commit}
        onKeyDown={e => { if (e.key === 'Enter') commit() }}
        style={{
          width: 52, textAlign: 'center', fontSize: 13,
          padding: '3px 4px', borderRadius: 6,
          border: editable ? '1px solid var(--border)' : 'none',
          background: editable ? 'var(--surface-alt)' : 'transparent',
          color: 'var(--text-primary)', outline: 'none',
          cursor: editable ? 'auto' : 'default',
        }}
      />
    </td>
  )
}

/** Quick-fill popover: set frequency + day → auto-populate all month cells */
function QuickFillCell({
  taskId, fy, editable,
  onApply,
}: {
  taskId: string
  fy: string
  editable: boolean
  onApply: (dates: Record<string, string>) => void
}) {
  const [open, setOpen] = useState(false)
  const [alignRight, setAlignRight] = useState(false)
  const [freq, setFreq] = useState('monthly')
  const [day, setDay] = useState(7)
  const [startMonth, setStartMonth] = useState<MonthKey>('apr')
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    function handler(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  if (!editable) return <td style={{ width: 32 }} />

  return (
    <td style={{ padding: '2px 4px', verticalAlign: 'middle', position: 'relative', width: 32 }}>
      <button
        onClick={(e) => {
          if (!open) {
            const td = (e.currentTarget as HTMLElement).closest('td')
            if (td) {
              const r = td.getBoundingClientRect()
              setAlignRight(r.left + 220 > window.innerWidth - 8)
            }
          }
          setOpen(o => !o)
        }}
        title="Quick fill dates"
        style={{
          background: 'none', border: '1px solid var(--border)', cursor: 'pointer',
          borderRadius: 6, padding: '2px 5px', fontSize: 11, color: 'var(--brand)',
          display: 'flex', alignItems: 'center', gap: 2,
        }}
      >
        ✦
      </button>
      {open && (
        <div ref={ref} style={{
          position: 'absolute', top: '100%', ...(alignRight ? {right:0} : {left:0}), zIndex: 60,
          background: 'var(--surface)', border: '1px solid var(--border)',
          borderRadius: 10, boxShadow: '0 4px 24px rgba(0,0,0,0.15)',
          padding: 14, minWidth: 220, marginTop: 4,
        }}>
          <div style={{ fontWeight: 700, fontSize: 12, color: 'var(--text-primary)', marginBottom: 10 }}>
            Quick fill dates
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div>
              <label style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600, display: 'block', marginBottom: 3 }}>Frequency</label>
              <SearchableSelect
                value={freq}
                options={FREQ_SELECT_OPTS}
                onChange={setFreq}
                wrapperStyle={{ width: '100%' }}
                buttonStyle={{
                  width: '100%', fontSize: 12, padding: '4px 8px', borderRadius: 6,
                  border: '1px solid var(--border)', background: 'var(--surface-alt)',
                  color: 'var(--text-primary)', boxSizing: 'border-box',
                }}
                dropdownWidth={200}
              />
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <div style={{ flex: 1 }}>
                <label style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600, display: 'block', marginBottom: 3 }}>Day of month</label>
                <input
                  type="number" min={1} max={31} value={day}
                  onChange={e => setDay(Math.min(31, Math.max(1, parseInt(e.target.value) || 1)))}
                  style={{
                    width: '100%', fontSize: 12, padding: '4px 8px', borderRadius: 6,
                    border: '1px solid var(--border)', background: 'var(--surface-alt)',
                    color: 'var(--text-primary)', outline: 'none', boxSizing: 'border-box',
                  }}
                />
              </div>
              <div style={{ flex: 1 }}>
                <label style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600, display: 'block', marginBottom: 3 }}>Start month</label>
                <SearchableSelect
                  value={startMonth}
                  options={MONTH_SELECT_OPTS}
                  onChange={v => setStartMonth(v as MonthKey)}
                  wrapperStyle={{ width: '100%' }}
                  buttonStyle={{
                    width: '100%', fontSize: 12, padding: '4px 8px', borderRadius: 6,
                    border: '1px solid var(--border)', background: 'var(--surface-alt)',
                    color: 'var(--text-primary)', boxSizing: 'border-box',
                  }}
                  dropdownWidth={160}
                />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6, marginTop: 4, justifyContent: 'flex-end' }}>
              <button onClick={() => setOpen(false)} style={{ padding: '4px 10px', borderRadius: 6, fontSize: 12, background: 'transparent', color: 'var(--text-secondary)', border: '1px solid var(--border)', cursor: 'pointer' }}>Cancel</button>
              <button
                onClick={() => {
                  const dates = autoFillDates(freq, day, startMonth, fy)
                  onApply(dates)
                  setOpen(false)
                }}
                style={{ padding: '4px 12px', borderRadius: 6, fontSize: 12, fontWeight: 600, background: 'var(--brand)', color: '#fff', border: 'none', cursor: 'pointer' }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}
    </td>
  )
}

/* ─── Searchable Select ───────────────────────────────────────── */

function SearchableSelect({
  value,
  options,
  onChange,
  placeholder = 'Select…',
  buttonStyle,
  wrapperStyle,
  dropdownWidth = 220,
  disabled = false,
}: {
  value: string
  options: SelectOption[]
  onChange: (val: string) => void
  placeholder?: string
  buttonStyle?: React.CSSProperties
  wrapperStyle?: React.CSSProperties
  dropdownWidth?: number
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [rect, setRect] = useState<DOMRect | null>(null)
  const ref         = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const searchRef   = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) { setQ(''); return }
    setTimeout(() => searchRef.current?.focus(), 0)
    function onDown(e: MouseEvent) {
      const target = e.target as Node
      if (
        ref.current && !ref.current.contains(target) &&
        dropdownRef.current && !dropdownRef.current.contains(target)
      ) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // Recalculate rect on scroll / resize while open
  useEffect(() => {
    if (!open) return
    function update() {
      if (ref.current) setRect(ref.current.getBoundingClientRect())
    }
    window.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => { window.removeEventListener('scroll', update, true); window.removeEventListener('resize', update) }
  }, [open])

  const selected = options.find(o => o.value === value)
  const filtered = q
    ? options.filter(o =>
        o.label.toLowerCase().includes(q.toLowerCase()) ||
        o.description?.toLowerCase().includes(q.toLowerCase())
      )
    : options

  // Compute portal position from stored rect
  const dropdownStyle: React.CSSProperties = rect ? (() => {
    const alignRight = rect.left + dropdownWidth > window.innerWidth - 8
    return {
      position: 'fixed',
      top: rect.bottom + 4,
      ...(alignRight ? { right: window.innerWidth - rect.right } : { left: rect.left }),
      zIndex: 999999,
      width: dropdownWidth,
      background: 'var(--surface)',
      border: '1px solid var(--border)',
      borderRadius: 10,
      boxShadow: '0 8px 28px rgba(0,0,0,0.18)',
      overflow: 'hidden',
    }
  })() : {}

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-block', ...wrapperStyle }}>
      <button
        type="button"
        onClick={() => {
          if (disabled) return
          if (!open && ref.current) setRect(ref.current.getBoundingClientRect())
          setOpen(o => !o)
        }}
        style={{
          display: 'flex', alignItems: 'center', gap: 5,
          cursor: disabled ? 'default' : 'pointer',
          fontFamily: 'inherit', border: 'none', background: 'transparent',
          padding: 0, ...buttonStyle,
        }}
      >
        <span style={{ flex: 1, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown size={11} style={{ flexShrink: 0, opacity: 0.6 }} />
      </button>

      {open && rect && typeof document !== 'undefined' && ReactDOM.createPortal(
        <div ref={dropdownRef} style={dropdownStyle}>
          <div style={{ padding: '8px 8px 4px' }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 6, padding: '5px 9px',
              borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface-alt)',
            }}>
              <Search size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
              <input
                ref={searchRef}
                value={q}
                onChange={e => setQ(e.target.value)}
                placeholder="Search"
                style={{
                  border: 'none', outline: 'none', background: 'transparent',
                  fontSize: 12, color: 'var(--text-primary)', fontFamily: 'inherit', flex: 1, width: 0,
                }}
              />
            </div>
          </div>

          <div style={{ maxHeight: 240, overflowY: 'auto', padding: '4px 0 6px' }}>
            {filtered.length === 0 ? (
              <div style={{ padding: 12, fontSize: 12, color: 'var(--text-muted)', textAlign: 'center' }}>
                No results
              </div>
            ) : filtered.map(opt => {
              const active = opt.value === value
              return (
                <div
                  key={opt.value}
                  onMouseDown={() => { onChange(opt.value); setOpen(false) }}
                  style={{
                    padding: opt.description ? '7px 12px' : '8px 12px',
                    cursor: 'pointer',
                    background: active ? 'var(--brand, #0d9488)' : 'transparent',
                    color: active ? '#fff' : 'var(--text-primary)',
                  }}
                  onMouseEnter={e => {
                    if (!active) (e.currentTarget as HTMLDivElement).style.background = 'var(--surface-subtle, #f8fafc)'
                  }}
                  onMouseLeave={e => {
                    if (!active) (e.currentTarget as HTMLDivElement).style.background = 'transparent'
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: active ? 600 : 400 }}>{opt.label}</div>
                  {opt.description && (
                    <div style={{ fontSize: 11, marginTop: 2, color: active ? 'rgba(255,255,255,0.8)' : 'var(--text-muted)' }}>
                      {opt.description}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}

/* ─── Shared button styles ────────────────────────────────────── */

const btnPrimary: React.CSSProperties = {
  padding: '5px 14px', borderRadius: 6, fontSize: 13, fontWeight: 600,
  background: 'var(--brand)', color: '#fff', border: 'none', cursor: 'pointer',
}
const btnGhost: React.CSSProperties = {
  padding: '5px 12px', borderRadius: 6, fontSize: 13,
  background: 'transparent', color: 'var(--text-secondary)',
  border: '1px solid var(--border)', cursor: 'pointer',
}

/* ─── Carry assignments into a new financial year ─────────────────────────── */

interface RolloverSummary {
  from_fy: string; to_fy: string
  would_create: number; created?: number
  skipped: { inactive: number; ended: number; no_matching_task: number; already_assigned: number }
  unmatched_codes: string[]
}

/**
 * Master tasks are unique per financial year, so a new year gets new rows with
 * new ids — and assignments are bound to one year's rows. Switch the calendar
 * to a new year and nothing is assigned to anything, so no compliance task is
 * created for anyone until this is run.
 *
 * It always previews first. This writes an assignment for every client x every
 * task, and the count is the only way to see it is about to do the right thing.
 */
function RolloverModal({ toFy, onClose }: { toFy: string; onClose: () => void }) {
  const prior = FY_OPTIONS.filter(f => f < toFy)
  const [fromFy, setFromFy]   = useState<string>(prior[prior.length - 1] ?? '')
  const [preview, setPreview] = useState<RolloverSummary | null>(null)
  const [busy, setBusy]       = useState(false)
  const [done, setDone]       = useState(false)

  async function call(dryRun: boolean) {
    if (!fromFy) { toast.error('Choose the year to copy from'); return }
    setBusy(true)
    try {
      const res = await fetch('/api/ca/assignments/rollover', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from_fy: fromFy, to_fy: toFy, dry_run: dryRun }),
      })
      const json = await res.json()
      if (!res.ok) { toast.error(json.error ?? 'Could not carry assignments forward'); return }
      setPreview(json)
      if (!dryRun) {
        setDone(true)
        toast.success(`${json.created} assignment(s) carried into FY ${toFy}`)
      }
    } catch {
      toast.error('Could not carry assignments forward')
    } finally {
      setBusy(false)
    }
  }

  const skipped = preview?.skipped
  const skipTotal = skipped
    ? skipped.inactive + skipped.ended + skipped.no_matching_task + skipped.already_assigned
    : 0

  return (
    <div onClick={onClose} style={{
      position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(0,0,0,0.45)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16,
    }}>
      <div onClick={e => e.stopPropagation()} style={{
        background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12,
        width: '100%', maxWidth: 520, maxHeight: '85vh', overflowY: 'auto', padding: 20,
      }}>
        <h2 style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
          Carry assignments into FY {toFy}
        </h2>
        <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '6px 0 16px', lineHeight: 1.5 }}>
          Each financial year has its own copy of every task, so a new year starts with
          nothing assigned to any client — and no tasks are created until it is.
          This copies who does what from an earlier year, matching tasks by code.
          Nothing already set up in FY {toFy} is changed.
        </p>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Copy from</span>
          <select value={fromFy} onChange={e => { setFromFy(e.target.value); setPreview(null); setDone(false) }}
            disabled={busy || done}
            style={{
              padding: '6px 9px', borderRadius: 7, fontSize: 13, fontFamily: 'inherit',
              border: '1px solid var(--border)', background: 'var(--surface)',
              color: 'var(--text-primary)', outline: 'none',
            }}>
            {prior.length === 0 && <option value="">No earlier year</option>}
            {prior.map(f => <option key={f} value={f}>FY {f}</option>)}
          </select>
        </div>

        {preview && (
          <div style={{
            border: '1px solid var(--border)', borderRadius: 9, padding: 12,
            background: 'var(--surface-subtle)', marginBottom: 16, fontSize: 13,
          }}>
            <div style={{ fontWeight: 700, color: done ? 'var(--brand)' : 'var(--text-primary)' }}>
              {done
                ? `${preview.created} assignment(s) created`
                : `${preview.would_create} assignment(s) would be created`}
            </div>
            {skipTotal > 0 && (
              <ul style={{ margin: '8px 0 0', paddingLeft: 18, color: 'var(--text-muted)', fontSize: 12 }}>
                {skipped!.already_assigned > 0 && <li>{skipped!.already_assigned} already set up in FY {toFy}</li>}
                {skipped!.inactive > 0         && <li>{skipped!.inactive} paused, left paused</li>}
                {skipped!.ended > 0            && <li>{skipped!.ended} ended before FY {toFy} began</li>}
                {skipped!.no_matching_task > 0 && (
                  <li>
                    {skipped!.no_matching_task} have no matching task in FY {toFy}
                    {preview.unmatched_codes.length > 0 &&
                      <> — {preview.unmatched_codes.slice(0, 5).join(', ')}
                        {preview.unmatched_codes.length > 5 ? '…' : ''}</>}
                  </li>
                )}
              </ul>
            )}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={btnGhost}>{done ? 'Close' : 'Cancel'}</button>
          {!done && !preview && (
            <button onClick={() => call(true)} disabled={busy || !fromFy} style={btnPrimary}>
              {busy ? 'Checking…' : 'Preview'}
            </button>
          )}
          {!done && preview && preview.would_create > 0 && (
            <button onClick={() => call(false)} disabled={busy} style={btnPrimary}>
              {busy ? 'Copying…' : `Create ${preview.would_create}`}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/* ─── Add Custom Task Modal ───────────────────────────────────── */

interface NewTaskDraft {
  name: string
  group_name: string
  frequency: string
  priority: string
  days_before_due: number
}

function AddTaskModal({
  financialYear,
  onClose,
  onSave,
}: {
  financialYear: string
  onClose: () => void
  onSave: (t: CAMasterTask) => void
}) {
  const [draft, setDraft] = useState<NewTaskDraft>({
    name: '', group_name: 'GST', frequency: 'monthly',
    priority: 'high', days_before_due: 7,
  })
  const [saving, setSaving] = useState(false)

  function set<K extends keyof NewTaskDraft>(k: K, v: NewTaskDraft[K]) {
    setDraft(d => ({ ...d, [k]: v }))
  }

  async function handleSave() {
    if (!draft.name.trim()) { toast.error('Task name is required'); return }
    setSaving(true)
    try {
      const code = `${draft.name.trim()} (${draft.frequency || 'custom'})`
      const res = await fetch('/api/ca/master', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          name: draft.name.trim(),
          group_name: draft.group_name,
          task_type: draft.frequency,
          financial_year: financialYear,
          dates: {},
          days_before_due: draft.days_before_due,
          attachment_count: 0,
          attachment_headers: [],
          priority: draft.priority,
          sort_order: 999,
        }),
      })
      const json = (await res.json()) as { data?: CAMasterTask; error?: string }
      if (!res.ok || !json.data) throw new Error(json.error ?? 'Failed to create task')
      toast.success('Task created')
      onSave(json.data)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error creating task')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 100,
      background: 'rgba(0,0,0,0.45)', display: 'flex',
      alignItems: 'center', justifyContent: 'center',
      padding: '16px',
    }}
      onClick={onClose}
    >
      <div style={{
        background: 'var(--surface)', borderRadius: 16,
        padding: '28px 28px 28px', width: '100%', maxWidth: 520,
        boxShadow: '0 20px 60px rgba(0,0,0,0.25)',
        border: '1px solid var(--border)',
        maxHeight: 'calc(100vh - 64px)', overflowY: 'auto',
      }}
        onClick={e => e.stopPropagation()}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
          <h3 style={{ margin: 0, fontSize: 17, fontWeight: 700, color: 'var(--text-primary)' }}>
            Add Custom Task
          </h3>
          <button aria-label="Close" title="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', alignItems: 'center' }}>
            <X size={20} />
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 14 }}>
          <div style={{ gridColumn: '1 / -1' }}>
            <label style={labelStyle}>Task name *</label>
            <input
              autoFocus
              value={draft.name}
              onChange={e => set('name', e.target.value)}
              placeholder="e.g. GST IFF Filing"
              style={inputStyle}
            />
          </div>
          <div>
            <label style={labelStyle}>Group</label>
            <SearchableSelect
              value={draft.group_name}
              options={GROUP_SELECT_OPTS}
              onChange={v => set('group_name', v)}
              wrapperStyle={{ width: '100%' }}
              buttonStyle={{ ...inputStyle, display: 'flex' }}
              dropdownWidth={280}
            />
          </div>
          <div>
            <label style={labelStyle}>Frequency</label>
            <SearchableSelect
              value={draft.frequency}
              options={FREQ_SELECT_OPTS}
              onChange={v => set('frequency', v)}
              wrapperStyle={{ width: '100%' }}
              buttonStyle={{ ...inputStyle, display: 'flex' }}
              dropdownWidth={220}
            />
          </div>
          <div>
            <label style={labelStyle}>Priority</label>
            <SearchableSelect
              value={draft.priority}
              options={PRIORITY_SELECT_OPTS}
              onChange={v => set('priority', v)}
              wrapperStyle={{ width: '100%' }}
              buttonStyle={{ ...inputStyle, display: 'flex' }}
              dropdownWidth={220}
            />
          </div>
          <div>
            <label style={labelStyle}>Days before due</label>
            <input
              type="number" min={1} max={365}
              value={draft.days_before_due}
              onChange={e => set('days_before_due', parseInt(e.target.value, 10) || 7)}
              style={inputStyle}
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: 10, marginTop: 24, justifyContent: 'flex-end' }}>
          <button onClick={onClose} style={btnGhost}>Cancel</button>
          <button onClick={handleSave} disabled={saving} style={{ ...btnPrimary, opacity: saving ? 0.7 : 1 }}>
            {saving ? 'Saving…' : 'Add Task'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ─── Template Manager Modal ──────────────────────────────── */

function TemplateManageModal({
  templates,
  onClose,
  onChange,
}: {
  templates: AttachTemplate[]
  onClose: () => void
  onChange: (templates: AttachTemplate[]) => void
}) {
  const [local, setLocal] = useState<AttachTemplate[]>(
    templates.map(t => ({ ...t, items: [...t.items] }))
  )
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editName,  setEditName]  = useState('')
  const [editItems, setEditItems] = useState('')
  const [newName,   setNewName]   = useState('')
  const [newItems,  setNewItems]  = useState('')

  function startEdit(t: AttachTemplate) {
    setEditingId(t.id)
    setEditName(t.name)
    setEditItems(t.items.join('\n'))
  }

  function commitEdit(id: string) {
    const items = editItems.split('\n').map(s => s.trim()).filter(Boolean)
    setLocal(prev => prev.map(t => t.id === id ? { ...t, name: editName.trim() || t.name, items } : t))
    setEditingId(null)
  }

  function addNew() {
    if (!newName.trim()) { return }
    const items = newItems.split('\n').map(s => s.trim()).filter(Boolean)
    const t: AttachTemplate = { id: `tmpl-${Date.now()}`, name: newName.trim(), items }
    setLocal(prev => [...prev, t])
    setNewName('')
    setNewItems('')
  }

  function del(id: string) {
    setLocal(prev => prev.filter(t => t.id !== id))
    if (editingId === id) setEditingId(null)
  }

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 300,
      background: 'rgba(0,0,0,0.5)', display: 'flex',
      alignItems: 'center', justifyContent: 'center', padding: 16,
    }}
      onClick={e => { if (e.target === e.currentTarget) { onChange(local); onClose() } }}
    >
      <div style={{
        background: 'var(--surface)', borderRadius: 16,
        width: '100%', maxWidth: 540,
        maxHeight: '90vh', overflow: 'hidden', display: 'flex', flexDirection: 'column',
        boxShadow: '0 24px 64px rgba(0,0,0,0.25)',
        border: '1px solid var(--border)',
      }}>
        {/* Header */}
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          padding: '18px 22px', borderBottom: '1px solid var(--border)', flexShrink: 0,
        }}>
          <div>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>
              Attachment Templates
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--text-muted)' }}>
              Define reusable attachment sets. Select multiple templates per task to merge them.
            </p>
          </div>
          <button onClick={() => { onChange(local); onClose() }}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 4 }}>
            <X size={18}/>
          </button>
        </div>

        {/* Template list */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '14px 22px' }}>
          {local.length === 0 && (
            <div style={{ textAlign: 'center', padding: '24px 0', color: 'var(--text-muted)', fontSize: 13 }}>
              No templates yet. Create one below.
            </div>
          )}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {local.map(t => (
              <div key={t.id} style={{
                border: '1px solid var(--border)', borderRadius: 10,
                overflow: 'hidden',
              }}>
                {editingId === t.id ? (
                  <div style={{ padding: '12px 14px', background: 'var(--surface-subtle)' }}>
                    <div style={{ marginBottom: 8 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', display: 'block', marginBottom: 4 }}>
                        Template name
                      </label>
                      <input
                        value={editName}
                        onChange={e => setEditName(e.target.value)}
                        autoFocus
                        style={{ width: '100%', fontSize: 13, padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 7, background: 'var(--surface)', color: 'var(--text-primary)', outline: 'none', boxSizing: 'border-box' }}
                      />
                    </div>
                    <div style={{ marginBottom: 10 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', display: 'block', marginBottom: 4 }}>
                        Attachments (one per line)
                      </label>
                      <textarea
                        value={editItems}
                        onChange={e => setEditItems(e.target.value)}
                        rows={4}
                        placeholder="Computation Sheet&#10;Filed Return&#10;Acknowledgement"
                        style={{ width: '100%', fontSize: 12, padding: '7px 10px', border: '1px solid var(--border)', borderRadius: 7, background: 'var(--surface)', color: 'var(--text-primary)', outline: 'none', resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit' }}
                      />
                    </div>
                    <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                      <button onClick={() => setEditingId(null)} style={btnGhost}>Cancel</button>
                      <button onClick={() => commitEdit(t.id)} style={btnPrimary}>Save</button>
                    </div>
                  </div>
                ) : (
                  <div style={{ padding: '10px 14px', display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 4 }}>{t.name}</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {t.items.length === 0 ? (
                          <span style={{ fontSize: 11, color: 'var(--text-muted)', fontStyle: 'italic' }}>No attachments defined</span>
                        ) : t.items.map((item, i) => (
                          <span key={i} style={{
                            fontSize: 11, padding: '1px 7px', borderRadius: 6,
                            background: 'var(--surface-subtle)', border: '1px solid var(--border-light)',
                            color: 'var(--text-secondary)',
                          }}>{item}</span>
                        ))}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                      <button onClick={() => startEdit(t)} title="Edit"
                        style={{ background: 'none', border: '1px solid var(--border)', borderRadius: 6, cursor: 'pointer', padding: '4px 8px', color: 'var(--text-secondary)', fontSize: 11, fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 3 }}>
                        <Pencil size={11}/> Edit
                      </button>
                      <button onClick={() => del(t.id)} title="Delete"
                        style={{ background: 'none', border: '1px solid #fecaca', borderRadius: 6, cursor: 'pointer', padding: '4px 8px', color: '#dc2626', fontSize: 11, fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 3 }}>
                        <Trash2 size={11}/>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Add new template */}
          <div style={{ marginTop: 16, padding: '14px 16px', border: '1.5px dashed var(--border)', borderRadius: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 10 }}>
              + New template
            </div>
            <div style={{ marginBottom: 8 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', display: 'block', marginBottom: 4 }}>
                Template name *
              </label>
              <input
                value={newName}
                onChange={e => setNewName(e.target.value)}
                placeholder="e.g. ROC Filing"
                onKeyDown={e => { if (e.key === 'Enter' && newName.trim()) addNew() }}
                style={{ width: '100%', fontSize: 13, padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 7, background: 'var(--surface-alt)', color: 'var(--text-primary)', outline: 'none', boxSizing: 'border-box' }}
              />
            </div>
            <div style={{ marginBottom: 10 }}>
              <label style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', display: 'block', marginBottom: 4 }}>
                Attachments (one per line)
              </label>
              <textarea
                value={newItems}
                onChange={e => setNewItems(e.target.value)}
                rows={3}
                placeholder="Form MGT-7&#10;Form AOC-4&#10;Director Report"
                style={{ width: '100%', fontSize: 12, padding: '7px 10px', border: '1px solid var(--border)', borderRadius: 7, background: 'var(--surface-alt)', color: 'var(--text-primary)', outline: 'none', resize: 'vertical', boxSizing: 'border-box', fontFamily: 'inherit' }}
              />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                onClick={addNew}
                disabled={!newName.trim()}
                style={{ ...btnPrimary, opacity: newName.trim() ? 1 : 0.5, display: 'flex', alignItems: 'center', gap: 6 }}
              >
                <Plus size={13}/> Add template
              </button>
            </div>
          </div>
        </div>

        {/* Footer */}
        <div style={{
          padding: '14px 22px', borderTop: '1px solid var(--border)',
          display: 'flex', justifyContent: 'flex-end', gap: 10, flexShrink: 0,
        }}>
          <button onClick={() => { onChange(local); onClose() }} style={{ ...btnPrimary, display: 'flex', alignItems: 'center', gap: 6 }}>
            <Check size={14}/> Save templates
          </button>
        </div>
      </div>
    </div>
  )
}

const labelStyle: React.CSSProperties = {
  display: 'block', fontSize: 12, fontWeight: 600,
  color: 'var(--text-secondary)', marginBottom: 5,
}
const inputStyle: React.CSSProperties = {
  width: '100%', fontSize: 14, padding: '7px 10px',
  border: '1px solid var(--border)', borderRadius: 8,
  background: 'var(--surface-alt)', color: 'var(--text-primary)',
  outline: 'none', boxSizing: 'border-box',
}

/* ─── TaskRow ─────────────────────────────────────────────────── */

function TaskRow({
  task, editable, fy,
  onUpdate, onDelete, hasPendingChanges, pendingDates, justConfirmed, onSave,
  templates, selectedTemplateIds, onTemplateSelect, onManageTemplates,
}: {
  task: CAMasterTask
  editable: boolean
  fy: string
  onUpdate: (patch: Partial<CAMasterTask>) => void
  onDelete: () => void
  hasPendingChanges: boolean
  /** The month keys with an unsaved date on this row, or undefined when the
   *  row has no pending edits. Drives the per-cell amber marker. */
  pendingDates: Record<string, string> | undefined
  /** Saved in this sitting — the row is being held visible deliberately
   *  rather than disappearing out of the "To review" tab. */
  justConfirmed: boolean
  onSave: () => Promise<void>
  templates: AttachTemplate[]
  selectedTemplateIds: string[]
  onTemplateSelect: (ids: string[]) => void
  onManageTemplates?: () => void
}) {
  const [hovered, setHovered] = useState(false)
  const [nameEditing, setNameEditing] = useState(false)
  const [nameDraft, setNameDraft] = useState(task.name)
  const nameRef = useRef<HTMLInputElement>(null)

  useEffect(() => setNameDraft(task.name), [task.name])

  function commitName() {
    setNameEditing(false)
    const trimmed = nameDraft.trim()
    if (trimmed && trimmed !== task.name) onUpdate({ name: trimmed })
    else setNameDraft(task.name)
  }

  function handleDateSave(month: MonthKey, iso: string) {
    const next = { ...task.dates, [month]: iso }
    onUpdate({ dates: next })
  }

  function handleDateClear(month: MonthKey) {
    const next = { ...task.dates }
    delete next[month]
    onUpdate({ dates: next })
  }

  return (
    <tr
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      style={{ background: hovered ? 'var(--surface-subtle)' : 'var(--surface)', transition: 'background 0.1s' }}
    >
      {/* Task name — sticky */}
      <td style={{
        padding: '6px 10px', verticalAlign: 'middle',
        position: 'sticky', left: 0, zIndex: 2,
        background: hovered ? 'var(--surface-subtle)' : 'var(--surface)',
        minWidth: 200, maxWidth: 240,
        borderRight: '1px solid var(--border-light)',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {nameEditing ? (
            <>
              <input
                ref={nameRef}
                value={nameDraft}
                onChange={e => setNameDraft(e.target.value)}
                onBlur={commitName}
                onKeyDown={e => { if (e.key === 'Enter') commitName(); if (e.key === 'Escape') { setNameDraft(task.name); setNameEditing(false) } }}
                style={{
                  flex: 1, fontSize: 13, padding: '2px 6px',
                  border: '1px solid var(--brand)', borderRadius: 5,
                  background: 'var(--surface)', color: 'var(--text-primary)', outline: 'none',
                }}
                autoFocus
              />
              <button aria-label="Save name" title="Save name" onClick={commitName} style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#0d9488' }}>
                <Check size={14} />
              </button>
            </>
          ) : (
            <>
              <span style={{
                fontSize: 13, color: 'var(--text-primary)', fontWeight: 500,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                flex: 1, minWidth: 0,
              }} title={task.name}>
                {task.name}
              </span>
              {editable && (
                <button
                  onClick={() => { setNameEditing(true); setTimeout(() => nameRef.current?.focus(), 0) }}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', opacity: hovered ? 1 : 0, transition: 'opacity 0.15s', flexShrink: 0 }}
                  title="Edit name"
                >
                  <Pencil size={12} />
                </button>
              )}
            </>
          )}
        </div>
      </td>

      {/* Template selector */}
      <TemplateSelectCell
        templates={templates}
        selectedIds={selectedTemplateIds}
        editable={editable}
        onSelect={ids => {
          onTemplateSelect(ids)
          const merged = mergeTemplateItems(ids, templates)
          onUpdate({ attachment_headers: merged, attachment_count: merged.length })
        }}
        onManage={onManageTemplates}
      />

      {/* Attach count — directly editable; resizes headers array */}
      <NumberCell
        value={task.attachment_count}
        min={0}
        max={20}
        editable={editable}
        onChange={v => {
          const current = task.attachment_headers ?? []
          const resized = Array.from({ length: v }, (_, i) => current[i] ?? '')
          onUpdate({ attachment_count: v, attachment_headers: resized })
        }}
      />

      {/* Attach headers — editable; labels each required attachment slot */}
      <AttachHeadersCell
        count={task.attachment_count}
        headers={task.attachment_headers}
        editable={editable}
        onSave={h => onUpdate({ attachment_headers: h, attachment_count: h.length })}
      />

      {/* Days before */}
      <NumberCell
        value={task.days_before_due}
        min={1} max={365}
        editable={editable}
        onChange={v => onUpdate({ days_before_due: v })}
      />

      {/* Priority */}
      <td style={{ padding: '6px 8px', verticalAlign: 'middle' }}>
        {editable ? (
          <SearchableSelect
            value={task.priority}
            options={PRIORITY_SELECT_OPTS}
            onChange={v => onUpdate({ priority: v })}
            buttonStyle={{
              fontSize: 12, padding: '3px 6px', borderRadius: 999, fontWeight: 600,
              background: PRI_STYLE[task.priority]?.bg ?? '#fff',
              color: PRI_STYLE[task.priority]?.color ?? '#000',
              border: `1px solid ${PRI_STYLE[task.priority]?.border ?? '#ddd'}`,
            }}
            dropdownWidth={200}
          />
        ) : (
          <PriorityBadge value={task.priority} />
        )}
      </td>

      {/* Quick fill — now before month cells */}
      <QuickFillCell
        taskId={task.id}
        fy={fy}
        editable={editable}
        onApply={dates => onUpdate({ dates: { ...task.dates, ...dates } })}
      />

      {/* Month date cells.
          `dirty` is per MONTH, not per row: a row can hold one edited date
          among eleven stored ones, and highlighting the whole row would not
          say which. */}
      {MONTH_KEYS.map(mk => (
        <DateCell
          key={mk}
          monthKey={mk}
          dateStr={task.dates[mk]}
          editable={editable}
          dirty={pendingDates ? mk in pendingDates : false}
          onSave={iso => handleDateSave(mk, iso)}
          onClear={() => handleDateClear(mk)}
        />
      ))}

      {/* Actions */}
      <td style={{ padding: '4px 8px', verticalAlign: 'middle', textAlign: 'center' }}>
        {editable && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'center' }}>
            {/* Three distinct states, each said out loud. Previously the only
                one with any UI was the middle one, and it was a bare "Save"
                button with nothing explaining why it had appeared. */}
            {hasPendingChanges ? (
              <button
                onClick={onSave}
                title="Save the highlighted changes on this row"
                style={{
                  display: 'flex', alignItems: 'center', gap: 3,
                  padding: '3px 8px', borderRadius: 6, border: 'none',
                  background: '#f59e0b', color: '#fff',
                  fontSize: 11, fontWeight: 700, cursor: 'pointer',
                }}
              >
                <Save size={11} /> Save
              </button>
            ) : justConfirmed ? (
              <span title="Saved just now — moved to the Confirmed tab"
                style={{
                  display: 'inline-flex', alignItems: 'center', gap: 3,
                  padding: '3px 7px', borderRadius: 6,
                  background: '#f0fdfa', color: '#0d9488',
                  border: '1px solid #99f6e4', fontSize: 10, fontWeight: 700,
                }}>
                ✓ Saved
              </span>
            ) : null}
            <button
              onClick={onDelete}
              title="Delete task"
              style={{
                background: 'none', border: 'none', cursor: 'pointer',
                color: '#dc2626', opacity: hovered ? 1 : 0, transition: 'opacity 0.15s',
                padding: 4, borderRadius: 6,
              }}
            >
              <Trash2 size={14} />
            </button>
          </div>
        )}
      </td>
    </tr>
  )
}

/* ─── GroupSection ────────────────────────────────────────────── */

function GroupSection({
  groupName, tasks, editable, fy,
  pendingChanges, justConfirmedIds, onUpdate, onDelete, onSaveRow,
  templates, taskSel, onTemplateSelect, onManageTemplates,
}: {
  groupName: string
  tasks: CAMasterTask[]
  editable: boolean
  fy: string
  pendingChanges: Record<string, Partial<CAMasterTask>>
  justConfirmedIds: Set<string>
  onUpdate: (id: string, patch: Partial<CAMasterTask>) => void
  onDelete: (id: string) => void
  onSaveRow: (id: string) => Promise<void>
  templates: AttachTemplate[]
  taskSel: Record<string, string[]>
  onTemplateSelect: (taskId: string, ids: string[]) => void
  onManageTemplates?: () => void
}) {
  const [expanded, setExpanded] = useState(true)

  return (
    <>
      {/* Group header row */}
      <tr
        onClick={() => setExpanded(e => !e)}
        style={{ cursor: 'pointer', userSelect: 'none' }}
      >
        <td
          colSpan={6 + 12 + 2}
          style={{
            background: '#1e293b', color: '#fff',
            padding: '8px 14px', fontWeight: 700, fontSize: 13,
            position: 'sticky', left: 0, zIndex: 3,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            {groupName}
            <span style={{
              fontSize: 11, fontWeight: 400, background: 'rgba(255,255,255,0.15)',
              borderRadius: 999, padding: '1px 8px', marginLeft: 4,
            }}>
              {tasks.length}
            </span>
          </div>
        </td>
      </tr>

      {/* Task rows */}
      {expanded && tasks.map(task => (
        <TaskRow
          key={task.id}
          task={task}
          editable={editable}
          fy={fy}
          onUpdate={patch => onUpdate(task.id, patch)}
          onDelete={() => onDelete(task.id)}
          hasPendingChanges={!!pendingChanges[task.id]}
          pendingDates={pendingChanges[task.id]?.dates as Record<string, string> | undefined}
          justConfirmed={justConfirmedIds.has(task.id)}
          onSave={() => onSaveRow(task.id)}
          templates={templates}
          selectedTemplateIds={taskSel[task.id] ?? []}
          onTemplateSelect={ids => onTemplateSelect(task.id, ids)}
          onManageTemplates={onManageTemplates}
        />
      ))}
    </>
  )
}

/* ─── Main Component ──────────────────────────────────────────── */

export function CAMasterView({ userRole, financialYear: initFY }: Props) {
  const [fy, setFy] = useState<FYOption>(
    initFY && FY_OPTIONS.includes(initFY) ? initFY : financialYearOf(todayInCountry(null))
  )
  const [tasks, setTasks] = useState<CAMasterTask[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingDefaults, setLoadingDefaults] = useState(false)
  const [showCountryPicker, setShowCountryPicker] = useState(false)
  const [pickerStep, setPickerStep] = useState<'countries' | 'tasks'>('countries')
  const [selectedCountries, setSelectedCountries] = useState<string[]>(['IN'])
  const [selectedTaskCodes, setSelectedTaskCodes] = useState<string[]>([])
  const countryPickerRef = useRef<HTMLDivElement>(null)
  const [triggering,      setTriggering]      = useState(false)
  const [groupFilter, setGroupFilter] = useState<GroupFilter>(GROUP_FILTER_ALL)
  const [search, setSearch] = useState('')
  /**
   * Which review state to show.
   *
   * These tabs filter on `is_user_saved`, a column meaning "a person has
   * checked this task's dates at least once". They were labelled "Unsaved" and
   * "Saved", which is the same word the page uses for edits you have typed but
   * not yet submitted — two completely different things sharing one word.
   *
   * The reported symptom was exactly this collision: edit a date, press Save,
   * and the row leaves the "Unsaved" tab and vanishes, which reads as the app
   * doing something on its own. Renamed to say what they actually mean, and an
   * "All" tab added because there was previously no way to see the whole
   * calendar at once.
   */
  const [savedTab, setSavedTab] = useState<'review' | 'confirmed' | 'all'>('review')
  /**
   * Rows saved in this sitting.
   *
   * Saving sets is_user_saved, which moves a row out of the "To review" tab.
   * Without this it disappears from under the cursor the instant it is saved —
   * the single most confusing thing about this screen. Kept visible (with a
   * "just confirmed" marker) until the tab or filter is changed deliberately.
   */
  const [justConfirmed, setJustConfirmed] = useState<Set<string>>(new Set())
  const [showAddModal, setShowAddModal] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState<string | null>(null)
  const [pendingChanges, setPendingChanges] = useState<Record<string, Partial<CAMasterTask>>>({})

  // Unsaved edits live only in pendingChanges until the row's Save is clicked —
  // closing/reloading the tab silently discarded them (the likely cause of
  // "my due-date change disappeared" reports). Warn before leaving.
  useEffect(() => {
    const dirty = Object.keys(pendingChanges).length > 0
    if (!dirty) return
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pendingChanges])
  const [savingAll, setSavingAll] = useState(false)
  // Tracks server-confirmed task values (before any pending edits)
  const originalValuesRef = useRef<Record<string, CAMasterTask>>({})
  // CSV import state
  const [showImportModal, setShowImportModal] = useState(false)
  const [importFy,        setImportFy]        = useState<string>(() => financialYearOf(todayInCountry(null)))
  const [importFile,      setImportFile]      = useState<File | null>(null)
  const [importing,       setImporting]       = useState(false)
  const [importResult,    setImportResult]    = useState<{
    imported: number; skipped: number; errors: string[]
  } | null>(null)
  const importFileRef = useRef<HTMLInputElement>(null)

  // Propagation modal state
  const [propagateModal, setPropagateModal] = useState<PropagatePrompt | null>(null)
  // Remaining rows still to be offered after the one on screen. "Save all" can
  // change several master tasks at once; previously only the first was ever
  // shown, so every other row's edits silently failed to reach spawned tasks.
  const [propagateRest, setPropagateRest] = useState<PropagatePrompt[]>([])
  const [propagating, setPropagating] = useState(false)

  /** Show the next queued propagation prompt, or close the modal when done.
   *  Called only from click handlers, so reading the queue from this render's
   *  closure is current — and keeps the two setState calls independent rather
   *  than nesting one inside the other's updater. */
  function advancePropagateQueue() {
    const [next, ...rest] = propagateRest
    setPropagateModal(next ?? null)
    setPropagateRest(rest)
  }

  // Attachment templates
  const [attTemplates,       setAttTemplates]       = useState<AttachTemplate[]>(() => loadAttTemplates())
  const [taskSel,            setTaskSel]            = useState<Record<string, string[]>>(() => loadTaskSel())
  const [showManageTemplates, setShowManageTemplates] = useState(false)
  const [showRollover, setShowRollover] = useState(false)

  function handleTemplateChange(templates: AttachTemplate[]) {
    setAttTemplates(templates)
    saveAttTemplates(templates)
  }

  function handleTaskTemplateSelect(taskId: string, ids: string[]) {
    const next = { ...taskSel, [taskId]: ids }
    setTaskSel(next)
    saveTaskSel(next)
  }

  // is_user_saved is now stored in the DB column — read from task.is_user_saved

  const canEdit = isAdmin(userRole)

  /* ── Default-task picker helpers ── */
  // Flat deduplicated task list for the currently selected countries
  const pickerAvailableTasks = useMemo(() => {
    if (selectedCountries.length === 0) return []
    const seen = new Set<string>()
    const out: Array<{ code: string; name: string; group_name: string; task_type: string }> = []
    for (const cs of COUNTRY_TASK_SETS) {
      if (!selectedCountries.includes(cs.code)) continue
      for (const t of cs.tasks) {
        if (!seen.has(t.code)) { seen.add(t.code); out.push(t) }
      }
    }
    return out
  }, [selectedCountries])

  // Grouped by group_name for the task picker UI
  const pickerTasksByGroup = useMemo(() => {
    const map = new Map<string, typeof pickerAvailableTasks>()
    for (const t of pickerAvailableTasks) {
      const g = t.group_name || 'Other'
      if (!map.has(g)) map.set(g, [])
      map.get(g)!.push(t)
    }
    return Array.from(map.entries())
  }, [pickerAvailableTasks])

  /* ── Fetch ── */
  const fetchTasks = useCallback(async (year: string) => {
    setLoading(true)
    try {
      const res = await fetch(`/api/ca/master?fy=${encodeURIComponent(year)}`)
      const json = (await res.json()) as { data?: CAMasterTask[]; error?: string }
      if (!res.ok) throw new Error(json.error ?? 'Failed to load')
      setTasks(json.data ?? [])
      // Store server-confirmed values so we can detect what changed on save
      originalValuesRef.current = {}
      ;(json.data ?? []).forEach(t => { originalValuesRef.current[t.id] = { ...t } })
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load tasks')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { fetchTasks(fy) }, [fy, fetchTasks])

  // After tasks load, reconcile displayed counts with localStorage template selections.
  // taskSel (which templates are active) is stored in localStorage; attachment_count is
  // in the DB. They can diverge across sessions. This sync runs once per load and only
  // updates local display state — it does NOT mark pending changes, so no Save button
  // appears. The DB gets corrected the next time the user explicitly saves any field.
  useEffect(() => {
    if (loading || tasks.length === 0) return
    setTasks(prev => prev.map(t => {
      const ids = taskSel[t.id] ?? []
      if (ids.length === 0) return t
      const merged = mergeTemplateItems(ids, attTemplates)
      if (merged.length === t.attachment_count &&
          JSON.stringify(merged) === JSON.stringify(t.attachment_headers)) return t
      return { ...t, attachment_count: merged.length, attachment_headers: merged }
    }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading]) // intentionally runs only when loading flips — not on every taskSel/template change

  /* ── Close country picker on outside click (and reset step) ── */
  useEffect(() => {
    if (!showCountryPicker) return
    function handler(e: MouseEvent) {
      if (countryPickerRef.current && !countryPickerRef.current.contains(e.target as Node)) {
        setShowCountryPicker(false)
        setPickerStep('countries')
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [showCountryPicker])

  /* ── Manually trigger compliance task spawn ── */
  async function handleTriggerSpawn() {
    setTriggering(true)
    try {
      const res = await fetch('/api/ca/trigger', { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Trigger failed')
      if (json.errors?.length) {
        toast.error(`${json.spawned} spawned, but errors: ${json.errors[0]}`)
      } else if (json.deferred > 0) {
        // Stopped at the per-run cap. Not a success and not a failure — the
        // user has to press again, so it must not look finished.
        toast.info(json.message)
      } else {
        toast.success(json.message ?? `Spawned ${json.spawned} compliance task(s) ✓`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Trigger failed')
    } finally {
      setTriggering(false)
    }
  }

  /* ── Load defaults (with country + selective task import) ── */
  async function handleLoadDefaults(countries: string[], task_codes: string[]) {
    if (countries.length === 0) { toast.error('Select at least one country'); return }
    if (task_codes.length === 0) { toast.error('Select at least one task to import'); return }
    setLoadingDefaults(true)
    setShowCountryPicker(false)
    setPickerStep('countries')
    try {
      const res = await fetch('/api/ca/master', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'load_defaults', financial_year: fy, countries, task_codes }),
      })
      const json = (await res.json()) as { success?: boolean; count?: number; skipped?: number; error?: string }
      if (!res.ok) throw new Error(json.error ?? 'Failed')
      const skippedMsg = json.skipped ? ` (${json.skipped} already existed — kept your customisations)` : ''
      toast.success(`Imported ${json.count ?? 0} new task${json.count === 1 ? '' : 's'}${skippedMsg}`)
      await fetchTasks(fy)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Error loading defaults')
    } finally {
      setLoadingDefaults(false)
    }
  }

  /* ── Export the calendar as a spreadsheet ──────────────────────────────
   * Opens directly in Excel, Google Sheets or Numbers.
   *
   * Scope: every task in the current financial year, honouring the search
   * box but NOT the Unsaved/Saved tab. That tab is an internal save-state,
   * not a reporting dimension — exporting only what one tab shows would
   * silently drop most of the calendar from a file someone circulates.
   * Nothing is lost: the state is carried as its own "Saved" column.
   */
  function exportCSV() {
    const q = search.toLowerCase().trim()
    const rows = tasks.filter(t =>
      !q ||
      t.name.toLowerCase().includes(q) ||
      t.group_name.toLowerCase().includes(q) ||
      t.code.toLowerCase().includes(q),
    )

    if (rows.length === 0) { toast.error('Nothing to export'); return }

    const HEADERS = [
      'Group', 'Code', 'Task name', 'Type', 'Priority',
      'Days before due', 'Attachments', 'Attachment names', 'Saved',
      // Dates are written in full (YYYY-MM-DD) rather than as the bare day
      // number shown in the grid. A spreadsheet can sort and filter a real
      // date; it cannot do anything useful with "13".
      ...MONTH_KEYS.map(mk => MONTH_LABELS[mk]),
    ]

    const body = rows.map(t => [
      t.group_name,
      t.code,
      t.name,
      t.task_type,
      t.priority,
      String(t.days_before_due ?? ''),
      String(t.attachment_count ?? 0),
      (t.attachment_headers ?? []).join('; '),
      t.is_user_saved ? 'Yes' : 'No',
      ...MONTH_KEYS.map(mk => t.dates?.[mk] ?? ''),
    ])

    const csv = [HEADERS, ...body].map(r => r.map(csvCell).join(',')).join('\r\n')

    // The BOM is what makes Excel on Windows read the file as UTF-8. Without
    // it, a task name containing an en dash or a rupee sign arrives mangled.
    const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `ca-calendar-FY${fy}-${new Date().toISOString().slice(0, 10)}.csv`
    a.click()
    URL.revokeObjectURL(a.href)

    toast.success(`Exported ${rows.length} task${rows.length === 1 ? '' : 's'}`)
  }

  /* ── CSV template download (client-side blob) ── */
  function downloadTemplate() {
    const HEADERS = [
      'code','name','group_name','task_type','priority','days_before_due','attachment_count',
      'due_apr','due_may','due_jun','due_jul','due_aug','due_sep',
      'due_oct','due_nov','due_dec','due_jan','due_feb','due_mar',
      'attachment_1','attachment_2','attachment_3','attachment_4','attachment_5',
      'attachment_6','attachment_7','attachment_8','attachment_9','attachment_10',
    ]
    const EXAMPLES = [
      ['GST-001','GSTR 1 (Monthly)','GST','Monthly','medium','7','2',
       '2026-05-11','2026-06-11','2026-07-11','2026-08-11','2026-09-11','2026-10-11',
       '2026-11-11','2026-12-11','2027-01-11','2027-02-11','2027-03-11','',
       'Computation','Return','','','','','','','',''],
      ['TDS-001','TDS Return Q1','TDS / TCS','Quarterly','medium','14','3',
       '','','','2026-07-31','','','','2026-10-31','','2027-01-31','','2027-05-31',
       'Computation','Challan','Return','','','','','','',''],
      ['IT-001','Advance Tax - Q1','Income Tax','Quarterly','high','7','1',
       '','','2026-06-15','','','','','','','','','',
       'Challan','','','','','','','','',''],
    ]
    const csv = [HEADERS, ...EXAMPLES].map(r => r.map(v => v.includes(',') ? `"${v}"` : v).join(',')).join('\r\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'ca-master-template.csv'
    a.click()
    URL.revokeObjectURL(a.href)
  }

  /* ── CSV import ── */
  async function handleImportCSV() {
    if (!importFile) { toast.error('Select a CSV file first'); return }
    setImporting(true)
    setImportResult(null)
    try {
      const fd = new FormData()
      fd.append('csv', importFile)
      fd.append('financial_year', importFy)
      const res  = await fetch('/api/ca/import-csv', { method: 'POST', body: fd })
      const json = await res.json() as { imported?: number; skipped?: number; errors?: string[]; error?: string }
      if (!res.ok) {
        toast.error(json.error ?? 'Import failed')
        setImportResult({ imported: 0, skipped: 0, errors: json.errors ?? [json.error ?? 'Unknown error'] })
        return
      }
      setImportResult({ imported: json.imported ?? 0, skipped: json.skipped ?? 0, errors: json.errors ?? [] })
      toast.success(`Imported ${json.imported} task${json.imported === 1 ? '' : 's'} ✓`)
      // Reload the task list if we imported for the currently viewed FY
      if (importFy === fy) await fetchTasks(fy)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Import failed')
    } finally {
      setImporting(false)
    }
  }

  /* ── Pending change tracking (no API call until explicit save) ── */
  function handleUpdate(id: string, patch: Partial<CAMasterTask>) {
    setTasks(ts => ts.map(t => t.id === id ? { ...t, ...patch } : t))
    setPendingChanges(prev => ({
      ...prev,
      [id]: { ...(prev[id] ?? {}), ...patch },
    }))
  }

  async function handleSaveRow(id: string) {
    // Always include is_user_saved: true so the DB tracks this (not localStorage)
    let patch: Record<string, unknown> = { ...(pendingChanges[id] ?? {}), is_user_saved: true }
    const original = originalValuesRef.current[id]

    // Re-compute attachment_headers from current template selections so that
    // template ITEM edits (which don't change selection IDs) also trigger
    // the propagation modal.
    const selectedIds = taskSel[id] ?? []
    if (selectedIds.length > 0) {
      const recomputed = mergeTemplateItems(selectedIds, attTemplates)
      const oldH = original?.attachment_headers ?? []
      if (JSON.stringify(recomputed) !== JSON.stringify(oldH)) {
        patch = { ...patch, attachment_headers: recomputed, attachment_count: recomputed.length }
        setTasks(ts => ts.map(t => t.id === id ? { ...t, attachment_headers: recomputed, attachment_count: recomputed.length } : t))
      }
    }

    const prev = tasks.find(t => t.id === id)
    try {
      const res = await fetch(`/api/ca/master/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      const json = (await res.json()) as {
        data?: CAMasterTask; error?: string
        dateMigration?: { tasksMoved: number; instancesMoved: number; warnings: string[] } | null
      }
      if (!res.ok) throw new Error(json.error ?? 'Update failed')

      // The server moves already-spawned client tasks when a due date changes.
      // Say so, and surface any warning rather than letting it die in a log.
      const mig = json.dateMigration
      if (mig?.tasksMoved) toast.success(`${mig.tasksMoved} client task${mig.tasksMoved !== 1 ? 's' : ''} moved to the new date`)
      mig?.warnings?.forEach(w => toast.error(w))
      setPendingChanges(p => { const n = { ...p }; delete n[id]; return n })
      setTasks(ts => ts.map(t => t.id === id ? { ...t, is_user_saved: true } : t))
      // Keep the row on screen. Saving flips is_user_saved, which would
      // otherwise drop it out of the "To review" tab mid-edit.
      setJustConfirmed(s => new Set(s).add(id))
      // Update our baseline so next save compares against fresh values
      if (original) originalValuesRef.current[id] = { ...original, ...patch }
      // Names the consequence, because the row visibly gains a "Confirmed"
      // badge at the same moment and that needs explaining once.
      toast.success('Saved — this task is now marked Confirmed')

      // Check if any propagation-relevant fields changed
      if (original) {
        const propFields: PropagatePrompt['fields'] = {}
        if (patch.name && patch.name !== original.name) propFields.title = patch.name as string
        // Due dates are no longer offered as a prompt: the server now moves
        // the spawned tasks itself inside the save, so by the time this runs
        // they are already on the new date. Asking again would be a prompt
        // that does nothing, and relying on the answer is what let the master
        // and the live tasks drift apart. See lib/ca/migrateMasterDates.ts.
        if (patch.priority && patch.priority !== original.priority) propFields.priority = patch.priority as string
        if (patch.attachment_headers) {
          const oldH = original.attachment_headers ?? []
          const newH = patch.attachment_headers as string[]
          if (JSON.stringify(oldH) !== JSON.stringify(newH)) {
            propFields.attachment_headers = { old: oldH, new: newH }
          }
        }
        if (Object.keys(propFields).length > 0) {
          // Single-row save: this is the only prompt, so clear any queue left
          // behind by an earlier "Save all" the user walked away from.
          setPropagateModal({ old_name: original.name, fields: propFields })
          setPropagateRest([])
        }
      }
    } catch (err) {
      if (prev) setTasks(ts => ts.map(t => t.id === id ? prev : t))
      toast.error(err instanceof Error ? err.message : 'Save failed')
    }
  }

  async function handleSaveAll() {
    const ids = Object.keys(pendingChanges)
    if (ids.length === 0) return
    setSavingAll(true)

    // Snapshot current tasks for rollback on failure
    const prevTasks = tasks

    // Compute effective patch for every pending id (mirrors handleSaveRow logic)
    // Tagged with the row id so the queue can be narrowed to rows the server
    // actually saved before anything is offered for propagation.
    type PropEntry = { id: string; entry: PropagatePrompt }
    const rows: Array<{ id: string; [key: string]: unknown }> = []
    const propagationQueue: PropEntry[] = []

    for (const id of ids) {
      // Always include is_user_saved: true so DB tracks it (not localStorage)
      let patch: Record<string, unknown> = { ...(pendingChanges[id] ?? {}), is_user_saved: true }
      const original = originalValuesRef.current[id]

      // Re-compute attachment_headers from current template selections
      const selectedIds = taskSel[id] ?? []
      if (selectedIds.length > 0) {
        const recomputed = mergeTemplateItems(selectedIds, attTemplates)
        const oldH = original?.attachment_headers ?? []
        if (JSON.stringify(recomputed) !== JSON.stringify(oldH)) {
          patch = { ...patch, attachment_headers: recomputed, attachment_count: recomputed.length }
          setTasks(ts => ts.map(t => t.id === id ? { ...t, attachment_headers: recomputed, attachment_count: recomputed.length } : t))
        }
      }

      rows.push({ id, ...patch })

      // Collect propagation-relevant changes
      if (original) {
        const propFields: PropagatePrompt['fields'] = {}
        if (patch.name && patch.name !== original.name) propFields.title = patch.name as string
        // Due dates are no longer offered as a prompt: the server now moves
        // the spawned tasks itself inside the save, so by the time this runs
        // they are already on the new date. Asking again would be a prompt
        // that does nothing, and relying on the answer is what let the master
        // and the live tasks drift apart. See lib/ca/migrateMasterDates.ts.
        if (patch.priority && patch.priority !== original.priority) propFields.priority = patch.priority as string
        if (patch.attachment_headers) {
          const oldH = original.attachment_headers ?? []
          const newH = patch.attachment_headers as string[]
          if (JSON.stringify(oldH) !== JSON.stringify(newH)) {
            propFields.attachment_headers = { old: oldH, new: newH }
          }
        }
        if (Object.keys(propFields).length > 0) {
          propagationQueue.push({ id, entry: { old_name: original.name, fields: propFields } })
        }
      }
    }

    if (rows.length === 0) { setSavingAll(false); return }

    try {
      const res = await fetch('/api/ca/master/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows }),
      })
      const json = await res.json() as {
        saved: number; failed: number; errors: Array<{ id: string; error: string }>
        dateMigrations?: Record<string, { tasksMoved: number; instancesMoved: number; warnings: string[] }>
      }
      if (!res.ok) throw new Error('Bulk save failed')

      // Aggregate across every row whose dates moved.
      const migs = Object.values(json.dateMigrations ?? {})
      const movedTotal = migs.reduce((n, m) => n + (m.tasksMoved ?? 0), 0)
      if (movedTotal > 0) toast.success(`${movedTotal} client task${movedTotal !== 1 ? 's' : ''} moved to the new date`)
      migs.flatMap(m => m.warnings ?? []).forEach(w => toast.error(w))

      const failedIdSet = new Set((json.errors ?? []).map(e => e.id))
      const savedRowIds = rows.filter(r => !failedIdSet.has(r.id as string)).map(r => r.id as string)

      // Clear pending changes for saved rows and mark them saved in state
      setPendingChanges(prev => {
        const next = { ...prev }
        savedRowIds.forEach(id => delete next[id])
        return next
      })
      const savedSet = new Set(savedRowIds)
      setTasks(ts => ts.map(t => savedSet.has(t.id) ? { ...t, is_user_saved: true } : t))
      // Keep every saved row on screen — see justConfirmed. A bulk save would
      // otherwise empty the view the user was working in.
      setJustConfirmed(s => { const n = new Set(s); savedRowIds.forEach(id => n.add(id)); return n })

      // Advance baselines so the next save compares against fresh values
      savedRowIds.forEach(id => {
        const row = rows.find(r => r.id === id)
        if (row && originalValuesRef.current[id]) {
          const { id: _id, ...fields } = row
          originalValuesRef.current[id] = { ...originalValuesRef.current[id], ...fields } as typeof originalValuesRef.current[string]
        }
      })

      if (json.saved > 0) toast.success(`${json.saved} task${json.saved !== 1 ? 's' : ''} saved`)
      if (json.failed > 0) toast.error(`${json.failed} task${json.failed !== 1 ? 's' : ''} failed to save`)

      // Offer propagation for EVERY saved row that changed something spawned
      // tasks care about — one prompt at a time, the rest queued behind it.
      // Previously only propagationQueue[0] was shown, so in a multi-row save
      // every prompt after the first was dropped on the floor. Rows the server
      // rejected are excluded: propagating a change that did not save would put
      // the spawned tasks ahead of the master calendar.
      const savedPropagations = propagationQueue
        .filter(p => savedSet.has(p.id))
        .map(p => p.entry)
      if (savedPropagations.length > 0) {
        setPropagateModal(savedPropagations[0])
        setPropagateRest(savedPropagations.slice(1))
      }
    } catch (err) {
      setTasks(prevTasks)
      toast.error(err instanceof Error ? err.message : 'Save failed')
    } finally {
      setSavingAll(false)
    }
  }

  /* ── Optimistic delete ── */
  async function handleDelete(id: string) {
    const prev = tasks
    setTasks(ts => ts.filter(t => t.id !== id))
    setDeleteConfirm(null)
    try {
      const res = await fetch(`/api/ca/master/${id}`, { method: 'DELETE' })
      const json = (await res.json()) as { success?: boolean; error?: string }
      if (!res.ok) throw new Error(json.error ?? 'Delete failed')
      toast.success('Task deleted')
    } catch (err) {
      setTasks(prev)
      toast.error(err instanceof Error ? err.message : 'Delete failed')
    }
  }

  function requestDelete(id: string) {
    setDeleteConfirm(id)
  }

  /* ── Propagate changes to existing tasks ── */
  async function handlePropagate() {
    if (!propagateModal) return
    setPropagating(true)
    try {
      const res = await fetch('/api/ca/propagate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          old_name: propagateModal.old_name,
          fields: propagateModal.fields,
        }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'Propagation failed')
      toast.success(`Updated ${json.updated} pending task${json.updated !== 1 ? 's' : ''}`)
      advancePropagateQueue()
    } catch (err) {
      // Keep this prompt on screen so the failure is visible and retryable —
      // advancing would hide which master task did not propagate.
      toast.error(err instanceof Error ? err.message : 'Propagation failed')
    } finally {
      setPropagating(false)
    }
  }

  /* ── Grouped + filtered tasks ── */
  const { grouped, searchedUnsavedCount, searchedSavedCount } = useMemo(() => {
    const q = search.toLowerCase().trim()
    // First apply only search (no tab filter) to get accurate tab counts
    const searchFiltered = tasks.filter(t => {
      if (groupFilter !== GROUP_FILTER_ALL && t.group_name !== groupFilter) return false
      if (!q) return true
      return t.name.toLowerCase().includes(q) || t.group_name.toLowerCase().includes(q) || t.code.toLowerCase().includes(q)
    })
    const searchedSavedCount   = searchFiltered.filter(t => t.is_user_saved).length
    const searchedUnsavedCount = searchFiltered.filter(t => !t.is_user_saved).length

    // Then apply tab filter.
    //
    // A row confirmed in this sitting stays put even though it no longer
    // belongs to the "To review" tab. Dropping it the moment it is saved is
    // what made saving feel like the app changing things by itself.
    const filtered = searchFiltered.filter(t => {
      if (savedTab === 'all') return true
      if (justConfirmed.has(t.id)) return true
      if (savedTab === 'confirmed' && !t.is_user_saved) return false
      if (savedTab === 'review'    &&  t.is_user_saved) return false
      return true
    })
    const map = new Map<string, CAMasterTask[]>()
    for (const t of filtered) {
      if (!map.has(t.group_name)) map.set(t.group_name, [])
      map.get(t.group_name)!.push(t)
    }
    return { grouped: map, searchedUnsavedCount, searchedSavedCount }
  }, [tasks, groupFilter, search, savedTab, justConfirmed])

  /* ─── Render ────────────────────────────────────────────────── */

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>

      {/* ── Toolbar ── */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        padding: '12px 16px', borderBottom: '1px solid var(--border)',
        background: 'var(--surface)', flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Calendar size={15} style={{ color: 'var(--text-muted)' }} />
          <SearchableSelect
            value={fy}
            options={FY_SELECT_OPTS}
            onChange={v => setFy(v as FYOption)}
            buttonStyle={{
              fontSize: 14, fontWeight: 600, padding: '5px 10px', borderRadius: 8,
              border: '1px solid var(--border)', background: 'var(--surface-alt)',
              color: 'var(--text-primary)',
            }}
            dropdownWidth={160}
          />
        </div>

        {/* Each financial year has its own copy of every task, so a new year
            starts with nothing assigned and spawns nothing until assignments
            are carried across. This is the only route to doing that without
            re-ticking every client by hand. */}
        {canEdit && (
          <button
            onClick={() => setShowRollover(true)}
            title={`Copy who does what from an earlier year into FY ${fy}`}
            style={{ ...btnGhost, display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <ArrowRight size={14} />
            Carry assignments
          </button>
        )}

        {canEdit && (
          <div ref={countryPickerRef} style={{ position: 'relative' }}>
            <button
              onClick={() => setShowCountryPicker(o => !o)}
              disabled={loadingDefaults}
              style={{
                ...btnGhost,
                display: 'flex', alignItems: 'center', gap: 6,
                opacity: loadingDefaults ? 0.7 : 1,
              }}
            >
              <RefreshCw size={14} style={{ animation: loadingDefaults ? 'spin 1s linear infinite' : 'none' }} />
              {loadingDefaults ? 'Loading…' : 'Load defaults'}
              <ChevronDown size={12} />
            </button>
            {showCountryPicker && (
              <div style={{
                position: 'absolute', top: 'calc(100% + 6px)', left: 0, zIndex: 200,
                background: 'var(--surface)', border: '1px solid var(--border)',
                borderRadius: 10, boxShadow: '0 8px 32px rgba(0,0,0,0.14)',
                padding: '12px 14px',
                minWidth: pickerStep === 'tasks' ? 360 : 280,
                maxWidth: pickerStep === 'tasks' ? 400 : 310,
              }}>

                {/* ── Step 1: Country selection ── */}
                {pickerStep === 'countries' && (<>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.07em', marginBottom: 10 }}>
                    Step 1 · Select countries
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
                    {COUNTRY_TASK_SETS.map(c => {
                      const checked = selectedCountries.includes(c.code)
                      return (
                        <label key={c.code} style={{ display: 'flex', alignItems: 'flex-start', gap: 9, cursor: 'pointer', padding: '5px 6px', borderRadius: 7, background: checked ? 'rgba(13,148,136,0.06)' : 'transparent', border: `1px solid ${checked ? 'rgba(13,148,136,0.25)' : 'transparent'}` }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => {
                              setSelectedCountries(prev =>
                                prev.includes(c.code)
                                  ? prev.filter(x => x !== c.code)
                                  : [...prev, c.code]
                              )
                            }}
                            style={{ marginTop: 2, accentColor: '#0d9488', flexShrink: 0 }}
                          />
                          <div>
                            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>{c.flag} {c.name}</div>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.4, marginTop: 1 }}>{c.tasks.length} tasks · {c.description.split(',')[0]}&hellip;</div>
                          </div>
                        </label>
                      )
                    })}
                  </div>
                  <div style={{ display: 'flex', gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                    <button
                      onClick={() => {
                        // Pre-select all tasks for chosen countries
                        setSelectedTaskCodes(pickerAvailableTasks.map(t => t.code))
                        setPickerStep('tasks')
                      }}
                      disabled={selectedCountries.length === 0}
                      style={{
                        flex: 1, padding: '7px 0', borderRadius: 7, border: 'none',
                        background: selectedCountries.length > 0 ? '#0d9488' : 'var(--border)',
                        color: selectedCountries.length > 0 ? '#fff' : 'var(--text-muted)',
                        fontSize: 12, fontWeight: 700,
                        cursor: selectedCountries.length > 0 ? 'pointer' : 'not-allowed',
                        fontFamily: 'inherit',
                      }}
                    >
                      Next: Pick tasks →
                    </button>
                    <button
                      onClick={() => setShowCountryPicker(false)}
                      style={{ padding: '7px 12px', borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-secondary)', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}
                    >
                      Cancel
                    </button>
                  </div>
                </>)}

                {/* ── Step 2: Task multi-select ── */}
                {pickerStep === 'tasks' && (<>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                      Step 2 · Pick tasks to import
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {selectedTaskCodes.length} / {pickerAvailableTasks.length} selected
                    </div>
                  </div>

                  {/* Global select all / none */}
                  <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                    <button
                      onClick={() => setSelectedTaskCodes(pickerAvailableTasks.map(t => t.code))}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 5, border: '1px solid var(--border)', background: 'var(--surface-alt)', color: 'var(--text-secondary)', cursor: 'pointer', fontFamily: 'inherit' }}
                    >All</button>
                    <button
                      onClick={() => setSelectedTaskCodes([])}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 5, border: '1px solid var(--border)', background: 'var(--surface-alt)', color: 'var(--text-secondary)', cursor: 'pointer', fontFamily: 'inherit' }}
                    >None</button>
                  </div>

                  {/* Scrollable task list grouped by group_name */}
                  <div style={{ maxHeight: 320, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, marginBottom: 10 }}>
                    {pickerTasksByGroup.map(([group, groupTasks], gi) => {
                      const allChecked = groupTasks.every(t => selectedTaskCodes.includes(t.code))
                      const someChecked = groupTasks.some(t => selectedTaskCodes.includes(t.code))
                      return (
                        <div key={group}>
                          {/* Group header */}
                          <div style={{
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                            padding: '6px 10px',
                            background: gi % 2 === 0 ? 'rgba(13,148,136,0.04)' : 'rgba(0,0,0,0.02)',
                            borderBottom: '1px solid var(--border)',
                            position: 'sticky', top: 0, zIndex: 1,
                          }}>
                            <label style={{ display: 'flex', alignItems: 'center', gap: 7, cursor: 'pointer', flex: 1 }}>
                              <input
                                type="checkbox"
                                checked={allChecked}
                                ref={el => { if (el) el.indeterminate = !allChecked && someChecked }}
                                onChange={() => {
                                  const codes = groupTasks.map(t => t.code)
                                  if (allChecked) {
                                    setSelectedTaskCodes(prev => prev.filter(c => !codes.includes(c)))
                                  } else {
                                    setSelectedTaskCodes(prev => [...new Set([...prev, ...codes])])
                                  }
                                }}
                                style={{ accentColor: '#0d9488', flexShrink: 0 }}
                              />
                              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-primary)' }}>{group}</span>
                              <span style={{ fontSize: 10, color: 'var(--text-muted)', background: 'var(--border)', borderRadius: 99, padding: '1px 6px' }}>
                                {groupTasks.filter(t => selectedTaskCodes.includes(t.code)).length}/{groupTasks.length}
                              </span>
                            </label>
                          </div>
                          {/* Task rows */}
                          {groupTasks.map(t => {
                            const checked = selectedTaskCodes.includes(t.code)
                            return (
                              <label key={t.code} style={{
                                display: 'flex', alignItems: 'flex-start', gap: 8,
                                padding: '5px 10px 5px 24px',
                                borderBottom: '1px solid var(--border-light, rgba(0,0,0,0.05))',
                                cursor: 'pointer',
                                background: checked ? 'rgba(13,148,136,0.04)' : 'transparent',
                              }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    setSelectedTaskCodes(prev =>
                                      prev.includes(t.code)
                                        ? prev.filter(c => c !== t.code)
                                        : [...prev, t.code]
                                    )
                                  }}
                                  style={{ marginTop: 2, accentColor: '#0d9488', flexShrink: 0 }}
                                />
                                <div style={{ minWidth: 0 }}>
                                  <div style={{ fontSize: 12, color: 'var(--text-primary)', lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.name}</div>
                                  {t.task_type && <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 1 }}>{t.task_type}</div>}
                                </div>
                              </label>
                            )
                          })}
                        </div>
                      )
                    })}
                  </div>

                  <div style={{ display: 'flex', gap: 8, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                    <button
                      onClick={() => setPickerStep('countries')}
                      style={{ padding: '7px 12px', borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-secondary)', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}
                    >
                      ← Back
                    </button>
                    <button
                      onClick={() => handleLoadDefaults(selectedCountries, selectedTaskCodes)}
                      disabled={selectedTaskCodes.length === 0}
                      style={{
                        flex: 1, padding: '7px 0', borderRadius: 7, border: 'none',
                        background: selectedTaskCodes.length > 0 ? '#0d9488' : 'var(--border)',
                        color: selectedTaskCodes.length > 0 ? '#fff' : 'var(--text-muted)',
                        fontSize: 12, fontWeight: 700,
                        cursor: selectedTaskCodes.length > 0 ? 'pointer' : 'not-allowed',
                        fontFamily: 'inherit',
                      }}
                    >
                      {selectedTaskCodes.length > 0
                        ? `Import ${selectedTaskCodes.length} task${selectedTaskCodes.length === 1 ? '' : 's'}`
                        : 'Select tasks to import'}
                    </button>
                    <button
                      onClick={() => { setShowCountryPicker(false); setPickerStep('countries') }}
                      style={{ padding: '7px 12px', borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-secondary)', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}
                    >
                      Cancel
                    </button>
                  </div>
                </>)}

              </div>
            )}
          </div>
        )}

        {canEdit && (
          <button
            onClick={() => { setImportResult(null); setImportFile(null); setImportFy(fy); setShowImportModal(true) }}
            style={{ ...btnGhost, display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <UploadCloud size={14} />
            Import CSV
          </button>
        )}

        {/* Not gated on canEdit: exporting reads what is already on screen
            and changes nothing, so a member who can see the calendar can
            take a copy of it. */}
        <button
          onClick={exportCSV}
          title="Download this calendar as a spreadsheet (opens in Excel)"
          style={{ ...btnGhost, display: 'flex', alignItems: 'center', gap: 6 }}
        >
          <Download size={14} />
          Export
        </button>

        {canEdit && (
          <button
            onClick={() => setShowManageTemplates(true)}
            style={{ ...btnGhost, display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <Paperclip size={14}/>
            Manage Templates
          </button>
        )}

        {canEdit && (
          <button
            onClick={handleTriggerSpawn}
            disabled={triggering}
            title="Create tasks now for all assigned clients whose trigger date has passed"
            style={{
              ...btnGhost,
              display: 'flex', alignItems: 'center', gap: 6,
              opacity: triggering ? 0.7 : 1,
              borderColor: '#0d9488', color: '#0d9488',
            }}
          >
            <AlertCircle size={14} />
            {triggering ? 'Spawning…' : 'Spawn tasks now'}
          </button>
        )}

        {canEdit && (
          <button
            onClick={() => setShowAddModal(true)}
            style={{ ...btnPrimary, display: 'flex', alignItems: 'center', gap: 6 }}
          >
            <Plus size={14} />
            Add custom task
          </button>
        )}

        {/* Unsaved-changes bar.
            This was a lone "Bulk Save (3)" button, which said how many rows
            were pending but not that anything was wrong, and offered no way
            to back out. Amber to match the highlighted cells, so the two read
            as one state, and with an explicit discard — people edit a date to
            see what it looks like and then need a way out. */}
        {Object.keys(pendingChanges).length > 0 && (() => {
          const n = Object.keys(pendingChanges).length
          return (
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8,
              background: '#fffbeb', border: '1.5px solid #f59e0b',
              borderRadius: 8, padding: '5px 8px 5px 12px',
            }}>
              <span style={{ fontSize: 12, fontWeight: 700, color: '#92400e' }}>
                {n} task{n !== 1 ? 's' : ''} not saved
              </span>
              <button
                onClick={handleSaveAll}
                disabled={savingAll}
                style={{
                  display: 'flex', alignItems: 'center', gap: 5,
                  padding: '5px 12px', borderRadius: 6, border: 'none',
                  background: '#f59e0b', color: '#fff',
                  fontSize: 12, fontWeight: 700, cursor: savingAll ? 'default' : 'pointer',
                  opacity: savingAll ? 0.7 : 1, fontFamily: 'inherit',
                }}
              >
                <Save size={13} />
                {savingAll ? 'Saving…' : `Save all ${n}`}
              </button>
              <button
                onClick={() => {
                  // Restores from the server-confirmed baseline rather than
                  // refetching, so a discard is instant and cannot half-apply.
                  const ids = Object.keys(pendingChanges)
                  setTasks(ts => ts.map(t => {
                    if (!ids.includes(t.id)) return t
                    const base = originalValuesRef.current[t.id]
                    return base ? { ...t, ...base } : t
                  }))
                  setPendingChanges({})
                  toast.success('Changes discarded')
                }}
                disabled={savingAll}
                title="Put every edited value back to what is stored"
                style={{
                  padding: '5px 10px', borderRadius: 6,
                  border: '1px solid #fcd34d', background: 'transparent',
                  color: '#92400e', fontSize: 12, fontWeight: 600,
                  cursor: savingAll ? 'default' : 'pointer', fontFamily: 'inherit',
                }}
              >
                Discard
              </button>
            </div>
          )
        })()}

        <div style={{ marginLeft: 'auto', fontSize: 13, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>
          {loading ? (
            <RefreshCw size={13} style={{ animation: 'spin 1s linear infinite' }} />
          ) : (
            <>
              <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{tasks.length}</span> tasks
            </>
          )}
        </div>
      </div>

      {/* ── Search + Saved/Pending tabs ── */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        padding: '10px 16px', borderBottom: '1px solid var(--border)',
        background: 'var(--surface)', flexShrink: 0,
      }}>
        {/* Search bar */}
        <div style={{
          display: 'flex', alignItems: 'center', gap: 7, flex: '1 1 200px', minWidth: 160, maxWidth: 320,
          padding: '6px 12px', borderRadius: 8, border: '1px solid var(--border)',
          background: 'var(--surface-alt)',
        }}>
          <Search size={13} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search tasks…"
            style={{
              flex: 1, border: 'none', outline: 'none', background: 'transparent',
              fontSize: 13, color: 'var(--text-primary)', fontFamily: 'inherit',
            }}
          />
          {search && (
            <button onClick={() => setSearch('')} style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
              <X size={12} style={{ color: 'var(--text-muted)' }} />
            </button>
          )}
        </div>

        {/* Review-state tabs.
            Labelled for what they mean — whether a person has checked the
            dates — not "Saved/Unsaved", which collided with the page's own
            word for edits not yet submitted. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 0, borderRadius: 8, overflow: 'hidden', border: '1px solid var(--border)', flexShrink: 0 }}>
          {([
            { key: 'review',    label: 'To review', count: searchedUnsavedCount, color: '#ca8a04',
              hint: 'Dates straight from the statutory catalogue — nobody has checked them yet' },
            { key: 'confirmed', label: 'Confirmed', count: searchedSavedCount,   color: '#0d9488',
              hint: 'Someone has checked these dates for this financial year' },
            { key: 'all',       label: 'All',       count: searchedUnsavedCount + searchedSavedCount, color: '#475569',
              hint: 'The whole calendar, whether checked or not' },
          ] as const).map(tab => {
            const active = savedTab === tab.key
            return (
              <button key={tab.key} onClick={() => { setSavedTab(tab.key); setJustConfirmed(new Set()) }}
                title={tab.hint}
                style={{
                  padding: '6px 14px', fontSize: 12, fontWeight: active ? 700 : 500,
                  border: 'none',
                  background: active ? tab.color : 'var(--surface-alt)',
                  color: active ? '#fff' : 'var(--text-secondary)',
                  cursor: 'pointer', fontFamily: 'inherit',
                  display: 'flex', alignItems: 'center', gap: 5,
                  transition: 'all 0.12s',
                }}>
                {tab.label}
                <span style={{
                  fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 99,
                  background: active ? 'rgba(255,255,255,0.25)' : 'var(--border)',
                  color: active ? '#fff' : 'var(--text-muted)',
                }}>
                  {tab.count}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* ── Main content ── */}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>

        {/* Loading spinner */}
        {loading && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 60, gap: 12 }}>
            <RefreshCw size={22} style={{ animation: 'spin 1s linear infinite', color: 'var(--text-muted)' }} />
            <span style={{ color: 'var(--text-muted)', fontSize: 14 }}>Loading tasks…</span>
          </div>
        )}

        {/* Empty state */}
        {!loading && tasks.length === 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: 60, gap: 16 }}>
            <AlertCircle size={40} style={{ color: 'var(--text-muted)' }} />
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 6 }}>
                No tasks yet for FY {fy}
              </div>
              <div style={{ fontSize: 14, color: 'var(--text-muted)', marginBottom: 20 }}>
                Load the default template to get started, or add custom tasks manually.
              </div>
              {canEdit && (
                <button
                  onClick={() => setShowCountryPicker(o => !o)}
                  disabled={loadingDefaults}
                  style={{ ...btnPrimary, display: 'inline-flex', alignItems: 'center', gap: 8 }}
                >
                  <RefreshCw size={15} style={{ animation: loadingDefaults ? 'spin 1s linear infinite' : 'none' }} />
                  {loadingDefaults ? 'Loading defaults…' : 'Load defaults from template'}
                </button>
              )}
            </div>
          </div>
        )}

        {/* Grid */}
        {!loading && tasks.length > 0 && (
          <div style={{ minWidth: 0 }}>
            <table style={{
              borderCollapse: 'collapse', width: '100%',
              fontSize: 13, tableLayout: 'auto',
            }}>
              {/* Header */}
              <thead>
                <tr style={{ background: 'var(--surface-alt)', borderBottom: '2px solid var(--border)' }}>
                  <th style={{ ...thStyle, position: 'sticky', left: 0, zIndex: 4, minWidth: 200, textAlign: 'left', background: 'var(--surface-alt)', borderRight: '1px solid var(--border-light)' }}>
                    Task name
                  </th>
                  <th style={{ ...thStyle, minWidth: 150 }}>Templates</th>
                  <th style={{ ...thStyle, minWidth: 60 }}>Attach#</th>
                  <th style={{ ...thStyle, minWidth: 100 }} title="Attachment headers">
                    <Paperclip size={12} />
                  </th>
                  <th style={{ ...thStyle, minWidth: 68 }}>Days before</th>
                  <th style={{ ...thStyle, minWidth: 90 }}>Priority</th>
                  <th style={{ ...thStyle, minWidth: 32, width: 32 }} title="Quick fill dates" />
                  {MONTH_KEYS.map(mk => (
                    <th key={mk} style={{ ...thStyle, minWidth: 52, width: 52, textAlign: 'center' }}>
                      {MONTH_LABELS[mk]}
                    </th>
                  ))}
                  <th style={{ ...thStyle, minWidth: 44 }} />
                </tr>
              </thead>

              <tbody>
                {Array.from(grouped.entries()).map(([groupName, groupTasks]) => (
                  <GroupSection
                    key={groupName}
                    groupName={groupName}
                    tasks={groupTasks}
                    editable={canEdit}
                    fy={fy}
                    pendingChanges={pendingChanges}
                    justConfirmedIds={justConfirmed}
                    onUpdate={handleUpdate}
                    onDelete={requestDelete}
                    onSaveRow={handleSaveRow}
                    templates={attTemplates}
                    taskSel={taskSel}
                    onTemplateSelect={handleTaskTemplateSelect}
                    onManageTemplates={() => setShowManageTemplates(true)}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Delete confirmation dialog ── */}
      {deleteConfirm && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 200,
          background: 'rgba(0,0,0,0.4)', display: 'flex',
          alignItems: 'center', justifyContent: 'center',
        }}>
          <div style={{
            background: 'var(--surface)', borderRadius: 12, padding: 28,
            maxWidth: 360, width: '90%',
            boxShadow: '0 8px 40px rgba(0,0,0,0.18)',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
              <Trash2 size={20} style={{ color: '#dc2626' }} />
              <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, color: 'var(--text-primary)' }}>
                Delete task?
              </h3>
            </div>
            <p style={{ margin: '0 0 20px', fontSize: 14, color: 'var(--text-secondary)' }}>
              This will permanently delete the task from the master list. This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setDeleteConfirm(null)} style={btnGhost}>Cancel</button>
              <button
                onClick={() => handleDelete(deleteConfirm)}
                style={{ ...btnPrimary, background: '#dc2626' }}
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Attachment Templates Manager ── */}
      {showRollover && (
        <RolloverModal toFy={fy} onClose={() => setShowRollover(false)} />
      )}

      {showManageTemplates && (
        <TemplateManageModal
          templates={attTemplates}
          onClose={() => setShowManageTemplates(false)}
          onChange={handleTemplateChange}
        />
      )}

      {/* ── Add task modal ── */}
      {showAddModal && (
        <AddTaskModal
          financialYear={fy}
          onClose={() => setShowAddModal(false)}
          onSave={newTask => {
            setTasks(ts => [...ts, newTask])
            setShowAddModal(false)
          }}
        />
      )}

      {/* ── Spin keyframe (injected once) ── */}
      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
      `}</style>

      {/* ── CSV Import modal ── */}
      {showImportModal && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,0.45)',
          display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
          onClick={() => !importing && setShowImportModal(false)}>
          <div onClick={e => e.stopPropagation()} style={{
            background: 'var(--surface)', borderRadius: 14, padding: 28,
            width: '100%', maxWidth: 520, boxShadow: '0 20px 60px rgba(0,0,0,0.18)',
          }}>
            {/* Header */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 36, height: 36, borderRadius: 10, background: 'var(--brand-light, #f0fdf4)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <UploadCloud size={18} style={{ color: 'var(--brand, #0d9488)' }} />
                </div>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 16, color: 'var(--text-primary)' }}>Import CA Calendar from CSV</div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 1 }}>Upserts tasks — existing codes are updated, new ones are created</div>
                </div>
              </div>
              <button onClick={() => setShowImportModal(false)} disabled={importing}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 4 }}>
                <X size={18} />
              </button>
            </div>

            {/* Download template */}
            <div style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)',
              borderRadius: 10, padding: '12px 16px', marginBottom: 18,
              display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <FileText size={15} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>Download the template first</div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Fill it in and upload below</div>
                </div>
              </div>
              <button onClick={downloadTemplate}
                style={{ ...btnGhost, display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0, fontSize: 12 }}>
                <Download size={13} /> Template
              </button>
            </div>

            {/* Financial year selector */}
            <div style={{ marginBottom: 14 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 5 }}>
                Financial Year
              </label>
              <SearchableSelect
                value={importFy}
                options={FY_SELECT_OPTS}
                onChange={setImportFy}
                wrapperStyle={{ width: '100%' }}
                buttonStyle={{
                  width: '100%', padding: '8px 12px', borderRadius: 8,
                  border: '1px solid var(--border)', background: 'var(--surface)',
                  color: 'var(--text-primary)', fontSize: 13, boxSizing: 'border-box',
                }}
                dropdownWidth={200}
              />
            </div>

            {/* File picker */}
            <div style={{ marginBottom: 18 }}>
              <label style={{ display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 5 }}>
                CSV File
              </label>
              <div
                onClick={() => importFileRef.current?.click()}
                style={{
                  border: `2px dashed ${importFile ? 'var(--brand, #0d9488)' : 'var(--border)'}`,
                  borderRadius: 10, padding: '18px 16px', cursor: 'pointer', textAlign: 'center',
                  background: importFile ? 'var(--brand-light, #f0fdf4)' : 'var(--surface-subtle)',
                  transition: 'all 0.15s',
                }}>
                {importFile ? (
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                    <FileText size={16} style={{ color: 'var(--brand, #0d9488)' }} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--brand, #0d9488)' }}>{importFile.name}</span>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>({(importFile.size / 1024).toFixed(1)} KB)</span>
                  </div>
                ) : (
                  <div>
                    <UploadCloud size={22} style={{ color: 'var(--text-muted)', margin: '0 auto 6px' }} />
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)', fontWeight: 500 }}>Click to select your CSV file</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>or drag and drop here</div>
                  </div>
                )}
                <input ref={importFileRef} type="file" accept=".csv" style={{ display: 'none' }}
                  onChange={e => { setImportFile(e.target.files?.[0] ?? null); setImportResult(null) }} />
              </div>
            </div>

            {/* Result panel */}
            {importResult && (
              <div style={{
                borderRadius: 10, padding: '12px 14px', marginBottom: 16,
                background: importResult.errors.length && importResult.imported === 0 ? '#fef2f2' : '#f0fdf4',
                border: `1px solid ${importResult.errors.length && importResult.imported === 0 ? '#fecaca' : '#bbf7d0'}`,
              }}>
                {importResult.imported > 0 && (
                  <div style={{ fontSize: 13, fontWeight: 600, color: '#15803d', marginBottom: importResult.errors.length ? 6 : 0 }}>
                    ✓ {importResult.imported} task{importResult.imported !== 1 ? 's' : ''} imported
                    {importResult.skipped > 0 && `, ${importResult.skipped} row${importResult.skipped !== 1 ? 's' : ''} skipped`}
                  </div>
                )}
                {importResult.errors.length > 0 && (
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 600, color: '#dc2626', marginBottom: 4 }}>
                      {importResult.errors.length} row{importResult.errors.length !== 1 ? 's' : ''} had errors:
                    </div>
                    <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, color: '#dc2626' }}>
                      {importResult.errors.slice(0, 8).map((e, i) => <li key={i}>{e}</li>)}
                      {importResult.errors.length > 8 && <li>…and {importResult.errors.length - 8} more</li>}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* Actions */}
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button onClick={() => setShowImportModal(false)} disabled={importing} style={btnGhost}>
                {importResult?.imported ? 'Close' : 'Cancel'}
              </button>
              <button
                onClick={handleImportCSV}
                disabled={!importFile || importing}
                style={{
                  ...btnPrimary,
                  display: 'flex', alignItems: 'center', gap: 6,
                  opacity: !importFile || importing ? 0.6 : 1,
                  cursor: !importFile || importing ? 'not-allowed' : 'pointer',
                }}>
                {importing
                  ? <><RefreshCw size={14} style={{ animation: 'spin 1s linear infinite' }} /> Importing…</>
                  : <><UploadCloud size={14} /> Import</>
                }
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Propagate changes modal ── */}
      {propagateModal && (
        <div style={{ position:'fixed', inset:0, zIndex:1000, background:'rgba(0,0,0,0.35)',
          display:'flex', alignItems:'center', justifyContent:'center' }}
          onClick={() => !propagating && advancePropagateQueue()}>
          <div onClick={e => e.stopPropagation()} style={{ background:'var(--surface)', borderRadius:14,
            padding:28, minWidth:380, maxWidth:460, boxShadow:'0 8px 40px rgba(0,0,0,0.18)',
            border:'1px solid var(--border)' }}>
            <div style={{ fontSize:16, fontWeight:700, color:'var(--text-primary)', marginBottom:6 }}>
              Apply changes to pending tasks?
            </div>
            {/* Make the queue visible — a "Save all" over several master tasks
                asks once per task, and without this the extra prompts look like
                the dialog failing to close. */}
            {propagateRest.length > 0 && (
              <div style={{ fontSize:12, fontWeight:600, color:'var(--brand)', marginBottom:8 }}>
                {propagateRest.length} more task{propagateRest.length !== 1 ? 's' : ''} to review after this one
              </div>
            )}
            <p style={{ fontSize:13, color:'var(--text-muted)', margin:'0 0 16px' }}>
              Update all incomplete tasks spawned from <strong>"{propagateModal.old_name}"</strong> across all clients:
            </p>
            <div style={{ display:'flex', flexDirection:'column', gap:8, marginBottom:20 }}>
              {propagateModal.fields.title && (
                <div style={{ display:'flex', alignItems:'center', gap:8, fontSize:12,
                  padding:'7px 12px', borderRadius:8, background:'var(--surface-subtle)',
                  border:'1px solid var(--border)' }}>
                  <span style={{ color:'var(--text-muted)', width:110 }}>Task name</span>
                  <span style={{ fontWeight:600, color:'var(--text-primary)' }}>"{propagateModal.fields.title}"</span>
                </div>
              )}
              {propagateModal.fields.priority && (
                <div style={{ display:'flex', alignItems:'center', gap:8, fontSize:12,
                  padding:'7px 12px', borderRadius:8, background:'var(--surface-subtle)',
                  border:'1px solid var(--border)' }}>
                  <span style={{ color:'var(--text-muted)', width:110 }}>Priority</span>
                  <span style={{ fontWeight:600, color:'var(--text-primary)', textTransform:'capitalize' }}>{propagateModal.fields.priority}</span>
                </div>
              )}
              {propagateModal.fields.due_dates?.map((p, i) => (
                <div key={i} style={{ display:'flex', alignItems:'center', gap:8, fontSize:12,
                  padding:'7px 12px', borderRadius:8, background:'var(--surface-subtle)',
                  border:'1px solid var(--border)' }}>
                  <span style={{ color:'var(--text-muted)', width:110 }}>Due date</span>
                  <span style={{ fontWeight:600, color:'var(--text-primary)' }}>
                    {new Date(p.old + 'T00:00:00').toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' })}
                    {' → '}
                    {new Date(p.new + 'T00:00:00').toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'numeric' })}
                  </span>
                </div>
              ))}
              {propagateModal.fields.attachment_headers && (
                <div style={{ display:'flex', alignItems:'center', gap:8, fontSize:12,
                  padding:'7px 12px', borderRadius:8, background:'var(--surface-subtle)',
                  border:'1px solid var(--border)' }}>
                  <span style={{ color:'var(--text-muted)', width:110 }}>Attachments</span>
                  <span style={{ fontWeight:600, color:'var(--text-primary)' }}>Rename document subtasks</span>
                </div>
              )}
            </div>
            <div style={{ display:'flex', gap:10, justifyContent:'flex-end' }}>
              <button onClick={advancePropagateQueue} disabled={propagating}
                style={{ padding:'8px 18px', borderRadius:8, border:'1px solid var(--border)',
                  background:'var(--surface)', color:'var(--text-secondary)', fontSize:13,
                  cursor:propagating ? 'not-allowed' : 'pointer', fontFamily:'inherit' }}>
                Skip
              </button>
              <button onClick={handlePropagate} disabled={propagating}
                style={{ padding:'8px 20px', borderRadius:8, border:'none',
                  background:'var(--brand)', color:'#fff', fontSize:13, fontWeight:600,
                  cursor:propagating ? 'not-allowed' : 'pointer', fontFamily:'inherit',
                  opacity: propagating ? 0.7 : 1 }}>
                {propagating ? 'Updating…' : 'Yes, update pending tasks'}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  )
}

const thStyle: React.CSSProperties = {
  padding: '8px 10px', fontWeight: 600, fontSize: 12,
  color: 'var(--text-secondary)', textAlign: 'left',
  whiteSpace: 'nowrap', borderBottom: '1px solid var(--border)',
  position: 'sticky', top: 0, zIndex: 3, background: 'var(--surface-alt)',
}
