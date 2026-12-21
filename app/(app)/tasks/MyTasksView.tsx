'use client'
import React from 'react'
import { useState, useTransition, useRef, useEffect, useMemo } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { RefreshCw, CheckCheck, CheckCircle2, Clock, FolderOpen, Trash2, User, SortAsc, Copy, ArrowUpDown } from 'lucide-react'
import { PriorityBadge, Avatar } from '@/components/ui/Badge'
import { TaskDetailPanel }       from '@/components/tasks/TaskDetailPanel'
import { InlineOneTimeTask }     from '@/components/tasks/InlineOneTimeTask'
import { CompletionAttachModal }  from '@/components/tasks/CompletionAttachModal'
import { fmtDate, isOverdue, todayStr } from '@/lib/utils/format'
import { PRIORITY_CONFIG, STATUS_CONFIG, WAITING_TASK_STATUSES } from '@/types'
import type { Task, TaskStatus } from '@/types'
import { toast, useFilterStore, confirmAction} from '@/store/appStore'
import { saveTask, removeTask, saveManyTasks } from '@/lib/tasks/mutate'
import { UniversalFilterBar } from '@/components/filters/UniversalFilterBar'
import { usePersistedState, viewPrefKey } from '@/lib/hooks/usePersistedState'
import { mutateJson } from '@/lib/http/mutate'

interface UpcomingCATrigger {
  id: string; title: string; triggerDate: string; dueDate: string
  clientId: string | null; clientName: string | null; clientColor: string | null
  assigneeId: string | null; priority: string
}

interface Props {
  tasks:               Task[]
  pendingApprovalTasks?: Task[]
  assignedByMeTasks?:  Task[]
  isManager?:          boolean
  members:       { id: string; name: string }[]
  clients:       { id: string; name: string; color: string }[]
  currentUserId?: string
  userRole?:      string
  canCreate?:     boolean
  upcomingCATriggers?: UpcomingCATrigger[]
}

const LIST_SECS = [
  { key:'overdue',   label:'Overdue',     color:'#dc2626',
    filter:(t:Task,today:string)=> !!t.due_date && t.due_date < today && !['completed','cancelled'].includes(t.status) && t.status !== 'in_review' },
  { key:'review',    label:'Pending approval', color:'#7c3aed',
    filter:(t:Task)=> t.approval_status === 'pending' || t.status === 'in_review' },
  { key:'today',     label:'Today',       color:'#0d9488',
    filter:(t:Task,today:string)=> t.due_date === today && !['completed','cancelled','in_review'].includes(t.status) && t.approval_status !== 'pending' },
  { key:'this_week', label:'This week',   color:'var(--text-secondary)',
    filter:(t:Task,today:string)=>{ const d=new Date(t.due_date??''); const end=new Date(today); end.setDate(end.getDate()+7); return !!t.due_date && t.due_date>today && d<=end && !['completed','cancelled','in_review'].includes(t.status) && t.approval_status !== 'pending' } },
  { key:'later',     label:'Later',       color:'var(--text-muted)',
    filter:(t:Task,today:string)=>{ const end=new Date(today); end.setDate(end.getDate()+7); return (t.due_date===null || (!!t.due_date && new Date(t.due_date)>end)) && !['completed','cancelled','in_review'].includes(t.status) && t.approval_status !== 'pending' } },
]
/* Column order follows the life of a task. The two waiting columns sit after
   'To do' because that is where work goes when it stalls on someone else.
   A waiting column OWNS its tasks, overdue or not. A task parked on a senior
   or on a client is not actionable, so filing it under Overdue hid the very
   thing the column exists to show — it only picked up a chip and stayed put.
   'To do' keeps the old rule: an overdue to-do still moves to Overdue,
   because that one IS actionable. See the column filter below. */
const BOARD_COLS = [
  { status:'overdue',        label:'Overdue',             color:'#dc2626' },
  { status:'todo',           label:'To do',               color:'var(--text-muted)' },
  { status:'pending_senior', label:'Pending from Senior', color:'#d97706' },
  { status:'pending_client', label:'Pending from Client', color:'#0891b2' },
  { status:'in_review',      label:'Pending approval',    color:'#7c3aed' },
  { status:'completed',      label:'Done',                color:'#16a34a' },
]

// ── Annual (long-lead) compliance parking ───────────────────────────────────
// Some CA master tasks trigger months ahead of their due date, so the spawned
// task sits in the list for a whole quarter with nothing to actually do. Those
// get parked in their own section instead of padding out To do.
//
// A task is "long lead" when its trigger fired this many days or more before
// the due date (i.e. ca_master_tasks.days_before_due >= 60).
//
// NOTE: every master task is seeded with days_before_due = 7 (see
// app/api/ca/master/route.ts). Nothing qualifies until a master task is given a
// longer lead in CA Compliance › Master Tasks — this column stays empty by
// design until then.
const CA_LONG_LEAD_DAYS = 60
// ...but parking stops once the due date is this close. Without this a task
// with a 90-day lead would stay hidden right up to its deadline — the opposite
// of the point, which is to surface what genuinely needs doing.
const CA_SURFACE_WITHIN_DAYS = 30

/** True when a CA compliance task is far enough out to park in Annual. */
function isAnnualParked(t: Task, today: string): boolean {
  if ((t as any).custom_fields?._ca_compliance !== true) return false
  const lead = (t as any)._lead_days
  if (typeof lead !== 'number' || lead < CA_LONG_LEAD_DAYS) return false
  // Anything already in play stays in the normal flow.
  if (['completed','cancelled','in_review'].includes(t.status)) return false
  if (t.approval_status === 'pending') return false
  if (!t.due_date) return false
  const cutoff = new Date(today)
  cutoff.setDate(cutoff.getDate() + CA_SURFACE_WITHIN_DAYS)
  return new Date(t.due_date) > cutoff
}

// ── Board grouping helpers ──────────────────────────────────────────────────
const PRIO_ORDER: Record<string, number> = { urgent:0, high:1, medium:2, low:3, none:4 }
const GROUP_PAGE = 5   // cards shown per group before "Show more"

function smartSort(a: Task, b: Task): number {
  const pa = PRIO_ORDER[a.priority] ?? 4
  const pb = PRIO_ORDER[b.priority] ?? 4
  if (pa !== pb) return pa - pb
  if (a.due_date && b.due_date) return a.due_date.localeCompare(b.due_date)
  if (a.due_date) return -1
  if (b.due_date) return  1
  return 0
}

function groupByDue(tasks: Task[], today: string) {
  const lateGroup: Task[] = [], todayGroup: Task[] = [], weekGroup: Task[] = [], laterGroup: Task[] = []
  const weekEnd = new Date(today); weekEnd.setDate(weekEnd.getDate() + 7)
  for (const t of tasks) {
    if (!t.due_date)                         { laterGroup.push(t); continue }
    if (t.due_date === today)                { todayGroup.push(t); continue }
    // Any past date is also <= weekEnd, so overdue cards used to be filed
    // under 'Due this week'. That was invisible while every overdue task was
    // lifted into the Overdue column; the waiting columns now keep their own,
    // and 'Pending approval' always could, so give them an honest heading.
    if (t.due_date < today)                  { lateGroup.push(t);  continue }
    if (new Date(t.due_date) <= weekEnd)     { weekGroup.push(t);  continue }
    laterGroup.push(t)
  }
  return [
    { key:'late',  label:'Overdue',            color:'#dc2626',               tasks: lateGroup.sort(smartSort)  },
    { key:'today', label:'Due today',          color:'#0d9488',               tasks: todayGroup.sort(smartSort) },
    { key:'week',  label:'Due this week',       color:'var(--text-secondary)', tasks: weekGroup.sort(smartSort)  },
    { key:'later', label:'Later / No due date', color:'var(--text-muted)',     tasks: laterGroup.sort(smartSort) },
  ].filter(g => g.tasks.length > 0)
}

