'use client'
import { useState, useMemo, useRef, useEffect } from 'react'
import { Search, Filter, BarChart2, Download, Calendar } from 'lucide-react'
import { useAutoRefresh } from '@/lib/hooks/useAutoRefresh'
import { usePersistedState, viewPrefKey } from '@/lib/hooks/usePersistedState'
import { MultiPillSelect } from '@/components/filters/MultiPillSelect'
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, Cell, LineChart, Line, Legend, PieChart, Pie } from 'recharts'
import { TaskDetailPanel } from '@/components/tasks/TaskDetailPanel'
import { TruncationNotice } from '@/components/ui/TruncationNotice'
import { isOverdue, fmtDate, localDayStr } from '@/lib/utils/format'
import { isAnnualComplianceTask } from '@/lib/compliance/annualSchedule'
import type { Task } from '@/types'

interface MonTask {
  id: string
  title: string
  description?: string | null
  status: string
  priority: string
  due_date: string | null
  completed_at?: string | null
  updated_at?: string | null
  created_at: string
  is_recurring: boolean
  parent_recurring_id?: string | null
  frequency?: string | null
  next_occurrence_date?: string | null
  estimated_hours?: number | null
  project_id: string | null
  parent_task_id?: string | null
  client_id: string | null
  assignee_id: string | null
  approver_id: string | null
  approval_status: string | null
  approval_required?: boolean
  is_billable?: boolean
  billable_amount?: number | null
  custom_fields?: Record<string, any> | null
  /** Derived in MonitorFetcher from the master task's schedule, never stored.
   *  Null on a non-CA task, and on a CA task with no master task to ask. */
  _ca_annual?: boolean | null
  assignee: { id: string; name: string } | null
  approver: { id: string; name: string } | null
  creator: { id: string; name: string } | null
  client: { id: string; name: string; color: string } | null
  project: { id: string; name: string; color: string } | null
}

interface Props {
  tasks: MonTask[]
  members: { id: string; name: string }[]
  clients: { id: string; name: string; color: string }[]
  currentUserId: string
  userRole: string
  from90: string
  /** Set when either server query hit its row cap — the stats below are partial. */
  truncated?: boolean
  /**
   * How many tasks in scope have no due date.
   *
   * Counted rather than loaded — see MonitorFetcher. Monitor is organised
   * entirely around when work is due, so these were padding the list without
   * being actionable in it. The number is shown so they stay visible.
   */
  undatedCount?: number
}

const STATUS_CONFIG: Record<string, { label: string; color: string; bg: string }> = {
  todo:           { label: 'To do',               color: '#64748b', bg: 'rgba(100,116,139,0.10)' },
  pending_senior: { label: 'Pending from Senior', color: '#d97706', bg: 'rgba(217,119,6,0.10)'   },
  pending_client: { label: 'Pending from Client', color: '#0891b2', bg: 'rgba(8,145,178,0.10)'   },
  in_review:      { label: 'Pending approval',    color: '#7c3aed', bg: 'rgba(124,58,237,0.10)'  },
  completed:      { label: 'Completed',           color: '#16a34a', bg: 'rgba(22,163,74,0.10)'   },
  cancelled:      { label: 'Cancelled',           color: '#94a3b8', bg: 'rgba(148,163,184,0.08)' },
}
const PRIORITY_DOT: Record<string, string> = {
  urgent: '#dc2626', high: '#ea580c', medium: '#ca8a04', low: '#16a34a', none: '#94a3b8',
}

function typeAccent(t: MonTask): string {
  if (t.custom_fields?._ca_compliance) return '#d97706'
  if (isRepeat(t))                     return '#0d9488'
  if (t.project_id)                    return '#7c3aed'
  return '#2563eb'   // blue — one-time (was cyan, too close to recurring teal)
}
function typeBg(t: MonTask): string {
  if (t.custom_fields?._ca_compliance) return 'rgba(234,179,8,0.06)'
  if (isRepeat(t))                     return 'rgba(13,148,136,0.05)'
  if (t.project_id)                    return 'rgba(124,58,237,0.05)'
  return 'rgba(37,99,235,0.05)'
}
/**
 * A task is "Repeat" when it CAME FROM a recurring template, not when it is
 * one. Templates are no longer fetched at all — they are schedule
 * definitions, not work, and their frozen due_date made them read as months
 * overdue while they spawned perfectly on time.
 *
 * Before this, is_recurring was the test, so "Repeat" counted the templates
 * and the actual recurring work was filed under Quick or Project. One
 * definition, used by the label, the type filter and the stats, so the three
 * cannot disagree.
 */
function isRepeat(t: MonTask): boolean {
  return !!t.parent_recurring_id
}

function typeLabel(t: MonTask): string {
  if (t.custom_fields?._ca_compliance) return 'CA'
  if (isRepeat(t))                     return 'Repeat'
  if (t.project_id)                    return 'Project'
  return 'Quick'
}

function todayStr()       { return new Date().toISOString().slice(0, 10) }
function addDays(n: number) { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10) }
function subDays(n: number) { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10) }

const DUE_PRESETS = [
  { value: '1d',  label: 'Due today',  from: () => todayStr(),   to: () => addDays(1)  },
  { value: '3d',  label: 'Due in 3d', from: () => todayStr(),   to: () => addDays(3)  },
  { value: '1w',  label: 'Due in 1w', from: () => todayStr(),   to: () => addDays(7)  },
  { value: '15d', label: 'Due in 15d',from: () => todayStr(),   to: () => addDays(15) },
]
const PAST_PRESETS = [
  { value: 'today', label: 'Today',    from: () => todayStr(),   to: () => todayStr()  },
  { value: '7d',    label: 'Last 7d',  from: () => subDays(7),   to: () => todayStr()  },
  { value: '30d',   label: 'Last 30d', from: () => subDays(30),  to: () => todayStr()  },
  { value: '90d',   label: 'Last 90d', from: () => subDays(90),  to: () => todayStr()  },
]

/** Ceiling on the opt-in subtask fetch. Every row returned is a row rendered —
 *  the list is not virtualised — so this bounds layout cost as much as payload.
 *  Hitting it is surfaced in the toggle label rather than silently truncating. */
const SUBTASK_FETCH_LIMIT = 1000

// Shared dropdown style helper
function selectStyle(active: boolean) {
  return {
    fontSize: 12, padding: '4px 10px', borderRadius: 20, cursor: 'pointer', fontFamily: 'inherit',
    border: active ? '1px solid var(--brand)' : '1px solid var(--border)',
    background: active ? 'rgba(13,148,136,0.08)' : 'var(--surface-subtle)',
    color: active ? 'var(--brand)' : 'var(--text-secondary)',
    fontWeight: active ? 600 : 400,
  } as React.CSSProperties
}

