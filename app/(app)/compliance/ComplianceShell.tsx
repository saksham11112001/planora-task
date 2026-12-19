'use client'
import { useState, useEffect, useRef, useCallback } from 'react'
import { useSearchParams } from 'next/navigation'
import { FileCheck, ChevronRight, Search, ClipboardList, ShieldCheck } from 'lucide-react'
import { CAMasterView } from './CAMasterView'
import { CAClientSetupView } from './CAClientSetupView'
import { CAAssignByTaskView } from './CAAssignByTaskView'
import { financialYearOf } from '@/lib/ca/financialYear'
import { todayInCountry } from '@/lib/locale/countries'
import { CATasksView } from './CATasksView'
import { CADSCTrackerView } from './CADSCTrackerView'
import { TaskDetailPanel } from '@/components/tasks/TaskDetailPanel'
import { toast } from '@/store/appStore'
import { saveTask } from '@/lib/tasks/mutate'
import type { Task } from '@/types'
import { useEscapeToClose } from '@/lib/hooks/useEscapeToClose'

interface Props { userRole: string; currentUserId: string }

/* ─── Step 3: Kanban Board ─────────────────────────────────────── */

interface KanbanTask {
  id: string
  name: string
  group_name: string
  status: string
  priority: string
  due_date?: string | null
  is_recurring?: boolean
  next_occurrence_date?: string | null
  custom_fields?: Record<string, any> | null
  _raw?: any
  _taskId?: string
  _assignmentActive: boolean
  _nextDueDate?: string | null
  _daysBeforeDue?: number
  assignee?: { id: string; name: string } | null
  approver?: { id: string; name: string } | null
}

interface KanbanClient { id: string; name: string; color: string }

const STATUS_STYLE: Record<string, { bg: string; color: string; label: string }> = {
  todo:      { bg: '#f1f5f9', color: '#64748b', label: 'To do' },
  pending_senior: { bg: 'rgba(217,119,6,0.10)', color: '#d97706', label: 'Pending from Senior' },
  pending_client: { bg: 'rgba(8,145,178,0.10)', color: '#0891b2', label: 'Pending from Client' },
  in_review: { bg: '#fdf4ff', color: '#9333ea', label: 'In review' },
  completed: { bg: '#f0fdf4', color: '#16a34a', label: 'Completed' },
  upcoming:  { bg: '#fff7ed', color: '#ea580c', label: '⏰ Upcoming' },
}

function nextDueDateFromDates(dates: Record<string, string>): string | null {
  const today = new Date().toISOString().split('T')[0]
  const future = Object.values(dates ?? {}).filter(d => d >= today).sort()
  return future[0] ?? null
}

function buildTaskList(assignJson: any, taskJson: any): KanbanTask[] {
  const assignments: any[] = assignJson.data ?? []
  const allClientTasks: any[] = Array.isArray(taskJson) ? taskJson : (taskJson.data ?? [])
  const spawnedTasks = allClientTasks.filter((t: any) => t.custom_fields?._ca_compliance === true)
  const spawnedByName = new Map<string, any>()
  for (const t of spawnedTasks) {
    const existing = spawnedByName.get(t.title)
    if (!existing || (t.due_date ?? '') > (existing.due_date ?? '')) spawnedByName.set(t.title, t)
  }
  const assignmentTasks: KanbanTask[] = assignments.map((a: any) => {
    const master = a.master_task ?? {}
    const spawned = spawnedByName.get(master.name ?? '')
    // Completed instances mean the period is done — show upcoming with the NEXT date
    const isCompleted = spawned?.status === 'completed'
    const nextFromMaster = nextDueDateFromDates(master.dates ?? {})
    return {
      id: a.id, name: master.name ?? 'Unnamed', group_name: master.group_name ?? '',
      status: isCompleted ? 'upcoming' : (spawned?.status ?? 'upcoming'),
      priority: master.priority ?? 'medium',
      due_date: isCompleted ? nextFromMaster : (spawned?.due_date ?? null),
      is_recurring: spawned?.is_recurring ?? false,
      next_occurrence_date: spawned?.next_occurrence_date ?? null,
      custom_fields: spawned?.custom_fields ?? null,
      _raw: isCompleted ? null : (spawned ?? null),
      _taskId: spawned?.id ?? null, _assignmentActive: a.is_active ?? true,
      _nextDueDate: isCompleted ? nextFromMaster : (spawned?.due_date ?? nextFromMaster),
      _daysBeforeDue: master.days_before_due ?? 7,
      assignee: (a.assignee as { id: string; name: string } | null) ?? null,
      approver: (a.approver as { id: string; name: string } | null) ?? null,
    }
  })
  const assignedNames = new Set(assignments.map((a: any) => (a.master_task?.name ?? '').toLowerCase().trim()))
  const unlinkedTasks: KanbanTask[] = spawnedTasks
    .filter((t: any) => !assignedNames.has((t.title ?? '').toLowerCase().trim()))
    .map((t: any) => ({
      id: t.id, name: t.title ?? 'Unnamed', group_name: '', status: t.status ?? 'todo',
      priority: t.priority ?? 'medium', due_date: t.due_date ?? null,
      is_recurring: t.is_recurring ?? false, next_occurrence_date: t.next_occurrence_date ?? null,
      custom_fields: t.custom_fields ?? null, _raw: t, _taskId: t.id, _assignmentActive: true,
    }))
  return [...assignmentTasks, ...unlinkedTasks]
}