function CATriggerSection({ triggers }: { triggers: UpcomingCATrigger[] }) {
  const [expanded, setExpanded] = React.useState(true)
  return (
    <div style={{ borderBottom:'1px solid var(--border-light)' }}>
      <div style={{ display:'flex', alignItems:'center', gap:6, padding:'6px 18px 5px',
        fontSize:10, fontWeight:700, textTransform:'uppercase', letterSpacing:'0.06em', color:'#d97706' }}>
        <button onClick={() => setExpanded(v => !v)}
          style={{ background:'none', border:'none', cursor:'pointer', fontSize:10, color:'#d97706',
            display:'flex', alignItems:'center', gap:4, padding:0, fontFamily:'inherit', fontWeight:700 }}>
          {expanded ? '▾' : '▸'} ⏰ CA tasks triggering soon
          <span style={{ opacity:0.5, fontWeight:400, textTransform:'none' }}>({triggers.length})</span>
        </button>
        <span style={{ fontSize:10, color:'#d97706', opacity:0.6, fontWeight:400, textTransform:'none', marginLeft:4 }}>
          next 3 days
        </span>
      </div>
      {expanded && triggers.map(ct => (
        <div key={ct.id} style={{
          display:'grid', gridTemplateColumns:'18px 1fr 90px 90px 80px',
          gap:0, alignItems:'center', padding:'6px 18px',
          borderLeft:'3px dashed #d97706',
          background:'rgba(234,179,8,0.04)',
          borderBottom:'1px solid rgba(234,179,8,0.1)',
          opacity:0.85,
        }}>
          <span style={{ fontSize:9, fontWeight:700, color:'#d97706' }}>⏰</span>
          <div style={{ overflow:'hidden' }}>
            <span style={{ fontSize:12, fontWeight:500, color:'#d97706',
              overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis', display:'block' }}>
              {ct.title}
            </span>
          </div>
          <div style={{ display:'flex', alignItems:'center', gap:4, paddingLeft:4 }}>
            {ct.clientColor && <span style={{ width:6, height:6, borderRadius:2, background:ct.clientColor, flexShrink:0 }}/>}
            <span style={{ fontSize:11, color:'#a16207', overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
              {ct.clientName ?? '—'}
            </span>
          </div>
          <div style={{ fontSize:11, color:'#a16207', paddingLeft:4 }}>
            Due {ct.dueDate}
          </div>
          <div style={{ fontSize:10, color:'#a16207', fontStyle:'italic', textAlign:'right' }}>
            spawns {ct.triggerDate}
          </div>
        </div>
      ))}
    </div>
  )
}

export function MyTasksView({
  tasks: initialTasks,
  pendingApprovalTasks = [],
  assignedByMeTasks = [],
  isManager: isManagerProp = false,
  members,
  clients,
  currentUserId,
  userRole,
  canCreate = false,
  upcomingCATriggers = [],
}: Props) {
  const router     = useRouter()
  const [,startT]  = useTransition()
  const today      = todayStr()
  const canManage  = ['owner','admin','manager'].includes(userRole ?? '')

  /** Mirrors the API: creator or assignee may correct their own task's details. */
  const creatorOf   = (t: any) => (t?.created_by ?? t?.creator?.id) ?? null
  const canEditTask = (t: any) =>
    canManage || (!!currentUserId && (creatorOf(t) === currentUserId || t?.assignee_id === currentUserId))

  /** Whoever raised a task may bin their own mistake, matching DELETE /api/tasks/[id].
   *  Excludes spawner-created compliance rows — those are ledger entries, not user entries. */
  const canDelete = (t: any) =>
    canManage || (!!currentUserId && creatorOf(t) === currentUserId && !t?.custom_fields?._assignment_id)

  const [tasks,           setTasks]           = useState<Task[]>(initialTasks)
  const [pendingTasks,    setPendingTasks]    = useState<Task[]>(pendingApprovalTasks)
  const [assignedByMeList, setAssignedByMeList] = useState<Task[]>(assignedByMeTasks)
  // Remembered across navigations — these reset to their default on every page
  // visit before, which meant re-picking your view all day.
  const [tab, setTab] = usePersistedState<'List'|'Board'>(
    viewPrefKey('tasks_tab', currentUserId), 'Board',
    v => v === 'List' || v === 'Board',
  )
  const [selTask,    setSelTask]    = useState<Task | null>(null)
  const panelHasUpdates = useRef(false)
  const panelTaskIdRef  = useRef<string | null>(null)
  const inlineOpenRef   = useRef<(() => void) | null>(null)

  // Keyboard shortcut: N → open inline task form (skip when focus is in an input/textarea)
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      if (!canCreate) return
      if (e.key !== 'n' && e.key !== 'N') return
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || (e.target as HTMLElement)?.isContentEditable) return
      e.preventDefault()
      inlineOpenRef.current?.()
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [canCreate])
  useEffect(() => { panelHasUpdates.current = false }, [selTask?.id])
  useEffect(() => { if (selTask?.id) panelTaskIdRef.current = selTask.id }, [selTask?.id])

  // ── Deep link: /tasks?task=<id> ───────────────────────────────────────────
  // The activity bell links here. Before this there was no way to address a
  // single task by URL at all, so the bell pushed a bare `/tasks` and discarded
  // the id it was holding: it told you something had happened and then left you
  // to find it in the list yourself.
  const searchParams  = useSearchParams()
  const deepLinkedRef = useRef<string | null>(null)

  useEffect(() => {
    const id = searchParams.get('task')
    if (!id || deepLinkedRef.current === id) return
    // The id goes into a request path, and it arrives from the query string, so
    // it is checked rather than trusted: `?task=../../settings/features` would
    // otherwise resolve to a different endpoint entirely. Task ids are UUIDs,
    // so anything that is not one cannot match a task and is dropped here.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return

    // Strip the parameter via history, not router.replace: this page is a
    // dynamic server component, and a Next navigation here would re-run it and
    // throw away the view state (filters, tab, selection) the user is sitting
    // on. Other params are preserved.
    function clearParam() {
      try {
        const sp = new URLSearchParams(window.location.search)
        sp.delete('task')
        const qs = sp.toString()
        window.history.replaceState({}, '', qs ? `/tasks?${qs}` : '/tasks')
      } catch { /* non-fatal: the panel is open either way */ }
    }

    const local = tasks.find(t => t.id === id) ?? pendingTasks.find(t => t.id === id)
    if (local) {
      deepLinkedRef.current = id
      setSelTask(local)
      clearParam()
      return
    }

    // Not in local state. This view loads the signed-in user's own tasks, so a
    // notification about a colleague's task will not be here and has to be
    // fetched. The route is org-scoped and 404s otherwise, so this cannot be
    // used to read another firm's task.
    let cancelled = false
    deepLinkedRef.current = id
    ;(async () => {
      try {
        // fetch rejects outright on a dropped connection, which would skip
        // every line below, so the whole thing is guarded.
        const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`)
        if (cancelled) return
        if (!res.ok) {
          // 404 means deleted or in another org. Say so: a notification that
          // opens nothing at all looks like the app is broken.
          if (res.status === 404) toast.info('That task no longer exists')
          clearParam()
          return
        }
        const body = await res.json().catch(() => null)
        if (cancelled || !body?.data) { clearParam(); return }
        setSelTask(body.data as Task)
        clearParam()
      } catch {
        // Offline or the request failed: leave the URL alone so a retry still
        // has the id in it, and say nothing rather than firing a toast at
        // someone who only clicked a notification.
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, tasks, pendingTasks])
  const [dragTaskId, setDragTaskId] = useState<string | null>(null)
  const [checked,    setChecked]    = useState<Set<string>>(new Set())
  const [completing, setCompleting] = useState<Set<string>>(new Set())
  const [completingTask,  setCompletingTask]  = useState<Task | null>(null)
  // Undo-able actions: task marked done or submitted for approval, with a 2.5s undo window
  const [pendingUndo, setPendingUndo] = useState<{
    taskId:  string
    task:    Task
    action:  'completed' | 'submitted'
    timer:   ReturnType<typeof setTimeout>
  }[]>([])

  const [dragOverCol,    setDragOverCol]    = useState<string | null>(null)
  const [doneExpanded,   setDoneExpanded]   = useState(false)
  const [listDoneExpanded, setListDoneExpanded] = useState(false)
  const DONE_PAGE = 5
  const LIST_DONE_PAGE = 5
  const [subtaskMap,     setSubtaskMap]     = useState<Record<string, any[]>>({})
  const [expandedTasks,  setExpandedTasks]  = useState<Set<string>>(new Set())
  const [subInputs,      setSubInputs]      = useState<Record<string,string>>({})
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  const [groupPages,      setGroupPages]      = useState<Record<string, number>>({})
  const [showAssignedByMe, setShowAssignedByMe] = useState(false)
  const [activeSection, setActiveSection]       = useState<'mine'|'approval'|'assigned'>('mine')
  const [focusMode, setFocusMode] = usePersistedState<boolean>(
    viewPrefKey('tasks_focus', currentUserId), false,
    v => typeof v === 'boolean',
  )
  // Which annual compliance groups are expanded — held here rather than inside
  // the section so it survives the parent re-rendering.
  const [expandedAnnual, setExpandedAnnual] = useState<Set<string>>(new Set())
  // List view shows the same grouped rows, collapsed by default — the point is
  // to keep them out of the way, not to move the clutter one section down.
  const [annualListOpen, setAnnualListOpen] = useState(false)
  const [sortBy, setSortBy] = usePersistedState<'due_date'|'created_at'|'updated_at'>(
    viewPrefKey('tasks_sort_by', currentUserId), 'due_date',
    v => v === 'due_date' || v === 'created_at' || v === 'updated_at',
  )
  const [sortDir, setSortDir] = usePersistedState<'asc'|'desc'>(
    viewPrefKey('tasks_sort_dir', currentUserId), 'asc',
    v => v === 'asc' || v === 'desc',
  )
  const [sortOpen, setSortOpen] = useState(false)
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  // Inline editing: maps taskId → field name being edited
  const [inlineEdit,    setInlineEdit]    = useState<{taskId:string;field:string}|null>(null)
  // Inline editing for subtask rows
  const [subInlineEdit, setSubInlineEdit] = useState<{parentId:string;subId:string;field:string}|null>(null)
  const [subAssigneeOpen, setSubAssigneeOpen] = useState<{parentId:string;subId:string}|null>(null)
  function toggleGroup(key: string) {
    setCollapsedGroups(prev => { const s = new Set(prev); s.has(key) ? s.delete(key) : s.add(key); return s })
  }
  function groupPage(key: string) { return groupPages[key] ?? 1 }
  function showMoreGroup(key: string) { setGroupPages(prev => ({ ...prev, [key]: (prev[key] ?? 1) + 1 })) }

  // Global filters (My Tasks never filters by assignee — already scoped to current user)
  const { clientId: filterClient, priority: filterPriority, status: filterStatus, search: filterSearch, dueDateFrom, dueDateTo, creatorId: filterCreator, createdFrom, createdTo, updatedFrom, updatedTo } = useFilterStore()

  // Apply filters — memoized so 500-task array isn't re-scanned on every unrelated state change
  // (drag, inline edit, panel open, etc.)
  const filteredTasks = useMemo(() => tasks.filter(t => {
    if (filterClient.length > 0   && !filterClient.includes((t as any).client?.id ?? ''))   return false
    if (filterPriority.length > 0 && !filterPriority.includes(t.priority))                 return false
    if (filterStatus.length > 0   && !filterStatus.includes(t.status))                     return false
    if (filterSearch   && !t.title.toLowerCase().includes(filterSearch.toLowerCase()) && !((t as any).client?.name ?? '').toLowerCase().includes(filterSearch.toLowerCase()))  return false
    if (dueDateFrom    && (!t.due_date   || t.due_date < dueDateFrom))                      return false
    if (dueDateTo      && (!t.due_date   || t.due_date > dueDateTo))                        return false
    if (createdFrom    && (!t.created_at || t.created_at.slice(0,10) < createdFrom))        return false
    if (createdTo      && (!t.created_at || t.created_at.slice(0,10) > createdTo))          return false
    if (updatedFrom    && (!(t as any).updated_at || (t as any).updated_at.slice(0,10) < updatedFrom)) return false
    if (updatedTo      && (!(t as any).updated_at || (t as any).updated_at.slice(0,10) > updatedTo))   return false
    if (filterCreator.length > 0  && !filterCreator.includes((t as any).created_by ?? '')) return false
    return true
  }), [tasks, filterClient, filterPriority, filterStatus, filterSearch, dueDateFrom, dueDateTo, createdFrom, createdTo, updatedFrom, updatedTo, filterCreator])

  // Long-lead compliance is split out of the main list here — the single point
  // both List sections and every Board column read from, so parking it once
  // removes it everywhere without touching either renderer.
  const annualTasks = useMemo(
    () => filteredTasks.filter(t => isAnnualParked(t, today)),
    [filteredTasks, today]
  )
  const activeTasks = useMemo(
    () => filteredTasks.filter(t => !isAnnualParked(t, today)),
    [filteredTasks, today]
  )
  // Focus mode: collapse the list to what is actually actionable right now —
  // overdue, due today, and anything waiting on approval. Opt-in, off by
  // default, so nobody's view changes unless they ask for it.
  const focusedTasks = useMemo(() => activeTasks.filter(t =>
    (!!t.due_date && t.due_date <= today && !['completed','cancelled'].includes(t.status)) ||
    t.approval_status === 'pending' || t.status === 'in_review'
  ), [activeTasks, today])

  const displayTasks = useMemo(
    () => showAssignedByMe ? assignedByMeList : focusMode ? focusedTasks : activeTasks,
    [showAssignedByMe, assignedByMeList, focusMode, focusedTasks, activeTasks]
  )

  // One row per compliance task title, however many clients it covers — the
  // whole reason this section exists is that "GSTR-9" across 50 clients should
  // read as one line, not fifty.
  const annualGroups = useMemo(() => {
    const byTitle = new Map<string, Task[]>()
    for (const t of annualTasks) {
      const list = byTitle.get(t.title)
      if (list) list.push(t)
      else byTitle.set(t.title, [t])
    }
    return [...byTitle.entries()]
      .map(([title, list]) => ({
        title,
        tasks: [...list].sort((a, b) => (a.due_date ?? '').localeCompare(b.due_date ?? '')),
      }))
      .sort((a, b) => (a.tasks[0]?.due_date ?? '').localeCompare(b.tasks[0]?.due_date ?? ''))
  }, [annualTasks])

  // Subtasks load lazily on user click only

  function refresh() { startT(() => router.refresh()) }

  function handleTaskUpdated(fields?: Record<string, unknown>) {
    const taskId = panelTaskIdRef.current  // stable even after panel closes
    if (fields && taskId) {
      // If the assignee was changed to someone else and we are not the approver either,
      // the task no longer belongs in "My Tasks" — remove it immediately and close the panel.
      if ('assignee_id' in fields && fields.assignee_id !== currentUserId) {
        const currentTask = tasks.find(t => t.id === taskId)
        const newApprover = 'approver_id' in fields ? fields.approver_id : currentTask?.approver_id
        const stillRelevant = newApprover === currentUserId
        if (!stillRelevant) {
          setTasks(prev => prev.filter(t => t.id !== taskId))
          setPendingTasks(prev => prev.filter(t => t.id !== taskId))
          setSelTask(null)
          panelHasUpdates.current = false
          refresh()
          return
        }
      }
      const enriched: Record<string, unknown> = { ...fields }
      // Mirror server-side implicit clears: 'todo' and the two waiting
      // statuses all null these fields (see app/api/tasks/[id]/route.ts).
      if (fields.status === 'todo' || fields.status === 'pending_senior' || fields.status === 'pending_client') {
        enriched.approval_status = enriched.approval_status ?? null
        enriched.completed_at    = enriched.completed_at    ?? null
      }
      if ('assignee_id' in fields) {
        const m = members.find(mb => mb.id === fields.assignee_id)
        enriched.assignee = m ? { id: m.id, name: m.name } : null
      }
      if ('client_id' in fields) {
        const c = clients.find(cl => cl.id === fields.client_id)
        enriched.client = c ? { id: c.id, name: c.name, color: c.color } : null
      }
      setTasks(prev => prev.map(t => t.id === taskId ? { ...t, ...enriched } as Task : t))
      setSelTask(prev => prev ? { ...prev, ...enriched } as Task : null)
      panelHasUpdates.current = true
      // If task moved out of pending approval, remove it from that list too
      if (fields.status && fields.status !== 'in_review') {
        setPendingTasks(prev => prev.filter(t => t.id !== taskId))
      }
    }
    refresh()
  }

  // Universal toggle: ALL tasks go through approval (no direct completion by anyone)
  async function toggleDone(task: Task, e?: React.MouseEvent) {
    e?.stopPropagation()

    // Reopen: completed or in_review → back to todo
    if (task.status === 'completed' || task.status === 'in_review') {
      const snapshot = tasks.map(t => t)
      setTasks(prev => prev.map(t => t.id === task.id ? { ...t, status: 'todo', completed_at: null, approval_status: null } : t))
      setSelTask(prev => prev?.id === task.id ? { ...prev, status: 'todo', completed_at: null, approval_status: null } : prev)
      await saveTask(task.id, { status: 'todo', completed_at: null }, {
        rollback: () => setTasks(snapshot),
      })
      return
    }

    // Already pending approval → inform user
    if (task.approval_status === 'pending') {
      toast.info('This task is already pending approval — waiting for your approver.')
      return
    }

    // All tasks: submit for approval (in_review)
    setCompleting(p => new Set(p).add(task.id))
    // Optimistic: immediately move to pending
    setTasks(prev => prev.map(t => t.id === task.id
      ? { ...t, status: 'in_review', approval_status: 'pending' } : t))
    setSelTask(prev => prev?.id === task.id
      ? { ...prev, status: 'in_review', approval_status: 'pending' } : prev)

    // The rollback moves to the helper so it also runs when `fetch` REJECTS
    // on a dropped connection. Written only in the else branch below it ran
    // for an error status and nothing else, so a blip left the task showing
    // "In review" for ever AND stuck in the completing set, which disables
    // its own tick box.
    const undoOptimistic = () => {
      setTasks(prev => prev.map(t => t.id === task.id
        ? { ...t, status: task.status, approval_status: task.approval_status ?? null } : t))
      setSelTask(prev => prev?.id === task.id
        ? { ...prev, status: task.status, approval_status: task.approval_status ?? null } : prev)
    }
    const res = await mutateJson<{ auto_completed?: boolean }>(
      `/api/tasks/${task.id}/approve`,
      { method: 'POST', body: { decision: 'submit' } },
      { rollback: undoOptimistic, silent: true },
    )
    setCompleting(p => { const s = new Set(p); s.delete(task.id); return s })
    if (res.ok) {
      const d = res.data ?? {}
      if (d.auto_completed) {
        // No approver required → auto-completed; show 10s undo banner
        const completedAt = new Date().toISOString()
        setTasks(prev => prev.map(t => t.id === task.id
          ? { ...t, status: 'completed', approval_status: 'approved', completed_at: completedAt } : t))
        setSelTask(prev => prev?.id === task.id
          ? { ...prev, status: 'completed', approval_status: 'approved' } : prev)
        const timer = setTimeout(() => {
          setPendingUndo(prev => prev.filter(u => u.taskId !== task.id))
        }, 10000)
        setPendingUndo(prev => [...prev.filter(u => u.taskId !== task.id),
          { taskId: task.id, task, action: 'completed', timer }])
      } else {
        // Sent for approval → show 10s undo banner too
        const timer = setTimeout(() => {
          setPendingUndo(prev => prev.filter(u => u.taskId !== task.id))
        }, 10000)
        setPendingUndo(prev => [...prev.filter(u => u.taskId !== task.id),
          { taskId: task.id, task, action: 'submitted', timer }])
      }
    } else {
      // Already rolled back by the helper, above.
      toast.error(res.error ?? 'Could not submit — please try again')
    }
  }

  // Fire undo — withdraw submission or reopen completed task via API
  async function fireUndo(taskId: string) {
    const entry = pendingUndo.find(u => u.taskId === taskId)
    if (!entry) return
    clearTimeout(entry.timer)
    setPendingUndo(prev => prev.filter(u => u.taskId !== taskId))
    // Restore UI to the state before the action
    setTasks(prev => prev.map(t => t.id === taskId
      ? { ...t, status: entry.task.status, approval_status: entry.task.approval_status ?? null, completed_at: null } : t))
    setSelTask(prev => prev?.id === taskId
      ? { ...prev, status: entry.task.status, approval_status: entry.task.approval_status ?? null } : prev)
    // PATCH back to todo — server auto-clears approval_status + completed_at when status='todo'
    const res = await saveTask(taskId, { status: 'todo' })
    if (res.ok) {
      toast.info(entry.action === 'submitted' ? 'Submission withdrawn' : 'Task reopened')
    } else {
      // Rollback the rollback — re-apply the original action state
      setTasks(prev => prev.map(t => t.id === taskId
        ? { ...t,
            status: entry.action === 'completed' ? 'completed' : 'in_review' as any,
            approval_status: entry.action === 'completed' ? 'approved' : 'pending',
          } : t))
      toast.error('Could not undo — please try manually')
    }
  }

  function handleDragStart(taskId: string) {
    setDragTaskId(taskId)
  }

  async function handleDrop(targetStatus: string) {
    if (!dragTaskId) return
    // 'overdue' is a derived column, not a status. Dropping on it PATCHed
    // status:'overdue', which the API rejects — an error toast and a card that
    // snapped back. Now that waiting tasks leave Overdue, dragging one back is
    // a natural thing to try, so make it a no-op rather than a failure.
    if (targetStatus === 'overdue') { setDragTaskId(null); setDragOverCol(null); return }
    const task = tasks.find(t => t.id === dragTaskId)
    if (!task || task.status === targetStatus) { setDragTaskId(null); setDragOverCol(null); return }
    
    // Map board column status to actual task status
    const statusMap: Record<string, string> = {
      'todo': 'todo',
      'in_review': 'in_review', 'completed': 'completed',
    }
    const newStatus = statusMap[targetStatus] ?? targetStatus

    // Dragging to completed or in_review → always submit for approval
    if (newStatus === 'completed' || newStatus === 'in_review') {
      const droppedTaskId = dragTaskId   // capture before clearing
      setDragTaskId(null); setDragOverCol(null)
      // Optimistic: show as pending immediately
      setTasks(prev => prev.map(t => t.id === droppedTaskId
        ? { ...t, status: 'in_review' as any, approval_status: 'pending' } : t))
      // Same as the tick-box path: the rollback belongs to the helper so a
      // dropped connection puts the card back in its column instead of
      // leaving it parked under "In review" with nothing sent.
      const res = await mutateJson<{ auto_completed?: boolean }>(
        `/api/tasks/${droppedTaskId}/approve`,
        { method: 'POST', body: { decision: 'submit' } },
        {
          silent: true,
          rollback: () => setTasks(prev => prev.map(t => t.id === droppedTaskId
            ? { ...t, status: task.status as any, approval_status: task.approval_status ?? null } : t)),
        },
      )
      if (res.ok) {
        const d = res.data ?? {}
        if (d.auto_completed) {
          setTasks(prev => prev.map(t => t.id === droppedTaskId
            ? { ...t, status: 'completed' as any, approval_status: 'approved', completed_at: new Date().toISOString() } : t))
          const timer = setTimeout(() => {
            setPendingUndo(prev => prev.filter(u => u.taskId !== droppedTaskId))
          }, 2600)
          setPendingUndo(prev => [...prev.filter(u => u.taskId !== droppedTaskId),
            { taskId: droppedTaskId, task, action: 'completed', timer }])
        } else {
          const timer = setTimeout(() => {
            setPendingUndo(prev => prev.filter(u => u.taskId !== droppedTaskId))
          }, 2600)
          setPendingUndo(prev => [...prev.filter(u => u.taskId !== droppedTaskId),
            { taskId: droppedTaskId, task, action: 'submitted', timer }])
        }
      } else {
        // Already rolled back by the helper, above.
        toast.error(res.error ?? 'Could not submit for approval')
      }
      return
    }

    // Other transitions (e.g. reopen from review → todo) — plain PATCH
    setTasks(prev => prev.map(t => t.id === dragTaskId ? { ...t, status: newStatus as any } : t))
    setDragTaskId(null)
    setDragOverCol(null)

    const res = await saveTask(dragTaskId, { status: newStatus }, {
      rollback: () => setTasks(prev => prev.map(t => t.id === dragTaskId ? { ...t, status: task.status as any } : t)),
    })
    if (res.ok) toast.success(`Moved to ${newStatus.replace('_', ' ')}`)
  }

  async function bulkComplete() {
    const ids = [...checked]
    const toSubmit = tasks.filter(t =>
      ids.includes(t.id) && t.status !== 'in_review' && t.approval_status !== 'pending'
    )
    setChecked(new Set())
    // Snapshot before optimistic update for per-task rollback
    const snapshots = new Map(toSubmit.map(t => [t.id, { status: t.status, approval_status: t.approval_status }]))
    // Optimistic: mark all as pending
    setTasks(prev => prev.map(t =>
      toSubmit.find(s => s.id === t.id)
        ? { ...t, status: 'in_review', approval_status: 'pending' } as any
        : t
    ))
    const results = await Promise.all(toSubmit.map(t => fetch(`/api/tasks/${t.id}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'submit' }),
    })))
    const failedIds = toSubmit.filter((_, i) => !results[i].ok).map(t => t.id)
    const successCount = toSubmit.length - failedIds.length
    if (successCount > 0) toast.success(`${successCount} task(s) submitted for approval ✓`)
    if (failedIds.length > 0) {
      // Rollback only the failed tasks
      setTasks(prev => prev.map(t => {
        const snap = snapshots.get(t.id)
        if (!snap) return t
        return { ...t, status: snap.status, approval_status: snap.approval_status ?? null } as Task
      }))
      toast.error(`${failedIds.length} task(s) could not be submitted`)
    }
  }

  async function bulkDelete() {
    const ids = [...checked]
    if (!ids.length) return
    const plural = ids.length === 1 ? '' : 's'
    if (!(await confirmAction({
      title: `Delete ${ids.length} task${plural}?`,
      body: 'They move to Trash and are deleted for good after 30 days.',
      // The button says what it does and to how many. "OK" is the wrong word
      // for this, and it is the word people click without reading.
      confirmLabel: `Delete ${ids.length} task${plural}`,
      destructive: true,
    }))) return
    setChecked(new Set())
    // Snapshot for restoring failed deletes
    const snapshot = tasks.filter(t => ids.includes(t.id))
    const snapshotABM = assignedByMeList.filter(t => ids.includes(t.id))
    // Optimistic remove
    setTasks(prev => prev.filter(t => !ids.includes(t.id)))
    setAssignedByMeList(prev => prev.filter(t => !ids.includes(t.id)))
    // removeTask cannot throw, so one dead request no longer takes the whole
    // batch down with it and leaves every row optimistically removed.
    const results = await Promise.all(ids.map(id => removeTask(id, { silent: true })))
    const failedIds = ids.filter((_, i) => !results[i].ok)
    const successCount = ids.length - failedIds.length
    if (successCount > 0) toast.success(`${successCount} task(s) deleted`)
    if (failedIds.length > 0) {
      // Restore only the tasks that failed to delete
      const failedTasks    = snapshot.filter(t => failedIds.includes(t.id))
      const failedABMTasks = snapshotABM.filter(t => failedIds.includes(t.id))
      setTasks(prev => [...prev, ...failedTasks])
      setAssignedByMeList(prev => [...prev, ...failedABMTasks])
      // Say WHY. "3 task(s) could not be deleted" threw away the server's
      // reason, which is the only part that tells the user what to do next.
      const reason = results.find(r => !r.ok)?.error
      toast.error(reason
        ? `${failedIds.length} task(s) could not be deleted. ${reason}`
        : `${failedIds.length} task(s) could not be deleted`)
    }
  }

  async function bulkChangeStatus(newStatus: string) {
    const ids = [...checked]
    if (!ids.length) return
    setStatusMenuOpen(false)
    setChecked(new Set())
    const snapshot = new Map(tasks.filter(t => ids.includes(t.id)).map(t => [t.id, t.status]))
    setTasks(prev => prev.map(t => ids.includes(t.id) ? { ...t, status: newStatus as TaskStatus } : t))
    // saveManyTasks reports once, with the server's own reason — a status move
    // is usually blocked for a nameable cause ("Blocked by: GST filing",
    // "Upload the required document"), and that detail was being discarded.
    const bulk = await saveManyTasks(ids, { status: newStatus })
    if (bulk.failedIds.length > 0) {
      // Restore only the ones that did not move.
      setTasks(prev => prev.map(t => {
        if (!bulk.failedIds.includes(t.id)) return t
        const old = snapshot.get(t.id)
        return old !== undefined ? { ...t, status: old } : t
      }))
    } else {
      toast.success(`${ids.length} task(s) moved to ${newStatus.replace('_', ' ')}`)
    }
  }

  // Approve or reject a task (for managers/approvers)
  async function handleApproveDecision(taskId: string, decision: 'approve' | 'reject') {
    // Snapshot for rollback
    const task = tasks.find(t => t.id === taskId)
    const pendingTaskSnapshot = pendingTasks.find(t => t.id === taskId)
    const newStatus = decision === 'approve' ? 'completed' : 'todo'
    // Optimistic: update tasks state (for tasks in own list) and remove from pendingTasks
    setTasks(prev => prev.map(t => t.id === taskId
      ? { ...t, status: newStatus as any, approval_status: decision === 'approve' ? 'approved' : 'rejected',
          completed_at: decision === 'approve' ? new Date().toISOString() : null } : t))
    setPendingTasks(prev => prev.filter(t => t.id !== taskId))
    setSelTask(prev => prev?.id === taskId
      ? { ...prev, status: newStatus as any, approval_status: decision === 'approve' ? 'approved' : 'rejected' } : prev)

    const res = await fetch(`/api/tasks/${taskId}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision }),
    })
    if (res.ok) {
      toast.success(decision === 'approve' ? 'Task approved ✓' : 'Task returned to assignee')
    } else {
      // Rollback
      if (task) {
        setTasks(prev => prev.map(t => t.id === taskId ? task : t))
        setSelTask(prev => prev?.id === taskId ? task : prev)
      }
      if (pendingTaskSnapshot) setPendingTasks(prev => [pendingTaskSnapshot, ...prev])
      const d = await res.json().catch(() => ({}))
      toast.error(d.error ?? 'Action failed')
    }
  }

  async function deleteTask(taskId: string) {
    if (!(await confirmAction({
      title: 'Delete this task?',
      body: 'It moves to Trash and is deleted for good after 30 days.',
      confirmLabel: 'Delete task',
      destructive: true,
    }))) return
    setTasks(prev => prev.filter(t => t.id !== taskId))
    setAssignedByMeList(prev => prev.filter(t => t.id !== taskId))
    const res = await removeTask(taskId)
    if (res.ok) toast.success('Moved to Trash')
    refresh()
  }

  async function cloneTask(task: Task) {
    // Server-side clone copies the task AND its subtasks in one call
    const res = await fetch(`/api/tasks/${task.id}/clone`, { method: 'POST' })
    const d = await res.json()
    if (!res.ok) { toast.error(d.error ?? 'Clone failed'); return }
    const newTask = d.data ?? d
    if (newTask?.id) setTasks(prev => [{ ...newTask, assignee: (task as any).assignee, client: (task as any).client } as Task, ...prev])
    const n = d.subtasks_cloned ?? 0
    toast.success(n > 0 ? `Task cloned with ${n} subtask${n === 1 ? '' : 's'}` : 'Task cloned')
  }

  async function patchTaskField(taskId: string, field: string, value: unknown) {
    setInlineEdit(null)
    const prev = tasks.find(t => t.id === taskId)
    // Optimistic update in both task lists
    const applyUpdate = (t: Task) => t.id === taskId ? { ...t, [field]: value } as Task : t
    setTasks(p => p.map(applyUpdate))
    setAssignedByMeList(p => p.map(applyUpdate))
    await saveTask(taskId, { [field]: value }, {
      rollback: () => {
        if (!prev) return
        const undo = (t: Task) => t.id === taskId ? prev : t
        setTasks(p => p.map(undo))
        setAssignedByMeList(p => p.map(undo))
      },
    })
  }

  async function patchSubtaskField(parentId: string, subId: string, field: string, value: unknown) {
    setSubInlineEdit(null)
    setSubAssigneeOpen(null)
    const prev = subtaskMap[parentId]
    setSubtaskMap(p => ({
      ...p,
      [parentId]: (p[parentId] ?? []).map(s => s.id === subId ? { ...s, [field]: value } : s),
    }))
    await saveTask(subId, { [field]: value }, {
      rollback: () => { if (prev) setSubtaskMap(p => ({ ...p, [parentId]: prev })) },
    })
  }

  // Circle button: pending approval shows purple clock; completed shows green tick; others show submit-for-approval on click
  function CircleBtn({ task }: { task: Task }) {
    const isPending = task.approval_status === 'pending' || task.status === 'in_review'
    const isDone    = task.status === 'completed'
    const isComp    = completing.has(task.id)
    const ov        = isOverdue(task.due_date, task.status)

    if (isPending) return (
      <div onClick={e => toggleDone(task, e)}
        role="button" tabIndex={0} aria-label="Pending approval — click to reopen"
        title="Pending approval — click to reopen"
        style={{ width:16, height:16, borderRadius:'50%', flexShrink:0,
          border:'1.5px solid #7c3aed', background:'rgba(124,58,237,0.1)',
          display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer' }}>
        <Clock style={{ width:8, height:8, color:'#7c3aed' }}/>
      </div>
    )
    return (
      <div onClick={e => toggleDone(task, e)}
        role="button" tabIndex={0}
        aria-label={isDone ? 'Mark incomplete' : 'Submit for approval'}
        title={isDone ? 'Mark incomplete' : 'Submit for approval'}
        style={{ width:16, height:16, borderRadius:'50%', flexShrink:0,
          border:`1.5px solid ${isDone?'var(--brand)':ov?'#dc2626':'#cbd5e1'}`,
          background: isDone?'var(--brand)':isComp?'var(--border)':'transparent',
          display:'flex', alignItems:'center', justifyContent:'center',
          cursor:'pointer', transition:'all 0.15s' }}>
        {(isDone||isComp) && <svg viewBox="0 0 10 10" fill="none" style={{width:8,height:8}}>
          <path d="M1.5 5L4 7.5L8.5 2.5" stroke="white" strokeWidth="1.8" strokeLinecap="round"/>
        </svg>}
      </div>
    )
  }

  // ── Computed stats for header strip ──────────────────────────────────────
  const overdueCount = useMemo(() =>
    tasks.filter(t => !!t.due_date && t.due_date < today && !['completed','cancelled','in_review'].includes(t.status)).length,
    [tasks, today])
  const todayCount = useMemo(() =>
    tasks.filter(t => t.due_date === today && !['completed','cancelled','in_review'].includes(t.status) && t.approval_status !== 'pending').length,
    [tasks, today])
  const doneCount = useMemo(() =>
    tasks.filter(t => t.status === 'completed').length,
    [tasks])

  const PageHeader = () => {
    const STATS = [
      { label:'Overdue',        value: overdueCount,        color:'#dc2626', bg:'rgba(220,38,38,0.07)',    icon:'⚠',  section: null as null|'approval' },
      { label:'Due Today',      value: todayCount,          color:'#0d9488', bg:'rgba(13,148,136,0.07)',   icon:'📅', section: null },
      { label:'Needs Approval', value: pendingTasks.length, color:'#7c3aed', bg:'rgba(124,58,237,0.07)',  icon:'⏳', section: 'approval' as const },
      { label:'Completed',      value: doneCount,           color:'#16a34a', bg:'rgba(22,163,74,0.07)',   icon:'✓',  section: null },
    ]
    return (
      <>
        {/* ── Stats strip ── */}
        <div style={{ display:'flex', background:'var(--surface)', borderBottom:'1px solid var(--border)', flexShrink:0 }}>
          {STATS.map((s, i) => {
            const clickable = !!s.section && canManage
            return (
              <div key={i}
                onClick={() => { if (clickable && s.section) { setActiveSection(s.section); setShowAssignedByMe(false) } }}
                style={{ flex:1, padding:'12px 18px', display:'flex', alignItems:'center', gap:12,
                  borderRight: i < STATS.length-1 ? '1px solid var(--border)' : 'none',
                  background: s.bg, cursor: clickable ? 'pointer' : 'default',
                  transition:'filter 0.15s' }}
                onMouseEnter={e => { if (clickable) (e.currentTarget as HTMLElement).style.filter='brightness(0.96)' }}
                onMouseLeave={e => { if (clickable) (e.currentTarget as HTMLElement).style.filter='none' }}>
                <div style={{ width:38, height:38, borderRadius:10, background:'var(--surface)',
                  display:'flex', alignItems:'center', justifyContent:'center',
                  fontSize:18, boxShadow:'0 1px 4px rgba(0,0,0,0.08)', flexShrink:0 }}>
                  {s.icon}
                </div>
                <div>
                  <div style={{ fontSize:24, fontWeight:800, color:s.color, lineHeight:1 }}>{s.value}</div>
                  <div style={{ fontSize:10, color:'var(--text-muted)', fontWeight:600,
                    textTransform:'uppercase', letterSpacing:'0.07em', marginTop:3 }}>{s.label}</div>
                </div>
              </div>
            )
          })}
        </div>

        {/* ── Section navigation ── */}
        <div style={{ display:'flex', alignItems:'center', background:'var(--surface)',
          borderBottom:'1px solid var(--border)', padding:'0 16px', flexShrink:0, gap:2 }}>

          {/* My Tasks */}
          <button onClick={() => { setActiveSection('mine'); setShowAssignedByMe(false) }}
            style={{ display:'flex', alignItems:'center', gap:7, padding:'11px 14px', border:'none',
              background:'transparent', cursor:'pointer', fontSize:13, fontWeight:600,
              borderBottom:`2px solid ${activeSection==='mine'?'var(--brand)':'transparent'}`,
              color: activeSection==='mine' ? 'var(--brand)' : 'var(--text-muted)',
              marginBottom:-1, transition:'color 0.15s' }}>
            My Tasks
            <span style={{ fontSize:11, padding:'1px 7px', borderRadius:99,
              background: activeSection==='mine' ? 'rgba(13,148,136,0.12)' : 'var(--surface-subtle)',
              border:'1px solid var(--border)', color: activeSection==='mine' ? 'var(--brand)' : 'var(--text-secondary)',
              fontWeight:700 }}>
              {tasks.length}
            </span>
          </button>

          {/* Needs Approval */}
          {canManage && (
            <button onClick={() => { setActiveSection('approval'); setShowAssignedByMe(false) }}
              style={{ display:'flex', alignItems:'center', gap:7, padding:'11px 14px', border:'none',
                background:'transparent', cursor:'pointer', fontSize:13, fontWeight:600,
                borderBottom:`2px solid ${activeSection==='approval'?'#7c3aed':'transparent'}`,
                color: activeSection==='approval' ? '#7c3aed' : 'var(--text-muted)',
                marginBottom:-1, transition:'color 0.15s' }}>
              Needs Approval
              {pendingTasks.length > 0 && (
                <span style={{ fontSize:11, padding:'1px 7px', borderRadius:99, fontWeight:700,
                  background: activeSection==='approval' ? '#7c3aed' : 'rgba(124,58,237,0.12)',
                  color: activeSection==='approval' ? '#fff' : '#7c3aed' }}>
                  {pendingTasks.length}
                </span>
              )}
            </button>
          )}

          {/* Assigned by Me */}
          {canManage && (
            <button onClick={() => { setActiveSection('assigned'); setShowAssignedByMe(true) }}
              style={{ display:'flex', alignItems:'center', gap:7, padding:'11px 14px', border:'none',
                background:'transparent', cursor:'pointer', fontSize:13, fontWeight:600,
                borderBottom:`2px solid ${activeSection==='assigned'?'var(--brand)':'transparent'}`,
                color: activeSection==='assigned' ? 'var(--brand)' : 'var(--text-muted)',
                marginBottom:-1, transition:'color 0.15s' }}>
              Assigned by Me
              <span style={{ fontSize:11, padding:'1px 7px', borderRadius:99,
                background: activeSection==='assigned' ? 'rgba(13,148,136,0.12)' : 'var(--surface-subtle)',
                border:'1px solid var(--border)', color: activeSection==='assigned' ? 'var(--brand)' : 'var(--text-secondary)',
                fontWeight:700 }}>
                {assignedByMeList.length}
              </span>
            </button>
          )}

          {/* Focus + List/Board toggle — right side, only for My Tasks section */}
          {activeSection === 'mine' && (
            <div style={{ marginLeft:'auto', display:'flex', alignItems:'center', gap:4, padding:'8px 0' }}>
              <button onClick={() => setFocusMode(v => !v)}
                title={focusMode
                  ? 'Showing only overdue, due today and awaiting approval — click to show everything'
                  : 'Show only what needs doing now: overdue, due today, and awaiting approval'}
                style={{ padding:'5px 12px', borderRadius:7, fontSize:12, fontWeight:600,
                  marginRight:6, cursor:'pointer', transition:'all 0.15s',
                  border: focusMode ? 'none' : '1px solid var(--border)',
                  background: focusMode ? '#d97706' : 'transparent',
                  color: focusMode ? '#fff' : 'var(--text-secondary)' }}>
                ◎ Focus{focusMode ? ` · ${focusedTasks.length}` : ''}
              </button>
              {(['List','Board'] as const).map(t => (
                <button key={t} onClick={() => setTab(t)}
                  style={{ padding:'5px 14px', borderRadius:7, fontSize:12, fontWeight:600,
                    border: tab===t ? 'none' : '1px solid var(--border)',
                    cursor:'pointer', transition:'all 0.15s',
                    background: tab===t ? 'var(--brand)' : 'transparent',
                    color: tab===t ? '#fff' : 'var(--text-secondary)' }}>
                  {t === 'List' ? '≡ List' : '⊞ Board'}
                </button>
              ))}
            </div>
          )}
        </div>
      </>
    )
  }

  // ── Approval section (dedicated view) ────────────────────────────────────
  const ApprovalSection = () => (
    <div style={{ flex:1, overflowY:'auto', background:'var(--surface-subtle)' }}>
      {pendingTasks.length === 0 ? (
        <div style={{ display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center',
          height:'100%', gap:14, padding:40, textAlign:'center' }}>
          <div style={{ width:64, height:64, borderRadius:'50%',
            background:'rgba(124,58,237,0.08)', border:'1px solid rgba(124,58,237,0.2)',
            display:'flex', alignItems:'center', justifyContent:'center', fontSize:28 }}>✓</div>
          <div style={{ fontSize:18, fontWeight:700, color:'var(--text-primary)' }}>All caught up!</div>
          <div style={{ fontSize:13, color:'var(--text-muted)', maxWidth:280, lineHeight:1.6 }}>
            No tasks are currently waiting for your approval. You'll see them here as team members submit work.
          </div>
        </div>
      ) : (
        <div style={{ padding:20, display:'flex', flexDirection:'column', gap:10, maxWidth:900, margin:'0 auto' }}>
          {/* Hero banner */}
          <div style={{ background:'linear-gradient(135deg, rgba(124,58,237,0.1) 0%, rgba(139,92,246,0.05) 100%)',
            border:'1px solid rgba(124,58,237,0.2)', borderRadius:14, padding:'18px 22px',
            display:'flex', alignItems:'center', gap:16, marginBottom:4 }}>
            <div style={{ width:48, height:48, borderRadius:12, background:'rgba(124,58,237,0.12)',
              display:'flex', alignItems:'center', justifyContent:'center', fontSize:24, flexShrink:0 }}>⏳</div>
            <div>
              <div style={{ fontSize:18, fontWeight:800, color:'#7c3aed' }}>
                {pendingTasks.length} task{pendingTasks.length!==1?'s':''} awaiting your review
              </div>
              <div style={{ fontSize:12, color:'var(--text-muted)', marginTop:4 }}>
                Approve to mark complete, or return to the assignee for revisions
              </div>
            </div>
          </div>

          {pendingTasks.map(task => {
            const assignee = task.assignee as {id:string;name:string}|null
            const client   = (task as any).client as {id:string;name:string;color:string}|null
            const ov       = isOverdue(task.due_date, task.status)
            return (
              <div key={task.id}
                onClick={() => setSelTask(selTask?.id===task.id ? null : task)}
                style={{ background:'var(--surface)', border:'1px solid var(--border)',
                  borderRadius:12, padding:'16px 20px', borderLeft:'4px solid #7c3aed',
                  boxShadow:'0 2px 8px rgba(0,0,0,0.05)', cursor:'pointer', transition:'box-shadow 0.15s' }}
                onMouseEnter={e => (e.currentTarget as HTMLElement).style.boxShadow='0 4px 16px rgba(0,0,0,0.1)'}
                onMouseLeave={e => (e.currentTarget as HTMLElement).style.boxShadow='0 2px 8px rgba(0,0,0,0.05)'}>
                <div style={{ display:'flex', alignItems:'flex-start', gap:16 }}>
                  <div style={{ flex:1, minWidth:0 }}>
                    <div style={{ fontSize:15, fontWeight:700, color:'var(--text-primary)', marginBottom:8,
                      overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                      {task.title}
                    </div>
                    <div style={{ display:'flex', alignItems:'center', gap:8, flexWrap:'wrap' }}>
                      {assignee && (
                        <span style={{ display:'inline-flex', alignItems:'center', gap:5, padding:'3px 10px',
                          borderRadius:99, background:'var(--surface-subtle)', border:'1px solid var(--border)',
                          fontSize:12, fontWeight:500, color:'var(--text-secondary)' }}>
                          <Avatar name={assignee.name} size="xs"/>
                          {assignee.name}
                        </span>
                      )}
                      {client && (
                        <span style={{ display:'inline-flex', alignItems:'center', gap:5, padding:'3px 10px',
                          borderRadius:99, background:`${client.color}15`, border:`1px solid ${client.color}44`,
                          fontSize:12, fontWeight:500, color:client.color }}>
                          <span style={{ width:7, height:7, borderRadius:2, background:client.color, flexShrink:0 }}/>
                          {client.name}
                        </span>
                      )}
                      {task.due_date && (
                        <span style={{ fontSize:12, color:ov?'#dc2626':'var(--text-muted)', fontWeight:ov?600:400 }}>
                          📅 {fmtDate(task.due_date)}{ov?' · Overdue':''}
                        </span>
                      )}
                      <PriorityBadge priority={task.priority}/>
                    </div>
                  </div>
                  <div style={{ display:'flex', gap:8, flexShrink:0, alignItems:'center' }}
                    onClick={e => e.stopPropagation()}>
                    <button onClick={() => handleApproveDecision(task.id, 'approve')}
                      style={{ padding:'8px 20px', borderRadius:10, border:'none', cursor:'pointer',
                        background:'linear-gradient(135deg,#0d9488,#0f766e)', color:'#fff',
                        fontSize:13, fontWeight:700, display:'flex', alignItems:'center', gap:5,
                        boxShadow:'0 2px 8px rgba(13,148,136,0.28)', fontFamily:'inherit' }}>
                      ✓ Approve
                    </button>
                    <button onClick={() => handleApproveDecision(task.id, 'reject')}
                      style={{ padding:'8px 18px', borderRadius:10, cursor:'pointer', fontSize:13,
                        fontWeight:600, display:'flex', alignItems:'center', gap:5,
                        border:'1.5px solid var(--border)', background:'var(--surface)',
                        color:'var(--text-secondary)', fontFamily:'inherit' }}>
                      ✕ Return
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )

  // ── Annual compliances (long-lead CA work) ───────────────────────────────
  // One row per task title however many clients it covers, with an expander —
  // "GSTR 9" across 50 clients reads as one line, not fifty.
  // Rendered in two places: the 5th Kanban column (compact) and a collapsed
  // block at the foot of the List view (wide), so neither view loses the work.
  const AnnualGroups = ({ compact }: { compact: boolean }) => (
    <>
      {annualGroups.map(grp => {
        const isOpen   = expandedAnnual.has(grp.title)
        const earliest = grp.tasks[0]?.due_date ?? null
        const latest   = grp.tasks[grp.tasks.length - 1]?.due_date ?? null
        return (
          <div key={grp.title} style={{ background:'var(--surface)', border:'1px solid var(--border)',
            borderRadius: compact ? 8 : 12, borderLeft:'3px solid #d97706', overflow:'hidden' }}>
            {/* Group row — one line per task title, regardless of client count */}
            <button
              title={grp.title}
              onClick={() => setExpandedAnnual(prev => {
                const s = new Set(prev)
                s.has(grp.title) ? s.delete(grp.title) : s.add(grp.title)
                return s
              })}
              style={{ width:'100%', display:'flex', alignItems:'center',
                gap: compact ? 6 : 12, padding: compact ? '9px 10px' : '14px 18px',
                background:'transparent', border:'none', cursor:'pointer', textAlign:'left',
                fontFamily:'inherit' }}>
              <span style={{ fontSize:11, color:'#d97706', flexShrink:0, display:'inline-block',
                transition:'transform 0.15s', transform: isOpen ? 'rotate(0deg)' : 'rotate(-90deg)' }}>▾</span>
              <span style={{ flexShrink:0, fontSize:9, fontWeight:700, background:'rgba(234,179,8,0.15)',
                color:'#b45309', padding:'1px 4px', borderRadius:3 }}>CA</span>
              <span style={{ flex:1, minWidth:0, fontSize: compact ? 13 : 14, fontWeight:700,
                color:'var(--text-primary)', overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                {grp.title}
              </span>
              {!compact && (
                <span style={{ flexShrink:0, fontSize:12, color:'var(--text-muted)' }}>
                  {earliest ? fmtDate(earliest) : '—'}
                  {latest && latest !== earliest ? ` – ${fmtDate(latest)}` : ''}
                </span>
              )}
              <span style={{ flexShrink:0, fontSize: compact ? 10 : 11, fontWeight:700,
                padding: compact ? '1px 7px' : '2px 9px', borderRadius:99,
                background:'rgba(217,119,6,0.12)', color:'#d97706' }}>
                {grp.tasks.length}{compact ? '' : ` client${grp.tasks.length!==1?'s':''}`}
              </span>
            </button>

            {/* Expanded — the individual client tasks behind the single row */}
            {isOpen && (
              <div style={{ borderTop:'1px solid var(--border-light)' }}>
                {grp.tasks.map(task => {
                  const client = (task as any).client as {id:string;name:string;color:string}|null
                  return (
                    <div key={task.id}
                      onClick={() => setSelTask(selTask?.id === task.id ? null : task)}
                      style={ compact
                        ? { display:'flex', alignItems:'center', gap:7, padding:'6px 10px',
                            borderBottom:'1px solid var(--border-light)', cursor:'pointer',
                            background:'var(--surface)' }
                        : { display:'grid', gridTemplateColumns:'22px 1fr 150px 90px 16px',
                            alignItems:'center', gap:10, padding:'8px 18px', minHeight:38,
                            borderBottom:'1px solid var(--border-light)', cursor:'pointer',
                            background:'var(--surface)' } }>
                      <CircleBtn task={task}/>
                      <div style={{ display:'flex', alignItems:'center', gap:5, minWidth:0,
                        ...(compact ? { flex:1 } : {}) }}>
                        {client && <span style={{ width:7, height:7, borderRadius:2, background:client.color, flexShrink:0 }}/>}
                        <span style={{ fontSize: compact ? 12 : 13, color:'var(--text-primary)', overflow:'hidden',
                          whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                          {client?.name ?? 'No client'}
                        </span>
                      </div>
                      <div style={{ fontSize: compact ? 10 : 12, color:'var(--text-muted)', flexShrink:0 }}>
                        {compact ? '' : 'Due '}{task.due_date ? fmtDate(task.due_date) : '—'}
                      </div>
                      {!compact && (
                        <div style={{ fontSize:11, color:'var(--text-muted)' }}>
                          {typeof (task as any)._lead_days === 'number' ? `${(task as any)._lead_days}d lead` : ''}
                        </div>
                      )}
                      <div title={task.priority}
                        style={{ width:8, height:8, borderRadius:'50%', flexShrink:0,
                          background: PRIORITY_CONFIG[task.priority]?.color ?? '#94a3b8' }}/>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </>
  )

  // ── Approval section early return ──────────────────────────────────────
  if (activeSection === 'approval') return (
    <>
      <style>{`
        .mytasks-row:hover .delete-task-btn { opacity: 1 !important; }
        @media (max-width: 640px) { .hide-mobile { display: none !important; } }
      `}</style>
      <PageHeader/>
      <ApprovalSection/>
      <TaskDetailPanel task={selTask} members={members} clients={clients}
        currentUserId={currentUserId} userRole={userRole}
        onClose={() => { setSelTask(null) }}
        onUpdated={handleTaskUpdated}/>
    </>
  )

  if ((activeSection === 'mine' || activeSection === 'assigned') && tab === 'List') return (
    <>
      <style>{`
        .mytasks-row:hover .delete-task-btn { opacity: 1 !important; }
        @media (max-width: 640px) {
          .hide-mobile { display: none !important; }
          .mytasks-row, .mytasks-header { grid-template-columns: 28px 22px 1fr 28px !important; }
          .show-mobile-meta { display: flex !important; }
        }
      `}</style>
      {/* ── Undo completion banners ── */}
      {pendingUndo.length > 0 && (
        <div style={{ position:'fixed', bottom:24, left:'50%', transform:'translateX(-50%)',
          zIndex:9999, display:'flex', flexDirection:'column', gap:8, alignItems:'center' }}>
          {pendingUndo.map(u => (
            <div key={u.taskId} style={{
              display:'flex', alignItems:'center', gap:12,
              padding:'10px 16px', borderRadius:10,
              background:'#1e293b', color:'#fff',
              boxShadow:'0 8px 32px rgba(0,0,0,0.3)',
              fontSize:13, fontWeight:500, minWidth:280,
            }}>
              <span style={{ flex:1, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                {u.action === 'completed' ? '✓' : '⏳'}{' '}
                "{tasks.find(t => t.id === u.taskId)?.title ?? 'Task'}"{' '}
                {u.action === 'completed' ? 'completed' : 'submitted for approval'}
              </span>
              <button onClick={() => fireUndo(u.taskId)}
                style={{ padding:'4px 12px', borderRadius:6, border:'1px solid rgba(255,255,255,0.25)',
                  background:'transparent', color:'#7dd3fc', fontSize:12, fontWeight:700,
                  cursor:'pointer', flexShrink:0, fontFamily:'inherit' }}
                onMouseEnter={e => (e.currentTarget as HTMLElement).style.background='rgba(255,255,255,0.1)'}
                onMouseLeave={e => (e.currentTarget as HTMLElement).style.background='transparent'}>
                Undo
              </button>
            </div>
          ))}
        </div>
      )}
      <div style={{ flex:1, display:'flex', flexDirection:'column', overflow:'hidden', background:'var(--surface)' }}>
        <PageHeader/>

        {/* ── Quick add task bar at top of list (My Tasks only) ── */}
        {canCreate && activeSection === 'mine' && (
          <div style={{ borderBottom: '1px solid var(--border-light)', background: 'var(--surface)' }}>
            <InlineOneTimeTask
              members={members} clients={clients} currentUserId={currentUserId}
              openRef={inlineOpenRef}
              onCreated={(newTask) => {
                if (newTask?.id) {
                  // Only add to "My Tasks" state if the task is assigned to current user
                  const assignedToMe = !newTask.assignee_id || newTask.assignee_id === currentUserId
                  if (assignedToMe) {
                    const enriched = {
                      ...newTask,
                      description:       newTask.description       ?? null,
                      project_id:        newTask.project_id        ?? null,
                      project:           null,
                      is_archived:       false,
                      created_at:        '',
                      approval_required: newTask.approval_required ?? false,
                      completed_at:      null,
                      is_recurring:      newTask.is_recurring      ?? false,
                      estimated_hours:   newTask.estimated_hours   ?? null,
                      approval_status:   null,
                      approver:          null,
                      approver_id:       newTask.approver_id       ?? null,
                      assignee:          members.find(m => m.id === newTask.assignee_id) ?? null,
                      client:            clients.find(cl => cl.id === newTask.client_id) ?? null,
                    }
                    setTasks(prev => [...prev, enriched as any].sort((a, b) => {
                      if (a.due_date && b.due_date) return a.due_date.localeCompare(b.due_date)
                      if (a.due_date) return -1
                      if (b.due_date) return 1
                      return 0
                    }))
                  }
                }
                refresh()
              }}
            />
          </div>
        )}

        {checked.size > 0 && (
          <div style={{ display:'flex', alignItems:'center', gap:12, padding:'8px 20px',
            background:'var(--brand-light)', borderBottom:`1px solid var(--brand-border)`, flexShrink:0 }}>
            <span style={{ fontSize:13, fontWeight:500, color:'var(--brand-dark)' }}>{checked.size} selected</span>
            <button onClick={bulkComplete}
              style={{ background:'var(--brand)', color:'#fff', border:'none', padding:'6px 14px',
                borderRadius:7, fontSize:13, fontWeight:500, cursor:'pointer', display:'flex', alignItems:'center', gap:6 }}>
              <CheckCheck style={{width:13,height:13}}/> Submit for approval
            </button>
            <div style={{ position: 'relative' }}>
              <button
                onClick={() => setStatusMenuOpen(m => !m)}
                style={{ background: 'var(--surface)', color: 'var(--text-primary)', border: '1px solid var(--border)', padding: '6px 14px',
                  borderRadius: 7, fontSize: 13, fontWeight: 500, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                <ArrowUpDown style={{width:13,height:13}}/> Change Status
              </button>
              {statusMenuOpen && (
                <div style={{ position: 'absolute', top: '100%', left: 0, marginTop: 4, zIndex: 50,
                  background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 8,
                  boxShadow: '0 4px 16px rgba(0,0,0,0.12)', minWidth: 160, overflow: 'hidden' }}>
                  {[
                    { value: 'todo',           label: 'To Do',               color: '#64748b' },
                    { value: 'pending_senior', label: 'Pending from Senior', color: '#d97706' },
                    { value: 'pending_client', label: 'Pending from Client', color: '#0891b2' },
                    { value: 'in_review',      label: 'In Review',           color: '#7c3aed' },
                    { value: 'completed',      label: 'Completed',           color: '#16a34a' },
                    { value: 'cancelled',      label: 'Cancelled',           color: '#94a3b8' },
                  ].map(s => (
                    <button key={s.value} onClick={() => bulkChangeStatus(s.value)}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 14px', width: '100%',
                        background: 'none', border: 'none', cursor: 'pointer', fontSize: 13, textAlign: 'left',
                        color: 'var(--text-primary)', fontFamily: 'inherit' }}
                      onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--surface-subtle)'}
                      onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'none'}>
                      <span style={{ width: 8, height: 8, borderRadius: '50%', background: s.color, flexShrink: 0 }}/>
                      {s.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {canManage && (
              <button onClick={bulkDelete}
                style={{ background:'#dc2626', color:'#fff', border:'none', padding:'6px 14px',
                  borderRadius:7, fontSize:13, fontWeight:500, cursor:'pointer', display:'flex', alignItems:'center', gap:6 }}>
                <Trash2 style={{width:13,height:13}}/> Delete
              </button>
            )}
            <button onClick={() => setChecked(new Set(displayTasks.filter((t: any) => !t.custom_fields?._context_task).map(t => t.id)))}
              style={{ background:'transparent', border:'1px solid var(--border)', padding:'5px 12px',
                borderRadius:7, fontSize:12, fontWeight:500, color:'var(--text-secondary)', cursor:'pointer' }}>
              Select all
            </button>
            <button onClick={() => { setChecked(new Set()); setStatusMenuOpen(false) }}
              style={{ background:'none', border:'none', fontSize:12, color:'var(--text-muted)', cursor:'pointer' }}>
              Cancel
            </button>
          </div>
        )}
        {/* Approval badge — compact reminder when approvals exist, click to switch section */}
        {pendingTasks.length > 0 && canManage && (
          <button
            onClick={() => setActiveSection('approval')}
            style={{ display:'flex', alignItems:'center', gap:8, padding:'7px 18px',
              background:'rgba(124,58,237,0.06)', borderBottom:'1px solid rgba(124,58,237,0.15)',
              border:'none', cursor:'pointer', width:'100%', textAlign:'left', fontFamily:'inherit' }}>
            <span style={{ fontSize:18 }}>⏳</span>
            <span style={{ fontSize:12, fontWeight:600, color:'#7c3aed' }}>
              {pendingTasks.length} task{pendingTasks.length!==1?'s':''} waiting for your approval
            </span>
            <span style={{ fontSize:11, color:'#7c3aed', marginLeft:'auto', opacity:0.7 }}>Review →</span>
          </button>
        )}

        {/* Universal filter bar */}
        <UniversalFilterBar clients={clients} members={members} showSearch showPriority showStatus showDueDate showAssignor showCreatedDate showUpdatedDate searchPlaceholder="Search tasks or clients…"/>
        {/* Sort bar */}
        <div style={{ display:'flex', alignItems:'center', gap:6, padding:'5px 18px', borderBottom:'1px solid var(--border-light)', background:'var(--surface)', flexShrink:0 }}>
          <span style={{ fontSize:11, color:'var(--text-muted)', marginLeft:'auto' }}>Sort:</span>
          <div style={{ position:'relative' }}>
            <button onClick={() => setSortOpen(v => !v)}
              style={{ display:'flex', alignItems:'center', gap:4, padding:'3px 10px', borderRadius:6,
                border:'1px solid var(--border)', cursor:'pointer',
                fontSize:11, fontWeight:500, color: sortBy !== 'due_date' ? 'var(--brand)' : 'var(--text-secondary)',
                background: sortBy !== 'due_date' ? 'var(--brand-light)' : 'var(--surface)' }}>
              <SortAsc style={{ width:12, height:12 }}/>
              {sortBy === 'due_date' ? 'Due date' : sortBy === 'created_at' ? 'Created' : 'Modified'}
              {' '}{sortDir === 'asc' ? '↑' : '↓'}
            </button>
            {sortOpen && (
              <div style={{ position:'absolute', top:'100%', right:0, marginTop:4, background:'var(--surface)',
                border:'1px solid var(--border)', borderRadius:10, boxShadow:'0 8px 24px rgba(0,0,0,0.12)',
                zIndex:9999, padding:8, minWidth:160 }} onClick={e => e.stopPropagation()}>
                {([['due_date','Due date'],['created_at','Created date'],['updated_at','Modified date']] as const).map(([val,label]) => (
                  <button key={val} onClick={() => { if (sortBy===val) setSortDir(d => d==='asc'?'desc':'asc'); else { setSortBy(val); setSortDir('asc') } setSortOpen(false) }}
                    style={{ display:'flex', alignItems:'center', justifyContent:'space-between', width:'100%',
                      padding:'7px 10px', borderRadius:6, border:'none', cursor:'pointer', textAlign:'left',
                      background: sortBy===val ? 'var(--brand-light)' : 'transparent',
                      color: sortBy===val ? 'var(--brand)' : 'var(--text-primary)',
                      fontSize:12, fontWeight: sortBy===val ? 600 : 400 }}>
                    {label}
                    {sortBy===val && <span style={{ fontSize:10 }}>{sortDir==='asc'?'↑':'↓'}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        {/* Column headers — 8 cols: checkbox | circle | expand | title | client | due | assignee | actions */}
        <div style={{ display:'grid', gridTemplateColumns:'28px 22px 18px 1fr 150px 80px 90px 40px',
          alignItems:'center', padding:'5px 18px', borderBottom:`1px solid var(--border)`,
          background:'var(--surface-subtle)', flexShrink:0, fontSize:10, fontWeight:700,
          color:'var(--text-muted)', textTransform:'uppercase', letterSpacing:'0.06em' }}>
          <div/><div/><div/>
          <div>Task name</div>
          <div>Client</div>
          <div style={{textAlign:'center'}}>Due date</div>
          <div>{showAssignedByMe ? 'Assignee' : 'Assigned by'}</div>
          <div/>
        </div>

        <div style={{ flex:1, overflowY:'auto' }}>
          {showAssignedByMe && (
            <div style={{ padding:'10px 18px 4px', fontSize:12, fontWeight:600, color:'#0d9488' }}>
              Tasks assigned by me to others
            </div>
          )}
          {/* Empty state when filters yield no results */}
          {displayTasks.length === 0 && tasks.length === 0 && (
            <div style={{ padding:'56px 24px', textAlign:'center' }}>
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.2"
                style={{ margin:'0 auto 14px', display:'block', color:'var(--border)' }}>
                <rect x="3" y="4" width="18" height="18" rx="3"/><path d="M3 9h18M9 4v5M15 4v5M7 14h4M7 17h6"/>
              </svg>
              <p style={{ fontSize:15, fontWeight:600, color:'var(--text-primary)', margin:'0 0 6px' }}>
                No tasks yet
              </p>
              <p style={{ fontSize:13, color:'var(--text-muted)', margin:'0 0 16px' }}>
                Create your first task using the + button above, or press <kbd style={{ padding:'1px 5px', borderRadius:4, border:'1px solid var(--border)', fontSize:11, background:'var(--surface-subtle)', fontFamily:'inherit' }}>N</kbd> anywhere on this page.
              </p>
            </div>
          )}
          {displayTasks.length === 0 && tasks.length > 0 && (
            <div style={{ padding:'48px 24px', textAlign:'center' }}>
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
                style={{ margin:'0 auto 12px', display:'block', opacity:0.3, color:'var(--text-muted)' }}>
                <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
              </svg>
              <p style={{ fontSize:14, fontWeight:600, color:'var(--text-primary)', margin:'0 0 6px' }}>
                No tasks match your filters
              </p>
              <p style={{ fontSize:13, color:'var(--text-muted)', margin:0 }}>
                Try adjusting or clearing the filters above.
              </p>
            </div>
          )}
          {LIST_SECS.map(sec => {
            const secTasks = displayTasks.filter(t => sec.filter(t, today))
              .sort((a, b) => {
                let cmp = 0
                if (sortBy === 'due_date') {
                  if (a.due_date && b.due_date) cmp = a.due_date.localeCompare(b.due_date)
                  else if (a.due_date) cmp = -1
                  else if (b.due_date) cmp = 1
                } else if (sortBy === 'created_at') {
                  cmp = (a.created_at ?? '').localeCompare(b.created_at ?? '')
                } else if (sortBy === 'updated_at') {
                  cmp = ((a as any).updated_at ?? '').localeCompare((b as any).updated_at ?? '')
                }
                return sortDir === 'asc' ? cmp : -cmp
              })
            if (secTasks.length === 0) return null
            return (
              <div key={sec.key}>
                <div style={{ display:'flex', alignItems:'center', gap:6, padding:'6px 18px 5px',
                  fontSize:10, fontWeight:700, textTransform:'uppercase',
                  letterSpacing:'0.06em', color:sec.color }}>
                  ▾ {sec.label}
                  <span style={{ opacity:0.4, fontWeight:400, textTransform:'none', fontSize:10 }}>({secTasks.length})</span>
                </div>
                {secTasks.map(task => {
                  const isContextTask = (task as any).custom_fields?._context_task === true
                  const ov         = isOverdue(task.due_date, task.status)
                  const isPending  = task.approval_status === 'pending' || task.status === 'in_review'
                  const client     = (task as any).client as {id:string;name:string;color:string}|null
                  const creator    = (task as any).creator as {id:string;name:string}|null
                  const isCompliance = (task as any).custom_fields?._ca_compliance === true
                  const isRecurring  = task.is_recurring === true
                  const isProject    = !!task.project_id && !isRecurring && !isCompliance
                  const isSpawnedUnassigned = canManage && !(task as any).assignee_id
                  const typeAccent   = isSpawnedUnassigned ? '#f59e0b' : isCompliance ? '#d97706' : isRecurring ? '#0d9488' : isProject ? '#7c3aed' : '#2563eb'
                  const typeBg = checked.has(task.id) ? 'var(--brand-light)'
                    : isSpawnedUnassigned ? 'rgba(245,158,11,0.10)'
                    : isPending    ? 'var(--pending-surface, #faf5ff)'
                    : ov           ? 'var(--overdue-surface, #fff9f9)'
                    : isCompliance ? 'rgba(234,179,8,0.09)'
                    : isRecurring  ? 'rgba(13,148,136,0.07)'
                    : isProject    ? 'rgba(124,58,237,0.07)'
                    : 'var(--surface)'
                  return (
                    <React.Fragment key={task.id}>
                    <div
                      className="mytasks-row" style={{ display:'grid', gridTemplateColumns:'28px 22px 18px 1fr 150px 80px 90px 40px',
                        alignItems:'center', padding:'0 18px', minHeight:38,
                        borderBottom:`1px solid var(--border-light)`,
                        borderLeft:`3px solid ${typeAccent}`,
                        background: typeBg,
                        cursor:'pointer' }}
                      onClick={() => setSelTask(selTask?.id === task.id ? null : task)}>
                      {isContextTask ? (
                        /* Context tasks can't be checked — they're read-only parent tasks */
                        <div style={{ width:13, height:13 }}/>
                      ) : (
                        <input type="checkbox" checked={checked.has(task.id)}
                          onChange={() => setChecked(p => { const s=new Set(p); s.has(task.id)?s.delete(task.id):s.add(task.id); return s })}
                          onClick={e => e.stopPropagation()} style={{ accentColor:'var(--brand)', width:13, height:13 }}/>
                      )}
                      {isContextTask ? (
                        /* Eye icon — signals read-only context */
                        <div style={{ width:16, height:16, borderRadius:'50%', flexShrink:0,
                          border:'1.5px solid #94a3b8', background:'transparent',
                          display:'flex', alignItems:'center', justifyContent:'center' }}
                          title="Context task — you are assigned a subtask here">
                          <svg viewBox="0 0 10 10" fill="none" style={{width:8,height:8}}>
                            <path d="M1 5s1.5-2.5 4-2.5S9 5 9 5s-1.5 2.5-4 2.5S1 5 1 5Z" stroke="#94a3b8" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
                            <circle cx="5" cy="5" r="1.2" fill="#94a3b8"/>
                          </svg>
                        </div>
                      ) : isRecurring ? (
                        /* Recurring template — not directly completable; instances are completed individually */
                        <div style={{ width:16, height:16, borderRadius:'50%', flexShrink:0,
                          border:'1.5px solid var(--brand)', background:'rgba(13,148,136,0.08)',
                          display:'flex', alignItems:'center', justifyContent:'center' }}
                          title="Recurring template — complete individual occurrences, not the template">
                          <RefreshCw style={{ width:8, height:8, color:'var(--brand)' }}/>
                        </div>
                      ) : <CircleBtn task={task}/>}
                      {/* Expand button — toggle subtasks inline (hidden for subtasks) */}
                      {task.parent_task_id ? (
                        <div title="Subtask" style={{ width:16, height:16, display:'flex', alignItems:'center',
                          justifyContent:'center', fontSize:10, color:'var(--text-muted)', flexShrink:0,
                          userSelect:'none' }}>
                          ↳
                        </div>
                      ) : (
                        <button
                          onClick={async e => {
                            e.stopPropagation()
                            setExpandedTasks(prev => { const s=new Set(prev); s.has(task.id)?s.delete(task.id):s.add(task.id); return s })
                            if (!subtaskMap[task.id]) {
                              const r = await fetch(`/api/tasks?parent_id=${task.id}&limit=50`)
                              const d = await r.json()
                              setSubtaskMap(p => ({ ...p, [task.id]: d.data ?? [] }))
                            }
                          }}
                          title="Subtasks"
                          style={{ width:16, height:16, display:'flex', alignItems:'center', justifyContent:'center',
                            border:'none', background:'transparent', cursor:'pointer', padding:0, borderRadius:3,
                            color: expandedTasks.has(task.id) ? 'var(--brand)' : 'var(--text-muted)',
                            fontSize:9, fontWeight:700, transition:'color 0.1s', flexShrink:0 }}
                          onMouseEnter={e => (e.currentTarget as HTMLElement).style.color='var(--brand)'}
                          onMouseLeave={e => (e.currentTarget as HTMLElement).style.color=expandedTasks.has(task.id)?'var(--brand)':'var(--text-muted)'}>
                          {expandedTasks.has(task.id) ? '▼' : '▶'}
                          {(subtaskMap[task.id]??[]).length > 0 && (
                            <span style={{ fontSize:8, marginLeft:1, opacity:0.7 }}>
                              {(subtaskMap[task.id]??[]).filter((s:any)=>s.status==='completed').length}/{(subtaskMap[task.id]??[]).length}
                            </span>
                          )}
                        </button>
                      )}
                      <div style={{ minWidth:0, overflow:'hidden' }}>
                        <div style={{ fontSize:13,
                          color: task.status==='completed'?'#94a3b8':isPending?'#7c3aed':ov?'#dc2626':'var(--text-primary)',
                          textDecoration: task.status==='completed'?'line-through':'none',
                          overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis',
                          display:'flex', alignItems:'center', gap:6 }}>
                          {task.is_recurring && <RefreshCw style={{ flexShrink:0, width:11, height:11, color:'var(--brand)', marginRight:2 }}/>}
                          {task.project_id && !task.is_recurring && <FolderOpen style={{ flexShrink:0, width:11, height:11, color:'#7c3aed', marginRight:2 }}/>}
                          {isCompliance && <span style={{ flexShrink:0, fontSize:9, fontWeight:700, background:'rgba(234,179,8,0.15)', color:'#b45309', padding:'1px 4px', borderRadius:3 }}>CA</span>}
                          {isContextTask && (
                            /* "context" was jargon — it described why the row was
                               fetched rather than what the reader has to do. The
                               only thing that matters to them is that their piece
                               of work is the subtask, not this task. */
                            <span title="Your part here is a subtask, not this whole task. Only the main assignee can complete or edit the task itself." style={{ flexShrink:0, fontSize:9, fontWeight:700, background:'rgba(8,145,178,0.12)', color:'#0891b2', padding:'1px 5px', borderRadius:3, whiteSpace:'nowrap' }}>
                              ★ Subtask only
                            </span>
                          )}
                          <span className="task-title" style={{ overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis', flex:1 }}>{task.title}</span>
                          {((task as any).custom_fields?._blocked_by?.length > 0) && task.status !== 'completed' && (
                            <span title="Blocked by incomplete tasks" style={{ flexShrink:0, display:'inline-flex', alignItems:'center', gap:2, padding:'1px 5px', borderRadius:4, fontSize:9, fontWeight:700, background:'rgba(220,38,38,0.1)', color:'#dc2626', letterSpacing:'0.02em', whiteSpace:'nowrap' }}>
                              ⊘ Blocked
                            </span>
                          )}
                          {isPending && <span style={{ flexShrink:0, fontSize:11, background:'rgba(124,58,237,0.12)',
                            color:'#7c3aed', padding:'1px 5px', borderRadius:3, fontWeight:500 }}>
                            Pending
                          </span>}
                          {(isCompliance || task.approval_required) && task.status !== 'completed' && (
                            <label
                              title={isCompliance ? 'Upload compliance document' : 'Upload attachment'}
                              onClick={e => e.stopPropagation()}
                              style={{ flexShrink:0, cursor:'pointer', display:'inline-flex', alignItems:'center', justifyContent:'center',
                                width:18, height:18, borderRadius:4, opacity:0.5, transition:'opacity 0.15s, background 0.15s',
                                color: isCompliance ? '#b45309' : 'var(--text-muted)' }}
                              onMouseEnter={e => { const el = e.currentTarget as HTMLElement; el.style.opacity='1'; el.style.background=isCompliance?'rgba(234,179,8,0.15)':'var(--surface-subtle)' }}
                              onMouseLeave={e => { const el = e.currentTarget as HTMLElement; el.style.opacity='0.5'; el.style.background='transparent' }}
                            >
                              <input type="file" style={{ display:'none' }} onClick={e => e.stopPropagation()} onChange={async e => {
                                const file = e.target.files?.[0]; if (!file) return
                                const fd = new FormData(); fd.append('file', file)
                                const res = await fetch(`/api/tasks/${task.id}/attachments`, { method:'POST', body:fd })
                                if (res.ok) toast.success(`Uploaded: ${file.name} ✓`)
                                else toast.error('Upload failed')
                                e.target.value = ''
                              }}/>
                              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" style={{ width:11, height:11 }}>
                                <path d="M8 10V3M5 6l3-3 3 3M3 13h10"/>
                              </svg>
                            </label>
                          )}
                        </div>
                        {/* Mobile: show due date + priority inline */}
                        <div className="show-mobile-meta" style={{ display:'none', alignItems:'center', gap:6, marginTop:2 }}>
                          {task.due_date && <span style={{ fontSize:10, color:ov?'#dc2626':'var(--text-muted)', fontWeight:ov?600:400 }}>{fmtDate(task.due_date)}</span>}
                          {task.priority && task.priority!=='none' && <span style={{ fontSize:10, fontWeight:600, color:
                            task.priority==='urgent'?'#dc2626':task.priority==='high'?'#ea580c':task.priority==='medium'?'#ca8a04':'#16a34a' }}>
                            {task.priority}
                          </span>}
                        </div>
                      </div>
                      {/* Client column — inline editable by managers, and by whoever owns the task */}
                      <div className="hide-mobile" style={{ display:'flex', alignItems:'center', gap:4, overflow:'hidden', paddingRight:4 }}
                        onClick={e => { e.stopPropagation(); if (canEditTask(task)) setInlineEdit({taskId:task.id,field:'client_id'}) }}>
                        {inlineEdit?.taskId===task.id && inlineEdit.field==='client_id' ? (
                          <select autoFocus defaultValue={task.client_id ?? ''}
                            onChange={e => patchTaskField(task.id,'client_id',e.target.value||null)}
                            onBlur={() => setInlineEdit(null)}
                            onClick={e => e.stopPropagation()}
                            style={{ fontSize:11, padding:'2px 5px', borderRadius:6, border:'1px solid var(--brand)',
                              background:'var(--surface)', color:'var(--text-primary)', outline:'none',
                              fontFamily:'inherit', maxWidth:144, cursor:'pointer' }}>
                            <option value="">No client</option>
                            {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                          </select>
                        ) : client ? (
                          <>
                            <span style={{ width:7, height:7, borderRadius:2, background:client.color, flexShrink:0, display:'inline-block' }}/>
                            <span title={client.name + (canEditTask(task) ? ' — click to change' : '')}
                              style={{ fontSize:12, color:'var(--text-muted)', overflow:'hidden', whiteSpace:'nowrap',
                                textOverflow:'ellipsis', cursor: canEditTask(task)?'pointer':'default' }}>{client.name}</span>
                          </>
                        ) : <span style={{ fontSize:12, color:'var(--text-muted)', cursor: canEditTask(task)?'pointer':'default' }}>—</span>}
                      </div>
                      {/* Due date — inline editable for managers */}
                      <div className="hide-mobile" style={{ textAlign:'center', fontSize:12,
                        color: task.due_date===today?'var(--brand)':ov?'#dc2626':'var(--text-muted)',
                        fontWeight: (task.due_date===today||ov)?600:400,
                        cursor: canEditTask(task) ? 'pointer' : 'default' }}
                        onClick={e => { e.stopPropagation(); if (canEditTask(task)) setInlineEdit({taskId:task.id,field:'due_date'}) }}>
                        {inlineEdit?.taskId===task.id && inlineEdit.field==='due_date' ? (
                          <input autoFocus type="date" defaultValue={task.due_date ?? ''}
                            onChange={e => patchTaskField(task.id,'due_date',e.target.value||null)}
                            onBlur={() => setInlineEdit(null)}
                            onClick={e => e.stopPropagation()}
                            style={{ fontSize:11, padding:'1px 4px', borderRadius:5, border:'1px solid var(--brand)',
                              background:'var(--surface)', outline:'none', colorScheme:'light dark', fontFamily:'inherit' }}/>
                        ) : (
                          <span title={canEditTask(task) ? 'Click to change due date' : undefined}>
                            {task.due_date ? fmtDate(task.due_date) : '—'}
                          </span>
                        )}
                      </div>
                      {/* Assignee column — inline editable by managers, and by whoever owns the task */}
                      <div className="hide-mobile" style={{ display:'flex', alignItems:'center', gap:5, overflow:'hidden' }}
                        onClick={e => { e.stopPropagation(); if (canEditTask(task)) setInlineEdit({taskId:task.id,field:'assignee_id'}) }}>
                        {inlineEdit?.taskId===task.id && inlineEdit.field==='assignee_id' ? (
                          <select autoFocus defaultValue={task.assignee_id ?? ''}
                            onChange={e => patchTaskField(task.id,'assignee_id',e.target.value||null)}
                            onBlur={() => setInlineEdit(null)}
                            onClick={e => e.stopPropagation()}
                            style={{ fontSize:11, padding:'2px 5px', borderRadius:6, border:'1px solid var(--brand)',
                              background:'var(--surface)', color:'var(--text-primary)', outline:'none',
                              fontFamily:'inherit', maxWidth:84, cursor:'pointer' }}>
                            <option value="">Unassigned</option>
                            {members.map(m => <option key={m.id} value={m.id}>{m.name.split(' ')[0]}</option>)}
                          </select>
                        ) : showAssignedByMe ? (
                          (() => {
                            const assignee = task.assignee as {id:string;name:string}|null
                            return assignee ? (
                              <span title={canEditTask(task) ? 'Click to reassign' : undefined}
                                style={{ display:'inline-flex', alignItems:'center', padding:'2px 7px', borderRadius:99,
                                background:'var(--surface-subtle)', border:'1px solid var(--border)',
                                fontSize:11, fontWeight:500, color:'var(--text-secondary)',
                                maxWidth:84, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis',
                                cursor: canEditTask(task) ? 'pointer' : 'default' }}>
                                {assignee.name.split(' ')[0]}
                              </span>
                            ) : <span style={{ fontSize:12, color:'var(--text-muted)', cursor: canEditTask(task)?'pointer':'default' }}>—</span>
                          })()
                        ) : (
                          creator ? (
                            <span style={{ display:'inline-flex', alignItems:'center', padding:'2px 7px', borderRadius:99,
                              background:'var(--surface-subtle)', border:'1px solid var(--border)',
                              fontSize:11, fontWeight:500, color:'var(--text-secondary)',
                              maxWidth:84, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                              {creator.name.split(' ')[0]}
                            </span>
                          ) : <span style={{ fontSize:12, color:'var(--text-muted)' }}>—</span>
                        )}
                      </div>
                      {/* Actions — last grid cell: priority dot + clone + delete (hidden for context tasks) */}
                      <div style={{ display:'flex', alignItems:'center', justifyContent:'flex-end', gap:4 }}
                        onClick={e => e.stopPropagation()}>
                        <div title={task.priority}
                          style={{ width:8, height:8, borderRadius:'50%', flexShrink:0,
                            background: PRIORITY_CONFIG[task.priority]?.color ?? '#94a3b8' }}/>
                        {!isContextTask && <>
                          <button onClick={e => { e.stopPropagation(); cloneTask(task) }} title="Clone task"
                            className="delete-task-btn"
                            style={{ opacity:0, transition:'opacity 0.15s', display:'flex', alignItems:'center',
                              justifyContent:'center', width:22, height:22, borderRadius:5, border:'none',
                              background:'transparent', cursor:'pointer', color:'var(--text-muted)' }}
                            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background='rgba(13,148,136,0.1)'; (e.currentTarget as HTMLElement).style.color='var(--brand)' }}
                            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background='transparent'; (e.currentTarget as HTMLElement).style.color='var(--text-muted)' }}>
                            <Copy style={{ width:11, height:11 }}/>
                          </button>
                          {canDelete(task) && (
                            <button onClick={() => deleteTask(task.id)} title="Delete task"
                              className="delete-task-btn"
                              style={{ opacity:0, transition:'opacity 0.15s', display:'flex', alignItems:'center',
                                justifyContent:'center', width:22, height:22, borderRadius:5, border:'none',
                                background:'transparent', cursor:'pointer', color:'var(--text-muted)' }}
                              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background='rgba(220,38,38,0.1)'; (e.currentTarget as HTMLElement).style.color='#dc2626' }}
                              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background='transparent'; (e.currentTarget as HTMLElement).style.color='var(--text-muted)' }}>
                              <Trash2 style={{ width:11, height:11 }}/>
                            </button>
                          )}
                        </>}
                      </div>
                    </div>
                    {/* Inline subtasks — shown when expanded */}
                    {expandedTasks.has(task.id) && (
                      <div style={{ background:'var(--surface-subtle)', borderBottom:'1px solid var(--border-light)' }}>
                        {(subtaskMap[task.id] ?? []).map((sub: any) => (
                          <div key={sub.id} style={{ display:'flex', alignItems:'center', gap:8,
                            padding:'4px 18px 4px 68px', borderBottom:'1px solid var(--border-light)' }}>
                            <button onClick={async e => {
                              e.stopPropagation()
                              const newStatus = sub.status === 'completed' ? 'todo' : 'completed'
                              if (newStatus === 'completed' && sub.custom_fields?._compliance_subtask) {
                                const ar = await fetch(`/api/tasks/${sub.id}/attachments`)
                                const ad = await ar.json().catch(() => ({ data: [] }))
                                if ((ad.data ?? []).length === 0) {
                                  toast.error('📎 Upload the required document before completing this CA compliance subtask')
                                  return
                                }
                              }
                              const subSnap = subtaskMap[task.id]
                              setSubtaskMap(p => ({ ...p, [task.id]: (p[task.id]??[]).map(s => s.id===sub.id?{...s,status:newStatus}:s) }))
                              // Ticking a subtask used to fire and forget. A
                              // blocked one (missing document, incomplete
                              // children) stayed ticked on screen until a
                              // refetch silently un-ticked it.
                              await saveTask(sub.id, {
                                status: newStatus,
                                completed_at: newStatus==='completed'?new Date().toISOString():null,
                              }, {
                                rollback: () => { if (subSnap) setSubtaskMap(p => ({ ...p, [task.id]: subSnap })) },
                              })
                            }}
                              style={{ width:13, height:13, borderRadius:'50%', border:'none', flexShrink:0, cursor:'pointer',
                                background: sub.status==='completed'?'var(--brand)':'transparent',
                                outline:`2px solid ${sub.status==='completed'?'var(--brand)':'var(--border)'}`,
                                display:'flex', alignItems:'center', justifyContent:'center', transition:'all 0.15s' }}>
                              {sub.status==='completed' && (
                                <svg viewBox="0 0 10 10" fill="none" style={{width:8,height:8}}>
                                  <path d="M1.5 5L4 7.5L8.5 2.5" stroke="white" strokeWidth="1.8" strokeLinecap="round"/>
                                </svg>
                              )}
                            </button>
                            <span style={{ flex:1, fontSize:11,
                              color: sub.status==='completed'?'var(--text-muted)':'var(--text-primary)',
                              textDecoration: sub.status==='completed'?'line-through':'none' }}>{sub.title}</span>
                            {/* Subtask due date — inline editable */}
                            <div style={{ position:'relative', flexShrink:0 }}>
                              {subInlineEdit !== null && subInlineEdit.subId===sub.id && subInlineEdit.field==='due_date' ? (
                                <>
                                  <div style={{ position:'fixed', inset:0, zIndex:49 }}
                                    onClick={e => { e.stopPropagation(); setSubInlineEdit(null) }}/>
                                  <input
                                    autoFocus type="date" defaultValue={sub.due_date ?? ''}
                                    onClick={e => e.stopPropagation()}
                                    onChange={e => patchSubtaskField(task.id, sub.id, 'due_date', e.target.value||null)}
                                    onBlur={() => setSubInlineEdit(null)}
                                    style={{ fontSize:11, padding:'2px 4px', borderRadius:5, border:'1px solid var(--brand)',
                                      background:'var(--surface)', outline:'none', colorScheme:'light dark',
                                      fontFamily:'inherit', zIndex:50, position:'relative', width:118 }}/>
                                </>
                              ) : (
                                <button
                                  onClick={e => { e.stopPropagation(); setSubInlineEdit({parentId:task.id,subId:sub.id,field:'due_date'}) }}
                                  style={{ fontSize:10, padding:'2px 7px', borderRadius:99, cursor:'pointer',
                                    border:'1px solid var(--border)', fontFamily:'inherit',
                                    background: sub.due_date?'rgba(13,148,136,0.07)':'var(--surface)',
                                    color: sub.due_date?(isOverdue(sub.due_date,sub.status)?'#dc2626':'var(--brand)'):'var(--text-muted)',
                                    fontWeight: sub.due_date?600:400, whiteSpace:'nowrap' }}>
                                  {sub.due_date ? fmtDate(sub.due_date) : '+ Date'}
                                </button>
                              )}
                            </div>
                            {/* Subtask assignee — inline editable dropdown */}
                            <div style={{ position:'relative', flexShrink:0 }}>
                              {subAssigneeOpen?.subId===sub.id && (
                                <>
                                  <div style={{ position:'fixed', inset:0, zIndex:999 }}
                                    onClick={e => { e.stopPropagation(); setSubAssigneeOpen(null) }}/>
                                  <div style={{ position:'absolute', right:0, top:'calc(100% + 4px)', zIndex:1000,
                                    background:'var(--surface)', border:'1px solid var(--border)',
                                    borderRadius:8, boxShadow:'0 4px 16px rgba(0,0,0,0.12)',
                                    minWidth:148, maxHeight:200, overflowY:'auto' }}>
                                    <button onClick={e => { e.stopPropagation(); patchSubtaskField(task.id, sub.id,'assignee_id',null) }}
                                      style={{ width:'100%', textAlign:'left', padding:'7px 12px', fontSize:12, border:'none',
                                        cursor:'pointer', color:'var(--text-muted)', fontFamily:'inherit',
                                        background: !sub.assignee_id?'var(--surface-subtle)':'transparent' }}>
                                      Unassigned
                                    </button>
                                    {members.map(m => (
                                      <button key={m.id} onClick={e => { e.stopPropagation(); patchSubtaskField(task.id, sub.id,'assignee_id',m.id) }}
                                        style={{ width:'100%', textAlign:'left', padding:'7px 12px', fontSize:12, border:'none',
                                          cursor:'pointer', fontFamily:'inherit', color:'var(--text-primary)',
                                          fontWeight: sub.assignee_id===m.id?600:400,
                                          background: sub.assignee_id===m.id?'var(--surface-subtle)':'transparent' }}>
                                        {m.name}
                                      </button>
                                    ))}
                                  </div>
                                </>
                              )}
                              <button
                                onClick={e => { e.stopPropagation(); setSubAssigneeOpen(p => p?.subId===sub.id ? null : {parentId:task.id,subId:sub.id}) }}
                                style={{ fontSize:10, padding:'2px 7px', borderRadius:99, cursor:'pointer',
                                  border:'1px solid var(--border)', fontFamily:'inherit',
                                  background: sub.assignee_id?'rgba(13,148,136,0.07)':'var(--surface)',
                                  color: sub.assignee_id?'var(--brand)':'var(--text-muted)',
                                  fontWeight: sub.assignee_id?600:400, whiteSpace:'nowrap' }}>
                                {sub.assignee_id ? (members.find(m=>m.id===sub.assignee_id)?.name.split(' ')[0] ?? 'Assigned') : '+ Assign'}
                              </button>
                            </div>
                            {sub.status !== 'completed' && (
                              <label style={{ cursor:'pointer', flexShrink:0, display:'flex', alignItems:'center',
                                gap:3, padding:'1px 6px', borderRadius:99, fontSize:10, fontWeight:600,
                                background:'rgba(13,148,136,0.1)', color:'var(--brand)',
                                border:'1px solid rgba(13,148,136,0.3)' }} onClick={e => e.stopPropagation()}>
                                <input type="file" style={{ display:'none' }}
                                  onChange={async e => {
                                    const file = e.target.files?.[0]; if (!file) return
                                    const fd = new FormData(); fd.append('file', file)
                                    const res = await fetch(`/api/tasks/${sub.id}/attachments`, { method:'POST', body: fd })
                                    if (res.ok) toast.success(`✓ Uploaded: ${file.name}`)
                                    else toast.error('Upload failed')
                                    e.target.value = ''
                                  }}/>
                                ↑ Upload
                              </label>
                            )}
                          </div>
                        ))}
                        {/* Inline add subtask row */}
                        {canManage && (
                          <div style={{ display:'flex', alignItems:'center', gap:6, padding:'4px 18px 5px 68px' }}
                            onClick={e => e.stopPropagation()}>
                            <div style={{ width:13, height:13, borderRadius:'50%', flexShrink:0,
                              border:'1.5px dashed var(--brand)', opacity:0.4 }}/>
                            <input
                              value={subInputs[task.id] ?? ''}
                              onChange={e => setSubInputs(p => ({ ...p, [task.id]: e.target.value }))}
                              onKeyDown={async e => {
                                const val = subInputs[task.id] ?? ''
                                if (e.key==='Enter' && val.trim()) {
                                  setSubInputs(p => ({ ...p, [task.id]: '' }))
                                  const r = await fetch('/api/tasks', {
                                    method:'POST', headers:{'Content-Type':'application/json'},
                                    body: JSON.stringify({ title:val.trim(), parent_task_id:task.id,
                                      assignee_id:task.assignee_id||null, project_id:task.project_id||null })
                                  })
                                  const d = await r.json()
                                  if (r.ok && d.data) setSubtaskMap(p => ({ ...p, [task.id]: [...(p[task.id]??[]), d.data] }))
                                }
                                if (e.key==='Escape') setSubInputs(p => ({ ...p, [task.id]: '' }))
                              }}
                              placeholder="Add subtask… (Enter)"
                              style={{ flex:1, fontSize:11, border:'none', outline:'none',
                                background:'transparent', color:'var(--text-primary)', fontFamily:'inherit' }}/>
                          </div>
                        )}
                      </div>
                    )}
                    </React.Fragment>
                  )
                })}
              </div>
            )
          })}

          {/* ── Annual compliances — same grouped rows as the board column, so
                 List users still reach the parked work ── */}
          {annualTasks.length > 0 && !showAssignedByMe && (
            <div style={{ borderBottom:'1px solid var(--border-light)' }}>
              <button onClick={() => setAnnualListOpen(v => !v)}
                style={{ display:'flex', alignItems:'center', gap:6, padding:'6px 18px 5px',
                  width:'100%', background:'none', border:'none', cursor:'pointer',
                  fontFamily:'inherit', fontSize:10, fontWeight:700, textTransform:'uppercase',
                  letterSpacing:'0.06em', color:'#d97706', textAlign:'left' }}>
                {annualListOpen ? '▾' : '▸'} 🗓 Annual compliances
                <span style={{ opacity:0.5, fontWeight:400, textTransform:'none' }}>
                  ({annualTasks.length})
                </span>
                <span style={{ fontSize:10, color:'#d97706', opacity:0.6, fontWeight:400,
                  textTransform:'none', marginLeft:4 }}>
                  raised {CA_LONG_LEAD_DAYS}+ days early
                </span>
              </button>
              {annualListOpen && (
                <div style={{ padding:'0 18px 10px', display:'flex', flexDirection:'column', gap:8 }}>
                  <AnnualGroups compact={false}/>
                </div>
              )}
            </div>
          )}

          {/* ── CA tasks triggering in next 3 days (owner/admin only) ── */}
          {upcomingCATriggers.length > 0 && !showAssignedByMe && (
            <CATriggerSection triggers={upcomingCATriggers} />
          )}

          {/* Empty state — shown when all sections empty after filtering */}
          {displayTasks.length === 0 && (filterCreator.length > 0 || filterClient.length > 0 || filterPriority.length > 0 || filterStatus.length > 0 || filterSearch || dueDateFrom || dueDateTo) && (
            <div style={{ display:'flex', flexDirection:'column', alignItems:'center', justifyContent:'center',
              padding:'48px 24px', color:'var(--text-muted)', textAlign:'center' }}>
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
                style={{ marginBottom:12, opacity:0.3 }}>
                <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
              </svg>
              <div style={{ fontSize:14, fontWeight:500, marginBottom:4 }}>No tasks match the active filters</div>
              <div style={{ fontSize:12 }}>Try clearing one or more filters above</div>
            </div>
          )}

          {/* Completed — paginated to LIST_DONE_PAGE */}
          {(() => {
            const allDone = displayTasks.filter(t => t.status === 'completed')
            if (!allDone.length) return null
            const visibleDone = listDoneExpanded ? allDone : allDone.slice(0, LIST_DONE_PAGE)
            const hiddenCount = allDone.length - LIST_DONE_PAGE
            return (
              <div>
                <div style={{ display:'flex', alignItems:'center', gap:6, padding:'6px 18px 5px',
                  fontSize:10, fontWeight:700, textTransform:'uppercase', letterSpacing:'0.06em', color:'#16a34a' }}>
                  <button onClick={() => setListDoneExpanded(v => !v)}
                    style={{ background:'none', border:'none', cursor:'pointer', fontSize:10, color:'#16a34a',
                      display:'flex', alignItems:'center', gap:4, padding:0, fontFamily:'inherit', fontWeight:700 }}>
                    {listDoneExpanded ? '▾' : '▸'} Completed
                    <span style={{ opacity:0.4, fontWeight:400, textTransform:'none' }}>({allDone.length})</span>
                  </button>
                  {!listDoneExpanded && allDone.length > LIST_DONE_PAGE && (
                    <span style={{ fontSize:10, color:'#16a34a', opacity:0.6, fontWeight:400, textTransform:'none' }}>
                      showing {LIST_DONE_PAGE} of {allDone.length}
                    </span>
                  )}
                </div>
                {listDoneExpanded && visibleDone.map(task => {
                  const client  = (task as any).client as {id:string;name:string;color:string}|null
                  const creator = (task as any).creator as {id:string;name:string}|null
                  return (
                    <React.Fragment key={task.id}>
                    <div
                      className="mytasks-row" style={{ display:'grid', gridTemplateColumns:'28px 22px 18px 1fr 150px 80px 90px 40px',
                        alignItems:'center', padding:'0 18px', minHeight:38,
                        borderBottom:`1px solid var(--border-light)`,
                        background:'var(--surface)', cursor:'pointer', opacity:0.7 }}
                      onClick={() => setSelTask(selTask?.id === task.id ? null : task)}>
                      <input type="checkbox" checked={checked.has(task.id)}
                        onChange={() => setChecked(p => { const s=new Set(p); s.has(task.id)?s.delete(task.id):s.add(task.id); return s })}
                        onClick={e => e.stopPropagation()} style={{ accentColor:'var(--brand)', width:13, height:13 }}/>
                      <CircleBtn task={task}/>
                      <div/>
                      <div style={{ fontSize:13, color:'var(--text-muted)', textDecoration:'line-through',
                        overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis', paddingRight:8 }}>
                        {task.title}
                      </div>
                      <div className="hide-mobile" style={{ display:'flex', alignItems:'center', gap:4, overflow:'hidden', paddingRight:4 }}>
                        {client ? (
                          <>
                            <span style={{ width:7, height:7, borderRadius:2, background:client.color, flexShrink:0, display:'inline-block' }}/>
                            <span title={client.name} style={{ fontSize:12, color:'var(--text-muted)', overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>{client.name}</span>
                          </>
                        ) : <span style={{ fontSize:12, color:'var(--text-muted)' }}>—</span>}
                      </div>
                      <div style={{ textAlign:'center', fontSize:12, color:'var(--text-muted)' }}>
                        {task.due_date ? fmtDate(task.due_date) : '—'}
                      </div>
                      <div className="hide-mobile" style={{ display:'flex', alignItems:'center', gap:5, overflow:'hidden' }}>
                        {creator ? (
                          <span style={{ display:'inline-flex', alignItems:'center', padding:'2px 7px', borderRadius:99,
                            background:'var(--surface-subtle)', border:'1px solid var(--border)',
                            fontSize:11, fontWeight:500, color:'var(--text-secondary)',
                            maxWidth:84, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                            {creator.name.split(' ')[0]}
                          </span>
                        ) : <span style={{ fontSize:12, color:'var(--text-muted)' }}>—</span>}
                      </div>
                      <div style={{ display:'flex', alignItems:'center', justifyContent:'flex-end', gap:4 }}
                        onClick={e => e.stopPropagation()}>
                        <div title={task.priority}
                          style={{ width:8, height:8, borderRadius:'50%', flexShrink:0,
                            background: PRIORITY_CONFIG[task.priority]?.color ?? '#94a3b8' }}/>
                        <button onClick={e => { e.stopPropagation(); cloneTask(task) }} title="Clone task"
                          className="delete-task-btn"
                          style={{ opacity:0, transition:'opacity 0.15s', display:'flex', alignItems:'center',
                            justifyContent:'center', width:22, height:22, borderRadius:5, border:'none',
                            background:'transparent', cursor:'pointer', color:'var(--text-muted)' }}
                          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background='rgba(13,148,136,0.1)'; (e.currentTarget as HTMLElement).style.color='var(--brand)' }}
                          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background='transparent'; (e.currentTarget as HTMLElement).style.color='var(--text-muted)' }}>
                          <Copy style={{ width:11, height:11 }}/>
                        </button>
                        {canDelete(task) && (
                          <button onClick={() => deleteTask(task.id)} title="Delete task"
                            className="delete-task-btn"
                            style={{ opacity:0, transition:'opacity 0.15s', display:'flex', alignItems:'center',
                              justifyContent:'center', width:22, height:22, borderRadius:5, border:'none',
                              background:'transparent', cursor:'pointer', color:'var(--text-muted)' }}
                            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background='rgba(220,38,38,0.1)'; (e.currentTarget as HTMLElement).style.color='#dc2626' }}
                            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background='transparent'; (e.currentTarget as HTMLElement).style.color='var(--text-muted)' }}>
                            <Trash2 style={{ width:11, height:11 }}/>
                          </button>
                        )}
                      </div>
                    </div>
                    </React.Fragment>
                  )
                })}
                {/* Collapsed view — show just count with expand prompt */}
                {!listDoneExpanded && (
                  <button onClick={() => setListDoneExpanded(true)}
                    style={{ width:'100%', padding:'10px 18px', fontSize:12, fontWeight:500,
                      color:'#16a34a', background:'rgba(22,163,74,0.04)', border:'none',
                      borderTop:'1px solid rgba(22,163,74,0.1)', cursor:'pointer',
                      display:'flex', alignItems:'center', gap:6, fontFamily:'inherit',
                      borderBottom:'1px solid var(--border-light)' }}>
                    <span style={{ width:16, height:16, borderRadius:'50%', background:'rgba(22,163,74,0.15)',
                      display:'flex', alignItems:'center', justifyContent:'center', fontSize:9, fontWeight:800, flexShrink:0 }}>
                      ✓
                    </span>
                    {allDone.length} completed task{allDone.length !== 1 ? 's' : ''}
                    {hiddenCount > 0 && ` · click to expand`}
                  </button>
                )}
                {listDoneExpanded && allDone.length > LIST_DONE_PAGE && (
                  <button onClick={() => setListDoneExpanded(false)}
                    style={{ width:'100%', padding:'8px 18px', fontSize:11, fontWeight:500,
                      color:'var(--text-muted)', background:'transparent', border:'none',
                      borderTop:'1px solid var(--border-light)', cursor:'pointer', fontFamily:'inherit' }}>
                    ▲ Collapse completed
                  </button>
                )}
              </div>
            )
          })()}
        </div>
      </div>

      <TaskDetailPanel task={selTask} members={members} clients={clients}
        currentUserId={currentUserId} userRole={userRole}
        onClose={() => {
          if (panelHasUpdates.current) {
            if (selTask) setTasks(prev => prev.map(t => t.id === panelTaskIdRef.current ? { ...t, ...selTask as unknown as Task } : t))
            toast.success('Task updated')
            panelHasUpdates.current = false
          }
          setSelTask(null)
        }}
        onUpdated={handleTaskUpdated}/>
    </>
  )

  // BOARD VIEW
  return (
    <>
      <style>{`
        .mytasks-row:hover .delete-task-btn { opacity: 1 !important; }
        @media (max-width: 640px) {
          .hide-mobile { display: none !important; }
          .mytasks-row, .mytasks-header {
            grid-template-columns: 28px 22px 1fr 28px !important;
          }
          .show-mobile-meta { display: flex !important; }
        }
      `}</style>
      {completingTask && (
        <CompletionAttachModal
          taskId={completingTask.id}
          taskTitle={completingTask.title}
          onConfirm={async () => {
            const task = completingTask
            setCompletingTask(null)
            setCompleting(p => new Set(p).add(task.id))
            setTasks(prev => prev.map(t => t.id === task.id
              ? { ...t, status: 'completed', completed_at: new Date().toISOString() } : t))
            setSelTask(prev => prev?.id === task.id
              ? { ...prev, status: 'completed', completed_at: new Date().toISOString() } : prev)
            // Remember the real state so a rejected save can be undone.
            const prevStatus      = task.status
            const prevCompletedAt = (task as any).completed_at ?? null
            // The response MUST be checked. As a bare await, a 401 from an
            // expired session — or any other failure — still ran on to the
            // success toast, leaving the task ticked and the person told it
            // saved when nothing had been written.
            // saveTask cannot throw, and it reports the server's own reason
            // ("Blocked by: …", "Upload the required document…") rather than
            // the generic line that used to replace it.
            const res = await saveTask(task.id, {
              status: 'completed', completed_at: new Date().toISOString(),
            }, {
              context: 'Could not save — the task is still open. Please try again.',
              rollback: () => {
                setTasks(prev => prev.map(t => t.id === task.id
                  ? { ...t, status: prevStatus, completed_at: prevCompletedAt } : t))
                setSelTask(prev => prev?.id === task.id
                  ? { ...prev, status: prevStatus, completed_at: prevCompletedAt } : prev)
              },
            })
            if (!res.ok) {
              setCompleting(p => { const s = new Set(p); s.delete(task.id); return s })
              return
            }
            setCompleting(p => { const s = new Set(p); s.delete(task.id); return s })
            toast.success('Task done! 🎉')
            refresh()
          }}
          onCancel={() => setCompletingTask(null)}
        />
      )}
      <PageHeader/>
      {/* Universal filter bar */}
      <UniversalFilterBar clients={clients} members={members} showSearch showPriority showDueDate showAssignor showCreatedDate showUpdatedDate/>

      {/* ── Undo completion banners ── */}
      {pendingUndo.length > 0 && (
        <div style={{ position:'fixed', bottom:24, left:'50%', transform:'translateX(-50%)',
          zIndex:9999, display:'flex', flexDirection:'column', gap:8, alignItems:'center' }}>
          {pendingUndo.map(u => (
            <div key={u.taskId} style={{
              display:'flex', alignItems:'center', gap:12,
              padding:'10px 16px', borderRadius:10,
              background:'#1e293b', color:'#fff',
              boxShadow:'0 8px 32px rgba(0,0,0,0.3)',
              fontSize:13, fontWeight:500, minWidth:280,
            }}>
              <span style={{ flex:1, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                {u.action === 'completed' ? '✓' : '⏳'}{' '}
                "{tasks.find(t => t.id === u.taskId)?.title ?? 'Task'}"{' '}
                {u.action === 'completed' ? 'completed' : 'submitted for approval'}
              </span>
              <button onClick={() => fireUndo(u.taskId)}
                style={{ padding:'4px 12px', borderRadius:6, border:'1px solid rgba(255,255,255,0.25)',
                  background:'transparent', color:'#7dd3fc', fontSize:12, fontWeight:700,
                  cursor:'pointer', flexShrink:0, fontFamily:'inherit', transition:'all 0.1s' }}
                onMouseEnter={e => (e.currentTarget as HTMLElement).style.background='rgba(255,255,255,0.1)'}
                onMouseLeave={e => (e.currentTarget as HTMLElement).style.background='transparent'}>
                Undo
              </button>
            </div>
          ))}
        </div>
      )}

      <div style={{ flex:1, overflowX:'auto', overflowY:'hidden', padding:'14px 20px',
        background:'var(--surface-subtle)', display:'flex', gap:12, alignItems:'flex-start' }}>
        {(() => {
          // Tasks pending manager approval that aren't already in filteredTasks
          const extraPendingForBoard = !showAssignedByMe
            ? pendingTasks.filter(pt => !filteredTasks.some(t => t.id === pt.id))
            : []
          return BOARD_COLS.map(col => {
          const today2 = todayStr()
          // Build base list for this column
          let colTasks = col.status === 'overdue'
            ? displayTasks.filter(t => !!t.due_date && t.due_date < today2
                && !['completed','cancelled','in_review'].includes(t.status)
                && !WAITING_TASK_STATUSES.includes(t.status as TaskStatus)
                && t.approval_status !== 'pending')
            : col.status === 'in_review'
            ? [...displayTasks.filter(t => t.status === 'in_review' || t.approval_status === 'pending'), ...extraPendingForBoard]
            : displayTasks.filter(t =>
                t.status === col.status
                && t.approval_status !== 'pending'
                // Overdue work is lifted into the Overdue column — except in a
                // waiting column, which holds its own tasks however late.
                && (WAITING_TASK_STATUSES.includes(t.status as TaskStatus)
                    || !(!!t.due_date && t.due_date < today2 && t.status !== 'completed')))

          // Apply global filters
          if (filterClient.length > 0)   colTasks = colTasks.filter(t => filterClient.includes((t as any).client?.id ?? ''))
          if (filterPriority.length > 0) colTasks = colTasks.filter(t => filterPriority.includes(t.priority))
          if (filterSearch)   colTasks = colTasks.filter(t => t.title.toLowerCase().includes(filterSearch.toLowerCase()) || ((t as any).client?.name ?? '').toLowerCase().includes(filterSearch.toLowerCase()))
          if (dueDateFrom)    colTasks = colTasks.filter(t => t.due_date && t.due_date >= dueDateFrom)
          if (dueDateTo)      colTasks = colTasks.filter(t => t.due_date && t.due_date <= dueDateTo)
          if (createdFrom)    colTasks = colTasks.filter(t => t.created_at && t.created_at.slice(0,10) >= createdFrom)
          if (createdTo)      colTasks = colTasks.filter(t => t.created_at && t.created_at.slice(0,10) <= createdTo)
          if (updatedFrom)    colTasks = colTasks.filter(t => (t as any).updated_at && (t as any).updated_at.slice(0,10) >= updatedFrom)
          if (updatedTo)      colTasks = colTasks.filter(t => (t as any).updated_at && (t as any).updated_at.slice(0,10) <= updatedTo)
          if (filterCreator.length > 0) colTasks = colTasks.filter(t => filterCreator.includes((t as any).created_by ?? ''))

          // Determine whether to render groups (todo + waiting + pending) or flat (overdue + done).
          // The waiting columns group by due date like 'To do' does: they hold
          // open work with real deadlines, so "Due today / This week" still reads.
          const useGroups = col.status === 'todo' || col.status === 'in_review'
            || col.status === 'pending_senior' || col.status === 'pending_client'
          const groups     = useGroups ? groupByDue(colTasks, today2) : []

          // Paginate done column (flat)
          const allDoneTasks = colTasks
          const flatTasks    = (col.status === 'completed' && !doneExpanded)
            ? colTasks.slice(0, DONE_PAGE)
            : colTasks

          // Total count for column header
          const totalCount = colTasks.length

          // ── Shared task card renderer ──────────────────────────────────────
          const TaskCard = ({ task }: { task: Task }) => {
            const isContextTask = (task as any).custom_fields?._context_task === true
            const assignee  = task.assignee as {id:string;name:string}|null
            const client    = (task as any).client as {id:string;name:string;color:string}|null
            const pri       = PRIORITY_CONFIG[task.priority]
            const isDone    = task.status === 'completed'
            const isPending = task.status === 'in_review' || task.approval_status === 'pending'
            const ov        = isOverdue(task.due_date, task.status)
            const _isComp   = (task as any).custom_fields?._ca_compliance === true
            const _isRec    = task.is_recurring === true
            const _isPrj    = !!task.project_id && !_isRec && !_isComp
            const _accent   = isContextTask ? '#0891b2' : _isComp ? '#d97706' : _isRec ? '#0d9488' : _isPrj ? '#7c3aed' : '#2563eb'
            const _cardBg   = isContextTask ? 'rgba(8,145,178,0.05)' : _isComp ? 'rgba(234,179,8,0.07)' : _isRec ? 'rgba(13,148,136,0.06)' : _isPrj ? 'rgba(124,58,237,0.06)' : 'var(--surface)'
            const isSelected = dragTaskId===task.id || selTask?.id===task.id
            return (
              <div
                draggable={!isContextTask}
                onDragStart={() => { if (!isContextTask) handleDragStart(task.id) }}
                onDragEnd={() => { setDragTaskId(null); setDragOverCol(null) }}
                onClick={() => setSelTask(selTask?.id === task.id ? null : task)}
                style={{ background:_cardBg, borderRadius:8, padding:'9px 10px',
                  cursor: isContextTask ? 'pointer' : 'grab',
                  border:`1px solid ${isSelected?'var(--brand)':isPending?'#ddd6fe':'var(--border)'}`,
                  borderLeft:`3px solid ${isSelected?'var(--brand)':_accent}`,
                  boxShadow: dragTaskId===task.id ? '0 4px 14px rgba(0,0,0,0.12)' : '0 1px 3px rgba(0,0,0,0.05)',
                  opacity: isDone ? 0.65 : dragTaskId===task.id ? 0.5 : 1,
                  transform: dragTaskId===task.id ? 'scale(1.02)' : 'none',
                  transition: 'opacity 0.15s, transform 0.1s' }}>
                {/* Title row */}
                <div style={{ display:'flex', alignItems:'flex-start', gap:6, marginBottom:7 }}>
                  {isContextTask ? (
                    /* Eye icon — read-only context */
                    <div style={{ width:14, height:14, borderRadius:'50%', flexShrink:0, marginTop:1,
                      border:'1.5px solid #94a3b8', background:'transparent',
                      display:'flex', alignItems:'center', justifyContent:'center' }}
                      title="Context task — you have a subtask here">
                      <svg viewBox="0 0 10 10" fill="none" style={{width:7,height:7}}>
                        <path d="M1 5s1.5-2.5 4-2.5S9 5 9 5s-1.5 2.5-4 2.5S1 5 1 5Z" stroke="#94a3b8" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"/>
                        <circle cx="5" cy="5" r="1.2" fill="#94a3b8"/>
                      </svg>
                    </div>
                  ) : _isRec
                    ? /* Recurring template — not directly completable */
                      <div style={{ width:14, height:14, borderRadius:'50%', flexShrink:0, marginTop:1,
                        background:'rgba(13,148,136,0.08)', border:'1.5px solid var(--brand)',
                        display:'flex', alignItems:'center', justifyContent:'center' }}
                        title="Recurring template — complete individual occurrences">
                        <RefreshCw style={{ width:7, height:7, color:'var(--brand)' }}/>
                      </div>
                    : isPending
                    ? <div style={{ width:14, height:14, borderRadius:'50%', flexShrink:0, marginTop:1,
                        background:'rgba(124,58,237,0.1)', border:'1.5px solid #7c3aed',
                        display:'flex', alignItems:'center', justifyContent:'center' }}>
                        <Clock style={{ width:7, height:7, color:'#7c3aed' }}/>
                      </div>
                    : <div onClick={e => toggleDone(task, e)}
                        style={{ width:14, height:14, borderRadius:'50%', flexShrink:0, marginTop:1,
                          background: isDone?'var(--brand)':'transparent',
                          border:`1.5px solid ${isDone?'var(--brand)':ov?'#dc2626':'#cbd5e1'}`,
                          display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', transition:'all 0.15s' }}>
                        {isDone && <svg viewBox="0 0 10 10" fill="none" style={{width:7,height:7}}><path d="M1.5 5L4 7.5L8.5 2.5" stroke="white" strokeWidth="1.5" strokeLinecap="round"/></svg>}
                      </div>
                  }
                  <div style={{ flex:1, minWidth:0 }}>
                    {/* Board is the default tab and carried no label at all —
                        only a faint cyan tint, which reads as decoration. A
                        subtask assignee could sit on this card wondering why
                        they cannot tick it off. */}
                    {isContextTask && (
                      <span title="Your part here is a subtask, not this whole task. Only the main assignee can complete or edit the task itself."
                        style={{ display:'inline-block', marginBottom:3, fontSize:9, fontWeight:700,
                          background:'rgba(8,145,178,0.12)', color:'#0891b2',
                          padding:'1px 5px', borderRadius:3, whiteSpace:'nowrap' }}>
                        ★ Subtask only
                      </span>
                    )}
                    <span style={{ fontSize:13, fontWeight:600, lineHeight:1.4,
                      color: isDone?'var(--text-muted)':isPending?'#7c3aed':ov?'#dc2626':'var(--text-primary)',
                      textDecoration: isDone?'line-through':'none',
                      overflow:'hidden', display:'-webkit-box', WebkitLineClamp:2, WebkitBoxOrient:'vertical' }}>
                      {task.title}
                    </span>
                  </div>
                </div>
                {/* Chips row: context badge + client + assignee */}
                <div style={{ display:'flex', alignItems:'center', gap:4, marginBottom:6, flexWrap:'wrap', opacity: 0.85 }}>
                  {/* Waiting-state chip. The board column already says this,
                      but the list view and the Overdue column do not — and an
                      overdue task blocked on the client reads very differently
                      from one nobody has picked up. */}
                  {(task.status === 'pending_senior' || task.status === 'pending_client') && (
                    <span title={STATUS_CONFIG[task.status].label}
                      style={{ display:'inline-flex', alignItems:'center', gap:3,
                        padding:'2px 6px', borderRadius:99, fontSize:9, fontWeight:700,
                        background: STATUS_CONFIG[task.status].bg,
                        border: `1px solid ${STATUS_CONFIG[task.status].dot}`,
                        color: STATUS_CONFIG[task.status].color, whiteSpace:'nowrap' }}>
                      ⏳ {task.status === 'pending_senior' ? 'Senior' : 'Client'}
                    </span>
                  )}
                  {isContextTask && (
                    <span title="You have a subtask here — this task is shown for context"
                      style={{ display:'inline-flex', alignItems:'center', gap:3,
                        padding:'2px 6px', borderRadius:99, fontSize:9, fontWeight:700,
                        background:'rgba(8,145,178,0.12)', border:'1px solid rgba(8,145,178,0.25)',
                        color:'#0891b2', whiteSpace:'nowrap' }}>
                      📋 context
                    </span>
                  )}
                  {client && (
                    <span title={client.name}
                      style={{ display:'inline-flex', alignItems:'center', gap:3,
                        padding:'2px 6px', borderRadius:99, fontSize:10, fontWeight:600,
                        background:`${client.color}18`, border:`1px solid ${client.color}44`,
                        color: client.color, maxWidth:90, overflow:'hidden',
                        whiteSpace:'nowrap', textOverflow:'ellipsis', cursor:'default' }}>
                      <span style={{ width:5, height:5, borderRadius:1, background:client.color, flexShrink:0 }}/>
                      {client.name.split(' ')[0]}
                    </span>
                  )}
                  {assignee && (
                    <span title={assignee.name}
                      style={{ display:'inline-flex', alignItems:'center', gap:3,
                        padding:'2px 6px', borderRadius:99, fontSize:10, fontWeight:600,
                        background:'var(--surface-subtle)', border:'1px solid var(--border)',
                        color:'var(--text-secondary)', maxWidth:80, overflow:'hidden',
                        whiteSpace:'nowrap', textOverflow:'ellipsis', cursor:'default' }}>
                      <span style={{ width:16, height:16, borderRadius:'50%', background:'var(--brand)',
                        color:'#fff', display:'inline-flex', alignItems:'center', justifyContent:'center',
                        fontSize:8, fontWeight:800, flexShrink:0 }}>
                        {assignee.name[0]?.toUpperCase()}
                      </span>
                      {assignee.name.split(' ')[0]}
                    </span>
                  )}
                </div>
                {/* Footer: priority + blocked badge + due date + icons */}
                <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:4 }}>
                  <div style={{ display:'flex', alignItems:'center', gap:4 }}>
                    <span style={{ display:'inline-flex', alignItems:'center', gap:3,
                      padding:'2px 6px', borderRadius:4, fontSize:10, fontWeight:600,
                      background: pri?.bg ?? '#f8fafc', color: pri?.color ?? '#94a3b8' }}>
                      {task.priority === 'none' ? '—' : task.priority.charAt(0).toUpperCase()+task.priority.slice(1)}
                    </span>
                    {((task as any).custom_fields?._blocked_by?.length > 0) && !isDone && (
                      <span title="Blocked by incomplete tasks" style={{ display:'inline-flex', alignItems:'center', gap:2, padding:'1px 5px', borderRadius:4, fontSize:9, fontWeight:700, background:'rgba(220,38,38,0.1)', color:'#dc2626', letterSpacing:'0.02em', whiteSpace:'nowrap' }}>
                        ⊘ Blocked
                      </span>
                    )}
                  </div>
                  <div style={{ display:'flex', alignItems:'center', gap:4 }}>
                    {task.due_date && (
                      <span style={{ fontSize:10, color: ov?'#dc2626':task.due_date===today2?'var(--brand)':'var(--text-muted)',
                        fontWeight: (ov||task.due_date===today2)?600:400 }}>
                        {fmtDate(task.due_date)}
                      </span>
                    )}
                    {task.is_recurring && <RefreshCw style={{width:8,height:8,color:'var(--brand)'}}/>}
                    {canDelete(task) && !isContextTask && (
                      <button onClick={e => { e.stopPropagation(); deleteTask(task.id) }}
                        title="Delete" style={{ background:'none', border:'none', cursor:'pointer',
                          color:'var(--text-muted)', padding:2, display:'flex', alignItems:'center',
                          borderRadius:4, transition:'all 0.1s' }}
                        onMouseEnter={e => { const el=e.currentTarget as HTMLElement; el.style.color='#dc2626'; el.style.background='rgba(220,38,38,0.1)' }}
                        onMouseLeave={e => { const el=e.currentTarget as HTMLElement; el.style.color='var(--text-muted)'; el.style.background='none' }}>
                        <Trash2 style={{width:9,height:9}}/>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )
          }

          return (
            <div key={col.status}
              onDragOver={e => { e.preventDefault(); setDragOverCol(col.status) }}
              onDragLeave={() => setDragOverCol(null)}
              onDrop={() => handleDrop(col.status)}
              style={{ width:272, flexShrink:0, borderRadius:10, overflow:'hidden',
                maxHeight:'100%', display:'flex', flexDirection:'column',
                background: dragOverCol === col.status ? 'var(--brand-light)' : 'var(--border-light)',
                border: dragOverCol === col.status ? '2px solid var(--brand)' : '1px solid var(--border)',
                transition: 'all 0.15s' }}>

              {/* Column header */}
              <div style={{ display:'flex', alignItems:'center', gap:7, padding:'11px 13px',
                borderBottom:`1px solid var(--border)`, flexShrink:0 }}>
                <div style={{ width:9, height:9, borderRadius:'50%', background:col.color, flexShrink:0 }}/>
                <span style={{ fontSize:13, fontWeight:600, color:'var(--text-primary)', flex:1 }}>{col.label}</span>
                <span style={{ fontSize:12, color:'var(--text-muted)' }}>{totalCount}</span>
              </div>

              <div style={{ padding:8, display:'flex', flexDirection:'column', gap:7, overflowY:'auto', flex:1 }}>
                {useGroups ? (
                  /* ── Grouped columns: To do & Pending approval ── */
                  groups.length === 0
                    ? (
                      <div style={{ display:'flex', flexDirection:'column', alignItems:'center',
                        justifyContent:'center', padding:'32px 12px', gap:10, textAlign:'center' }}>
                        <div style={{ width:36, height:36, borderRadius:'50%',
                          background:'rgba(255,255,255,0.04)', border:'1px dashed var(--border)',
                          display:'flex', alignItems:'center', justifyContent:'center' }}>
                          {col.status === 'in_review'
                            ? <Clock style={{ width:16, height:16, color:'var(--text-muted)' }}/>
                            : <CheckCheck style={{ width:16, height:16, color:'var(--text-muted)' }}/>
                          }
                        </div>
                        <p style={{ fontSize:12, color:'var(--text-muted)', lineHeight:1.5, margin:0 }}>
                          {col.status === 'in_review'
                            ? 'No tasks waiting for approval'
                            : 'All clear — drag a task here or create one above'}
                        </p>
                      </div>
                    )
                    : groups.map(grp => {
                        const gKey = `${col.status}-${grp.key}`
                        const isCollapsed = collapsedGroups.has(gKey)
                        const page = groupPage(gKey)
                        const visible = grp.tasks.slice(0, page * GROUP_PAGE)
                        const hasMore = grp.tasks.length > visible.length
                        return (
                          <div key={grp.key}>
                            {/* Group header */}
                            <button
                              onClick={() => toggleGroup(gKey)}
                              style={{ width:'100%', display:'flex', alignItems:'center', gap:5,
                                padding:'4px 2px 4px 0', background:'none', border:'none',
                                cursor:'pointer', marginBottom: isCollapsed ? 0 : 4 }}>
                              <span style={{ fontSize:10, color: isCollapsed ? 'var(--text-muted)' : grp.color,
                                transition:'transform 0.15s', display:'inline-block',
                                transform: isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)' }}>▾</span>
                              <span style={{ fontSize:10, fontWeight:700, textTransform:'uppercase',
                                letterSpacing:'0.06em', color: isCollapsed ? 'var(--text-muted)' : grp.color }}>
                                {grp.label}
                              </span>
                              <span style={{ fontSize:10, color:'var(--text-muted)', marginLeft:'auto' }}>
                                {grp.tasks.length}
                              </span>
                            </button>

                            {!isCollapsed && (
                              <>
                                <div style={{ display:'flex', flexDirection:'column', gap:6 }}>
                                  {visible.map(task => <TaskCard key={task.id} task={task}/>)}
                                </div>
                                {hasMore && (
                                  <button onClick={() => showMoreGroup(gKey)}
                                    style={{ width:'100%', padding:'6px 0', fontSize:11, fontWeight:600,
                                      color:'var(--text-muted)', background:'transparent', border:'none',
                                      cursor:'pointer', marginTop:4 }}>
                                    ▼ {grp.tasks.length - visible.length} more
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        )
                      })
                ) : (
                  /* ── Flat columns: Overdue & Done ── */
                  <>
                    {flatTasks.length === 0 && (
                      <div style={{ display:'flex', flexDirection:'column', alignItems:'center',
                        justifyContent:'center', padding:'32px 12px', gap:10, textAlign:'center' }}>
                        <div style={{ width:36, height:36, borderRadius:'50%',
                          background:'rgba(255,255,255,0.04)', border:'1px dashed var(--border)',
                          display:'flex', alignItems:'center', justifyContent:'center' }}>
                          {col.status === 'overdue'
                            ? <CheckCircle2 style={{ width:16, height:16, color:'var(--text-muted)' }}/>
                            : <CheckCheck style={{ width:16, height:16, color:'var(--text-muted)' }}/>
                          }
                        </div>
                        <p style={{ fontSize:12, color:'var(--text-muted)', lineHeight:1.5, margin:0 }}>
                          {col.status === 'overdue'
                            ? 'No overdue tasks — great work!'
                            : 'No completed tasks yet'}
                        </p>
                      </div>
                    )}
                    {flatTasks.map(task => <TaskCard key={task.id} task={task}/>)}
                    {col.status === 'completed' && allDoneTasks.length > DONE_PAGE && (
                      <button onClick={() => setDoneExpanded(v => !v)}
                        style={{ width:'100%', padding:'8px', fontSize:11, fontWeight:600,
                          color:'var(--text-muted)', background:'transparent', border:'none',
                          cursor:'pointer', borderTop:'1px solid var(--border-light)', marginTop:2 }}>
                        {doneExpanded ? `▲ Show fewer` : `▼ ${allDoneTasks.length - DONE_PAGE} more`}
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          )
          })
        })()}

        {/* ── 5th column: Annual compliances ──────────────────────────────
            Deliberately rendered outside BOARD_COLS.map and with no drop
            handler: 'annual' is not a task status, so letting a card be
            dragged here would PATCH an invalid status. The four real columns
            keep their existing behaviour untouched. */}
        {annualTasks.length > 0 && (
          <div style={{ width:272, flexShrink:0, borderRadius:10, overflow:'hidden',
            maxHeight:'100%', display:'flex', flexDirection:'column',
            background:'var(--border-light)', border:'1px solid rgba(217,119,6,0.35)' }}>
            <div style={{ display:'flex', alignItems:'center', gap:7, padding:'11px 13px',
              borderBottom:'1px solid var(--border)', flexShrink:0 }}>
              <div style={{ width:9, height:9, borderRadius:'50%', background:'#d97706', flexShrink:0 }}/>
              <span style={{ fontSize:13, fontWeight:600, color:'var(--text-primary)', flex:1 }}>
                Annual compliances
              </span>
              <span style={{ fontSize:12, color:'var(--text-muted)' }}>{annualTasks.length}</span>
            </div>
            <div style={{ padding:'6px 10px 8px', fontSize:10, color:'var(--text-muted)',
              lineHeight:1.5, borderBottom:'1px solid var(--border-light)' }}>
              Raised {CA_LONG_LEAD_DAYS}+ days early — nothing to do yet. Returns to To do
              within {CA_SURFACE_WITHIN_DAYS} days of the due date.
            </div>
            <div style={{ padding:8, display:'flex', flexDirection:'column', gap:7, overflowY:'auto', flex:1 }}>
              <AnnualGroups compact/>
            </div>
          </div>
        )}
      </div>
      <TaskDetailPanel task={selTask} members={members} clients={clients}
        currentUserId={currentUserId} userRole={userRole}
        onClose={() => {
          if (panelHasUpdates.current) {
            if (selTask) setTasks(prev => prev.map(t => t.id === panelTaskIdRef.current ? { ...t, ...selTask as unknown as Task } : t))
            toast.success('Task updated')
            panelHasUpdates.current = false
          }
          setSelTask(null)
        }}
        onUpdated={handleTaskUpdated}/>
    </>
  )
}