export function MonitorView({ tasks: initialTasks, members, clients, currentUserId, userRole, from90, truncated = false, undatedCount = 0 }: Props) {
  // Drop completed tasks older than 90 days. The fetcher now applies the same
  // cutoff in the database, so this is a redundant safety net rather than the
  // primary filter — kept because it is free and guards against a row slipping
  // through on odd data.
  const [tasks, setTasks] = useState<MonTask[]>(
    initialTasks.filter(t =>
      t.status !== 'completed' || !t.completed_at || t.completed_at.slice(0, 10) >= from90
    )
  )
  const today = todayStr()

  // ── Real-time refresh ──────────────────────────────────────────────────
  // Monitor is server-fetched; without this, changes made by teammates never
  // appear until a manual reload. The hook re-runs the server fetcher silently
  // every 30s (and the moment the tab regains focus); the effect below re-syncs
  // local state whenever fresh server data arrives. Filters live in this
  // component and survive, because a refresh re-renders rather than remounts.
  useAutoRefresh()
  useEffect(() => {
    setTasks(initialTasks.filter(t =>
      t.status !== 'completed' || !t.completed_at || t.completed_at.slice(0, 10) >= from90
    ))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTasks])

  // ── Current-month boundaries + label ────────────────────────────────────
  const _now       = new Date()
  const monthStart = `${_now.getFullYear()}-${String(_now.getMonth() + 1).padStart(2, '0')}-01`
  const _lastDay   = new Date(_now.getFullYear(), _now.getMonth() + 1, 0)
  const monthEnd   = localDayStr(_lastDay)
  const monthLabel = _now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })

  // ── Filter state ──
  // Persisted per user: a filtered Monitor is a saved workspace ("my overdue
  // GST clients"), and losing it to a reload or a sidebar click meant rebuilding
  // the same five selections several times a day. Free-text search stays
  // transient — a search term restored from last week reads as an empty board.
  const pk = (name: string) => viewPrefKey(`monitor_${name}`, currentUserId)
  const isStrArr = (v: unknown) => Array.isArray(v) && v.every(x => typeof x === 'string')
  const isStr    = (v: unknown) => typeof v === 'string'
  const isBool   = (v: unknown) => typeof v === 'boolean'

  const [search,         setSearch]         = useState('')
  const [filterStatus,   setFilterStatus]   = usePersistedState<string[]>(pk('status'), [], isStrArr)
  const [filterPrio,     setFilterPrio]     = usePersistedState<string[]>(pk('prio'),   [], isStrArr)
  const [filterClient,   setFilterClient]   = usePersistedState<string[]>(pk('client'), [], isStrArr)
  const [filterMember,   setFilterMember]   = usePersistedState<string[]>(pk('member'), [], isStrArr)
  const [filterType,     setFilterType]     = usePersistedState<string[]>(pk('type'),   [], isStrArr)
  // ── Date filter state ──
  const [dateOpen,          setDateOpen]          = useState(false)
  const [alignDateRight,    setAlignDateRight]     = useState(false)
  const [duePreset,         setDuePreset]          = usePersistedState<string>(pk('due_preset'),     '', isStr)
  const [dueDateFrom,       setDueDateFrom]        = usePersistedState<string>(pk('due_from'),       '', isStr)
  const [dueDateTo,         setDueDateTo]          = usePersistedState<string>(pk('due_to'),         '', isStr)
  const [createdPreset,     setCreatedPreset]      = usePersistedState<string>(pk('created_preset'), '', isStr)
  const [createdFrom,       setCreatedFrom]        = usePersistedState<string>(pk('created_from'),   '', isStr)
  const [createdTo,         setCreatedTo]          = usePersistedState<string>(pk('created_to'),     '', isStr)
  const [updatedPreset,     setUpdatedPreset]      = usePersistedState<string>(pk('updated_preset'), '', isStr)
  const [updatedFrom,       setUpdatedFrom]        = usePersistedState<string>(pk('updated_from'),   '', isStr)
  const [updatedTo,         setUpdatedTo]          = usePersistedState<string>(pk('updated_to'),     '', isStr)
  const [showCustomDue,     setShowCustomDue]      = usePersistedState<boolean>(pk('custom_due'),     false, isBool)
  const [showCustomCreated, setShowCustomCreated]  = usePersistedState<boolean>(pk('custom_created'), false, isBool)
  const [showCustomUpdated, setShowCustomUpdated]  = usePersistedState<boolean>(pk('custom_updated'), false, isBool)
  const dateRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!dateOpen) return
    function h(e: MouseEvent) {
      if (dateRef.current && !dateRef.current.contains(e.target as Node)) setDateOpen(false)
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [dateOpen])

  // ── Include state ────────────────────────────────────────────────────────
  // Annual compliance tasks are IN by default, so Monitor opens on exactly the
  // board it opened on before this control existed. Unticking strips the
  // once-a-year statutory filings out to leave the day-to-day workload.
  //
  // Note the asymmetry with My Tasks, where ticking Annual shows ONLY the
  // annual filings. There it is a two-way switch on one person's board; here
  // it is an inclusion, because an org-wide overview that opened on nothing but
  // once-a-year filings would be useless.
  //
  // Deliberately NOT persisted, unlike every filter above it. This one can
  // hide an overdue statutory filing, and a preference that survives a reload
  // is a preference somebody forgets is on.
  const [includeAnnual,      setIncludeAnnual]      = useState(true)
  const [includeOpen,        setIncludeOpen]        = useState(false)
  const [alignIncludeRight,  setAlignIncludeRight]  = useState(false)
  const includeRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!includeOpen) return
    function h(e: MouseEvent) {
      if (includeRef.current && !includeRef.current.contains(e.target as Node)) setIncludeOpen(false)
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [includeOpen])

  const hasDateFilter = !!(duePreset || dueDateFrom || createdPreset || createdFrom || updatedPreset || updatedFrom)
  const activeDateLabel = duePreset
    ? DUE_PRESETS.find(p => p.value === duePreset)?.label ?? 'Date'
    : dueDateFrom    ? 'Due: custom'
    : createdPreset  ? `Created: ${PAST_PRESETS.find(p => p.value === createdPreset)?.label ?? ''}`
    : createdFrom    ? 'Created: custom'
    : updatedPreset  ? `Modified: ${PAST_PRESETS.find(p => p.value === updatedPreset)?.label ?? ''}`
    : updatedFrom    ? 'Modified: custom'
    : 'Date'

  // Filters now survive reloads, so there has to be one obvious way back to the
  // full board — otherwise someone returns to a near-empty Monitor tomorrow and
  // reads it as broken data rather than a filter they set yesterday.
  const activeFilterCount =
    (search ? 1 : 0) + filterStatus.length + filterPrio.length +
    filterClient.length + filterMember.length + filterType.length +
    (hasDateFilter ? 1 : 0) +
    // Unticking Annual REMOVES rows, so it is a filter and has to be counted
    // and cleared. Ticking Subtasks adds rows, so it is not and is left alone.
    (includeAnnual ? 0 : 1)

  function clearAllFilters() {
    setSearch('')
    setFilterStatus([]); setFilterPrio([]); setFilterClient([]); setFilterMember([]); setFilterType([])
    setIncludeAnnual(true)
    clearDateFilters()
  }

  function clearDateFilters() {
    setDuePreset(''); setDueDateFrom(''); setDueDateTo(''); setShowCustomDue(false)
    setCreatedPreset(''); setCreatedFrom(''); setCreatedTo(''); setShowCustomCreated(false)
    setUpdatedPreset(''); setUpdatedFrom(''); setUpdatedTo(''); setShowCustomUpdated(false)
  }

  // ── UI state ──
  const [showChart,       setShowChart]       = useState(false)
  const [panelTask,       setPanelTask]       = useState<Task | null>(null)
  const [groupBy,         setGroupBy]         = usePersistedState<'status' | 'assignee' | 'client' | 'type' | 'none'>(
    pk('group_by'), 'status',
    v => v === 'status' || v === 'assignee' || v === 'client' || v === 'type' || v === 'none',
  )
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())

  function toggleGroup(k: string) {
    setCollapsedGroups(prev => { const s = new Set(prev); s.has(k) ? s.delete(k) : s.add(k); return s })
  }

  /**
   * Subtasks are held in their own state (see the toggle above), so a lookup
   * against `tasks` alone found nothing and the click did nothing at all — the
   * rows were visible but dead.
   *
   * A subtask row opens its PARENT. On its own a subtask carries almost no
   * context — no client, no project, and a title that only makes sense next to
   * the task it belongs to — so the parent is what someone tracking progress
   * actually wants to read.
   */
  async function openTask(id: string) {
    // undatedTasks is searched too: those rows are not in `tasks` (the server
    // counts them rather than loading them), so without this a click in the
    // no-due-date panel would be silently ignored — and that panel exists
    // precisely so someone can open a task and give it a date.
    const row = tasks.find(t => t.id === id)
      ?? subtasks.find(t => t.id === id)
      ?? undatedTasks.find(t => t.id === id)
    if (!row) return

    if (!row.parent_task_id) { setPanelTask(row as unknown as Task); return }

    const loadedParent = tasks.find(t => t.id === row.parent_task_id)
    if (loadedParent) { setPanelTask(loadedParent as unknown as Task); return }

    // Parent is outside Monitor's window — it only loads open work plus the
    // last 90 days of completions, so an old parent legitimately will not be
    // in memory. Fetch that one task rather than leaving the click dead.
    try {
      const res  = await fetch(`/api/tasks/${row.parent_task_id}`)
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.data) { setPanelTask(json.data as Task); return }
    } catch { /* fall through */ }

    // Last resort: show the subtask itself. Less useful than the parent, but
    // far better than a row that ignores being clicked.
    setPanelTask(row as unknown as Task)
  }

  // ── Export ──
  async function exportToExcel() {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    wb.creator  = 'upFloat'
    wb.created  = new Date()

    // ── Summary sheet ──
    const summary = wb.addWorksheet('Summary')
    summary.columns = [
      { header: 'Field', key: 'field', width: 22 },
      { header: 'Value', key: 'value', width: 34 },
    ]
    ;[
      ['Exported by',   'upFloat Monitor'],
      ['Export date',   new Date().toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' })],
      ['Total tasks',   visible.length],
      ['Filters active', [
        filterStatus.length  ? `Status: ${filterStatus.map(s => STATUS_CONFIG[s]?.label ?? s).join(', ')}`   : '',
        filterPrio.length    ? `Priority: ${filterPrio.join(', ')}`  : '',
        filterClient.length  ? `Client: ${filterClient.length} selected` : '',
        filterMember.length  ? `Member: ${filterMember.length} selected` : '',
        filterType.length    ? `Type: ${filterType.join(', ')}`          : '',
        search               ? `Search: "${search}"`                     : '',
      ].filter(Boolean).join(' | ') || 'None'],
    ].forEach(([f, v]) => summary.addRow({ field: f, value: v }))

    // Style summary header
    const sh = summary.getRow(1)
    sh.font      = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 }
    sh.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } }
    sh.alignment = { vertical: 'middle', horizontal: 'left' }
    sh.height    = 20

    // ── Tasks sheet ──
    const ws = wb.addWorksheet('Tasks')
    ws.columns = [
      { header: 'Title',    key: 'title',    width: 42 },
      { header: 'Status',   key: 'status',   width: 18 },
      { header: 'Priority', key: 'priority', width: 13 },
      { header: 'Type',     key: 'type',     width: 14 },
      { header: 'Assignee', key: 'assignee', width: 22 },
      { header: 'Client',   key: 'client',   width: 22 },
      { header: 'Project',  key: 'project',  width: 22 },
      { header: 'Due Date', key: 'due',      width: 14 },
      { header: 'Created',  key: 'created',  width: 14 },
      { header: 'Updated',  key: 'updated',  width: 14 },
    ]

    const fmtD = (iso: string | null | undefined) => {
      if (!iso) return ''
      const d = new Date(iso)
      return isNaN(d.getTime()) ? iso.slice(0, 10) : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    }
    const capFirst = (s: string) => s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ') : ''

    visible.forEach(t => {
      ws.addRow({
        title:    t.title ?? '',
        status:   STATUS_CONFIG[t.status]?.label ?? capFirst(t.status),
        priority: capFirst(t.priority),
        type:     typeLabel(t),
        assignee: t.assignee?.name ?? '—',
        client:   t.client?.name   ?? '—',
        project:  t.project?.name  ?? '—',
        due:      fmtD(t.due_date),
        created:  fmtD(t.created_at),
        updated:  fmtD(t.updated_at ?? t.created_at),
      })
    })

    // Style header row
    const hdr = ws.getRow(1)
    hdr.font      = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 }
    hdr.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } }
    hdr.alignment = { vertical: 'middle', horizontal: 'center' }
    hdr.height    = 22
    hdr.border    = {
      bottom: { style: 'medium', color: { argb: 'FF2563EB' } },
    }

    // Alternating row colour + centre-align data columns
    ws.eachRow((row, rn) => {
      if (rn === 1) return
      row.height = 18
      row.eachCell(cell => {
        cell.alignment = { vertical: 'middle', wrapText: false }
        if (rn % 2 === 0) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F4FF' } }
        }
      })
    })

    // Freeze top row
    ws.views = [{ state: 'frozen', ySplit: 1 }]

    // Auto-filter on header row
    ws.autoFilter = { from: 'A1', to: 'J1' }

    // Download
    const buffer = await wb.xlsx.writeBuffer()
    const blob   = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
    const url    = URL.createObjectURL(blob)
    const a      = document.createElement('a')
    a.href = url; a.download = `upfloat_monitor_${today}.xlsx`; a.click()
    URL.revokeObjectURL(url)
  }

  function exportToCSV() {
    const fmtD = (iso: string | null | undefined) => iso ? iso.slice(0, 10) : ''
    const capFirst = (s: string) => s ? s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ') : ''
    const escape   = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const header   = ['Title', 'Status', 'Priority', 'Type', 'Assignee', 'Client', 'Project', 'Due Date', 'Created', 'Updated']
    const rows     = visible.map(t => [
      t.title ?? '',
      STATUS_CONFIG[t.status]?.label ?? capFirst(t.status),
      capFirst(t.priority),
      typeLabel(t),
      t.assignee?.name ?? '',
      t.client?.name   ?? '',
      t.project?.name  ?? '',
      fmtD(t.due_date),
      fmtD(t.created_at),
      fmtD(t.updated_at ?? t.created_at),
    ])
    const csv  = [header, ...rows].map(r => r.map(escape).join(',')).join('\n')
    const blob = new Blob([csv], { type: 'text/csv' })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href = url; a.download = `upfloat_monitor_${today}.csv`; a.click()
    URL.revokeObjectURL(url)
  }

  // ── Optional subtasks ────────────────────────────────────────────────────
  // MonitorFetcher deliberately queries `parent_task_id IS NULL` — pulling every
  // subtask in the org into the server payload would multiply the page weight
  // for something most sessions never look at. This is the opt-in: one extra
  // request, made the first time it is switched on, held in its own state.
  //
  // Its own state matters. The auto-refresh re-syncs `tasks` from the server
  // prop every 30 seconds, so anything merged into `tasks` would silently
  // vanish on the next tick.
  //
  // NOT persisted between visits, unlike the filters. The whole point is that
  // the page always opens light; a remembered "on" would defeat that.
  const [showSubtasks,    setShowSubtasks]    = useState(false)
  const [subtasks,        setSubtasks]        = useState<MonTask[]>([])
  const [subtasksLoading, setSubtasksLoading] = useState(false)
  const [subtasksLoaded,  setSubtasksLoaded]  = useState(false)
  const [subtaskError,    setSubtaskError]    = useState('')

  // Guarded by a ref, NOT by state in the dependency array.
  //
  // The first version listed subtasksLoading in its deps while also setting it:
  // ticking the box set loading=true, the dep change re-ran the effect, the
  // cleanup of the first run marked its own fetch cancelled, and the response
  // was then discarded — including the call that would have cleared the loading
  // flag. The checkbox sat on "Loading subtasks…" for ever. A ref cannot
  // retrigger the effect, so the fetch runs exactly once.
  const subtaskFetchStarted = useRef(false)
  // No-due-date panel: counted on the server, loaded here only when opened.
  const [showUndated,    setShowUndated]    = useState(false)
  const [undatedTasks,   setUndatedTasks]   = useState<MonTask[]>([])
  const [undatedLoading, setUndatedLoading] = useState(false)
  const [undatedError,   setUndatedError]   = useState('')
  const undatedFetchStarted = useRef(false)
  const mountedRef          = useRef(true)
  useEffect(() => () => { mountedRef.current = false }, [])

  useEffect(() => {
    if (!showSubtasks || subtaskFetchStarted.current) return
    subtaskFetchStarted.current = true
    setSubtasksLoading(true); setSubtaskError('')

    // Bounded on purpose. The list is not virtualised, so every row returned is
    // a row rendered — an unbounded fetch could load fine and then lock the
    // browser laying it out, which looks identical to the page hanging.
    fetch(`/api/tasks?subtasks_only=true&limit=${SUBTASK_FETCH_LIMIT}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then((json: { data?: any[] }) => {
        if (!mountedRef.current) return
        const memberById: Record<string, { id: string; name: string }> = {}
        members.forEach(m => { memberById[m.id] = m })
        const clientById: Record<string, { id: string; name: string; color: string }> = {}
        clients.forEach(c => { clientById[c.id] = c })
        setSubtasks((json.data ?? []).map((t: any) => ({
          ...t,
          // Left undefined rather than null so the detail panel fetches the
          // real description instead of showing a blank one.
          assignee: t.assignee_id ? (memberById[t.assignee_id] ?? null) : null,
          client:    t.client_id   ? (clientById[t.client_id]   ?? null) : null,
          project:   null, approver: null, creator: null,
        })) as MonTask[])
        setSubtasksLoaded(true)
      })
      .catch(() => {
        if (!mountedRef.current) return
        setSubtaskError('Could not load subtasks — untick and try again')
        // Allow a retry: without this the ref would block every later attempt.
        subtaskFetchStarted.current = false
      })
      .finally(() => { if (mountedRef.current) setSubtasksLoading(false) })
  // members/clients are read from the closure; re-running on their identity is
  // what made this loop in the first place.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showSubtasks])

  /**
   * Tasks with no due date, fetched only when an admin asks for them.
   *
   * Same shape as the subtask load above, and for the same reason: Monitor's
   * default payload stays small, and work that cannot be placed on a calendar
   * does not clutter a view organised entirely around dates. The difference
   * is that these are shown in order to be FIXED — an admin opens them to set
   * dates, which is the only way they ever become trackable.
   */
  useEffect(() => {
    if (!showUndated || undatedFetchStarted.current) return
    undatedFetchStarted.current = true
    setUndatedLoading(true); setUndatedError('')

    fetch(`/api/tasks?no_due_date=true&top_level=true&exclude_recurring=true&limit=${SUBTASK_FETCH_LIMIT}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error(String(r.status))))
      .then((json: { data?: any[] }) => {
        if (!mountedRef.current) return
        const memberById: Record<string, { id: string; name: string }> = {}
        members.forEach(m => { memberById[m.id] = m })
        const clientById: Record<string, { id: string; name: string; color: string }> = {}
        clients.forEach(c => { clientById[c.id] = c })
        setUndatedTasks((json.data ?? [])
          // Completed and cancelled work needs no due date, so showing it here
          // would pad a list whose whole purpose is "these need a date".
          .filter((t: any) => !['completed', 'cancelled'].includes(t.status))
          .map((t: any) => ({
            ...t,
            assignee: t.assignee_id ? (memberById[t.assignee_id] ?? null) : null,
            client:   t.client_id   ? (clientById[t.client_id]   ?? null) : null,
            project:  null, approver: null, creator: null,
          })) as MonTask[])
      })
      .catch(() => {
        if (!mountedRef.current) return
        setUndatedError('Could not load these — close and try again')
        undatedFetchStarted.current = false
      })
      .finally(() => { if (mountedRef.current) setUndatedLoading(false) })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showUndated])

  // ── Filtering ──
  const visible = useMemo(() => {
    // Subtasks join the browsable LIST only. They are deliberately kept out of
    // the stat tiles, trend chart and ageing figures below, which all read
    // `tasks` directly: folding subtasks into those would change what every
    // headline number means and break comparison with any figure quoted before
    // today.
    //
    // Undated tasks are kept out of BOTH. They are shown in their own panel,
    // because mixing them into a list sorted and filtered by due date is what
    // made them impossible to track in the first place.
    const source = showSubtasks ? [...tasks, ...subtasks] : tasks
    return source.filter(t => {
      if (search) {
        const q = search.toLowerCase()
        const hit = t.title.toLowerCase().includes(q) ||
          (t.client?.name.toLowerCase().includes(q) ?? false) ||
          (t.assignee?.name.toLowerCase().includes(q) ?? false)
        if (!hit) return false
      }
      if (filterStatus.length > 0  && !filterStatus.includes(t.status))       return false
      if (filterPrio.length > 0    && !filterPrio.includes(t.priority))      return false
      if (filterClient.length > 0  && !filterClient.includes(t.client_id ?? '')) return false
      if (filterMember.length > 0  && !filterMember.includes(t.assignee_id ?? '')) return false
      if (filterType.length > 0) {
        const isCA        = !!t.custom_fields?._ca_compliance
        const isRecurring = isRepeat(t) && !isCA
        const isProject   = !!t.project_id && !isRepeat(t) && !isCA
        const isQuick     = !t.project_id && !isRepeat(t) && !isCA
        const typeMatch   = filterType.some(type =>
          (type === 'ca' && isCA) || (type === 'recurring' && isRecurring) ||
          (type === 'project' && isProject) || (type === 'quick' && isQuick)
        )
        if (!typeMatch) return false
      }
      // Annual compliance filings, when they have been switched off. The
      // predicate is strict about `_ca_annual === true`, so a CA task whose
      // cadence could not be read stays on the board rather than vanishing.
      //
      // That strictness also covers the on-demand subtasks: they arrive from
      // /api/tasks, which does not derive `_ca_annual`, so a subtask of an
      // annual filing is never hidden here even when its parent is. Erring
      // towards showing a statutory step is the right way round to be wrong.
      if (!includeAnnual && isAnnualComplianceTask(t)) return false
      // Due date range
      if (dueDateFrom && (!t.due_date || t.due_date < dueDateFrom)) return false
      if (dueDateTo   && (!t.due_date || t.due_date > dueDateTo))   return false
      // Created date range
      const createdDate = t.created_at?.slice(0, 10) ?? ''
      if (createdFrom && createdDate < createdFrom) return false
      if (createdTo   && createdDate > createdTo)   return false
      // Modified date range
      const updatedDate = (t.updated_at ?? t.created_at)?.slice(0, 10) ?? ''
      if (updatedFrom && updatedDate < updatedFrom) return false
      if (updatedTo   && updatedDate > updatedTo)   return false
      return true
    })
  }, [tasks, subtasks, showSubtasks, includeAnnual, search, filterStatus, filterPrio, filterClient, filterMember, filterType.join(','),
      dueDateFrom, dueDateTo, createdFrom, createdTo, updatedFrom, updatedTo])

  // ── Current-month task slice ──────────────────────────────────────────────
  const monthTasks = useMemo(
    () => tasks.filter(t => !!t.due_date && t.due_date >= monthStart && t.due_date <= monthEnd),
    [tasks, monthStart, monthEnd],
  )

  // ── Stats ─────────────────────────────────────────────────────────────────
  // Default: tasks due in the current month (clean, predictable baseline).
  // When any filter is active: switches to the filtered visible set so the KPI
  // numbers stay in sync with whatever the user is looking at.
  // All four status buckets (todo + inReview + completed + cancelled) sum to total.
  // Overdue and Unassigned are subsets of the above (annotation stats).
  const hasFilters = !!(search || filterStatus.length || filterPrio.length || filterClient.length ||
    filterMember.length || filterType.length || duePreset || dueDateFrom ||
    createdPreset || createdFrom || updatedPreset || updatedFrom || !includeAnnual)

  const stats = useMemo(() => {
    // Subtasks are stripped back out here. `visible` carries them when the
    // toggle is on, and with any filter active these tiles read from `visible`
    // — so without this line switching subtasks on would quietly inflate every
    // headline number and make today's figures incomparable with any quoted
    // before. Subtasks are for reading the list, not for restating the KPIs.
    const m = (hasFilters ? visible : monthTasks).filter(t => !t.parent_task_id)
    return {
      total:      m.length,
      todo:       m.filter(t => t.status === 'todo').length,
      pendingSenior: m.filter(t => t.status === 'pending_senior').length,
      pendingClient: m.filter(t => t.status === 'pending_client').length,
      inReview:   m.filter(t => t.status === 'in_review').length,
      completed:  m.filter(t => t.status === 'completed').length,
      cancelled:  m.filter(t => t.status === 'cancelled').length,
      overdue:    m.filter(t => t.due_date! < today && !['completed', 'cancelled'].includes(t.status)).length,
      ca:         m.filter(t => !!t.custom_fields?._ca_compliance).length,
      recurring:  m.filter(isRepeat).length,
      unassigned: m.filter(t => !t.assignee_id && !['completed', 'cancelled'].includes(t.status)).length,
    }
  }, [hasFilters, visible, monthTasks, today])

  // ── Trend data (last 14 days, derived from full task list) ──
  const trendData = useMemo(() => {
    const DAYS = 14
    const result = []
    for (let i = DAYS - 1; i >= 0; i--) {
      const d = new Date()
      d.setDate(d.getDate() - i)
      const dateStr = localDayStr(d)
      const label   = d.toLocaleDateString('en-IN', { month: 'short', day: 'numeric' })
      result.push({
        date:      label,
        created:   tasks.filter(t => t.created_at?.slice(0, 10) === dateStr).length,
        completed: tasks.filter(t => t.completed_at?.slice(0, 10) === dateStr).length,
      })
    }
    return result
  }, [tasks])

  // ── Priority distribution (donut) ──
  const priorityData = useMemo(() => {
    const counts: Record<string, number> = { urgent: 0, high: 0, medium: 0, low: 0, none: 0 }
    visible.forEach(t => { if (t.priority in counts) counts[t.priority]++ })
    return [
      { name: 'Urgent', value: counts.urgent, fill: '#dc2626' },
      { name: 'High',   value: counts.high,   fill: '#ea580c' },
      { name: 'Medium', value: counts.medium, fill: '#ca8a04' },
      { name: 'Low',    value: counts.low,    fill: '#16a34a' },
      { name: 'None',   value: counts.none,   fill: '#94a3b8' },
    ].filter(d => d.value > 0)
  }, [visible])

  // ── Overdue aging ──
  const overdueAging = useMemo(() => {
    const overdue = visible.filter(t =>
      t.due_date && t.due_date < today && !['completed', 'cancelled'].includes(t.status)
    )
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0
    overdue.forEach(t => {
      const days = Math.floor((Date.now() - new Date(t.due_date!).getTime()) / 86400000)
      if (days < 3) b0++
      else if (days < 7) b1++
      else if (days < 14) b2++
      else b3++
    })
    return [
      { name: '< 3 days',  value: b0, fill: '#fca5a5' },
      { name: '3–7 days',  value: b1, fill: '#f87171' },
      { name: '1–2 weeks', value: b2, fill: '#ef4444' },
      { name: '> 2 weeks', value: b3, fill: '#b91c1c' },
    ]
  }, [visible, today])

  // ── Grouping ──
  const groups = useMemo<{ key: string; label: string; color: string; tasks: MonTask[] }[]>(() => {
    if (groupBy === 'none') return [{ key: 'all', label: 'All tasks', color: 'var(--brand)', tasks: visible }]
    if (groupBy === 'status') {
      // Derived from STATUS_CONFIG rather than listed by hand: a status missing
      // from this array is not grouped and its tasks vanish from the view
      // entirely, which is what happened to the two waiting statuses.
      return (Object.keys(STATUS_CONFIG) as string[])
        .map(s => ({ key: s, label: STATUS_CONFIG[s]?.label ?? s, color: STATUS_CONFIG[s]?.color ?? '#94a3b8', tasks: visible.filter(t => t.status === s) }))
        .filter(g => g.tasks.length > 0)
    }
    if (groupBy === 'assignee') {
      const map: Record<string, MonTask[]> = {}
      visible.forEach(t => { const k = t.assignee?.name ?? '⊘ Unassigned'; (map[k] ??= []).push(t) })
      return Object.entries(map).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, ts]) => ({ key: k, label: k, color: '#0d9488', tasks: ts }))
    }
    if (groupBy === 'client') {
      const map: Record<string, MonTask[]> = {}
      visible.forEach(t => { const k = t.client?.name ?? '⊘ No client'; (map[k] ??= []).push(t) })
      return Object.entries(map).sort(([a], [b]) => a.localeCompare(b))
        .map(([k, ts]) => ({ key: k, label: k, color: ts[0]?.client?.color ?? '#94a3b8', tasks: ts }))
    }
    if (groupBy === 'type') {
      return [
        { key: 'ca',        label: 'CA Compliance', color: '#d97706', tasks: visible.filter(t => t.custom_fields?._ca_compliance) },
        { key: 'recurring', label: 'Repeat tasks',  color: '#0d9488', tasks: visible.filter(t => isRepeat(t) && !t.custom_fields?._ca_compliance) },
        { key: 'project',   label: 'Project tasks', color: '#7c3aed', tasks: visible.filter(t => !!t.project_id && !isRepeat(t) && !t.custom_fields?._ca_compliance) },
        { key: 'quick',     label: 'Quick tasks',   color: '#2563eb', tasks: visible.filter(t => !t.project_id && !isRepeat(t) && !t.custom_fields?._ca_compliance) },
      ].filter(g => g.tasks.length > 0)
    }
    return [{ key: 'all', label: 'All tasks', color: 'var(--brand)', tasks: visible }]
  }, [visible, groupBy])

  const activeFilters = [
    search, filterStatus.length > 0, filterPrio.length > 0, filterClient.length > 0,
    filterMember.length > 0, filterType.length > 0,
    duePreset || dueDateFrom, createdPreset || createdFrom, updatedPreset || updatedFrom,
  ].filter(Boolean).length

  function clearFilters() {
    setSearch(''); setFilterStatus([]); setFilterPrio([]); setFilterClient([])
    setFilterMember([]); setFilterType([])
    clearDateFilters()
  }

  return (
    <div className="page-container" style={{ display: 'flex', flexDirection: 'column', gap: 0, padding: 0, overflow: 'hidden', height: '100%' }}>

      {/* ── Page header ── */}
      <div style={{ padding: '18px 24px 14px', borderBottom: '1px solid var(--border)', background: 'var(--surface)', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
          <div style={{ width: 36, height: 36, borderRadius: 10, background: 'rgba(13,148,136,0.12)',
            border: '1px solid rgba(13,148,136,0.25)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <BarChart2 style={{ width: 18, height: 18, color: '#0d9488' }}/>
          </div>
          <div style={{ flex: 1 }}>
            <h1 style={{ fontSize: 18, fontWeight: 800, color: 'var(--text-primary)', margin: 0 }}>Monitor</h1>
            <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>
              {['owner', 'admin'].includes(userRole)
                ? 'Full view of all tasks — click any task to edit or complete it'
                : 'Read-only view of all tasks across the organisation'}
            </p>
          </div>
          {/* Chart toggle */}
          <button onClick={() => setShowChart(v => !v)}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 14px', borderRadius: 20,
              border: showChart ? '1px solid var(--brand)' : '1px solid var(--border)',
              background: showChart ? 'rgba(13,148,136,0.1)' : 'var(--surface-subtle)',
              color: showChart ? 'var(--brand)' : 'var(--text-secondary)',
              fontSize: 12, fontWeight: showChart ? 600 : 400, cursor: 'pointer', fontFamily: 'inherit' }}>
            <BarChart2 style={{ width: 13, height: 13 }}/>
            {showChart ? 'Hide chart' : 'Show chart'}
          </button>
          {/* Export */}
          <button onClick={exportToCSV}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 14px', borderRadius: 20,
              border: '1px solid var(--border)', background: 'var(--surface-subtle)',
              color: 'var(--text-secondary)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
            <Download style={{ width: 13, height: 13 }}/> Export CSV
          </button>
          <button onClick={exportToExcel}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 14px', borderRadius: 20,
              border: '1px solid var(--brand)', background: 'rgba(13,148,136,0.1)',
              color: 'var(--brand)', fontSize: 12, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
            <Download style={{ width: 13, height: 13 }}/> Export Excel
          </button>
        </div>

        {/* Warn before the stats, so a partial count is never read as complete */}
        {truncated && (
          <div style={{ borderRadius: 8, overflow: 'hidden', marginBottom: 4 }}>
            <TruncationNotice
              shown={tasks.length}
              cap={0}
              noun="tasks"
              hint="Filter by client, assignee or date to see the rest."
            />
          </div>
        )}

        {/* Tasks with no due date.
            Deliberately not in the list: Monitor is organised around when
            work is due, so a dateless task has no row that means anything
            here — it cannot be overdue, cannot fall in a month, and cannot
            appear in the trend. Shown as a count with one click through to
            the task list filtered to them, which is where a date can
            actually be set. */}
        {undatedCount > 0 && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
            background: 'var(--surface-alt)', border: '1px solid var(--border)',
            borderRadius: 8, padding: '7px 12px', marginBottom: 4,
          }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              <strong style={{ color: 'var(--text-primary)' }}>{undatedCount}</strong>
              {' '}task{undatedCount !== 1 ? 's have' : ' has'} no due date, so {undatedCount !== 1 ? 'they are' : 'it is'} not counted above.
            </span>
            <button onClick={() => setShowUndated(v => !v)}
              style={{
                background: 'none', border: 'none', padding: 0, cursor: 'pointer',
                fontSize: 12, fontWeight: 700, color: 'var(--brand)', fontFamily: 'inherit',
              }}>
              {showUndated ? 'Hide' : 'Show them'} {showUndated ? '↑' : '↓'}
            </button>
          </div>
        )}

        {/* The no-due-date list. Loaded on demand, and shown for one purpose:
            giving a date to work that has none. Clicking a row opens the same
            detail panel as everywhere else, which is where the date is set. */}
        {showUndated && (
          <div style={{
            border: '1px solid var(--border)', borderRadius: 8,
            marginBottom: 6, overflow: 'hidden',
          }}>
            {undatedLoading && (
              <p style={{ margin: 0, padding: '12px 14px', fontSize: 12, color: 'var(--text-muted)' }}>
                Loading…
              </p>
            )}
            {undatedError && (
              <p style={{ margin: 0, padding: '12px 14px', fontSize: 12, color: '#dc2626' }}>
                {undatedError}
              </p>
            )}
            {!undatedLoading && !undatedError && undatedTasks.length === 0 && (
              <p style={{ margin: 0, padding: '12px 14px', fontSize: 12, color: 'var(--text-muted)' }}>
                Nothing open without a date.
              </p>
            )}
            {/* States its own count. The banner's number is org-wide; this
                list is scoped to what the viewer may see, so for a member
                without full visibility the two can legitimately differ and
                saying so is better than looking broken. */}
            {!undatedLoading && !undatedError && undatedTasks.length > 0 && (
              <p style={{
                margin: 0, padding: '7px 14px', fontSize: 11, fontWeight: 700,
                color: 'var(--text-muted)', letterSpacing: '0.04em', textTransform: 'uppercase',
                background: 'var(--surface-subtle)',
              }}>
                {undatedTasks.length} task{undatedTasks.length !== 1 ? 's' : ''} needing a date
                {undatedTasks.length !== undatedCount && ` · ${undatedCount} across the firm`}
              </p>
            )}
            {undatedTasks.map(t => (
              <button key={t.id} onClick={() => void openTask(t.id)}
                style={{
                  display: 'flex', alignItems: 'center', gap: 10, width: '100%',
                  textAlign: 'left', padding: '8px 14px', cursor: 'pointer',
                  background: 'none', border: 'none',
                  borderTop: '1px solid var(--border)', fontFamily: 'inherit',
                }}>
                <span style={{ flex: 1, fontSize: 12.5, color: 'var(--text-primary)' }}>{t.title}</span>
                {t.client && (
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t.client.name}</span>
                )}
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {t.assignee?.name ?? 'Unassigned'}
                </span>
                <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--brand)' }}>Set date →</span>
              </button>
            ))}
          </div>
        )}

        {/* ── Stats bar ── */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {/* Month label */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.07em' }}>
              {monthLabel}
            </span>
            <span style={{ fontSize: 10, color: 'var(--text-muted)', opacity: 0.5 }}>{hasFilters ? '· filtered view' : '· tasks due this month'}</span>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {/* ── Status counts — these always sum to Total ── */}
            {[
              { label: 'Total',     value: stats.total,     color: '#0d9488', bg: 'rgba(13,148,136,0.1)',  border: 'rgba(13,148,136,0.25)' },
              { label: 'To do',     value: stats.todo,      color: '#64748b', bg: 'var(--surface-subtle)', border: 'var(--border)'         },
              { label: 'Pend. Senior', value: stats.pendingSenior, color: '#d97706', bg: 'rgba(217,119,6,0.08)', border: 'rgba(217,119,6,0.25)' },
              { label: 'Pend. Client', value: stats.pendingClient, color: '#0891b2', bg: 'rgba(8,145,178,0.08)', border: 'rgba(8,145,178,0.25)' },
              { label: 'In review', value: stats.inReview,  color: '#7c3aed', bg: 'rgba(124,58,237,0.08)', border: 'rgba(124,58,237,0.25)' },
              { label: 'Completed', value: stats.completed, color: '#16a34a', bg: 'rgba(22,163,74,0.08)',  border: 'rgba(22,163,74,0.25)'  },
              { label: 'Cancelled', value: stats.cancelled, color: '#94a3b8', bg: 'var(--surface-subtle)', border: 'var(--border)'         },
            ].map(s => (
              <div key={s.label} style={{ padding: '6px 12px', borderRadius: 8, background: s.bg, border: `1px solid ${s.border}` }}>
                <span style={{ fontSize: 16, fontWeight: 800, color: s.color, display: 'block', lineHeight: 1 }}>{s.value}</span>
                <span style={{ fontSize: 10, color: 'var(--text-muted)', display: 'block', marginTop: 1 }}>{s.label}</span>
              </div>
            ))}

            {/* Thin divider */}
            <div style={{ width: 1, height: 36, background: 'var(--border)', flexShrink: 0 }}/>

            {/* ── Annotation stats (subsets — not expected to sum to Total) ── */}
            {[
              { label: 'Overdue',    value: stats.overdue,    color: stats.overdue > 0    ? '#dc2626' : '#94a3b8', bg: stats.overdue > 0    ? 'rgba(220,38,38,0.08)'  : 'var(--surface-subtle)', border: stats.overdue > 0    ? 'rgba(220,38,38,0.25)'  : 'var(--border)' },
              { label: 'Unassigned', value: stats.unassigned, color: stats.unassigned > 0 ? '#d97706' : '#94a3b8', bg: stats.unassigned > 0 ? 'rgba(234,179,8,0.08)'  : 'var(--surface-subtle)', border: stats.unassigned > 0 ? 'rgba(234,179,8,0.25)'  : 'var(--border)' },
              { label: 'CA',         value: stats.ca,         color: '#d97706',                                    bg: 'rgba(234,179,8,0.08)',                           border: 'rgba(234,179,8,0.25)'                                                              },
            ].map(s => (
              <div key={s.label} style={{ padding: '6px 12px', borderRadius: 8, background: s.bg, border: `1px solid ${s.border}` }}>
                <span style={{ fontSize: 16, fontWeight: 800, color: s.color, display: 'block', lineHeight: 1 }}>{s.value}</span>
                <span style={{ fontSize: 10, color: 'var(--text-muted)', display: 'block', marginTop: 1 }}>{s.label}</span>
              </div>
            ))}
          </div>
        </div>

        {/* ── Chart (collapsible) ── */}
        {showChart && (
          <div style={{ marginTop: 16, padding: '12px 0 4px', borderTop: '1px solid var(--border-light)', maxHeight: 420, overflowY: 'auto' }}>

            {/* ── Distribution bar charts ── */}
            <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Task distribution</p>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
              <div>
                <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>By status</p>
                <ResponsiveContainer width="100%" height={140}>
                  <BarChart data={[
                    { name: 'To do',     value: stats.todo,      fill: '#64748b' },
                    { name: 'Pend. Senior', value: stats.pendingSenior, fill: '#d97706' },
                    { name: 'Pend. Client', value: stats.pendingClient, fill: '#0891b2' },
                    { name: 'In review', value: stats.inReview,  fill: '#7c3aed' },
                    { name: 'Completed', value: stats.completed, fill: '#16a34a' },
                  ]} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                    <XAxis dataKey="name" tick={{ fontSize: 9 }} interval={0} angle={-20} textAnchor="end" height={32}/>
                    <YAxis tick={{ fontSize: 9 }} allowDecimals={false}/>
                    <Tooltip contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 6 }}/>
                    <Bar dataKey="value" radius={[3, 3, 0, 0]}>
                      {[{ fill: '#64748b' }, { fill: '#2563eb' }, { fill: '#7c3aed' }, { fill: '#16a34a' }]
                        .map((e, i) => <Cell key={i} fill={e.fill}/>)}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
              <div>
                <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>By type</p>
                <ResponsiveContainer width="100%" height={140}>
                  <BarChart data={[
                    { name: 'CA',      value: stats.ca,        fill: '#d97706' },
                    { name: 'Repeat',  value: stats.recurring, fill: '#0d9488' },
                    { name: 'Project', value: (hasFilters ? visible : monthTasks).filter(t => !!t.project_id && !isRepeat(t) && !t.custom_fields?._ca_compliance).length, fill: '#7c3aed' },
                    { name: 'Quick',   value: (hasFilters ? visible : monthTasks).filter(t => !t.project_id && !isRepeat(t) && !t.custom_fields?._ca_compliance).length,  fill: '#2563eb' },
                    { name: 'Overdue', value: stats.overdue,   fill: '#dc2626' },
                  ]} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                    <XAxis dataKey="name" tick={{ fontSize: 9 }}/>
                    <YAxis tick={{ fontSize: 9 }} allowDecimals={false}/>
                    <Tooltip contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 6 }}/>
                    <Bar dataKey="value" radius={[3, 3, 0, 0]}>
                      {[{ fill: '#d97706' }, { fill: '#0d9488' }, { fill: '#7c3aed' }, { fill: '#2563eb' }, { fill: '#dc2626' }]
                        .map((e, i) => <Cell key={i} fill={e.fill}/>)}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>

            {/* ── Priority distribution donut + Overdue aging ── */}
            <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--border-light)' }}>
              <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Advanced analytics</p>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>

                {/* Priority donut */}
                <div>
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Priority distribution</p>
                  {priorityData.length === 0 ? (
                    <p style={{ fontSize: 11, color: 'var(--text-muted)', padding: '32px 0', textAlign: 'center' }}>No tasks match current filters</p>
                  ) : (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <ResponsiveContainer width={120} height={120}>
                        <PieChart>
                          <Pie data={priorityData} cx="50%" cy="50%" innerRadius={34} outerRadius={54} dataKey="value" paddingAngle={2} startAngle={90} endAngle={-270}>
                            {priorityData.map((entry, i) => <Cell key={i} fill={entry.fill}/>)}
                          </Pie>
                          <Tooltip contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 6 }} formatter={(v: number) => [v, 'tasks']}/>
                        </PieChart>
                      </ResponsiveContainer>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {priorityData.map(d => (
                          <div key={d.name} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                            <div style={{ width: 8, height: 8, borderRadius: 2, background: d.fill, flexShrink: 0 }}/>
                            <span style={{ fontSize: 10, color: 'var(--text-muted)', minWidth: 44 }}>{d.name}</span>
                            <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-primary)' }}>{d.value}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Overdue aging */}
                <div>
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>
                    Overdue aging
                    <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: '#dc2626' }}>
                      {overdueAging.reduce((s, b) => s + b.value, 0)} overdue
                    </span>
                  </p>
                  <ResponsiveContainer width="100%" height={120}>
                    <BarChart data={overdueAging} margin={{ top: 0, right: 0, left: -20, bottom: 0 }}>
                      <XAxis dataKey="name" tick={{ fontSize: 9 }} interval={0}/>
                      <YAxis tick={{ fontSize: 9 }} allowDecimals={false}/>
                      <Tooltip contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 6 }} formatter={(v: number) => [v, 'tasks']}/>
                      <Bar dataKey="value" radius={[3, 3, 0, 0]}>
                        {overdueAging.map((e, i) => <Cell key={i} fill={e.fill}/>)}
                      </Bar>
                    </BarChart>
                  </ResponsiveContainer>
                </div>

              </div>
            </div>

            {/* ── Activity trend line graphs (last 14 days) ── */}
            <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--border-light)' }}>
              <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.05em' }}>Activity trends — last 14 days</p>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>

                {/* Tasks created per day */}
                <div>
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Tasks created</p>
                  <ResponsiveContainer width="100%" height={150}>
                    <LineChart data={trendData} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                      <XAxis dataKey="date" tick={{ fontSize: 8 }} interval={1} angle={-30} textAnchor="end" height={36}/>
                      <YAxis tick={{ fontSize: 9 }} allowDecimals={false}/>
                      <Tooltip
                        contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 8 }}
                        formatter={(v: number) => [v, 'Created']}
                      />
                      <Line
                        type="monotone" dataKey="created" stroke="#0d9488" strokeWidth={2}
                        dot={{ r: 3, fill: '#0d9488', strokeWidth: 0 }}
                        activeDot={{ r: 5 }}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>

                {/* Tasks completed per day */}
                <div>
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Tasks completed</p>
                  <ResponsiveContainer width="100%" height={150}>
                    <LineChart data={trendData} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                      <XAxis dataKey="date" tick={{ fontSize: 8 }} interval={1} angle={-30} textAnchor="end" height={36}/>
                      <YAxis tick={{ fontSize: 9 }} allowDecimals={false}/>
                      <Tooltip
                        contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 8 }}
                        formatter={(v: number) => [v, 'Completed']}
                      />
                      <Line
                        type="monotone" dataKey="completed" stroke="#16a34a" strokeWidth={2}
                        dot={{ r: 3, fill: '#16a34a', strokeWidth: 0 }}
                        activeDot={{ r: 5 }}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>

              </div>

              {/* Combined created vs completed */}
              <div style={{ marginTop: 16 }}>
                <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 4 }}>Created vs completed</p>
                <ResponsiveContainer width="100%" height={160}>
                  <LineChart data={trendData} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                    <XAxis dataKey="date" tick={{ fontSize: 8 }} interval={1} angle={-30} textAnchor="end" height={36}/>
                    <YAxis tick={{ fontSize: 9 }} allowDecimals={false}/>
                    <Tooltip contentStyle={{ fontSize: 11, background: 'var(--surface)', border: '1px solid var(--border)', color: 'var(--text-primary)', borderRadius: 8 }}/>
                    <Legend wrapperStyle={{ fontSize: 10, paddingTop: 4 }}/>
                    <Line type="monotone" dataKey="created"   name="Created"   stroke="#0d9488" strokeWidth={2} dot={{ r: 2.5, fill: '#0d9488', strokeWidth: 0 }} activeDot={{ r: 4 }}/>
                    <Line type="monotone" dataKey="completed" name="Completed" stroke="#16a34a" strokeWidth={2} dot={{ r: 2.5, fill: '#16a34a', strokeWidth: 0 }} activeDot={{ r: 4 }} strokeDasharray="4 2"/>
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

          </div>
        )}
      </div>

      {/* ── Filters & group-by bar ── */}
      <div style={{ padding: '10px 24px', borderBottom: '1px solid var(--border)', background: 'var(--surface)',
        display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', flexShrink: 0 }}>

        {/* Search */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'var(--surface-subtle)',
          border: '1px solid var(--border)', borderRadius: 20, padding: '4px 10px', flex: '1 1 160px', maxWidth: 240 }}>
          <Search style={{ width: 12, height: 12, color: 'var(--text-muted)', flexShrink: 0 }}/>
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search tasks…"
            style={{ flex: 1, fontSize: 12, border: 'none', outline: 'none', background: 'transparent',
              color: 'var(--text-primary)', fontFamily: 'inherit' }}/>
          {search && <button onClick={() => setSearch('')} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 14, color: 'var(--text-muted)', lineHeight: 1, padding: 0 }}>×</button>}
        </div>

        {/* Status */}
        <MultiPillSelect values={filterStatus} onChange={setFilterStatus} placeholder="All statuses"
          options={Object.entries(STATUS_CONFIG).map(([k, v]) => ({ value: k, label: v.label }))}/>

        {/* Priority */}
        <MultiPillSelect values={filterPrio} onChange={setFilterPrio} placeholder="All priorities"
          options={['urgent','high','medium','low','none'].map(p => ({ value: p, label: p.charAt(0).toUpperCase() + p.slice(1) }))}/>

        {/* Assignee */}
        {members.length > 0 && (
          <MultiPillSelect values={filterMember} onChange={setFilterMember} placeholder="All members"
            options={members.map(m => ({ value: m.id, label: m.name }))}/>
        )}

        {/* Client */}
        {clients.length > 0 && (
          <MultiPillSelect values={filterClient} onChange={setFilterClient} placeholder="All clients"
            options={clients.map(c => ({ value: c.id, label: c.name }))}/>
        )}

        {/* Type */}
        <MultiPillSelect values={filterType} onChange={setFilterType} placeholder="All types"
          options={[
            { value: 'ca',        label: 'CA Compliance' },
            { value: 'recurring', label: 'Repeat tasks'  },
            { value: 'project',   label: 'Project tasks' },
            { value: 'quick',     label: 'Quick tasks'   },
          ]}/>

        {/* ── Include ───────────────────────────────────────────────────────
            Two opt-ins that change which ROWS the list may show, grouped
            because they answer one question. Neither is a "which of these
            tasks" pill like the five above: Subtasks ADDS rows that are
            normally hidden, Annual REMOVES the once-a-year filings.

            A dropdown rather than two more pills in a row that already holds a
            search box, five selects, Clear and Date — and the panel has room to
            say what each one does, which a pill never had. */}
        <div ref={includeRef} style={{ position: 'relative' }}>
          <button
            onClick={() => {
              if (!includeOpen && includeRef.current) {
                const r = includeRef.current.getBoundingClientRect()
                setAlignIncludeRight(r.left + 280 > window.innerWidth - 8)
              }
              setIncludeOpen(o => !o)
            }}
            title="Choose what the list below is allowed to show"
            style={{ ...selectStyle(showSubtasks || !includeAnnual), display: 'flex', alignItems: 'center', gap: 5 }}>
            {/* Spelled out rather than counted: a board somebody reads daily
                must never hide rows behind a label that looks like a default. */}
            {subtasksLoading
              ? 'Include: loading…'
              : showSubtasks && !includeAnnual ? 'Include: subtasks, no annual'
              : showSubtasks                   ? 'Include: subtasks'
              : !includeAnnual                 ? 'Include: no annual'
              : 'Include'}
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ flexShrink: 0, opacity: 0.6 }}>
              <path d="m6 9 6 6 6-6"/>
            </svg>
          </button>

          {includeOpen && (
            <div style={{ position: 'absolute', top: 'calc(100% + 6px)', ...(alignIncludeRight ? { right: 0 } : { left: 0 }), zIndex: 1000,
              background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12,
              boxShadow: '0 10px 40px rgba(0,0,0,0.15)', padding: '10px 12px', minWidth: 280 }}>
              <p style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase',
                letterSpacing: '0.07em', margin: '0 0 8px' }}>Include</p>

              {/* Subtasks — off on every page load by design. Switching it on
                  fires one extra request; the count reassures that it loaded. */}
              <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '5px 0',
                cursor: subtasksLoading ? 'wait' : 'pointer' }}>
                <input
                  type="checkbox"
                  checked={showSubtasks}
                  onChange={e => setShowSubtasks(e.target.checked)}
                  disabled={subtasksLoading}
                  style={{ width: 13, height: 13, marginTop: 2, accentColor: 'var(--brand)', cursor: 'inherit', flexShrink: 0 }}
                />
                <span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>Subtasks</span>
                  <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45, marginTop: 1 }}>
                    {subtasksLoading
                      ? 'Loading…'
                      : showSubtasks
                        ? `Shown${subtasksLoaded ? ` — ${subtasks.length}${subtasks.length >= SUBTASK_FETCH_LIMIT ? '+, newest first' : ''}` : ''}. The tiles above stay on top-level tasks.`
                        : 'Work assigned to people through subtasks of someone else’s task. Loads on demand.'}
                  </span>
                </span>
              </label>

              {/* Annual — ticked by default, so Monitor opens on the same board
                  it opened on before this control existed. See the state block
                  for why this is an inclusion and My Tasks is a two-way switch. */}
              <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '5px 0', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={includeAnnual}
                  onChange={e => setIncludeAnnual(e.target.checked)}
                  style={{ width: 13, height: 13, marginTop: 2, accentColor: 'var(--brand)', cursor: 'inherit', flexShrink: 0 }}
                />
                <span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>Annual</span>
                  <span style={{ display: 'block', fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.45, marginTop: 1 }}>
                    {includeAnnual
                      ? 'Compliance tasks that fall due once a year are in the list. Untick to read the day-to-day workload on its own.'
                      : 'The once-a-year compliance filings are hidden.'}
                  </span>
                </span>
              </label>
            </div>
          )}
        </div>
        {subtaskError && (
          <span style={{ fontSize: 11, color: '#dc2626' }}>{subtaskError}</span>
        )}

        {/* Clear all — only while something is actually filtering the board */}
        {activeFilterCount > 0 && (
          <button onClick={clearAllFilters}
            title="Show all tasks again"
            style={{ fontSize: 12, padding: '4px 10px', borderRadius: 20, cursor: 'pointer',
              fontFamily: 'inherit', border: '1px solid var(--border)',
              background: 'transparent', color: 'var(--text-secondary)' }}>
            Clear filters ({activeFilterCount})
          </button>
        )}

        {/* Date filter — single button with dropdown panel */}
        <div ref={dateRef} style={{ position: 'relative' }}>
          <button onClick={() => {
              if (!dateOpen && dateRef.current) {
                const r = dateRef.current.getBoundingClientRect()
                setAlignDateRight(r.left + 260 > window.innerWidth - 8)
              }
              setDateOpen(o => !o)
            }}
            style={{ ...selectStyle(hasDateFilter), display: 'flex', alignItems: 'center', gap: 5, paddingRight: hasDateFilter ? 28 : 10 }}>
            <Calendar style={{ width: 11, height: 11, flexShrink: 0 }}/>
            {activeDateLabel}
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" style={{ flexShrink: 0, opacity: 0.6 }}>
              <path d="m6 9 6 6 6-6"/>
            </svg>
          </button>
          {hasDateFilter && (
            <button onClick={e => { e.stopPropagation(); clearDateFilters() }}
              style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)',
                width: 14, height: 14, borderRadius: '50%', border: 'none', background: 'var(--brand)',
                color: '#fff', fontSize: 9, fontWeight: 700, cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', lineHeight: 1, padding: 0 }}
              title="Clear date filter">×</button>
          )}

          {dateOpen && (
            <div style={{ position: 'absolute', top: 'calc(100% + 6px)', ...(alignDateRight ? {right:0} : {left:0}), zIndex: 1000,
              background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12,
              boxShadow: '0 10px 40px rgba(0,0,0,0.15)', padding: '10px 12px', minWidth: 260 }}>

              {/* Due date */}
              <div style={{ marginBottom: 12 }}>
                <p style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase',
                  letterSpacing: '0.07em', marginBottom: 6 }}>Due date</p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {DUE_PRESETS.map(p => (
                    <button key={p.value}
                      onClick={() => {
                        if (duePreset === p.value) { setDuePreset(''); setDueDateFrom(''); setDueDateTo('') }
                        else { setDuePreset(p.value); setDueDateFrom(p.from()); setDueDateTo(p.to()); setShowCustomDue(false) }
                      }}
                      style={{ fontSize: 11, padding: '3px 10px', borderRadius: 99, border: 'none', cursor: 'pointer',
                        fontFamily: 'inherit', fontWeight: duePreset === p.value ? 700 : 400,
                        background: duePreset === p.value ? 'var(--brand)' : 'var(--surface-subtle)',
                        color: duePreset === p.value ? '#fff' : 'var(--text-secondary)' }}>
                      {p.label}
                    </button>
                  ))}
                  <button onClick={() => { setShowCustomDue(o => !o); setDuePreset('') }}
                    style={{ fontSize: 11, padding: '3px 10px', borderRadius: 99, border: 'none', cursor: 'pointer',
                      fontFamily: 'inherit', fontWeight: showCustomDue ? 700 : 400,
                      background: showCustomDue ? 'rgba(13,148,136,0.15)' : 'var(--surface-subtle)',
                      color: showCustomDue ? 'var(--brand)' : 'var(--text-secondary)' }}>Custom…</button>
                </div>
                {showCustomDue && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                    <input type="date" value={dueDateFrom} onChange={e => setDueDateFrom(e.target.value)}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit', colorScheme: 'light dark' as any }}/>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>–</span>
                    <input type="date" value={dueDateTo} onChange={e => setDueDateTo(e.target.value)}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit', colorScheme: 'light dark' as any }}/>
                  </div>
                )}
              </div>

              {/* Created date */}
              <div style={{ marginBottom: 12, borderTop: '1px solid var(--border-light)', paddingTop: 12 }}>
                <p style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase',
                  letterSpacing: '0.07em', marginBottom: 6 }}>Created date</p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {PAST_PRESETS.map(p => (
                    <button key={p.value}
                      onClick={() => {
                        if (createdPreset === p.value) { setCreatedPreset(''); setCreatedFrom(''); setCreatedTo('') }
                        else { setCreatedPreset(p.value); setCreatedFrom(p.from()); setCreatedTo(p.to()); setShowCustomCreated(false) }
                      }}
                      style={{ fontSize: 11, padding: '3px 10px', borderRadius: 99, border: 'none', cursor: 'pointer',
                        fontFamily: 'inherit', fontWeight: createdPreset === p.value ? 700 : 400,
                        background: createdPreset === p.value ? 'var(--brand)' : 'var(--surface-subtle)',
                        color: createdPreset === p.value ? '#fff' : 'var(--text-secondary)' }}>
                      {p.label}
                    </button>
                  ))}
                  <button onClick={() => { setShowCustomCreated(o => !o); setCreatedPreset('') }}
                    style={{ fontSize: 11, padding: '3px 10px', borderRadius: 99, border: 'none', cursor: 'pointer',
                      fontFamily: 'inherit', fontWeight: showCustomCreated ? 700 : 400,
                      background: showCustomCreated ? 'rgba(13,148,136,0.15)' : 'var(--surface-subtle)',
                      color: showCustomCreated ? 'var(--brand)' : 'var(--text-secondary)' }}>Custom…</button>
                </div>
                {showCustomCreated && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                    <input type="date" value={createdFrom} onChange={e => setCreatedFrom(e.target.value)}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit', colorScheme: 'light dark' as any }}/>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>–</span>
                    <input type="date" value={createdTo} onChange={e => setCreatedTo(e.target.value)}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit', colorScheme: 'light dark' as any }}/>
                  </div>
                )}
              </div>

              {/* Modified date */}
              <div style={{ borderTop: '1px solid var(--border-light)', paddingTop: 12 }}>
                <p style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase',
                  letterSpacing: '0.07em', marginBottom: 6 }}>Modified date</p>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {PAST_PRESETS.map(p => (
                    <button key={p.value}
                      onClick={() => {
                        if (updatedPreset === p.value) { setUpdatedPreset(''); setUpdatedFrom(''); setUpdatedTo('') }
                        else { setUpdatedPreset(p.value); setUpdatedFrom(p.from()); setUpdatedTo(p.to()); setShowCustomUpdated(false) }
                      }}
                      style={{ fontSize: 11, padding: '3px 10px', borderRadius: 99, border: 'none', cursor: 'pointer',
                        fontFamily: 'inherit', fontWeight: updatedPreset === p.value ? 700 : 400,
                        background: updatedPreset === p.value ? 'var(--brand)' : 'var(--surface-subtle)',
                        color: updatedPreset === p.value ? '#fff' : 'var(--text-secondary)' }}>
                      {p.label}
                    </button>
                  ))}
                  <button onClick={() => { setShowCustomUpdated(o => !o); setUpdatedPreset('') }}
                    style={{ fontSize: 11, padding: '3px 10px', borderRadius: 99, border: 'none', cursor: 'pointer',
                      fontFamily: 'inherit', fontWeight: showCustomUpdated ? 700 : 400,
                      background: showCustomUpdated ? 'rgba(13,148,136,0.15)' : 'var(--surface-subtle)',
                      color: showCustomUpdated ? 'var(--brand)' : 'var(--text-secondary)' }}>Custom…</button>
                </div>
                {showCustomUpdated && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6 }}>
                    <input type="date" value={updatedFrom} onChange={e => setUpdatedFrom(e.target.value)}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit', colorScheme: 'light dark' as any }}/>
                    <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>–</span>
                    <input type="date" value={updatedTo} onChange={e => setUpdatedTo(e.target.value)}
                      style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', color: 'var(--text-primary)', fontFamily: 'inherit', colorScheme: 'light dark' as any }}/>
                  </div>
                )}
              </div>

            </div>
          )}
        </div>

        {/* Clear */}
        {activeFilters > 0 && (
          <button onClick={clearFilters}
            style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '4px 10px', borderRadius: 20,
              border: '1px solid #dc2626', background: 'rgba(220,38,38,0.06)', color: '#dc2626',
              fontSize: 11, fontWeight: 600, cursor: 'pointer', fontFamily: 'inherit' }}>
            ✕ Clear ({activeFilters})
          </button>
        )}

        {/* Spacer */}
        <div style={{ flex: 1 }}/>

        {/* Result count */}
        <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
          {visible.length} task{visible.length !== 1 ? 's' : ''}
        </span>

        {/* Group by */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 600 }}>Group by</span>
          <select value={groupBy} onChange={e => setGroupBy(e.target.value as typeof groupBy)}
            style={{ fontSize: 12, padding: '4px 8px', borderRadius: 8, border: '1px solid var(--border)',
              background: 'var(--surface-subtle)', color: 'var(--text-secondary)', cursor: 'pointer', fontFamily: 'inherit' }}>
            <option value='status'>Status</option>
            <option value='assignee'>Assignee</option>
            <option value='client'>Client</option>
            <option value='type'>Type</option>
            <option value='none'>None</option>
          </select>
        </div>
      </div>

      {/* ── Table header ── */}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 70px 80px 100px 90px 80px',
        gap: 0, padding: '6px 24px', borderBottom: '1px solid var(--border)',
        background: 'var(--surface-subtle)', flexShrink: 0 }}>
        {['Task', 'Type', 'Priority', 'Status', 'Assignee', 'Due date'].map(h => (
          <span key={h} style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)',
            textTransform: 'uppercase', letterSpacing: '0.05em' }}>{h}</span>
        ))}
      </div>

      {/* ── Task list ── */}
      <div style={{ flex: 1, overflowY: 'auto' }}>
        {visible.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center',
            justifyContent: 'center', padding: '60px 24px', color: 'var(--text-muted)', textAlign: 'center' }}>
            <Filter style={{ width: 36, height: 36, opacity: 0.3, marginBottom: 12 }}/>
            <p style={{ fontSize: 14, fontWeight: 500, marginBottom: 4 }}>No tasks match the active filters</p>
            <p style={{ fontSize: 12 }}>Try clearing one or more filters above</p>
          </div>
        ) : groups.map(grp => (
          <div key={grp.key}>
            {/* Group header */}
            <button onClick={() => toggleGroup(grp.key)}
              style={{ display: 'flex', alignItems: 'center', gap: 7, width: '100%', padding: '6px 24px',
                background: 'var(--surface-subtle)', border: 'none', borderBottom: '1px solid var(--border-light)',
                cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left' }}>
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                {collapsedGroups.has(grp.key) ? '▸' : '▾'}
              </span>
              <span style={{ width: 8, height: 8, borderRadius: '50%', background: grp.color, flexShrink: 0 }}/>
              <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-primary)' }}>{grp.label}</span>
              <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 400 }}>({grp.tasks.length})</span>
            </button>

            {/* Group rows */}
            {!collapsedGroups.has(grp.key) && grp.tasks.map(task => {
              const accent = typeAccent(task)
              const bg     = typeBg(task)
              // Recurring templates have no completable status of their own — per-occurrence
              // status lives on spawned instances. Display them as 'todo' so a stale template
              // status never renders as Done in the monitor.
              // Defensive only: templates are no longer fetched at all, so this
              // is always false now. Kept so a template arriving by some other
              // route still cannot render a stale status as Done.
              const isRecurringTemplate = !!task.is_recurring && !task.parent_task_id
              const displayStatus = isRecurringTemplate ? 'todo' : task.status
              const sc     = STATUS_CONFIG[displayStatus] ?? STATUS_CONFIG.todo
              const ov     = isOverdue(task.due_date, displayStatus)
              // Unassigned open tasks need attention — amber highlight so the admin
              // can spot and assign them (same pattern as My Tasks / CA Compliance).
              const isUnassigned = !task.assignee_id && !['completed', 'cancelled'].includes(displayStatus)
              const rowBg     = isUnassigned ? 'rgba(245,158,11,0.10)' : bg
              const rowAccent = isUnassigned ? '#f59e0b' : accent
              return (
                <div key={task.id}
                  onClick={() => openTask(task.id)}
                  style={{ display: 'grid', gridTemplateColumns: '1fr 70px 80px 100px 90px 80px',
                    alignItems: 'center', padding: '0 24px', minHeight: 38, cursor: 'pointer',
                    borderBottom: '1px solid var(--border-light)', borderLeft: `3px solid ${rowAccent}`,
                    background: rowBg, transition: 'filter 0.1s' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.filter = 'brightness(0.97)'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.filter = 'none'}>

                  {/* Title */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, padding: '7px 0' }}>
                    {/* Only rendered while the subtask toggle is on, so the
                        normal view is untouched. Without it a subtask row is
                        indistinguishable from a task and the list looks like it
                        has grown duplicates. */}
                    {task.parent_task_id && (
                      <span title="A subtask of another task — click the row to open the task it belongs to" style={{ flexShrink: 0, fontSize: 9, fontWeight: 700,
                        background: 'rgba(8,145,178,0.12)', color: '#0891b2',
                        padding: '1px 5px', borderRadius: 3, whiteSpace: 'nowrap' }}>
                        ↳ Subtask
                      </span>
                    )}
                    <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</span>
                    {task.client && (
                      <span style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 10,
                        color: 'var(--text-muted)', flexShrink: 0 }}>
                        <span style={{ width: 6, height: 6, borderRadius: '50%', background: task.client.color }}/>
                        {task.client.name}
                      </span>
                    )}
                    {task.project && (
                      <span style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 10,
                        color: '#7c3aed', flexShrink: 0 }}>
                        <span style={{ fontSize: 9 }}>◈</span>
                        {task.project.name}
                      </span>
                    )}
                  </div>

                  {/* Type */}
                  <span style={{ fontSize: 10, fontWeight: 700, color: accent }}>{typeLabel(task)}</span>

                  {/* Priority */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span style={{ width: 7, height: 7, borderRadius: '50%', background: PRIORITY_DOT[task.priority] ?? '#94a3b8', flexShrink: 0 }}/>
                    <span style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                      {task.priority.charAt(0).toUpperCase() + task.priority.slice(1)}
                    </span>
                  </div>

                  {/* Status */}
                  <span style={{ display: 'inline-flex', alignItems: 'center', fontSize: 10, fontWeight: 600,
                    padding: '2px 7px', borderRadius: 99, background: sc.bg, color: sc.color, whiteSpace: 'nowrap' }}>
                    {sc.label}
                  </span>

                  {/* Assignee */}
                  {isUnassigned ? (
                    <span style={{ fontSize: 10, fontWeight: 700, color: '#b45309', background: 'rgba(245,158,11,0.18)',
                      padding: '2px 7px', borderRadius: 99, whiteSpace: 'nowrap', justifySelf: 'start' }}>
                      Unassigned
                    </span>
                  ) : (
                    <span style={{ fontSize: 11, color: 'var(--text-secondary)',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {task.assignee?.name ?? '—'}
                    </span>
                  )}

                  {/* Due date */}
                  <span style={{ fontSize: 11, fontWeight: ov ? 700 : 400, color: ov ? '#dc2626' : 'var(--text-secondary)' }}>
                    {fmtDate(task.due_date)}
                  </span>
                </div>
              )
            })}
          </div>
        ))}
      </div>

      {/* Task detail panel — admin/owner can edit; everyone else is read-only */}
      <TaskDetailPanel
        task={panelTask}
        members={members}
        clients={clients}
        currentUserId={currentUserId}
        userRole={['owner', 'admin'].includes(userRole) ? userRole : 'viewer'}
        onClose={() => setPanelTask(null)}
        onUpdated={(fields) => {
          if (fields && panelTask) {
            setTasks(prev => prev.map(t =>
              t.id === panelTask.id ? { ...t, ...(fields as Partial<MonTask>) } : t
            ))
          }
        }}
      />
    </div>
  )
}