function CAKanbanView({ userRole, currentUserId }: { userRole: string; currentUserId: string }) {
  const [clients,       setClients]       = useState<KanbanClient[]>([])
  const [members,       setMembers]       = useState<{ id: string; name: string }[]>([])
  const [search,        setSearch]        = useState('')
  const [clientTasks,   setClientTasks]   = useState<Record<string, KanbanTask[]>>({})
  const [batchLoading,  setBatchLoading]  = useState(true)   // true until first batch load completes
  const [allBoards,     setAllBoards]     = useState<Record<string, Record<string, 'active' | 'paused'>>>({})
  const [selTask,       setSelTask]       = useState<Task | null>(null)
  const [selUpcoming,   setSelUpcoming]   = useState<KanbanTask | null>(null)
  useEscapeToClose(!!selUpcoming, () => setSelUpcoming(null))
  const [selUpcomingClientId, setSelUpcomingClientId] = useState<string | null>(null)
  // raw CA tasks per client — used for history lookup
  const [rawTasksByClient, setRawTasksByClient] = useState<Record<string, any[]>>({})
  const pausedDatesRef = useRef<Record<string, string | null>>({})

  // Propagate assignee/approver changes to all pending/todo instances
  const [propagateModal, setPropagateModal] = useState<{
    taskTitle: string
    clientId: string
    clientName: string
    fields: { assignee_id?: string | null; approver_id?: string | null }
  } | null>(null)
  const [propagating, setPropagating] = useState(false)
  useEscapeToClose(!!propagateModal && !propagating, () => setPropagateModal(null))

  async function handlePropagate() {
    if (!propagateModal) return
    setPropagating(true)
    try {
      const res = await fetch('/api/ca/propagate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          old_name:  propagateModal.taskTitle,
          client_id: propagateModal.clientId,
          fields:    propagateModal.fields,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) toast.error(json.error ?? 'Failed to propagate changes')
      else toast.success(`Updated ${json.updated ?? 0} pending task${(json.updated ?? 0) !== 1 ? 's' : ''}`)
    } catch {
      toast.error('Failed to propagate changes')
    }
    setPropagating(false)
    setPropagateModal(null)
  }

  // ── Batch load: 4 requests total regardless of client count ──────────────────
  // Old pattern: 2 + (N × 2) requests (N = number of clients).
  // With 200 clients that was 402 simultaneous API calls on mount.
  // New pattern: fetch clients, team, ALL org assignments, and ALL CA compliance
  // tasks in one Promise.all, then group by client_id in memory.
  const loadAll = useCallback(async () => {
    setBatchLoading(true)
    try {
      const [clientsRes, teamRes, assignRes, tasksRes] = await Promise.all([
        fetch('/api/clients').then(r => r.json()),
        fetch('/api/team').then(r => r.json()),
        // No client_id → returns all org assignments (the API already supports this)
        fetch('/api/ca/assignments?include_inactive=true').then(r => r.json()),
        fetch('/api/tasks?top_level=true&ca_compliance=true').then(r => r.json()),
      ])

      const clientList: KanbanClient[] = (Array.isArray(clientsRes) ? clientsRes : (clientsRes.data ?? []))
        .map((c: any) => ({ id: c.id, name: c.name, color: c.color ?? '#94a3b8' }))

      setClients(clientList)
      setMembers(((teamRes.data ?? []) as any[]).map((m: any) => ({
        id: m.user_id, name: (m.users as any)?.name ?? '',
      })))

      // Group assignments by client_id
      const allAssignments: any[] = assignRes.data ?? []
      const assignsByClient = new Map<string, any[]>()
      for (const a of allAssignments) {
        const cid = a.client_id
        if (!assignsByClient.has(cid)) assignsByClient.set(cid, [])
        assignsByClient.get(cid)!.push(a)
      }

      // Group CA compliance tasks by client_id
      const allCATasks: any[] = tasksRes.data ?? []
      const tasksByClient = new Map<string, any[]>()
      for (const t of allCATasks) {
        const cid = t.client_id
        if (!cid) continue
        if (!tasksByClient.has(cid)) tasksByClient.set(cid, [])
        tasksByClient.get(cid)!.push(t)
      }

      // Build task lists and board states for every client at once
      const newClientTasks: Record<string, KanbanTask[]> = {}
      const newBoards:      Record<string, Record<string, 'active' | 'paused'>> = {}

      for (const client of clientList) {
        const tasks = buildTaskList(
          { data: assignsByClient.get(client.id) ?? [] },
          { data: tasksByClient.get(client.id) ?? [] },
        )
        newClientTasks[client.id] = tasks

        // Build full DB state for every task — both active and paused
        const defaultBoard: Record<string, 'active' | 'paused'> = {}
        for (const t of tasks) { defaultBoard[t.id] = t._assignmentActive ? 'active' : 'paused' }
        try {
          const stored = localStorage.getItem(`ca_board_${client.id}`)
          // DB state wins: spread localStorage first, then defaultBoard overrides it.
          // This prevents stale localStorage entries from incorrectly showing paused tasks as active.
          newBoards[client.id] = stored ? { ...JSON.parse(stored), ...defaultBoard } : defaultBoard
        } catch {
          newBoards[client.id] = defaultBoard
        }
      }

      setClientTasks(newClientTasks)
      setAllBoards(newBoards)

      // Store raw tasks per client for history lookup
      const rawMap: Record<string, any[]> = {}
      for (const client of clientList) {
        rawMap[client.id] = tasksByClient.get(client.id) ?? []
      }
      setRawTasksByClient(rawMap)
    } catch {
      // silent — columns remain empty, user can refresh
    } finally {
      setBatchLoading(false)
    }
  }, [])

  useEffect(() => { loadAll() }, [loadAll])

  async function toggleTaskBoard(clientId: string, taskId: string, newCol: 'active' | 'paused') {
    const task = (clientTasks[clientId] ?? []).find(t => t.id === taskId)
    if (!task) return
    const prevBoard = allBoards[clientId] ?? {}
    const newBoard  = { ...prevBoard, [taskId]: newCol }
    const writeBoard = (board: Record<string, 'active' | 'paused'>) => {
      setAllBoards(p => ({ ...p, [clientId]: board }))
      try { localStorage.setItem(`ca_board_${clientId}`, JSON.stringify(board)) } catch {}
    }
    writeBoard(newBoard)
    const isPausing = newCol === 'paused'
    // Everything below used to sit inside `try { … } catch {}`. An empty catch
    // meant a pause that failed outright still looked paused — and because the
    // column is mirrored into localStorage, the app kept telling the user that
    // after a reload too.
    const undo = () => writeBoard(prevBoard)
    try {
      const assignmentRes = await fetch(`/api/ca/assignments/${task.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: !isPausing }),
      })
      if (!assignmentRes.ok) {
        undo()
        const d = await assignmentRes.json().catch(() => ({}))
        toast.error(d.error ?? `Could not ${isPausing ? 'pause' : 'resume'} this compliance task`)
        return
      }
      if (task._taskId && task.is_recurring) {
        if (isPausing) {
          const originalDate = task.next_occurrence_date ?? task.due_date ?? null
          pausedDatesRef.current[task.id] = originalDate
          const r = await saveTask(task._taskId, {
            next_occurrence_date: null, custom_fields: { _paused_next_date: originalDate },
          }, { rollback: undo })
          if (!r.ok) return
          setClientTasks(p => ({ ...p, [clientId]: (p[clientId]??[]).map(t => t.id === taskId ? { ...t, next_occurrence_date: null } : t) }))
        } else {
          const restoreDate = pausedDatesRef.current[task.id] ?? task.custom_fields?._paused_next_date ?? null
          delete pausedDatesRef.current[task.id]
          const r = await saveTask(task._taskId, {
            next_occurrence_date: restoreDate, custom_fields: { _paused_next_date: null },
          }, { rollback: undo })
          if (!r.ok) return
          setClientTasks(p => ({ ...p, [clientId]: (p[clientId]??[]).map(t => t.id === taskId ? { ...t, next_occurrence_date: restoreDate } : t) }))
        }
      }
    } catch {
      undo()
      toast.error('Could not reach the server. Nothing was changed.')
    }
  }

  function KanbanCard({ task, clientId }: { task: KanbanTask; clientId: string }) {
    const isPaused    = (allBoards[clientId] ?? {})[task.id] === 'paused'
    const statusStyle = STATUS_STYLE[task.status] ?? STATUS_STYLE.upcoming
    return (
      <div
        onClick={() => { setSelUpcoming(task); setSelUpcomingClientId(clientId) }}
        style={{
          background: 'var(--surface)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '8px 10px', marginBottom: 6, cursor: 'pointer',
          boxShadow: '0 1px 3px rgba(0,0,0,0.05)', transition: 'box-shadow 0.12s',
        }}
        onMouseEnter={e => (e.currentTarget as any).style.boxShadow = '0 3px 10px rgba(0,0,0,0.1)'}
        onMouseLeave={e => (e.currentTarget as any).style.boxShadow = '0 1px 3px rgba(0,0,0,0.05)'}
      >
        <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 5,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {task.name}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, fontWeight: 600,
            background: task.priority === 'high' || task.priority === 'urgent' ? '#fef2f2' : task.priority === 'medium' ? '#fffbeb' : '#f0fdf4',
            color: task.priority === 'high' || task.priority === 'urgent' ? '#dc2626' : task.priority === 'medium' ? '#b45309' : '#16a34a' }}>
            {task.priority}
          </span>
          <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, fontWeight: 600,
            background: statusStyle.bg, color: statusStyle.color }}>
            {statusStyle.label}
          </span>
          {task.due_date && (
            <span style={{ fontSize: 10, color: 'var(--text-muted)', marginLeft: 'auto' }}>
              {task.due_date.slice(0, 10)}
            </span>
          )}
        </div>
        {(task.assignee || task.approver) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 5, flexWrap: 'wrap' }}>
            {task.assignee && (
              <span style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 10, color: 'var(--text-muted)' }}>
                <span style={{ width: 14, height: 14, borderRadius: '50%', background: '#0d9488', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 8, fontWeight: 700, flexShrink: 0 }}>
                  {task.assignee.name.charAt(0).toUpperCase()}
                </span>
                {task.assignee.name}
              </span>
            )}
            {task.approver && (
              <span style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 10, color: 'var(--text-muted)' }}>
                <span style={{ width: 14, height: 14, borderRadius: '50%', background: '#7c3aed', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 8, fontWeight: 700, flexShrink: 0 }}>
                  {task.approver.name.charAt(0).toUpperCase()}
                </span>
                {task.approver.name} <span style={{ opacity: 0.5 }}>(approver)</span>
              </span>
            )}
          </div>
        )}
        {/* Pause / Activate toggle */}
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
          <button
            onClick={e => { e.stopPropagation(); toggleTaskBoard(clientId, task.id, isPaused ? 'active' : 'paused') }}
            style={{ fontSize: 10, padding: '2px 9px', borderRadius: 4, cursor: 'pointer',
              border: `1px solid ${isPaused ? '#0d9488' : '#f59e0b'}`,
              background: 'transparent',
              color: isPaused ? '#0d9488' : '#b45309',
              fontWeight: 600, fontFamily: 'inherit', transition: 'all 0.12s' }}>
            {isPaused ? '▶ Activate' : '⏸ Pause'}
          </button>
        </div>
      </div>
    )
  }

  const q = search.trim().toLowerCase()
  const visibleClients = q
    ? clients.filter(c => {
        if (c.name.toLowerCase().includes(q)) return true
        const tasks = clientTasks[c.id] ?? []
        return tasks.some(t => t.name.toLowerCase().includes(q))
      })
    : clients

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden' }}>
      <TaskDetailPanel
        task={selTask}
        members={members}
        clients={clients}
        currentUserId={currentUserId}
        userRole={userRole}
        onClose={() => setSelTask(null)}
        onUpdated={(fields) => {
          if (fields) {
            // Keep panel open — update selTask optimistically so fields reflect immediately
            setSelTask(prev => prev ? { ...prev, ...fields } as Task : null)

            // Offer to propagate assignee / approver changes to all pending instances
            const taskClientId = (selTask as any)?.client_id ?? null
            if (taskClientId) {
              const assigneeChanged = 'assignee_id' in fields && fields.assignee_id !== (selTask as any)?.assignee_id
              const approverChanged = 'approver_id' in fields && (fields.approver_id as any) !== (selTask as any)?.approver_id
              if (assigneeChanged || approverChanged) {
                const propFields: { assignee_id?: string | null; approver_id?: string | null } = {}
                if (assigneeChanged) propFields.assignee_id = fields.assignee_id as string | null
                if (approverChanged) propFields.approver_id = fields.approver_id as string | null
                setPropagateModal({
                  taskTitle:  selTask?.title ?? '',
                  clientId:   taskClientId,
                  clientName: clients.find(c => c.id === taskClientId)?.name ?? 'this client',
                  fields:     propFields,
                })
              }
            }
          }
          // Batch-reload all client cards in the background
          loadAll()
        }}
      />

      {/* ── Propagation modal ── */}
      {propagateModal && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 1200,
          background: 'rgba(0,0,0,0.45)', backdropFilter: 'blur(2px)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}
          onClick={() => !propagating && setPropagateModal(null)}>
          <div onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--surface)', borderRadius: 14,
              boxShadow: '0 20px 60px rgba(0,0,0,0.25)',
              padding: '28px 28px 22px', maxWidth: 440, width: '90%',
              border: '1px solid var(--border)',
            }}>
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14, marginBottom: 16 }}>
              <div style={{
                width: 40, height: 40, borderRadius: 10, flexShrink: 0,
                background: 'rgba(13,148,136,0.12)',
                display: 'flex', alignItems: 'center', justifyContent: 'center',
              }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#0d9488" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                  <circle cx="9" cy="7" r="4"/>
                  <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
                  <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
                </svg>
              </div>
              <div>
                <p style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)', margin: '0 0 4px' }}>
                  Update pending tasks?
                </p>
                <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0, lineHeight: 1.5 }}>
                  {propagateModal.fields.assignee_id !== undefined && propagateModal.fields.approver_id !== undefined
                    ? 'The assignee and approver were changed.'
                    : propagateModal.fields.assignee_id !== undefined
                    ? 'The assignee was changed.'
                    : 'The approver was changed.'}
                  {' '}Would you like to apply this to all pending &amp; in-progress{' '}
                  <em>&quot;{propagateModal.taskTitle}&quot;</em> tasks for{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>{propagateModal.clientName}</strong>?
                </p>
              </div>
            </div>
            <div style={{ height: 1, background: 'var(--border)', margin: '0 0 18px' }}/>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
              <button
                onClick={() => setPropagateModal(null)}
                disabled={propagating}
                style={{
                  padding: '8px 18px', borderRadius: 8, border: '1px solid var(--border)',
                  background: 'transparent', color: 'var(--text-secondary)',
                  fontSize: 13, fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit',
                  opacity: propagating ? 0.5 : 1,
                }}>
                No, just this task
              </button>
              <button
                onClick={handlePropagate}
                disabled={propagating}
                style={{
                  padding: '8px 18px', borderRadius: 8, border: 'none',
                  background: '#0d9488', color: '#fff',
                  fontSize: 13, fontWeight: 600, cursor: propagating ? 'not-allowed' : 'pointer',
                  fontFamily: 'inherit', display: 'flex', alignItems: 'center', gap: 6,
                  opacity: propagating ? 0.7 : 1,
                }}>
                {propagating && (
                  <div style={{ width: 12, height: 12, border: '2px solid rgba(255,255,255,0.4)', borderTopColor: '#fff', borderRadius: '50%', animation: 'spin 0.7s linear infinite' }}/>
                )}
                Yes, update pending tasks
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Upcoming overlay */}
      {selUpcoming && !selTask && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)', zIndex: 999,
          display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          onClick={() => setSelUpcoming(null)}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'var(--surface)', borderRadius: 14, padding: 28,
            minWidth: 340, maxWidth: 420, boxShadow: '0 8px 40px rgba(0,0,0,0.18)', border: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 18 }}>
              <span style={{ fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>{selUpcoming.name}</span>
              <button onClick={() => setSelUpcoming(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: 'var(--text-muted)', lineHeight: 1 }}>×</button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 110 }}>Status</span>
                <span style={{ fontSize: 12, fontWeight: 600, padding: '2px 10px', borderRadius: 99,
                  background: (STATUS_STYLE[selUpcoming.status] ?? STATUS_STYLE.upcoming).bg,
                  color: (STATUS_STYLE[selUpcoming.status] ?? STATUS_STYLE.upcoming).color }}>
                  {(STATUS_STYLE[selUpcoming.status] ?? STATUS_STYLE.upcoming).label}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 110 }}>Priority</span>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{selUpcoming.priority}</span>
              </div>
              {selUpcoming._nextDueDate && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 110 }}>{selUpcoming._raw ? 'Due date' : 'Next due date'}</span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
                    {new Date(selUpcoming._nextDueDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                  </span>
                </div>
              )}
              {!selUpcoming._raw && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 110 }}>Trigger window</span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>
                    {selUpcoming._daysBeforeDue ?? 7} days before due date
                  </span>
                </div>
              )}
              {selUpcoming.assignee && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 110 }}>Assignee</span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                    <span style={{ width: 18, height: 18, borderRadius: '50%', background: '#0d9488', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>
                      {selUpcoming.assignee.name.charAt(0).toUpperCase()}
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{selUpcoming.assignee.name}</span>
                  </span>
                </div>
              )}
              {selUpcoming.approver && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', width: 110 }}>Approver</span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                    <span style={{ width: 18, height: 18, borderRadius: '50%', background: '#7c3aed', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 9, fontWeight: 700, flexShrink: 0 }}>
                      {selUpcoming.approver.name.charAt(0).toUpperCase()}
                    </span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{selUpcoming.approver.name}</span>
                  </span>
                </div>
              )}
              {!selUpcoming._raw && selUpcoming._nextDueDate && selUpcoming._daysBeforeDue && (
                <div style={{ marginTop: 6, padding: '10px 14px', borderRadius: 8, background: '#f0fdf4', border: '1px solid #bbf7d0' }}>
                  <span style={{ fontSize: 12, color: '#15803d' }}>
                    ✓ This task will appear on{' '}
                    <strong>
                      {new Date(new Date(selUpcoming._nextDueDate).getTime() - (selUpcoming._daysBeforeDue ?? 7) * 86400000)
                        .toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                    </strong>
                  </span>
                </div>
              )}
              {/* Past triggered instances */}
              {(() => {
                const cid = selUpcomingClientId
                const allRaw = cid ? (rawTasksByClient[cid] ?? []) : []
                const histRaw = allRaw
                  .filter(t => (t.title ?? '').toLowerCase().trim() === (selUpcoming.name ?? '').toLowerCase().trim())
                  .sort((a: any, b: any) => (b.created_at ?? '') > (a.created_at ?? '') ? 1 : -1)
                // Deduplicate by due_date: keep the most-recently-created instance per date
                const seenDates = new Set<string>()
                const hist = histRaw.filter((t: any) => {
                  const key = t.due_date ?? t.created_at?.slice(0, 10) ?? t.id
                  if (seenDates.has(key)) return false
                  seenDates.add(key)
                  return true
                })
                if (!hist.length) return null
                return (
                  <div style={{ marginTop: 14, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
                    <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.06em', margin: '0 0 8px' }}>
                      Past instances ({hist.length})
                    </p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 160, overflowY: 'auto' }}>
                      {hist.map((t: any) => {
                        // Existing colours kept exactly as they were; the two waiting
                        // statuses are appended rather than folded into STATUS_STYLE so
                        // completed/in_review chips do not shift shade.
                        const sc = t.status === 'completed' ? '#16a34a' : t.status === 'in_review' ? '#7c3aed'
                          : t.status === 'pending_senior' ? '#d97706' : t.status === 'pending_client' ? '#0891b2' : '#64748b'
                        const sb = t.status === 'completed' ? 'rgba(22,163,74,0.1)' : t.status === 'in_review' ? 'rgba(124,58,237,0.1)'
                          : t.status === 'pending_senior' ? 'rgba(217,119,6,0.1)' : t.status === 'pending_client' ? 'rgba(8,145,178,0.1)' : 'rgba(100,116,139,0.1)'
                        return (
                          <div key={t.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface-subtle)', fontSize: 11 }}>
                            <span style={{ flex: 1, color: 'var(--text-secondary)' }}>
                              {t.due_date ? new Date(t.due_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : new Date(t.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                            </span>
                            <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, fontWeight: 600, background: sb, color: sc, flexShrink: 0 }}>
                              {t.status.replace('_', ' ')}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Search bar */}
      <div style={{ padding: '10px 16px', borderBottom: '1px solid var(--border)', flexShrink: 0,
        display: 'flex', alignItems: 'center', gap: 10, background: 'var(--surface)' }}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8,
          background: 'var(--surface-subtle)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '6px 12px' }}>
          <Search size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
          <input
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search clients or tasks…"
            style={{ flex: 1, border: 'none', outline: 'none', fontSize: 13, background: 'transparent',
              color: 'var(--text-primary)', fontFamily: 'inherit' }}
          />
          {search && (
            <button onClick={() => setSearch('')}
              style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 14,
                color: 'var(--text-muted)', lineHeight: 1, padding: 0 }}>✕</button>
          )}
        </div>
        <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
          {clients.length} client{clients.length !== 1 ? 's' : ''}
        </span>
      </div>

      {/* Horizontal client columns */}
      <div style={{ display: 'flex', gap: 14, padding: '14px 16px', overflowX: 'auto',
        flex: 1, minHeight: 0, alignItems: 'flex-start', background: 'var(--surface-subtle)' }}>
        {batchLoading ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: 'var(--text-muted)', fontSize: 13 }}>
            Loading clients…
          </div>
        ) : visibleClients.length === 0 ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: 'var(--text-muted)', fontSize: 13 }}>
            {search ? `No clients or tasks matching "${search}"` : 'No clients found'}
          </div>
        ) : visibleClients.map(client => {
          const allTasks = clientTasks[client.id] ?? []
          const board    = allBoards[client.id] ?? {}

          // Filter tasks by search if query doesn't match client name directly
          const taskFilter = (q && !client.name.toLowerCase().includes(q))
            ? (t: KanbanTask) => t.name.toLowerCase().includes(q)
            : () => true

          const active = allTasks.filter(t => (board[t.id] ?? 'active') === 'active').filter(taskFilter)
          // Paused tasks are never filtered by search — they must always be accessible to activate
          const allPaused = allTasks.filter(t => board[t.id] === 'paused')
          const paused = allPaused

          return (
            <div key={client.id} style={{ minWidth: 250, width: 265, flexShrink: 0,
              background: 'var(--surface)', borderRadius: 12,
              border: '1px solid var(--border)', overflow: 'hidden',
              boxShadow: '0 1px 4px rgba(0,0,0,0.05)' }}>

              {/* Column header */}
              {(() => {
                const todayStr = new Date().toISOString().slice(0, 10)
                const overdueN = allTasks.filter(t => t._nextDueDate && t._nextDueDate < todayStr && t.status !== 'completed').length
                const dueTodayN = allTasks.filter(t => t._nextDueDate === todayStr && t.status !== 'completed').length
                return (
                  <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)',
                    display: 'flex', alignItems: 'center', gap: 8,
                    background: 'var(--surface)' }}>
                    <div style={{ width: 10, height: 10, borderRadius: '50%', background: client.color, flexShrink: 0 }} />
                    <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', flex: 1,
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {client.name}
                    </span>
                    {overdueN > 0 && (
                      <span style={{ fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 4,
                        background: '#fef2f2', color: '#dc2626', flexShrink: 0 }} title="Overdue tasks">
                        {overdueN} overdue
                      </span>
                    )}
                    {overdueN === 0 && dueTodayN > 0 && (
                      <span style={{ fontSize: 9, fontWeight: 700, padding: '1px 5px', borderRadius: 4,
                        background: '#f0fdf4', color: '#0d9488', flexShrink: 0 }} title="Due today">
                        {dueTodayN} today
                      </span>
                    )}
                    <span style={{ fontSize: 10, color: 'var(--text-muted)', flexShrink: 0 }}>
                      {allTasks.length}
                    </span>
                  </div>
                )
              })()}

              {allTasks.length === 0 ? (
                <div style={{ padding: '24px 16px', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)', opacity: 0.7 }}>
                  No tasks assigned
                </div>
              ) : (
                <div style={{ padding: '10px 12px', overflowY: 'auto', maxHeight: 'calc(100vh - 300px)' }}>

                  {/* Active section */}
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#0d9488',
                    textTransform: 'uppercase', letterSpacing: '0.06em',
                    paddingBottom: 6, marginBottom: 8,
                    borderBottom: '1px solid rgba(13,148,136,0.2)',
                    display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span>Active</span>
                    <span style={{ fontWeight: 600, fontSize: 10, background: 'rgba(13,148,136,0.12)',
                      color: '#0d9488', padding: '1px 7px', borderRadius: 99 }}>{active.length}</span>
                  </div>
                  {active.length === 0 ? (
                    <div style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'center', padding: '8px 0', opacity: 0.6 }}>No active tasks</div>
                  ) : (
                    active.map(t => <KanbanCard key={t.id} task={t} clientId={client.id} />)
                  )}

                  {/* Paused section — always visible when any task is paused so activate is accessible */}
                  {allPaused.length > 0 && (
                    <div style={{ marginTop: 14 }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: '#b45309',
                        textTransform: 'uppercase', letterSpacing: '0.06em',
                        paddingBottom: 6, marginBottom: 8,
                        borderBottom: '1px solid rgba(245,158,11,0.2)',
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span>⏸ Paused</span>
                        <span style={{ fontWeight: 600, fontSize: 10, background: 'rgba(245,158,11,0.12)',
                          color: '#b45309', padding: '1px 7px', borderRadius: 99 }}>{allPaused.length}</span>
                      </div>
                      {paused.map(t => <KanbanCard key={t.id} task={t} clientId={client.id} />)}
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function ComplianceShell({ userRole, currentUserId }: Props) {
  const searchParams = useSearchParams()
  const tabParam = searchParams.get('tab')
  const isAdmin = ['owner', 'admin'].includes(userRole)
  const canSetupClients = ['owner', 'admin', 'manager'].includes(userRole)

  /**
   * Where this role lands.
   *
   * Everyone used to land on step 1, which is admin-only. So a member opening
   * Compliance was met with "CA Calendar setup is restricted to admins" and a
   * single button to Client Setup — a step they cannot edit either. The first
   * thing the module said to most of the people in a firm was "not for you",
   * twice, while the screen they actually wanted (their own compliance work,
   * step 4) was unmentioned and two clicks away.
   *
   * Steps 1–3 are a setup sequence for whoever configures the firm's
   * calendar. For a member they are not a sequence at all — step 4 is simply
   * their job.
   */
  const defaultStep: 1 | 2 | 3 | 4 | 5 =
    isAdmin ? 1 : canSetupClients ? 2 : 4
  const initStep = tabParam === 'catasks' ? 4 : tabParam === 'dsctracker' ? 5 : defaultStep
  const [step, setStep] = useState<1 | 2 | 3 | 4 | 5>(initStep as 1 | 2 | 3 | 4 | 5)
  // Which way round assignment is being done on step 2. Defaults to
  // client-first, which is what the step has always been.
  const [assignMode, setAssignMode] = useState<'client' | 'task'>('client')
  /* One financial year for both directions of step 2, derived from today
     rather than hardcoded. The two views had independent '2026-27' defaults,
     so they could have disagreed about which year was being assigned. */
  const complianceFy = financialYearOf(todayInCountry(null))

  /* ── Shared members + clients for CATasksView ── */
  const [sharedMembers, setSharedMembers] = useState<{ id: string; name: string; role?: string }[]>([])
  const [sharedClients, setSharedClients] = useState<{ id: string; name: string; color: string }[]>([])

  useEffect(() => {
    Promise.all([
      fetch('/api/team').then(r => r.json()),
      fetch('/api/clients').then(r => r.json()),
    ]).then(([td, cd]) => {
      setSharedMembers(
        ((td.data ?? []) as any[]).map((m: any) => ({
          id: m.user_id,
          name: (m.users as any)?.name ?? 'Unknown',
          role: m.role ?? 'member',
        }))
      )
      setSharedClients(
        (Array.isArray(cd) ? cd : (cd.data ?? [])).map((c: any) => ({
          id: c.id, name: c.name, color: c.color ?? '#94a3b8',
        }))
      )
    }).catch(() => {})
  }, [])

  /**
   * One step tab.
   *
   * A disabled tab now SAYS it is disabled. Previously it rendered at full
   * strength, in the same colours as a working tab, and `onClick` quietly
   * evaluated to nothing — so a member clicked "Client Setup", watched the
   * page not move, and clicked it again. A control that ignores you is worse
   * than one that is visibly unavailable, and step 1 already got this right
   * with its "Admin only" badge; steps 2 and 3 did not.
   */
  const tabBtn = (
    s: 1 | 2 | 3 | 4 | 5, label: string, num: number, enabled: boolean,
    lockedReason = 'Managers and above only',
  ) => (
    <button
      onClick={() => enabled && setStep(s)}
      disabled={!enabled}
      title={enabled ? undefined : lockedReason}
      style={{
        display: 'flex', alignItems: 'center', gap: 8,
        padding: s === 1 ? '14px 20px 14px 0' : '14px 20px',
        background: 'none', border: 'none',
        cursor: enabled ? 'pointer' : 'not-allowed',
        opacity: enabled ? 1 : 0.55,
        borderBottom: step === s ? '2px solid var(--brand)' : '2px solid transparent',
        marginBottom: -1, flexShrink: 0,
      }}>
      <div style={{
        width: 24, height: 24, borderRadius: '50%',
        background: step === s ? 'var(--brand)' : 'var(--border)',
        color: '#fff', fontSize: 12, fontWeight: 700,
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
      }}>{num}</div>
      <span style={{ fontSize: 13, fontWeight: step === s ? 700 : 500, color: step === s ? 'var(--brand)' : 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
        {label}
      </span>
      {!enabled && (
        <span style={{
          fontSize: 10, color: 'var(--text-muted)', background: 'var(--surface-subtle)',
          padding: '1px 6px', borderRadius: 4, border: '1px solid var(--border)',
          whiteSpace: 'nowrap',
        }}>
          {lockedReason}
        </span>
      )}
    </button>
  )

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', minHeight: 0 }}>
      {/* Tab header */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 0,
        padding: '0 24px', overflowX: 'auto',
        background: 'var(--surface)', borderBottom: '1px solid var(--border)',
        flexShrink: 0,
      }}>
        {/* Step 1 */}
        <button
          onClick={() => isAdmin && setStep(1)}
          style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '14px 20px 14px 0',
            background: 'none', border: 'none', cursor: isAdmin ? 'pointer' : 'default',
            borderBottom: step === 1 ? '2px solid var(--brand)' : '2px solid transparent',
            marginBottom: -1, flexShrink: 0,
          }}>
          <div style={{
            width: 24, height: 24, borderRadius: '50%',
            background: step === 1 ? 'var(--brand)' : 'var(--border)',
            color: '#fff', fontSize: 12, fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}>1</div>
          <span style={{ fontSize: 13, fontWeight: step === 1 ? 700 : 500, color: step === 1 ? 'var(--brand)' : 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
            CA Calendar
          </span>
          {!isAdmin && (
            <span style={{ fontSize: 10, color: 'var(--text-muted)', background: 'var(--surface-subtle)', padding: '1px 6px', borderRadius: 4, border: '1px solid var(--border)' }}>
              Admin only
            </span>
          )}
        </button>

        <ChevronRight style={{ width: 16, height: 16, color: 'var(--text-muted)', flexShrink: 0, margin: '0 4px' }}/>

        {tabBtn(2, 'Client Setup', 2, canSetupClients)}

        <ChevronRight style={{ width: 16, height: 16, color: 'var(--text-muted)', flexShrink: 0, margin: '0 4px' }}/>

        {tabBtn(3, 'Kanban Board', 3, canSetupClients)}

        <ChevronRight style={{ width: 16, height: 16, color: 'var(--text-muted)', flexShrink: 0, margin: '0 4px' }}/>

        {/* Step 4 — CA Tasks */}
        <button
          onClick={() => setStep(4)}
          style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '14px 20px',
            background: 'none', border: 'none', cursor: 'pointer',
            borderBottom: step === 4 ? '2px solid var(--brand)' : '2px solid transparent',
            marginBottom: -1, flexShrink: 0,
          }}>
          <div style={{
            width: 24, height: 24, borderRadius: '50%',
            background: step === 4 ? 'var(--brand)' : 'var(--border)',
            color: '#fff', fontSize: 12, fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}>
            <ClipboardList style={{ width: 13, height: 13 }} />
          </div>
          <span style={{ fontSize: 13, fontWeight: step === 4 ? 700 : 500, color: step === 4 ? 'var(--brand)' : 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
            CA Tasks
          </span>
        </button>

        <ChevronRight style={{ width: 16, height: 16, color: 'var(--text-muted)', flexShrink: 0, margin: '0 4px' }}/>

        {/* Step 5 — DSC Tracker */}
        <button
          onClick={() => setStep(5)}
          style={{
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '14px 20px',
            background: 'none', border: 'none', cursor: 'pointer',
            borderBottom: step === 5 ? '2px solid var(--brand)' : '2px solid transparent',
            marginBottom: -1, flexShrink: 0,
          }}>
          <div style={{
            width: 24, height: 24, borderRadius: '50%',
            background: step === 5 ? 'var(--brand)' : 'var(--border)',
            color: '#fff', fontSize: 12, fontWeight: 700,
            display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
          }}>
            <ShieldCheck style={{ width: 13, height: 13 }} />
          </div>
          <span style={{ fontSize: 13, fontWeight: step === 5 ? 700 : 500, color: step === 5 ? 'var(--brand)' : 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
            DSC Tracker
          </span>
        </button>

        {/* Next buttons */}
        {step === 1 && canSetupClients && (
          <button
            onClick={() => setStep(2)}
            style={{
              marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6,
              padding: '7px 14px', borderRadius: 8, border: 'none',
              background: 'var(--brand)', color: '#fff',
              fontSize: 12, fontWeight: 600, cursor: 'pointer', flexShrink: 0,
            }}>
            Next: Client Setup <ChevronRight style={{ width: 14, height: 14 }}/>
          </button>
        )}
        {step === 2 && canSetupClients && (
          <button
            onClick={() => setStep(3)}
            style={{
              marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6,
              padding: '7px 14px', borderRadius: 8, border: 'none',
              background: 'var(--brand)', color: '#fff',
              fontSize: 12, fontWeight: 600, cursor: 'pointer', flexShrink: 0,
            }}>
            Next: Kanban Board <ChevronRight style={{ width: 14, height: 14 }}/>
          </button>
        )}
        {step === 3 && (
          <button
            onClick={() => setStep(4)}
            style={{
              marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6,
              padding: '7px 14px', borderRadius: 8, border: 'none',
              background: 'var(--brand)', color: '#fff',
              fontSize: 12, fontWeight: 600, cursor: 'pointer', flexShrink: 0,
            }}>
            View CA Tasks <ChevronRight style={{ width: 14, height: 14 }}/>
          </button>
        )}
      </div>

      {/* Step content */}
      <div style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        {step === 1 && isAdmin && <CAMasterView userRole={userRole} />}
        {/* Reachable only if someone navigates here deliberately — this role
            no longer LANDS here. The button offers a step they can actually
            use: it used to send everyone to Client Setup, which a member
            cannot edit either, so the one action on a "not for you" screen led
            to a second "not for you" screen. */}
        {step === 1 && !isAdmin && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', minHeight: 300, gap: 12, color: 'var(--text-muted)', fontSize: 14 }}>
            <FileCheck style={{ width: 32, height: 32, opacity: 0.4 }}/>
            <p style={{ margin: 0, textAlign: 'center', maxWidth: 420, lineHeight: 1.6 }}>
              The compliance calendar — which statutory tasks exist and when they fall due —
              is set up by an owner or admin. Your own compliance work is on CA Tasks.
            </p>
            <button
              onClick={() => setStep(canSetupClients ? 2 : 4)}
              style={{ padding: '8px 18px', borderRadius: 8, border: 'none', background: 'var(--brand)', color: '#fff', fontWeight: 600, cursor: 'pointer', fontSize: 13 }}>
              {canSetupClients ? 'Go to Client Setup →' : 'Go to my CA Tasks →'}
            </button>
          </div>
        )}
        {/* Step 2 holds BOTH directions of the same job.
            A sixth numbered tab would have made a flow people already find
            heavy heavier still; the question is not "which screen" but
            "which way round am I working today". */}
        {step === 2 && (
          <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
            <div style={{
              display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
              padding: '10px 20px 0',
            }}>
              <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.06em', textTransform: 'uppercase' }}>
                Assign
              </span>
              <div style={{ display: 'flex', borderRadius: 8, overflow: 'hidden', border: '1px solid var(--border)' }}>
                {([
                  { key: 'client' as const, label: 'One client, many tasks',
                    hint: 'Onboarding a client: tick everything that applies to them' },
                  { key: 'task'   as const, label: 'One task, many clients',
                    hint: 'A statute applies across your book: tick every client it covers' },
                ]).map(m => {
                  const active = assignMode === m.key
                  return (
                    <button key={m.key} onClick={() => setAssignMode(m.key)} title={m.hint}
                      style={{
                        padding: '6px 14px', fontSize: 12, fontWeight: active ? 700 : 500,
                        border: 'none', cursor: 'pointer', fontFamily: 'inherit',
                        background: active ? 'var(--brand)' : 'var(--surface-alt)',
                        color: active ? '#fff' : 'var(--text-secondary)',
                      }}>
                      {m.label}
                    </button>
                  )
                })}
              </div>
            </div>
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
              {assignMode === 'client'
                ? <CAClientSetupView userRole={userRole} financialYear={complianceFy} />
                : <CAAssignByTaskView
                    financialYear={complianceFy}
                    clients={sharedClients}
                    members={sharedMembers}
                    canEdit={canSetupClients}
                  />}
            </div>
          </div>
        )}
        {step === 3 && <CAKanbanView userRole={userRole} currentUserId={currentUserId} />}
        {step === 4 && (
          <CATasksView
            userRole={userRole}
            currentUserId={currentUserId}
            members={sharedMembers}
            clients={sharedClients}
          />
        )}
        {step === 5 && <CADSCTrackerView userRole={userRole} />}
      </div>
    </div>
  )
}
