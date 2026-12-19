'use client'
// Custom fields panel
import { CustomFieldsPanel } from '@/components/tasks/CustomFieldsPanel'
import type { CustomFieldDef } from '@/components/tasks/CustomFieldsPanel'
import { useState, useEffect, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useRouter } from 'next/navigation'
import { X, ThumbsUp, ThumbsDown, Flag, Calendar, User, Briefcase, Send, Clock, Sparkles, ShieldCheck, FolderPlus, ArrowRightLeft, ExternalLink, Link2, Repeat2, DollarSign } from 'lucide-react'
import { FREQ_LABEL, getFreqLabel, FrequencyPickerButton } from '@/components/tasks/InlineRecurringTask'
import { nextOccurrence, inferGranularFrequency, shiftDays } from '@/lib/utils/recurringSchedule'
import { cn }             from '@/lib/utils/cn'
import { saveTask, saveManyTasks } from '@/lib/tasks/mutate'
import { PRIORITY_CONFIG, STATUS_CONFIG, WAITING_TASK_STATUSES } from '@/types'
import type { Task, TaskStatus } from '@/types'
import { toast, confirmAction}          from '@/store/appStore'
import { MentionTextarea, CommentText } from '@/components/tasks/MentionTextarea'
import { isOverdue }      from '@/lib/utils/format'
import { Avatar }         from '@/components/ui/Badge'
import { mutateJson } from '@/lib/http/mutate'

interface Props {
  task:           Task | null
  members:        { id: string; name: string }[]
  clients:        { id: string; name: string; color: string }[]
  currentUserId?: string
  userRole?:      string
  onClose:        () => void
  onUpdated?:     (fields?: Record<string, unknown>) => void
}

export function TaskDetailPanel({ task, members, clients, currentUserId, userRole, onClose, onUpdated }: Props) {
  const isOpen     = !!task
  const canManage      = ['owner', 'admin', 'manager'].includes(userRole ?? '')
  const isOwnerOrAdmin = ['owner', 'admin'].includes(userRole ?? '')
  // Designated approver: if task has approver_id, only that person (or any owner/admin) can approve/reject
  // If no approver set, any manager can
  const isDesignatedApprover = task?.approver_id
    ? task.approver_id === currentUserId || isOwnerOrAdmin
    : canManage
  const approverInfo = (task as any)?.approver as unknown as { id: string; name: string } | null
  const isAssignee = task?.assignee_id === currentUserId
  // The person who raised the task can correct it too — matching the API, which
  // treats creator, assignee and manager alike under tasks.edit_own. Previously
  // a member who assigned their task to someone else got a read-only panel and
  // had to raise a fresh task to fix a typo.
  // Not every view selects created_by (Monitor ships only the creator join), so
  // accept either shape rather than silently falling back to read-only there.
  const creatorId = ((task as any)?.created_by ?? ((task as any)?.creator as { id?: string } | null)?.id) ?? null
  const isCreator = !!currentUserId && creatorId === currentUserId
  // canEdit: managers, the main task assignee, or whoever created the task
  const canEdit = canManage || isAssignee || isCreator
  // isContextTask: this parent task was surfaced because the current user is assigned
  // to one of its subtasks, not to the task itself — show read-only with a banner.
  const isContextTask = !!(task as any)?.custom_fields?._context_task
  const router = useRouter()

  /* local editable state */
  const [title,       setTitle]       = useState('')
  const [description, setDescription] = useState('')
  const [status,      setStatus]      = useState('todo')
  const [priority,    setPriority]    = useState('medium')
  const [assigneeId,  setAssigneeId]  = useState('')
  const [approverId,  setApproverId]  = useState('')
  const [clientId,    setClientId]    = useState('')
  const [dueDate,     setDueDate]     = useState('')
  // Recurring-specific fields
  const [recurFreq,          setRecurFreq]          = useState('')
  const [recurNextDate,      setRecurNextDate]      = useState('')
  const [recurCustomInterval,setRecurCustomInterval]= useState(7)
  const [recurCustomDay,     setRecurCustomDay]     = useState(1)
  const [recurCustomMonth,   setRecurCustomMonth]   = useState('jan')
  const [completing,  setCompleting]  = useState(false)
  const [approving,   setApproving]   = useState(false)
  const [comment,     setComment]     = useState('')
  const [sending,     setSending]     = useState(false)
  const [tab,         setTab]         = useState<'details' | 'attachments' | 'comments' | 'time' | 'activity'>('details')
  const [activityLog,      setActivityLog]      = useState<any[]>([])
  const [activityLoaded,   setActivityLoaded]   = useState(false)
  const [activityLoading,  setActivityLoading]  = useState(false)
  const [subtasksOpen,    setSubtasksOpen]    = useState(true)
  const [blockingSearch,  setBlockingSearch]  = useState('')
  const [blockingResults, setBlockingResults] = useState<{id:string;title:string}[]>([])
  const [blockingTasks,   setBlockingTasks]   = useState<{id:string;title:string}[]>([])
  // "Blocks" = tasks that THIS task is blocking (reverse of _blocked_by)
  const [blocksTasks,     setBlocksTasks]     = useState<{id:string;title:string;status:string}[]>([])
  const [blocksSearch,    setBlocksSearch]    = useState('')
  const [blocksResults,   setBlocksResults]   = useState<{id:string;title:string}[]>([])
  const [comments,        setComments]        = useState<any[]>([])
  const [commentsLoaded,  setCommentsLoaded]  = useState(false)
  const [loadingComments, setLoadingComments] = useState(false)
  const [customFieldDefs, setCustomFieldDefs] = useState<CustomFieldDef[]>([])

  const [subtasks,      setSubtasks]      = useState<any[]>([])
  const [subtasksLoaded,setSubtasksLoaded]= useState(false)
  const [nilSubtaskId,  setNilSubtaskId]  = useState<string | null>(null)
  const [newSubtitle,      setNewSubtitle]      = useState('')
  const [newSubAssigneeId, setNewSubAssigneeId] = useState('')
  const [newSubDueDate,    setNewSubDueDate]    = useState('')
  const [addingSub,        setAddingSub]        = useState(false)
  const [attachments,   setAttachments]   = useState<any[]>([])
  const [attLoaded,     setAttLoaded]     = useState(false)
  const [uploading,     setUploading]     = useState(false)
  const [chaserDraft,   setChaserDraft]   = useState<{email:string;whatsapp:string}|null>(null)
  const [chaserLoading, setChaserLoading] = useState(false)
  const [attachMode,    setAttachMode]    = useState<'file'|'link'>('file')
  const [driveUrl,      setDriveUrl]      = useState('')
  const [driveTitle,    setDriveTitle]    = useState('')
  const [caHeaders,     setCaHeaders]     = useState<string[]>([])
  const [previewAtt,   setPreviewAtt]   = useState<{ url: string; mimeType: string; name: string; storagePath: string } | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [aiLoading, setAiLoading] = useState(false)
  const [isSaving,  setIsSaving]  = useState(false)
  const [isSaved,   setIsSaved]   = useState(false)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [converting, setConverting] = useState(false)
  const [recurHistory,       setRecurHistory]       = useState<any[]>([])
  const [recurHistoryLoaded, setRecurHistoryLoaded] = useState(false)
  const [recurHistoryOpen,   setRecurHistoryOpen]   = useState(false)
  const [isBillable,     setIsBillable]     = useState(false)
  const [billableAmount, setBillableAmount] = useState('')
  const [showProjectPicker, setShowProjectPicker] = useState(false)
  const [availableProjects, setAvailableProjects] = useState<{id:string;name:string;color:string}[]>([])
  const [loadingProjects, setLoadingProjects] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const titleRef = useRef<HTMLTextAreaElement>(null)

  // Fallback: if pre-fetch didn't load yet, load on tab switch or on open
  useEffect(() => {
    if (!task) return
    if (!subtasksLoaded) loadSubtasks(task.id)
    if (tab === 'attachments' && !attLoaded) loadAttachments(task.id)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, task?.id, subtasksLoaded])

  /* load org custom field definitions once on mount */
  useEffect(() => {
    fetch('/api/settings/custom-fields')
      .then(r => r.json())
      .then(d => setCustomFieldDefs(d.data ?? []))
      .catch(() => {})
  }, [])

  /* sync from task + eagerly pre-fetch all tab data in parallel */
  useEffect(() => {
    if (!task) return
    let cancelled = false
    setSubtasksLoaded(false); setAttLoaded(false)
    setSubtasks([]); setAttachments([]); setCaHeaders([])
    setChaserDraft(null); setChaserLoading(false)
    setComments([]); setCommentsLoaded(false)
    setTitle(task.title)
    setDescription(task.description ?? '')

    // ── Detail-only fields ────────────────────────────────────────────────
    // A list view that would otherwise carry a heavy column for EVERY row now
    // omits it — Monitor drops `description`, Calendar drops the billing pair —
    // because those are read here and nowhere else. Sending them for thousands
    // of rows, on every auto-refresh, just to serve the one task somebody
    // opens is the wrong trade.
    //
    // `undefined` is the signal that a field was not sent, and it is distinct
    // from null or '' which genuinely mean "empty". Only the absent ones are
    // filled in, so a view that does send them is completely unaffected.
    const needsDetail =
      task.description === undefined ||
      (task as any).is_billable === undefined ||
      (task as any).billable_amount === undefined
    if (needsDetail) {
      fetch(`/api/tasks/${task.id}`)
        .then(r => r.ok ? r.json() : null)
        .then(d => {
          const row = d?.data
          // `cancelled` guards the panel having moved to another task (or
          // closed) while this was in flight — a late response must not paint
          // one task's description over another's.
          if (!row || cancelled) return
          if (task.description === undefined) setDescription(row.description ?? '')
          if ((task as any).is_billable === undefined) setIsBillable(!!row.is_billable)
          if ((task as any).billable_amount === undefined)
            setBillableAmount(row.billable_amount != null ? String(row.billable_amount) : '')
        })
        .catch(() => {})
    }
    setStatus(task.status)
    setPriority(task.priority)
    setAssigneeId(task.assignee_id ?? '')
    setApproverId(task.approver_id ?? '')
    setClientId(task.client_id ?? '')
    setDueDate(task.due_date ?? '')
    setIsBillable((task as any).is_billable ?? false)
    setBillableAmount((task as any).billable_amount != null ? String((task as any).billable_amount) : '')
    // Sync recurring fields. Prefer the persisted granular value (stored in custom_fields
    // when frequency is changed) — it preserves multi-day variants like weekly_days:sat,sun
    // that cannot be recovered from next_occurrence_date alone. Fall back to inference.
    const rawFreq     = (task as any).frequency                          ?? ''
    const rawNextDate = (task as any).next_occurrence_date               ?? ''
    const storedGranular = (task as any).custom_fields?._granular_frequency as string | undefined
    setRecurFreq(storedGranular || (rawFreq ? inferGranularFrequency(rawFreq, rawNextDate) : ''))
    setRecurNextDate(rawNextDate)
    setTab('details')
    setActivityLog([])
    setActivityLoaded(false)
    setRecurHistory([])
    setRecurHistoryLoaded(false)
    setRecurHistoryOpen(false)
    setBlockingTasks([])
    setBlockingSearch('')
    setBlockingResults([])
    setBlocksTasks([])
    setBlocksSearch('')
    setBlocksResults([])

    // Load "blocked by" task titles when task changes
    if ((task as any).custom_fields?._blocked_by?.length) {
      const ids: string[] = (task as any).custom_fields._blocked_by
      Promise.all(ids.map(id => fetch(`/api/tasks/${id}`).then(r => r.json()).catch(() => null)))
        .then(results => {
          setBlockingTasks(results.filter(Boolean).map((d: any) => ({ id: d.data?.id, title: d.data?.title })).filter((t: any) => t.id))
        })
    }

    // Load "blocks" tasks — tasks that this task is blocking (reverse lookup)
    fetch(`/api/tasks?blocks_task_id=${task.id}&limit=50`)
      .then(r => r.json())
      .then(d => setBlocksTasks((d.data ?? []).map((t: any) => ({ id: t.id, title: t.title, status: t.status }))))
      .catch(() => {})

    // Pre-fetch subtasks + attachments in parallel so all tabs are instant
    const taskId = task.id
    Promise.all([
      fetch(`/api/tasks?parent_id=${taskId}&limit=50`).then(r => r.json()).catch(() => ({ data: [] })),
      fetch(`/api/tasks/${taskId}/attachments`).then(r => r.json()).catch(() => ({ data: [] })),
    ]).then(([subData, attData]) => {
      setSubtasks(subData.data ?? [])
      setSubtasksLoaded(true)
      setAttachments(attData.data ?? [])
      setAttLoaded(true)
    })

    // CA compliance attachment headers
    const isCaCompliance = (task as any).custom_fields?._ca_compliance === true ||
      (task as any).custom_fields?._compliance_subtask === true
    if (isCaCompliance) {
      // Prefer the assignment id the spawner stamped on the task: it names
      // the exact master row, including which financial year's copy. Matching
      // by title breaks the moment a task is renamed — the checklist simply
      // disappears — and cannot tell two years' copies apart. Title remains
      // the fallback for tasks created before the id was recorded.
      const caAsgnId = (task as any).custom_fields?._assignment_id
      const caQuery = caAsgnId
        ? `assignment_id=${encodeURIComponent(caAsgnId)}`
        : `name=${encodeURIComponent(task.title)}`
      fetch(`/api/ca/master?${caQuery}`)
        .then(r => r.json())
        .then(d => {
          const row = Array.isArray(d.data) ? d.data[0] : d.data
          if (row?.attachment_headers?.length) setCaHeaders(row.attachment_headers)
        })
        .catch(() => {})
    }
    return () => { cancelled = true }
  }, [task?.id, (task as any)?.is_billable, (task as any)?.billable_amount, (task as any)?.next_occurrence_date, (task as any)?.frequency])

  /* auto-grow textarea */
  useEffect(() => {
    if (!titleRef.current) return
    titleRef.current.style.height = 'auto'
    titleRef.current.style.height = titleRef.current.scrollHeight + 'px'
  }, [title])

  /* Escape to close */
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [onClose])

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  /** The edit the debounce is holding, tagged with the task it belongs to, so
   *  it can still be delivered after the panel has stopped showing that task. */
  const pendingSaveRef = useRef<{ taskId: string; fields: Record<string, unknown> } | null>(null)
  /** Declared before the flush-on-unmount effect so React runs this cleanup
   *  first: a flush after unmount must still send, but must not setState. */
  const mountedRef = useRef(true)
  // Set on mount as well as cleared on unmount: StrictMode's mount ->
  // unmount -> mount keeps refs, so clearing only on the way out left this
  // false permanently in development and the Saving/Saved ✓ indicator never
  // appeared again. The saves themselves still landed, which is exactly what
  // makes it the kind of thing that ships.
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  /** Resolve sentinel frequency values to the actual stored string */
  function resolveFrequency(freq: string): string {
    if (freq === 'custom_daily')     return `every_${Math.max(1, recurCustomInterval)}_days`
    if (freq === 'monthly_custom')   return `monthly_${Math.max(1, Math.min(31, recurCustomDay))}`
    if (freq === 'quarterly_custom') return `quarterly_${Math.max(1, Math.min(31, recurCustomDay))}`
    if (freq === 'annual_custom')    return `annual_${Math.max(1, Math.min(31, recurCustomDay))}${recurCustomMonth}`
    return freq
  }

  /* Save against an EXPLICIT id rather than whatever the panel is showing now,
   * so a pending edit survives the panel closing or moving to another task.
   * Goes through saveTask(), which cannot throw on a dropped connection — the
   * old bare `await fetch` threw straight past the rollback and the toast
   * below it, leaving the edit on screen looking saved. */
  const patchById = useCallback(async (
    taskId: string,
    fields: Record<string, unknown>,
    rollback?: () => void,
  ) => {
    if (mountedRef.current) { setIsSaving(true); setIsSaved(false) }
    const res = await saveTask<Record<string, unknown>>(taskId, fields, { rollback })
    if (mountedRef.current) setIsSaving(false)
    if (!res.ok) return   // saveTask has already rolled back and reported
    // Carry the server's own implicit writes back (approval_status and
    // completed_at cleared on reopen, parent auto-complete).
    const serverData = res.data
    if (res.refused.length) {
      // Some of what we sent was not written. The row the server returned is
      // the only truth here — echoing `fields` would push the refused value
      // into the list behind the panel, where it would sit until a refetch
      // quietly replaced it.
      if (serverData && typeof serverData === 'object') onUpdated?.(serverData)
    } else {
      onUpdated?.(serverData && typeof serverData === 'object' ? { ...fields, ...serverData } : fields)
    }
    // A partial save must not flash "Saved ✓" — saveTask has already named the
    // fields that were refused.
    if (!mountedRef.current || res.refused.length) return
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
    setIsSaved(true)
    savedTimerRef.current = setTimeout(() => setIsSaved(false), 2000)
  }, [onUpdated])

  const patch = useCallback((fields: Record<string, unknown>, rollback?: () => void) => {
    if (!task) return Promise.resolve()
    return patchById(task.id, fields, rollback)
  }, [task, patchById])

  /* debounced patch — for text fields that change frequently */
  const patchDebounced = useCallback((fields: Record<string, unknown>, delay = 600) => {
    if (!task) return
    const held = pendingSaveRef.current
    if (held && held.taskId !== task.id) {
      // The panel moved to another task while an edit was still waiting.
      // Deliver it rather than overwrite it.
      pendingSaveRef.current = null
      void patchById(held.taskId, held.fields)
    }
    // MERGE, don't replace. Title and description share one timer, so
    // replacing meant typing a title and then a description inside the same
    // window silently dropped the title.
    pendingSaveRef.current = {
      taskId: task.id,
      fields: held && held.taskId === task.id ? { ...held.fields, ...fields } : fields,
    }
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      const pending = pendingSaveRef.current
      pendingSaveRef.current = null
      if (pending) void patchById(pending.taskId, pending.fields)
    }, delay)
  }, [patchById, task])

  /** Deliver whatever the debounce is holding, now. Safe to call twice: the
   *  pending edit is taken before it is sent. */
  const flushPendingSave = useCallback(() => {
    if (saveTimerRef.current) { clearTimeout(saveTimerRef.current); saveTimerRef.current = null }
    const pending = pendingSaveRef.current
    pendingSaveRef.current = null
    if (pending) void patchById(pending.taskId, pending.fields)
  }, [patchById])

  /* Some screens unmount the panel instead of passing task={null}. Flush there
   * too, or the same edit is lost on exactly those screens. */
  const flushRef = useRef(flushPendingSave)
  flushRef.current = flushPendingSave
  useEffect(() => () => { flushRef.current() }, [])

  /* The panel is closing. SEND the pending edit — never drop it.
   *
   * This used to clearTimeout() and walk away. Title and description save on a
   * 600-800ms debounce, so closing inside that window threw the edit away with
   * no error and no sign anything had happened. onBlur covered clicking away,
   * but Escape calls onClose() directly and never fires blur — so typing a
   * title and pressing Escape lost it, while waiting a second first saved it.
   * Identical actions, different outcomes, decided by how fast the user moved.
   * That was the single biggest source of "sometimes it saves, sometimes it
   * doesn't". */
  useEffect(() => {
    if (!task) flushPendingSave()
  }, [task, flushPendingSave])


  /* convert one-time task to recurring
   *
   * This used to be window.prompt('Frequency? (daily / weekly / monthly /
   * quarterly / half_yearly / annual)'). Three things were wrong with it, in
   * increasing order of seriousness:
   *
   *   - You had to TYPE a schedule, and find out it was unacceptable only
   *     after the dialog closed, via a toast listing the words you should have
   *     used. Nothing on screen told you beforehand.
   *   - It accepted seven coarse values, so "repeat on the 20th of each month"
   *     — the single most common shape of work in an Indian CA practice — was
   *     not expressible. Every other screen in the app can express it.
   *   - The app already ships the picker for exactly this, and CLAUDE.md says
   *     to use it for both creating and editing a frequency.
   *
   * It now opens the same picker used everywhere else, so the schedule is
   * chosen rather than spelled, and granular values work. The route accepts
   * granular frequencies, records them in custom_fields._granular_frequency
   * and normalises the DB column itself.
   */
  async function convertToRecurring(freq: string) {
    if (!task || converting || !freq) return
    setConverting(true)
    try {
      // Computed here, exactly as the frequency editor below does it, so the
      // first occurrence respects the chosen weekday or day-of-month. Sending
      // the old due_date — which is what this did before — meant a task
      // converted to "monthly on the 20th" kept whatever date it already had.
      const today       = new Date().toISOString().split('T')[0]
      const nextDate    = nextOccurrence(freq, shiftDays(today, -1))
      const res = await saveTask(task.id, {
        is_recurring: true,
        frequency: freq,
        next_occurrence_date: nextDate,
      })
      if (res.ok) {
        toast.success(`Now repeats ${(getFreqLabel(freq) || freq).toLowerCase()} ✓`)
        onUpdated?.()
        onClose()
      }
      // saveTask has already reported the reason on failure.
    } finally { setConverting(false) }
  }

  /* add one-time task to a project — opens project picker */
  async function addToProject() {
    if (!task || converting) return
    setSelectedProjectId('')
    setShowProjectPicker(true)
    setLoadingProjects(true)
    try {
      const res = await fetch('/api/projects?limit=200')
      const d = await res.json()
      setAvailableProjects(d.data ?? [])
    } catch {
      toast.error('Failed to load projects')
      setShowProjectPicker(false)
    } finally {
      setLoadingProjects(false)
    }
  }

  async function confirmAddToProject() {
    if (!task || !selectedProjectId || converting) return
    setConverting(true)
    try {
      // project_id was in none of the server's permitted-field lists, so this
      // request had its only field stripped and came back "Nothing to update"
      // every single time. Fixed in lib/tasks/editableFields.ts.
      const patchRes = await saveTask(task.id, { project_id: selectedProjectId })
      if (patchRes.ok) {
        const proj = availableProjects.find(p => p.id === selectedProjectId)
        toast.success(`Added to "${proj?.name}" ✓`)
        setShowProjectPicker(false)
        onUpdated?.()
        onClose()
      }
      // saveTask has already reported the reason on failure.
    } finally { setConverting(false) }
  }

  /* complete / reopen toggle — all completions go through approval (no direct complete) */
  async function handleComplete() {
    if (!task) return
    // Recurring templates are never directly completable — guard defensively in case
    // the toggle is reached through any path. Only spawned occurrences can be completed.
    if ((task as any).is_recurring === true && !task.parent_task_id) {
      toast.info('Recurring tasks are completed per occurrence, not on the template.')
      return
    }
    setCompleting(true)

    // Reopen: completed or in_review → todo
    if (status === 'completed' || status === 'in_review') {
      const prevStatus = status
      const prevApproval = task.approval_status
      setStatus('todo')
      await patch(
        { status: 'todo', completed_at: null },
        () => setStatus(prevStatus),
      )
      setCompleting(false)
      return
    }

    // Already pending — just inform
    if (task.approval_status === 'pending') {
      toast.info('Already submitted — awaiting approver.')
      setCompleting(false)
      return
    }

    // Warn (non-blocking) if open subtasks exist
    if (subtasksLoaded) {
      const openCount = subtasks.filter(s => s.status !== 'completed').length
      if (openCount > 0)
        toast.info(`${openCount} subtask${openCount > 1 ? 's are' : ' is'} still open — you can still submit, but consider completing them first.`)
    }

    // All other tasks: submit for approval (optimistic → in_review)
    const prevStatus = status
    setStatus('in_review')
    // callApproveAPI below already guards its own fetch; this path did not.
    // A dropped connection skipped the rollback and setCompleting(false), so
    // the panel claimed "In review" for work nobody had been told about, with
    // the button stuck mid-submit.
    const res = await mutateJson<{ auto_completed?: boolean }>(
      `/api/tasks/${task.id}/approve`,
      { method: 'POST', body: { decision: 'submit' } },
      { rollback: () => setStatus(prevStatus), silent: true },
    )
    const d = res.data ?? {}
    if (res.ok) {
      if (d.auto_completed) {
        setStatus('completed')
        toast.success('Task completed ✓')
        onUpdated?.({ status: 'completed', approval_status: 'approved' })
      } else {
        toast.success('Submitted for approval ✓')
        onUpdated?.({ status: 'in_review', approval_status: 'pending' })
      }
    } else {
      // Already rolled back by the helper, above.
      toast.error(res.error ?? 'Could not submit — please try again')
    }
    setCompleting(false)
  }

  /* ── approve / reject go through /approve endpoint with optimistic updates ── */
  async function callApproveAPI(decision: 'approve' | 'reject' | 'submit') {
    if (!task) return
    setApproving(true)

    // Optimistic status update
    const prevStatus = status
    if (decision === 'approve') setStatus('completed')
    if (decision === 'reject')  setStatus('todo')
    if (decision === 'submit')  setStatus('in_review')

    let res: Response
    try {
      res = await fetch(`/api/tasks/${task.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision }),
      })
    } catch {
      // Network failure: nothing reached the server, so the optimistic status
      // is definitely wrong.
      setApproving(false)
      setStatus(prevStatus)
      toast.error('Could not reach the server — please try again')
      return
    }

    // Guarded, like the submit handler above. A 500 with an empty body — which
    // is what a route throwing before it can serialise anything returns — made
    // this line throw, and everything after it never ran: the spinner never
    // stopped, the optimistic status was never rolled back, and the panel sat
    // showing an approval that had not happened. That is how one server error
    // turned into a stuck screen rather than an error message.
    const d = await res.json().catch(() => ({} as Record<string, unknown>))
    setApproving(false)
    if (!res.ok) {
      setStatus(prevStatus)   // rollback
      toast.error((d as any).error ?? 'Action failed')
      return
    }
    if (decision === 'approve') toast.success('Task approved! ✅')
    if (decision === 'reject')  toast.info('Task rejected — sent back to assignee')
    if (decision === 'submit') {
      if ((d as any).auto_completed) {
        toast.success('Task completed ✓')
      } else {
        toast.success('Submitted for approval ✓')
      }
    }
    const newStatus = decision === 'approve' ? 'completed'
      : decision === 'reject' ? 'todo'
      : (decision === 'submit' && (d as any).auto_completed) ? 'completed'
      : 'in_review'
    const newApprovalStatus = decision === 'approve' ? 'approved'
      : decision === 'reject' ? 'rejected'
      : (decision === 'submit' && (d as any).auto_completed) ? 'approved'
      : 'pending'
    onUpdated?.({ status: newStatus, approval_status: newApprovalStatus })
  }

  /* comment */
  async function loadSubtasks(taskId: string) {
    if (subtasksLoaded) return
    const r = await fetch(`/api/tasks?parent_id=${taskId}&limit=50`)
    const d = await r.json()
    setSubtasks((d.data ?? []).filter((s: any) => !s.custom_fields?._compliance_subtask))
    setSubtasksLoaded(true)
  }

  async function addSubtask() {
    if (!newSubtitle.trim() || !task) return
    setAddingSub(true)
    // This failed in complete silence: there was no else branch, so a refused
    // write just didn't add the subtask and said nothing. The unguarded
    // r.json() also meant a 502 stuck the button on "Adding...". The helper
    // reports the server's own reason and cannot throw.
    const r = await mutateJson<{ data?: any }>('/api/tasks', {
      method: 'POST',
      body: {
        title: newSubtitle.trim(), parent_task_id: task.id,
        project_id: task.project_id ?? null,
        assignee_id: newSubAssigneeId || task.assignee_id || null,
        due_date: newSubDueDate || null,
      },
    })
    if (r.ok && r.data?.data) {
      setSubtasks(p => [...p, r.data!.data])
      setNewSubtitle('')
      setNewSubAssigneeId('')
      setNewSubDueDate('')
    }
    setAddingSub(false)
  }

  async function toggleSubtask(sub: any) {
    setNilSubtaskId(null) // clear any open nil confirmation strip for another subtask
    const ns = sub.status === 'completed' ? 'todo' : 'completed'

    // CA compliance subtasks REQUIRE an attachment (file or link) before completing.
    // Accept attachments on the subtask itself OR on the parent task (users often
    // attach a Drive folder link at the parent level to cover all subtasks).
    if (ns === 'completed' && sub.custom_fields?._compliance_subtask) {
      const [subAttRes, parentAttRes] = await Promise.all([
        fetch(`/api/tasks/${sub.id}/attachments`),
        task ? fetch(`/api/tasks/${task.id}/attachments`) : Promise.resolve(null),
      ])
      const subAtt    = await subAttRes.json().catch(() => ({ data: [] }))
      const parentAtt = parentAttRes ? await parentAttRes.json().catch(() => ({ data: [] })) : { data: [] }
      const total = (subAtt.data ?? []).length + (parentAtt.data ?? []).length
      if (total === 0) {
        setNilSubtaskId(sub.id)
        return
      }
    }

    // Optimistic update first
    setSubtasks(p => p.map(s => s.id === sub.id ? { ...s, status: ns } : s))
    // silent, because a missing document is not an error to shout about — it
    // offers the "not available (nil)" strip instead.
    const res = await saveTask(sub.id, {
      status: ns, completed_at: ns === 'completed' ? new Date().toISOString() : null,
    }, {
      silent: true,
      rollback: () => setSubtasks(p => p.map(s => s.id === sub.id ? { ...s, status: sub.status } : s)),
    })
    if (!res.ok) {
      if (res.code === 'ATTACHMENT_REQUIRED') setNilSubtaskId(sub.id)
      else toast.error(res.error ?? 'Could not update subtask')
    }
  }

  async function markSubtaskNil(sub: any) {
    // Store a nil attachment on the subtask then mark it complete
    await fetch(`/api/tasks/${sub.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ drive_url: 'nil', file_name: 'Not available (nil)', attachment_type: 'link' }),
    })
    setNilSubtaskId(null)
    setSubtasks(p => p.map(s => s.id === sub.id ? { ...s, status: 'completed' } : s))
    const res = await saveTask(sub.id, {
      status: 'completed', completed_at: new Date().toISOString(),
    }, {
      rollback: () => setSubtasks(p => p.map(s => s.id === sub.id ? { ...s, status: sub.status } : s)),
    })
    if (res.ok) toast.success('Subtask marked as not available')
  }

  async function searchBlockingTasks(q: string) {
    if (!q.trim() || q.trim().length < 2) { setBlockingResults([]); return }
    try {
      const r = await fetch(`/api/search?q=${encodeURIComponent(q.trim())}`)
      const d = await r.json()
      setBlockingResults((d.data ?? []).filter((x: any) => x.type === 'task' && x.id !== task?.id).slice(0, 8).map((x: any) => ({ id: x.id, title: x.title })))
    } catch {}
  }

  async function addBlockedBy(blockingTaskId: string) {
    if (!task) return
    const current: string[] = (task as any).custom_fields?._blocked_by ?? []
    if (current.includes(blockingTaskId)) { setBlockingSearch(''); setBlockingResults([]); return }
    const newBlockedBy = [...current, blockingTaskId]
    const knownTitle = blockingResults.find(r => r.id === blockingTaskId)?.title
      ?? blockingTasks.find(t => t.id === blockingTaskId)?.title
      ?? blockingTaskId
    setBlockingSearch(''); setBlockingResults([])
    // Optimistically add dependency
    setBlockingTasks(p => [...p.filter(t => t.id !== blockingTaskId), { id: blockingTaskId, title: knownTitle }])
    onUpdated?.({ custom_fields: { ...(task as any).custom_fields, _blocked_by: newBlockedBy } })
    const res = await saveTask(task.id, { custom_fields: { _blocked_by: newBlockedBy } }, {
      // The server's own reason replaces "Failed to add dependency", which
      // threw away the only part that said what to do next.
      rollback: () => {
        setBlockingTasks(p => p.filter(t => t.id !== blockingTaskId))
        onUpdated?.({ custom_fields: { ...(task as any).custom_fields, _blocked_by: current } })
      },
    })
    if (res.ok) toast.success('Blocking task added')
  }

  async function removeBlockedBy(blockingTaskId: string) {
    if (!task) return
    const prevBlockedBy: string[] = (task as any).custom_fields?._blocked_by ?? []
    const newBlockedBy = prevBlockedBy.filter((id: string) => id !== blockingTaskId)
    // Optimistically remove dependency
    setBlockingTasks(p => p.filter(t => t.id !== blockingTaskId))
    onUpdated?.({ custom_fields: { ...(task as any).custom_fields, _blocked_by: newBlockedBy } })
    const res = await saveTask(task.id, { custom_fields: { _blocked_by: newBlockedBy } }, {
      rollback: () => {
        setBlockingTasks(p => [...p, ...blockingTasks.filter(t => t.id === blockingTaskId)])
        onUpdated?.({ custom_fields: { ...(task as any).custom_fields, _blocked_by: prevBlockedBy } })
      },
    })
    if (res.ok) toast.success('Dependency removed')
  }

  /* ── "Blocks" reverse side: this task blocks other tasks ──────── */
  async function searchBlocksTasks(q: string) {
    if (!q.trim() || q.trim().length < 2) { setBlocksResults([]); return }
    try {
      const r = await fetch(`/api/search?q=${encodeURIComponent(q.trim())}`)
      const d = await r.json()
      setBlocksResults((d.data ?? []).filter((x: any) => x.type === 'task' && x.id !== task?.id).slice(0, 8).map((x: any) => ({ id: x.id, title: x.title })))
    } catch {}
  }

  // Adding "this task blocks task X" = writing task X's _blocked_by to include this task's id
  async function addBlocksTask(targetTaskId: string) {
    if (!task) return
    if (blocksTasks.some(t => t.id === targetTaskId)) { setBlocksSearch(''); setBlocksResults([]); return }
    setBlocksSearch(''); setBlocksResults([])
    // Fetch target task's current custom_fields
    const tr = await fetch(`/api/tasks/${targetTaskId}`)
    const td = await tr.json()
    if (!td.data) { toast.error('Task not found'); return }
    const currentBlockedBy: string[] = td.data.custom_fields?._blocked_by ?? []
    if (currentBlockedBy.includes(task.id)) {
      // Already linked — just refresh local state
      setBlocksTasks(p => [...p, { id: targetTaskId, title: td.data.title, status: td.data.status }])
      return
    }
    // Optimistically add to UI before waiting for PATCH response
    setBlocksTasks(p => [...p, { id: targetTaskId, title: td.data.title, status: td.data.status }])
    const res = await saveTask(targetTaskId, {
      custom_fields: { _blocked_by: [...currentBlockedBy, task.id] },
    }, { rollback: () => setBlocksTasks(p => p.filter(t => t.id !== targetTaskId)) })
    if (res.ok) toast.success(`"${td.data.title}" is now blocked by this task`)
  }

  // Remove "this task blocks task X" = remove this task's id from task X's _blocked_by
  async function removeBlocksTask(targetTaskId: string) {
    if (!task) return
    // Optimistically remove from UI before fetching target task's current data
    const snapshot = blocksTasks.find(t => t.id === targetTaskId)
    setBlocksTasks(p => p.filter(t => t.id !== targetTaskId))
    const tr = await fetch(`/api/tasks/${targetTaskId}`)
    const td = await tr.json()
    if (!td.data) {
      if (snapshot) setBlocksTasks(p => [...p, snapshot])  // rollback
      toast.error('Task not found'); return
    }
    const newBlockedBy = (td.data.custom_fields?._blocked_by ?? []).filter((id: string) => id !== task.id)
    const res = await saveTask(targetTaskId, { custom_fields: { _blocked_by: newBlockedBy } }, {
      rollback: () => { if (snapshot) setBlocksTasks(p => [...p, snapshot]) },
    })
    if (res.ok) toast.success('Block link removed')
  }

  async function loadAttachments(taskId: string) {
    if (attLoaded) return
    const r = await fetch(`/api/tasks/${taskId}/attachments`)
    const d = await r.json()
    setAttachments(d.data ?? [])
    setAttLoaded(true)
  }

  async function uploadFile(e: React.ChangeEvent<HTMLInputElement>) {
    if (!task || !e.target.files?.[0]) return
    const file = e.target.files[0]
    const taskId = task.id
    setUploading(true)

    // Fallback: stream the file through our API. Works even when the R2 bucket
    // has no CORS policy, but is bound by the serverless request-body limit
    // (~4.5 MB), so we only use it for smaller files.
    const uploadViaServer = async (): Promise<boolean> => {
      const form = new FormData()
      form.append('file', file)
      const r = await fetch(`/api/tasks/${taskId}/attachments`, { method: 'POST', body: form })
      const d = await r.json().catch(() => ({}))
      if (r.ok) { setAttachments(p => [d.data, ...p]); toast.success('File uploaded'); return true }
      toast.error((d as any).error ?? 'Upload failed')
      return false
    }

    try {
      // Preferred path: presigned direct-to-R2 (zero Vercel bandwidth). This can
      // fail at the browser->R2 PUT if the bucket's CORS policy doesn't allow
      // this origin — in that case we transparently fall back to the server.
      let putSucceeded = false
      let recorded     = false
      try {
        const presignRes = await fetch('/api/storage/presign-upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task_id: taskId, filename: file.name, content_type: file.type || 'application/octet-stream', size: file.size }),
        })
        if (presignRes.ok) {
          const { upload_url, key } = await presignRes.json()
          const putRes = await fetch(upload_url, {
            method: 'PUT',
            headers: { 'Content-Type': file.type || 'application/octet-stream' },
            body: file,
          })
          if (putRes.ok) {
            putSucceeded = true
            const r = await fetch(`/api/tasks/${taskId}/attachments`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ storage_key: key, file_name: file.name, file_size: file.size, mime_type: file.type }),
            })
            const d = await r.json().catch(() => ({}))
            if (r.ok) { setAttachments(p => [d.data, ...p]); toast.success('File uploaded'); recorded = true }
            else toast.error((d as any).error ?? 'Upload failed')
          }
        }
      } catch (err) {
        // Direct upload failed (most commonly: R2 bucket CORS not allowing this
        // origin). Swallow and fall back to the server path below.
        console.warn('[upload] direct R2 upload failed, falling back through server:', err)
      }

      // Fall back only when the file never reached storage (avoid duplicating a
      // file that uploaded but whose DB record failed).
      if (!recorded && !putSucceeded) {
        if (file.size > 4 * 1024 * 1024) {
          toast.error('Upload failed — file is too large for the fallback route. Storage (R2 CORS) needs configuring for large files.')
        } else {
          await uploadViaServer()
        }
      }
    } catch {
      toast.error('Upload failed — please try again')
    } finally {
      setUploading(false)
      e.target.value = ''
    }
  }

  async function deleteAttachment(attId: string, storagePath: string) {
    if (!task) return
    if (!(await confirmAction({
      title: 'Delete this attachment?',
      body: 'The file is removed from this task and cannot be recovered here.',
      confirmLabel: 'Delete attachment',
      destructive: true,
    }))) return
    // Checked: unverified, a refused delete still removed the row from view
    // and said "Deleted", so a document that was still attached looked gone.
    let ok = false
    try { ok = (await fetch(`/api/tasks/${task.id}/attachments?attachment_id=${attId}`, { method: 'DELETE' })).ok } catch { ok = false }
    if (!ok) { toast.error('Could not delete the attachment. Please try again.'); return }
    setAttachments(p => p.filter(a => a.id !== attId))
    toast.success('Deleted')
  }

  async function markAsNil() {
    if (!task) return
    // Optimistically insert a placeholder so the NIL row appears immediately
    const tempId = `nil-temp-${Date.now()}`
    const placeholder = { id: tempId, file_name: 'Not available (nil)', drive_url: 'nil', attachment_type: 'link', file_size: 0, mime_type: 'text/uri-list', storage_path: '', created_at: new Date().toISOString(), uploaded_by: null, uploader: null }
    setAttachments(p => [placeholder as any, ...p])
    setUploading(true)
    try {
      const r = await fetch(`/api/tasks/${task.id}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ drive_url: 'nil', file_name: 'Not available (nil)', attachment_type: 'link' }),
      })
      const d = await r.json().catch(() => ({}))
      if (r.ok) {
        // Replace placeholder with real row from server
        setAttachments(p => p.map(a => a.id === tempId ? d.data : a))
        toast.success('Marked as NIL — document noted as unavailable')
      } else {
        setAttachments(p => p.filter(a => a.id !== tempId))  // rollback
        toast.error(d.error ?? 'Failed to mark as NIL')
      }
    } catch {
      // The optimistic placeholder MUST come out here. Without this the row
      // stayed on screen after a network failure, so the task looked as
      // though its NIL return had been recorded when nothing was saved.
      setAttachments(p => p.filter(a => a.id !== tempId))
      toast.error('Could not reach the server — not marked as NIL. Please try again.')
    } finally {
      setUploading(false)
    }
  }

  async function viewAttachment(storagePath: string, mimeType: string, fileName: string) {
    const res = await fetch(
      `/api/storage/signed-url?key=${encodeURIComponent(storagePath)}&expires=300`
    )
    const { url } = await res.json()
    if (!url) return
    const isImage = mimeType?.startsWith('image/')
    const isPdf   = mimeType?.includes('pdf')
    const isVideo = mimeType?.startsWith('video/')
    if (isImage || isPdf || isVideo) {
      setPreviewAtt({ url, mimeType, name: fileName, storagePath })
    } else {
      window.open(url, '_blank', 'noopener,noreferrer')
    }
  }

  async function downloadAttachment(storagePath: string, fileName: string) {
    const res = await fetch(
      `/api/storage/signed-url?key=${encodeURIComponent(storagePath)}&expires=60&download=${encodeURIComponent(fileName)}`
    )
    const { url } = await res.json()
    if (url) {
      const a = document.createElement('a')
      a.href = url; a.click()
    }
  }

  async function addDriveLink() {
    if (!task || !driveUrl.trim()) return
    const trimmedUrl = driveUrl.trim()
    const isNil = trimmedUrl.toLowerCase() === 'nil'
    if (!isNil) {
      try { new URL(trimmedUrl) } catch {
        toast.error('Please enter a valid URL (must start with https://) or type nil if not available')
        return
      }
    }
    setUploading(true)
    try {
      const r = await fetch(`/api/tasks/${task.id}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          drive_url: isNil ? 'nil' : trimmedUrl,
          file_name: isNil ? 'Not available (nil)' : (driveTitle.trim() || trimmedUrl),
          attachment_type: 'link',
        }),
      })
      const d = await r.json().catch(() => ({}))
      if (r.ok) {
        setAttachments(p => [d.data, ...p])
        setDriveUrl(''); setDriveTitle('')
        toast.success(isNil ? 'Marked as not available' : 'Link added')
      } else {
        toast.error(d.error ?? 'Failed to add link')
      }
    } catch {
      // The URL and title are deliberately NOT cleared here, so the link the
      // person pasted is still there to retry with.
      toast.error('Could not reach the server — link not added. Please try again.')
    } finally {
      setUploading(false)
    }
  }

  async function fetchComments(taskId: string) {
    setLoadingComments(true)
    try {
      const res = await fetch(`/api/tasks/${taskId}/comments`)
      if (res.ok) {
        const d = await res.json()
        setComments(d.data ?? [])
        setCommentsLoaded(true)
      }
    } finally {
      setLoadingComments(false)
    }
  }

  // Load comments when comments tab is opened or task changes
  useEffect(() => {
    if (tab === 'comments' && task?.id) {
      setCommentsLoaded(false)
      fetchComments(task.id)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, task?.id])

  // Load activity log when activity tab is opened
  useEffect(() => {
    if (tab === 'activity' && task?.id && !activityLoaded) {
      setActivityLoading(true)
      fetch(`/api/tasks/${task.id}/activity`)
        .then(r => r.json())
        .then(d => { setActivityLog(d.data ?? []); setActivityLoaded(true) })
        .catch(() => setActivityLog([]))
        .finally(() => setActivityLoading(false))
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, task?.id])

  async function sendComment() {
    if (!comment.trim() || !task) return
    setSending(true)
    const myName = members.find(m => m.id === currentUserId)?.name ?? 'You'
    // Optimistic: add immediately
    const optimistic = {
      id: `temp-${Date.now()}`,
      content: comment.trim(),
      created_at: new Date().toISOString(),
      author: { id: currentUserId, name: myName },
    }
    setComments(prev => [...prev, optimistic])
    setComment('')
    try {
      const res = await fetch(`/api/tasks/${task.id}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: optimistic.content }),
      })
      if (res.ok) {
        // Replace optimistic with real data
        fetchComments(task.id)
      } else {
        // Roll back
        setComments(prev => prev.filter(c => c.id !== optimistic.id))
        toast.error('Could not post comment')
      }
    } catch {
      // Roll the comment back AND put the text back in the box. The input is
      // cleared optimistically, so without this the comment vanished from the
      // thread and from the box at once — the person had to retype it, having
      // been shown it posted a moment earlier.
      setComments(prev => prev.filter(c => c.id !== optimistic.id))
      setComment(optimistic.content)
      toast.error('Could not reach the server — comment not posted. Your text has been restored.')
    } finally {
      setSending(false)
    }
  }

  // A recurring template (is_recurring=true, no parent) is never itself completable —
  // completion applies only to its spawned instances. Suppress the completion toggle and
  // any "done" styling on the template so its internal status can't be acted on or shown
  // as struck-through.
  // A recurring template has is_recurring=true and no parent_recurring_id.
  // Spawned instances always have parent_recurring_id set, so they're completable even
  // if is_recurring were somehow true on them.
  const isRecurringTemplate = (task as any)?.is_recurring === true && !(task as any)?.parent_recurring_id
  const isCompleted = status === 'completed' && !isRecurringTemplate
  const isInReview  = status === 'in_review'
  const isPending   = task?.approval_status === 'pending' || isInReview
  const overdue     = isOverdue(task?.due_date, status)

  /* Waiting-state toggles ("Pending from Senior" / "Pending from Client").
     Clicking the one already set returns the task to 'todo', so the pair
     behaves like a radio group you can also switch off — there is no other
     way back out of a waiting state from this row.
     Same optimistic-then-rollback shape as the status <select> below. */
  const toggleWaiting = useCallback((next: TaskStatus) => {
    const prev   = status
    const target = status === next ? 'todo' : next
    setStatus(target)
    onUpdated?.({ status: target })
    patch({ status: target }, () => { setStatus(prev); onUpdated?.({ status: prev }) })
  }, [status, patch, onUpdated])
  const priConf     = PRIORITY_CONFIG[priority as keyof typeof PRIORITY_CONFIG] ?? PRIORITY_CONFIG.medium
  const assignee       = members.find(m => m.id === assigneeId)
  const approverMember = members.find(m => m.id === approverId)
  const client      = clients.find(c => c.id === clientId)
  const myName      = members.find(m => m.id === currentUserId)?.name ?? 'U'

  // Portal root — render outside .page-container so position:fixed is never
  // trapped by ancestor transforms or overflow:auto containers.
  const [portalRoot, setPortalRoot] = useState<Element | null>(null)
  useEffect(() => { setPortalRoot(document.body) }, [])

  const panelJsx = (
    <>
      {/* Backdrop — hidden on mobile (panel is fullscreen, tap close btn instead) */}
      {isOpen && (
        <div className="fixed inset-0 bg-black/50 detail-panel-backdrop" onClick={onClose}
          style={{ zIndex: 199, backdropFilter: 'blur(2px)' }} />
      )}

      <div className={cn('detail-panel', isOpen && 'open')} onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
        {task && (
          <>
            {/* Mobile drag-handle pill */}
            <div className="detail-panel-handle" aria-hidden="true"/>

            {/* ── Panel header — minimal sticky toolbar ── */}
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '0 16px', height: 48, borderBottom: '1px solid var(--border)',
              background: 'var(--surface)', position: 'sticky', top: 0, zIndex: 10, flexShrink: 0,
            }}>
              {/* Left: type badges + project pill */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {(task as any).is_recurring && (
                  <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 99,
                    background: 'rgba(13,148,136,0.12)', color: 'var(--brand)',
                    border: '1px solid rgba(13,148,136,0.25)', letterSpacing: '0.04em' }}>
                    🔁 Repeat
                  </span>
                )}
                {(task as any).custom_fields?._ca_compliance && (
                  <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 8px', borderRadius: 99,
                    background: 'rgba(217,119,6,0.12)', color: '#b45309',
                    border: '1px solid rgba(217,119,6,0.25)', letterSpacing: '0.04em' }}>
                    🛡 CA Compliance
                  </span>
                )}
                {task.project && (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--text-muted)' }}>
                    <span style={{ width: 7, height: 7, borderRadius: 2, background: (task.project as any).color, display: 'inline-block', flexShrink: 0 }}/>
                    {(task.project as any).name}
                  </span>
                )}
              </div>
              {/* Right: save indicator + close */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {isSaving && <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>Saving…</span>}
                {!isSaving && isSaved && (
                  <span style={{ fontSize: 11, color: '#16a34a', display: 'flex', alignItems: 'center', gap: 3 }}>
                    <svg viewBox="0 0 12 12" fill="none" style={{ width: 10, height: 10 }}>
                      <path d="M2 6l3 3 5-5" stroke="#16a34a" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                    Saved
                  </span>
                )}
                <button onClick={onClose} title="Close (Esc)"
                  style={{ width: 28, height: 28, borderRadius: 7, border: 'none', background: 'transparent',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    color: 'var(--text-muted)', cursor: 'pointer', transition: 'background 0.12s' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'var(--border-light)'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            {/* ── Context task banner ── */}
            {isContextTask && (
              <div style={{ padding:'9px 16px', background:'rgba(8,145,178,0.08)',
                borderBottom:'1px solid rgba(8,145,178,0.2)',
                display:'flex', alignItems:'flex-start', gap:8 }}>
                <span style={{ fontSize:15, flexShrink:0, lineHeight:1 }}>★</span>
                <div>
                  {/* Matches the "★ Subtask only" badge on the list and board so
                      the same idea is not called two different things. */}
                  <p style={{ margin:0, fontSize:12, fontWeight:600, color:'#0369a1' }}>Subtask only</p>
                  <p style={{ margin:'2px 0 0', fontSize:11, color:'#0891b2', lineHeight:1.4 }}>
                    Your part of this task is a subtask, listed below. Tick that off — completing or editing the task itself is the main assignee&apos;s job.
                  </p>
                </div>
              </div>
            )}

            {/* ── Prominent approval / status banners ── */}

            {/* Pending approval — action required by this approver */}
            {isPending && isDesignatedApprover && (
              <div style={{
                padding: '14px 20px', borderBottom: '1px solid #fde68a',
                background: 'linear-gradient(135deg,rgba(254,243,199,0.9),rgba(253,230,138,0.4))',
                display: 'flex', alignItems: 'center', gap: 12,
              }}>
                <div style={{ width: 38, height: 38, borderRadius: 10, background: '#f59e0b', flexShrink: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <ShieldCheck style={{ width: 18, height: 18, color: '#fff' }}/>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#92400e' }}>Awaiting your approval</p>
                  <p style={{ margin: '2px 0 0', fontSize: 11, color: '#b45309' }}>Review and approve or reject this task</p>
                </div>
                <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                  <button onClick={() => callApproveAPI('approve')} disabled={approving}
                    style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '7px 14px',
                      background: '#16a34a', color: '#fff', border: 'none', borderRadius: 8,
                      fontSize: 12, fontWeight: 700, cursor: approving ? 'not-allowed' : 'pointer', opacity: approving ? 0.7 : 1 }}>
                    <ThumbsUp style={{ width: 13, height: 13 }}/> Approve
                  </button>
                  <button onClick={() => callApproveAPI('reject')} disabled={approving}
                    style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '7px 14px',
                      background: '#dc2626', color: '#fff', border: 'none', borderRadius: 8,
                      fontSize: 12, fontWeight: 700, cursor: approving ? 'not-allowed' : 'pointer', opacity: approving ? 0.7 : 1 }}>
                    <ThumbsDown style={{ width: 13, height: 13 }}/> Reject
                  </button>
                </div>
              </div>
            )}

            {/* Non-manager: designated approver info */}
            {task.approval_required && !canManage && (
              <div style={{ padding: '10px 20px', borderBottom: '1px solid rgba(124,58,237,0.2)',
                background: 'rgba(124,58,237,0.07)', display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldCheck style={{ width: 14, height: 14, color: '#7c3aed', flexShrink: 0 }}/>
                <span style={{ fontSize: 12, color: '#5b21b6' }}>
                  {approverMember
                    ? <><span>Approver: </span><strong>{approverMember.name}</strong></>
                    : task.approver_id
                    ? 'Approver assigned (pending registration)'
                    : 'Any manager can approve this task'}
                </span>
              </div>
            )}

            {/* Rejected */}
            {task.approval_status === 'rejected' && (
              <div style={{ padding: '12px 20px', borderBottom: '1px solid rgba(220,38,38,0.25)',
                background: 'rgba(220,38,38,0.07)', display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#dc2626', flexShrink: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <ThumbsDown style={{ width: 14, height: 14, color: '#fff' }}/>
                </div>
                <div>
                  <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#b91c1c' }}>Rejected — please revise and resubmit</p>
                </div>
              </div>
            )}

            {/* Approved — with completed timestamp */}
            {task.approval_status === 'approved' && (
              <div style={{ padding: '12px 20px', borderBottom: '1px solid rgba(22,163,74,0.25)',
                background: 'rgba(22,163,74,0.07)', display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#16a34a', flexShrink: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <ThumbsUp style={{ width: 14, height: 14, color: '#fff' }}/>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#15803d' }}>Approved & Completed ✓</p>
                  {(task as any).completed_at && (
                    <p style={{ margin: '2px 0 0', fontSize: 11, color: '#16a34a' }}>
                      {new Date((task as any).completed_at).toLocaleString('en-IN', {
                        day: '2-digit', month: 'short', year: 'numeric',
                        hour: '2-digit', minute: '2-digit', hour12: true,
                      })}
                    </p>
                  )}
                </div>
                {task.status === 'completed' && task.client_id && (
                  <button
                    onClick={() => router.push(`/invoices?from_task=${task.id}&client=${task.client_id}&title=${encodeURIComponent(task.title ?? '')}`)}
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: 5,
                      padding: '5px 12px', borderRadius: 7,
                      background: 'rgba(124,58,237,0.08)', border: '1px solid rgba(124,58,237,0.25)',
                      color: '#7c3aed', fontSize: 12, fontWeight: 600, cursor: 'pointer',
                      fontFamily: 'inherit', flexShrink: 0,
                    }}
                    onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'rgba(124,58,237,0.15)'}
                    onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'rgba(124,58,237,0.08)'}
                    title="Create an invoice for this task"
                  >
                    🧾 Bill this task
                  </button>
                )}
              </div>
            )}

            {/* Submit for approval prompt (assignee, approval required, not yet submitted) */}
            {task.approval_required && !task.approval_status && isAssignee && status !== 'completed' && (
              <div style={{ padding: '12px 20px', borderBottom: '1px solid rgba(59,130,246,0.25)',
                background: 'rgba(59,130,246,0.07)', display: 'flex', alignItems: 'center', gap: 10 }}>
                <div style={{ width: 32, height: 32, borderRadius: '50%', background: '#3b82f6', flexShrink: 0,
                  display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <Send style={{ width: 13, height: 13, color: '#fff' }}/>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <p style={{ margin: 0, fontSize: 13, fontWeight: 700, color: '#1d4ed8' }}>Ready to submit for approval?</p>
                  <p style={{ margin: '2px 0 0', fontSize: 11, color: '#3b82f6' }}>This task requires sign-off before it can be completed</p>
                </div>
                <button onClick={() => callApproveAPI('submit')} disabled={approving}
                  style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '7px 14px',
                    background: '#3b82f6', color: '#fff', border: 'none', borderRadius: 8,
                    fontSize: 12, fontWeight: 700, cursor: approving ? 'not-allowed' : 'pointer', opacity: approving ? 0.7 : 1, flexShrink: 0 }}>
                  <Send style={{ width: 12, height: 12 }}/> Submit →
                </button>
              </div>
            )}

            {/* In review — submitted, waiting for someone else */}
            {isInReview && !isDesignatedApprover && (
              <div style={{ padding: '10px 20px', borderBottom: '1px solid rgba(124,58,237,0.2)',
                background: 'rgba(124,58,237,0.06)' }}>
                <p style={{ margin: 0, fontSize: 12, fontWeight: 600, color: '#5b21b6' }}>⏳ Submitted — awaiting approval from {approverMember?.name ?? 'a manager'}</p>
              </div>
            )}

            {/* ── Title + description + submit toggle ── */}
            <div style={{ padding: '16px 20px 12px', borderBottom: '1px solid var(--border-light)' }}>
              {/* Submit for approval / completion toggle row.
                  Hidden for recurring templates — only spawned occurrences are completable. */}
              {canEdit && !isRecurringTemplate && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                  <button
                    onClick={handleComplete}
                    className={cn('task-check flex-shrink-0', isCompleted && 'done', isInReview && 'popping', completing && 'popping')}
                    title={isCompleted ? 'Mark incomplete' : isInReview ? 'Pending approval — click to reopen' : 'Submit for approval'}>
                    {(isCompleted || isInReview) && (
                      <svg viewBox="0 0 16 16" fill="none" className="h-2.5 w-2.5">
                        <path d="M13 4L6.5 11 3 7.5" stroke={isInReview ? '#7c3aed' : 'white'} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    )}
                  </button>
                  <span style={{ fontSize: 11, fontWeight: 600,
                    color: isCompleted ? '#16a34a' : isInReview ? '#7c3aed' : 'var(--text-muted)' }}>
                    {isCompleted ? '✓ Completed' : isInReview ? '⏳ Pending approval' : 'Mark done / submit for approval'}
                  </span>

                  {/* Waiting states. Hidden once the task is done or submitted:
                      at that point it is blocked on the approver, not on a
                      senior or the client, and offering them would just be a
                      second way to yank a submitted task back out of review. */}
                  {!isCompleted && !isInReview && WAITING_TASK_STATUSES.map(ws => {
                    const conf     = STATUS_CONFIG[ws]
                    const selected = status === ws
                    return (
                      <button key={ws} type="button" onClick={() => toggleWaiting(ws)}
                        title={selected ? `${conf.label} — click to move back to To do` : `Mark ${conf.label}`}
                        style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 10,
                          background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
                        <span className="task-check flex-shrink-0" style={selected
                          ? { borderColor: conf.dot, background: conf.bg }
                          : undefined}>
                          {selected && (
                            <span style={{ width: 8, height: 8, borderRadius: '50%', background: conf.dot }}/>
                          )}
                        </span>
                        <span style={{ fontSize: 11, fontWeight: 600,
                          color: selected ? conf.color : 'var(--text-muted)' }}>
                          {conf.label}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}
              {isRecurringTemplate && (
                <RecurringTemplateBanner task={task} canEdit={canEdit} onDone={onClose} />
              )}
              {/* Title — editable large text */}
              <textarea
                ref={titleRef}
                value={title}
                onChange={e => { if (!canEdit) return; setTitle(e.target.value); patchDebounced({ title: e.target.value }) }}
                onBlur={() => { if (!canEdit) return; flushPendingSave() }}
                rows={1}
                readOnly={!canEdit}
                className={cn(
                  'w-full text-xl font-bold resize-none outline-none bg-transparent leading-snug',
                  isCompleted ? 'line-through' : '',
                  !canEdit ? 'cursor-default select-text' : ''
                )}
                style={{ color: isCompleted ? 'var(--text-muted)' : 'var(--text-primary)' }}
              />
              {/* Description — compact, small font, max 2 rows visible */}
              <div style={{ position: 'relative' }}>
                <textarea
                  value={description}
                  onChange={e => { if (!canEdit) return; setDescription(e.target.value); patchDebounced({ description: e.target.value || null }, 800) }}
                  onBlur={() => { if (!canEdit) return; flushPendingSave() }}
                  placeholder={canEdit ? 'Add a description…' : ''}
                  rows={2}
                  readOnly={!canEdit}
                  className="w-full mt-1.5 text-xs resize-none outline-none bg-transparent leading-relaxed"
                  style={{ color: 'var(--text-muted)', caretColor: 'var(--brand)', cursor: canEdit ? undefined : 'default', paddingRight: canEdit ? 22 : 0 }}
                />
                {canEdit && (
                  <button
                    type="button"
                    disabled={aiLoading}
                    title="Generate description with AI"
                    onClick={async () => {
                      if (!task) return
                      setAiLoading(true)
                      try {
                        const r = await fetch('/api/ai/describe-task', {
                          method: 'POST', headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ title: task.title }),
                        })
                        const d = await r.json().catch(() => null)
                        // The route now reports a failure as a failure rather
                        // than as a 200 carrying an empty string, so there is
                        // something to say. Without this the spinner simply
                        // stopped and nothing happened, which reads as the
                        // button being broken.
                        if (!r.ok || !d?.description) {
                          toast.error(d?.error ?? 'The AI could not write a description. Try again.')
                          return
                        }
                        setDescription(d.description)
                        patch({ description: d.description })
                      } catch {
                        toast.error('The AI could not be reached. Nothing has been changed.')
                      } finally { setAiLoading(false) }
                    }}
                    style={{ position: 'absolute', top: 6, right: 0, background: 'none', border: 'none',
                      cursor: aiLoading ? 'wait' : 'pointer', padding: 2, borderRadius: 4,
                      color: 'var(--brand)', opacity: aiLoading ? 0.4 : 0.6, transition: 'opacity 0.15s' }}>
                    <Sparkles style={{ width: 12, height: 12 }}/>
                  </button>
                )}
              </div>
            </div>

            {/* ── Subtasks (always-visible inline section) ── */}
            <div style={{ borderBottom: '1px solid var(--border)' }}>
              {/* Collapsible header */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 20px 6px',
                borderBottom: subtasksOpen ? '1px solid var(--border-light)' : 'none' }}>
                <button
                  onClick={() => setSubtasksOpen(o => !o)}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0,
                    display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text-muted)',
                    fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em',
                    fontFamily: 'inherit' }}>
                  <span style={{ fontSize: 10 }}>{subtasksOpen ? '▾' : '▸'}</span>
                  SUBTASKS
                </button>
                {subtasks.length > 0 && (
                  <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div style={{ flex: 1, height: 3, background: 'var(--border-light)', borderRadius: 99, overflow: 'hidden' }}>
                      <div style={{
                        height: '100%', background: 'var(--brand)', borderRadius: 99,
                        width: `${Math.round(subtasks.filter(s => s.status === 'completed').length / subtasks.length * 100)}%`,
                        transition: 'width 0.3s ease',
                      }}/>
                    </div>
                    <span style={{ fontSize: 10, color: 'var(--text-muted)', flexShrink: 0 }}>
                      {subtasks.filter(s => s.status === 'completed').length}/{subtasks.length}
                    </span>
                  </div>
                )}
                {canEdit && (
                  <button
                    onClick={() => { setSubtasksOpen(true); }}
                    title="Add subtask"
                    style={{ background: 'none', border: 'none', cursor: 'pointer', padding: '2px 4px',
                      color: 'var(--text-muted)', fontSize: 16, lineHeight: 1, fontFamily: 'inherit',
                      display: 'flex', alignItems: 'center' }}>
                    +
                  </button>
                )}
              </div>

              {subtasksOpen && (
                <div style={{ padding: '4px 0' }}>
                  {subtasks.length === 0 && (
                    <div style={{ padding: '8px 20px 4px', textAlign: 'center' }}>
                      <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>No subtasks yet</p>
                    </div>
                  )}
                  <div>
                    {subtasks.map(sub => {
                      const subAssignee = sub.assignee_id ? members.find(m => m.id === sub.assignee_id) : null
                      const canToggleSub = canEdit || sub.assignee_id === currentUserId
                      return (
                        <div key={sub.id}>
                        <div
                          style={{ display: 'flex', alignItems: 'center', gap: 10,
                            padding: '8px 20px', borderBottom: nilSubtaskId === sub.id ? 'none' : '1px solid var(--border-light)',
                            background: 'var(--surface)' }}
                          className="group">
                          <button onClick={() => canToggleSub && toggleSubtask(sub)}
                            style={{
                              width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                              border: `2px solid ${sub.status === 'completed' ? 'var(--brand)' : 'var(--border)'}`,
                              background: sub.status === 'completed' ? 'var(--brand)' : 'transparent',
                              display: 'flex', alignItems: 'center', justifyContent: 'center',
                              cursor: canToggleSub ? 'pointer' : 'not-allowed',
                              opacity: canToggleSub ? 1 : 0.4,
                              padding: 0, transition: 'all 0.15s',
                            }}>
                            {sub.status === 'completed' && (
                              <svg viewBox="0 0 10 10" fill="none" style={{ width: 8, height: 8 }}>
                                <path d="M1.5 5L4 7.5L8.5 2.5" stroke="white" strokeWidth="1.8" strokeLinecap="round"/>
                              </svg>
                            )}
                          </button>
                          <span style={{
                            flex: 1, fontSize: 13, lineHeight: 1.4,
                            color: sub.status === 'completed' ? 'var(--text-muted)' : 'var(--text-primary)',
                            textDecoration: sub.status === 'completed' ? 'line-through' : 'none',
                          }}>
                            {sub.title}
                          </span>
                          {subAssignee && (
                            <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0,
                              display:'flex', alignItems:'center', gap:4 }}>
                              <span style={{ width:16, height:16, borderRadius:'50%', background:'var(--brand-light)',
                                display:'flex', alignItems:'center', justifyContent:'center',
                                fontSize:9, fontWeight:700, color:'var(--brand)', flexShrink:0 }}>
                                {subAssignee.name[0]?.toUpperCase()}
                              </span>
                              <span>{subAssignee.name}</span>
                            </span>
                          )}
                          {sub.due_date && (
                            <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}>
                              {sub.due_date}
                            </span>
                          )}
                          {(sub as any).created_at && (
                            <span style={{ fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 }}
                              title={`Created ${new Date((sub as any).created_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })}`}>
                              Added {new Date((sub as any).created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                            </span>
                          )}
                        </div>
                        {/* Nil confirmation — shown when user tries to complete with no attachment */}
                        {nilSubtaskId === sub.id && (
                          <div style={{
                            display: 'flex', alignItems: 'center', gap: 8,
                            padding: '7px 20px 8px', borderBottom: '1px solid var(--border-light)',
                            background: 'rgba(217,119,6,0.06)', borderLeft: '3px solid #d97706',
                          }}>
                            <span style={{ fontSize: 11, color: '#92400e', flex: 1 }}>
                              No document found. Mark as <strong>not available (nil)</strong>?
                            </span>
                            <button
                              onClick={() => markSubtaskNil(sub)}
                              style={{ fontSize: 11, fontWeight: 600, padding: '3px 10px', borderRadius: 6,
                                background: '#d97706', color: '#fff', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
                              Mark N/A
                            </button>
                            <button
                              onClick={() => setNilSubtaskId(null)}
                              style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6,
                                background: 'none', color: 'var(--text-muted)', border: '1px solid var(--border)',
                                cursor: 'pointer', fontFamily: 'inherit' }}>
                              Cancel
                            </button>
                          </div>
                        )}
                        </div>
                      )
                    })}
                  </div>

                  {/* Inline add subtask - title + assignee + due date on ONE row */}
                  {canEdit && (
                    <div style={{
                      padding: '6px 20px',
                      borderTop: subtasks.length > 0 ? '1px dashed var(--border)' : 'none',
                      marginTop: subtasks.length === 0 ? 0 : 2,
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <div style={{
                          width: 14, height: 14, borderRadius: '50%', flexShrink: 0,
                          border: '2px dashed var(--brand)', opacity: 0.4,
                        }}/>
                        <input
                          value={newSubtitle}
                          onChange={e => setNewSubtitle(e.target.value)}
                          onKeyDown={e => {
                            if (e.key === 'Enter' && newSubtitle.trim()) addSubtask()
                            if (e.key === 'Escape') { setNewSubtitle(''); setNewSubAssigneeId(''); setNewSubDueDate('') }
                          }}
                          placeholder="Add subtask…"
                          style={{
                            flex: 1, minWidth: 80, fontSize: 12, border: 'none', outline: 'none',
                            background: 'transparent', color: 'var(--text-primary)', fontFamily: 'inherit',
                          }}
                        />
                        <select
                          value={newSubAssigneeId}
                          onChange={e => setNewSubAssigneeId(e.target.value)}
                          style={{
                            fontSize: 11, padding: '3px 6px', borderRadius: 6, flexShrink: 0,
                            border: '1px solid var(--border)', background: 'var(--surface-subtle)',
                            color: newSubAssigneeId ? 'var(--text-primary)' : 'var(--text-muted)',
                            outline: 'none', cursor: 'pointer', fontFamily: 'inherit', maxWidth: 90,
                          }}
                        >
                          <option value="">Assignee…</option>
                          {members.map(m => <option key={m.id} value={m.id}>{m.name.split(' ')[0]}</option>)}
                        </select>
                        <input
                          type="date"
                          value={newSubDueDate}
                          onChange={e => setNewSubDueDate(e.target.value)}
                          style={{
                            fontSize: 11, padding: '3px 6px', borderRadius: 6, flexShrink: 0,
                            border: '1px solid var(--border)', background: 'var(--surface-subtle)',
                            color: newSubDueDate ? 'var(--text-primary)' : 'var(--text-muted)',
                            outline: 'none', colorScheme: 'light dark', fontFamily: 'inherit', width: 100,
                          }}
                        />
                        {newSubtitle.trim() && (
                          addingSub ? (
                            <span style={{ fontSize: 11, color: 'var(--brand)', flexShrink: 0 }}>…</span>
                          ) : (
                            <button onClick={addSubtask}
                              style={{
                                fontSize: 11, fontWeight: 600, padding: '3px 10px', borderRadius: 6,
                                background: 'var(--brand)', color: '#fff', border: 'none', cursor: 'pointer',
                                flexShrink: 0, fontFamily: 'inherit',
                              }}>
                              Add
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* ── Convert task actions (top of panel) ── */}
            {canEdit && !(task as any).custom_fields?._ca_compliance && (!task.is_recurring || !task.project_id) && (
              <div style={{
                padding: '6px 20px 10px',
                borderBottom: '1px solid var(--border)',
                display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
              }}>
                <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--text-muted)',
                  textTransform: 'uppercase', letterSpacing: '0.06em', display: 'flex', alignItems: 'center', gap: 4 }}>
                  <ArrowRightLeft style={{ width: 10, height: 10 }}/>
                  Convert
                </span>
                {!task.is_recurring && (
                  /* The same picker every other screen uses, so the schedule is
                     chosen from a list rather than typed into a prompt. */
                  <FrequencyPickerButton
                    value=""
                    label="Make recurring"
                    disabled={converting}
                    onChange={freq => { void convertToRecurring(freq) }}
                    triggerStyle={{
                      padding: '4px 10px', borderRadius: 6, fontSize: 11, fontWeight: 600,
                      background: 'rgba(13,148,136,0.1)', color: 'var(--brand)',
                      border: '1px solid rgba(13,148,136,0.25)',
                    }}
                  />
                )}
                {!task.project_id && (
                  <button
                    onClick={addToProject}
                    disabled={converting}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 5,
                      padding: '4px 10px', borderRadius: 6, fontSize: 11, fontWeight: 600,
                      background: 'rgba(124,58,237,0.1)', color: '#7c3aed',
                      border: '1px solid rgba(124,58,237,0.25)', cursor: 'pointer',
                      opacity: converting ? 0.6 : 1, transition: 'all 0.12s' }}
                    onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = 'rgba(124,58,237,0.18)'}
                    onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'rgba(124,58,237,0.1)'}>
                    <FolderPlus style={{ width: 10, height: 10 }}/>
                    Add to project
                  </button>
                )}
              </div>
            )}

            {/* ── Tabs ── */}
            <div className="tab-bar px-5">
              {(['details', 'attachments', 'comments', 'time', 'activity'] as const).map(t => (
                <button key={t} onClick={() => setTab(t)} className={cn('tab-item capitalize', tab === t && 'active')}>
                  {t === 'attachments' ? '📎 Files' : t === 'activity' ? '🕐 History' : t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>

            {/* ── Details ── */}
            {tab === 'details' && (
              <>
              {/* ── 2-column field grid ── */}
              <div style={{ padding: '12px 16px 4px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px' }}>

                {/* LEFT column */}
                <div>
                  {/* Status */}
                  <FieldCard label="Status">
                    <select value={status} onChange={e => { if (!canEdit) return; const prev = status; const next = e.target.value; setStatus(next); onUpdated?.({ status: next }); patch({ status: next }, () => { setStatus(prev); onUpdated?.({ status: prev }) }) }}
                      disabled={!canEdit}
                      className="text-sm bg-transparent outline-none w-full"
                      style={{ color: 'var(--text-primary)', cursor: canEdit ? 'pointer' : 'default' }}>
                      {Object.entries(STATUS_CONFIG).map(([v, c]) => <option key={v} value={v}>{c.label}</option>)}
                    </select>
                  </FieldCard>

                  {/* Assignee */}
                  <FieldCard label="Assignee">
                    {assigneeId && <Avatar name={assignee?.name ?? '?'} size="xs" />}
                    <select value={assigneeId} onChange={e => {
                      if (!canEdit) return
                      const prev = assigneeId
                      const newId = e.target.value || null
                      setAssigneeId(e.target.value)
                      if (prev && newId !== prev) {
                        const matching = subtasks.filter(s => s.assignee_id === prev)
                        if (matching.length > 0) {
                          const subSnap = subtasks
                          setSubtasks(p => p.map(s => s.assignee_id === prev ? { ...s, assignee_id: newId } : s))
                          // forEach over promises: nothing awaited these, so a
                          // refusal left the subtasks showing the new assignee
                          // while the database kept the old one, and a dropped
                          // connection produced an unhandled rejection.
                          void saveManyTasks(matching.map(s => s.id), { assignee_id: newId }, {
                            rollback: () => setSubtasks(subSnap),
                          })
                        }
                      }
                      patch({ assignee_id: newId }, () => setAssigneeId(prev))
                    }}
                      disabled={!canEdit}
                      className="text-sm bg-transparent outline-none w-full"
                      style={{ color: 'var(--text-primary)', cursor: canEdit ? 'pointer' : 'default' }}>
                      <option value="">Unassigned</option>
                      {members.map(m => (
                        <option key={m.id} value={m.id}>{m.name}{m.id === currentUserId ? ' (me)' : ''}</option>
                      ))}
                    </select>
                  </FieldCard>

                  {/* Due date */}
                  <FieldCard label="Due date">
                    <input type="date" value={dueDate}
                      onChange={e => { if (!canEdit) return; const prev = dueDate; setDueDate(e.target.value); patch({ due_date: e.target.value || null }, () => setDueDate(prev)) }}
                      readOnly={!canEdit}
                      disabled={!canEdit}
                      className="text-sm outline-none w-full rounded px-1 py-0.5"
                      style={{
                        color: overdue ? '#dc2626' : dueDate ? 'var(--text-primary)' : 'var(--text-muted)',
                        background: 'var(--surface-subtle)', border: '1px solid var(--border)',
                        colorScheme: 'light dark', cursor: canEdit ? 'pointer' : 'default',
                      }}
                    />
                    {overdue && <span className="text-xs text-red-500 font-medium" style={{ flexShrink: 0 }}>Overdue</span>}
                  </FieldCard>

                  {/* Client */}
                  {clients.length > 0 && (
                    <FieldCard label="Client">
                      {clientId && <div className="h-3 w-3 rounded-sm flex-shrink-0" style={{ background: client?.color }} />}
                      <select value={clientId} onChange={e => { if (!canEdit) return; setClientId(e.target.value); patch({ client_id: e.target.value || null }) }}
                        disabled={!canEdit}
                        className="text-sm bg-transparent outline-none w-full"
                        style={{ color: 'var(--text-primary)', cursor: canEdit ? 'pointer' : 'default' }}>
                        <option value="">No client</option>
                        {clients.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                      </select>
                    </FieldCard>
                  )}

                  {/* Project */}
                  {task.project && (
                    <FieldCard label="Project">
                      <div className="h-2.5 w-2.5 rounded-sm flex-shrink-0" style={{ background: (task.project as any).color }} />
                      <span className="text-sm" style={{ color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{(task.project as any).name}</span>
                    </FieldCard>
                  )}

                  {/* Created */}
                  {task.created_at && (
                    <FieldCard label="Created">
                      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {new Date(task.created_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })}
                      </span>
                    </FieldCard>
                  )}
                </div>

                {/* RIGHT column */}
                <div>
                  {/* Priority */}
                  <FieldCard label="Priority">
                    <Flag className="h-3 w-3 flex-shrink-0" style={{ color: priConf.color }} />
                    <select value={priority} onChange={e => { if (!canEdit) return; const prev = priority; setPriority(e.target.value); patch({ priority: e.target.value }, () => setPriority(prev)) }}
                      disabled={!canEdit}
                      className="text-sm bg-transparent outline-none w-full"
                      style={{ color: 'var(--text-primary)', cursor: canEdit ? 'pointer' : 'default' }}>
                      {Object.entries(PRIORITY_CONFIG).map(([v, c]) => <option key={v} value={v}>{c.label}</option>)}
                    </select>
                  </FieldCard>

                  {/* Approver */}
                  {canEdit && (
                    <FieldCard label="Approver">
                      <ShieldCheck className="h-3 w-3 flex-shrink-0" style={{ color: approverId ? '#7c3aed' : 'var(--text-muted)' }} />
                      <select value={approverId} onChange={e => {
                        const prev = approverId; const newId = e.target.value || null
                        setApproverId(e.target.value); patch({ approver_id: newId, approval_required: !!newId }, () => setApproverId(prev))
                      }}
                        className="text-sm bg-transparent outline-none w-full"
                        style={{ color: 'var(--text-primary)', cursor: 'pointer' }}>
                        {/* Non-managers may add an approver but not lift a requirement
                            already in force — the API rejects it, so don't offer it. */}
                        {(canManage || !task.approval_required) && <option value="">Any manager</option>}
                        {members.map(m => <option key={m.id} value={m.id}>{m.name}{m.id === currentUserId ? ' (me)' : ''}</option>)}
                      </select>
                    </FieldCard>
                  )}

                  {/* Assigned by / creator */}
                  {(() => {
                    const creator = ((task as any).creator as { id: string; name: string } | null)
                      ?? members.find(m => m.id === (task as any).created_by)
                      ?? null
                    if (!creator) return null
                    const isSelf = creator.id === currentUserId
                    return (
                      <FieldCard label="Assigned by">
                        <Avatar name={creator.name} size="xs" />
                        <span className="text-sm" style={{ color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {isSelf ? `${creator.name} (you)` : creator.name}
                        </span>
                      </FieldCard>
                    )
                  })()}

                  {/* Co-assignees */}
                  {(() => {
                    const coIds: string[] = (task as any)?.custom_fields?._co_assignees ?? []
                    if (!coIds.length) return null
                    const coNames = coIds.map((id: string) => members.find(m => m.id === id)?.name).filter(Boolean)
                    if (!coNames.length) return null
                    return (
                      <FieldCard label="Co-assignees">
                        <div style={{ display: 'flex', gap: 3, flexWrap: 'wrap' }}>
                          {coNames.map((name, i) => (
                            <span key={i} style={{ fontSize: 10, padding: '1px 6px', borderRadius: 99, background: 'var(--surface-subtle)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}>
                              {name as string}
                            </span>
                          ))}
                        </div>
                      </FieldCard>
                    )
                  })()}

                  {/* Billable */}
                  <FieldCard label="Billable">
                    <button type="button" onClick={() => {
                      if (!canEdit) return
                      const next = !isBillable
                      setIsBillable(next)
                      patch({ is_billable: next, billable_amount: next && billableAmount ? Number(billableAmount) : null })
                    }}
                      style={{ display: 'flex', alignItems: 'center', gap: 4,
                        padding: '2px 8px', borderRadius: 20, cursor: canEdit ? 'pointer' : 'default',
                        border: isBillable ? '1.5px solid #16a34a' : '1px solid var(--border)',
                        background: isBillable ? '#f0fdf4' : 'var(--surface-subtle)',
                        color: isBillable ? '#16a34a' : 'var(--text-secondary)',
                        fontSize: 11, fontWeight: isBillable ? 600 : 400 }}>
                      <DollarSign style={{ width: 10, height: 10 }}/>{isBillable ? 'Yes' : 'No'}
                    </button>
                    {isBillable && (
                      <input type="number" min="0" step="0.01" value={billableAmount} placeholder="Amount"
                        onChange={e => { if (!canEdit) return; setBillableAmount(e.target.value) }}
                        onBlur={() => { if (!canEdit) return; patch({ is_billable: true, billable_amount: billableAmount ? Number(billableAmount) : null }) }}
                        style={{ width: 80, fontSize: 11, padding: '2px 6px', borderRadius: 14,
                          border: '1.5px solid #16a34a', outline: 'none', background: '#f0fdf4', color: '#16a34a' }}
                      />
                    )}
                  </FieldCard>

                  {/* Last modified */}
                  {(task as any).updated_at && (
                    <FieldCard label="Modified">
                      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>
                        {new Date((task as any).updated_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })}
                      </span>
                    </FieldCard>
                  )}
                </div>
              </div>

              {/* ── Full-width fields below grid ── */}
              <div style={{ padding: '0 16px 4px' }}>
                {/* ── Frequency editing (recurring tasks only) ── */}
                {(task as any).is_recurring && (
                  <>
                    <FieldRow label="Frequency">
                      <Repeat2 className="h-3.5 w-3.5" style={{ color: 'var(--brand)', flexShrink: 0 }} />
                      <FrequencyPickerButton
                        value={recurFreq}
                        onChange={freq => {
                          setRecurFreq(freq)
                          // Recalculate next occurrence from today so the date
                          // reflects the new schedule immediately — not the old one.
                          const today       = new Date().toISOString().split('T')[0]
                          const newNextDate = nextOccurrence(freq, shiftDays(today, -1))
                          setRecurNextDate(newNextDate)
                          patch({ frequency: freq, next_occurrence_date: newNextDate })
                        }}
                        disabled={!canManage}
                      />
                    </FieldRow>

                    <FieldRow label="Next recurrence">
                      <Calendar className="h-3.5 w-3.5" style={{ color: 'var(--brand)', flexShrink: 0 }} />
                      <input type="date" value={recurNextDate}
                        onChange={e => {
                          if (!canManage) return
                          const prev = recurNextDate
                          setRecurNextDate(e.target.value)
                          patch({ next_occurrence_date: e.target.value || null }, () => setRecurNextDate(prev))
                        }}
                        readOnly={!canManage}
                        disabled={!canManage}
                        className="text-sm outline-none flex-1 rounded-md px-2 py-1"
                        style={{
                          color: recurNextDate ? 'var(--brand)' : 'var(--text-muted)',
                          background: 'rgba(13,148,136,0.07)',
                          border: '1px solid rgba(13,148,136,0.25)',
                          colorScheme: 'light dark',
                          cursor: canManage ? 'pointer' : 'default',
                          fontWeight: 600,
                        }}
                      />
                    </FieldRow>
                  </>
                )}

                {/* Dependencies: Blocked by */}
                <FieldRow label="Blocked by">
                  <Link2 className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }}/>
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {((task as any).custom_fields?._blocked_by ?? []).map((bid: string) => {
                      return (
                        <div key={bid} style={{ display:'flex', alignItems:'center', gap:6, padding:'2px 8px', borderRadius:6,
                          background:'rgba(220,38,38,0.08)', border:'1px solid rgba(220,38,38,0.2)', fontSize:11 }}>
                          <span style={{ flex:1, color:'var(--text-secondary)', overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                            {blockingTasks.find(t => t.id === bid)?.title ?? bid}
                          </span>
                          {canEdit && (
                            <button onClick={() => removeBlockedBy(bid)}
                              style={{ background:'none', border:'none', cursor:'pointer', color:'#dc2626', padding:0, display:'flex', flexShrink:0 }}>
                              <X style={{ width:10, height:10 }}/>
                            </button>
                          )}
                        </div>
                      )
                    })}
                    {canEdit && (
                      <div style={{ position:'relative' }}>
                        <div style={{ display:'flex', alignItems:'center', gap:4 }}>
                          <input
                            value={blockingSearch}
                            onChange={e => { setBlockingSearch(e.target.value); searchBlockingTasks(e.target.value) }}
                            onBlur={() => setTimeout(() => setBlockingResults([]), 220)}
                            placeholder="Search task to block by…"
                            style={{ flex:1, fontSize:11, padding:'3px 8px', borderRadius:6, border:'1px solid var(--border)',
                              background:'var(--surface-subtle)', color:'var(--text-primary)', outline:'none', fontFamily:'inherit', width:'100%' }}
                          />
                        </div>
                        {blockingResults.length > 0 && (
                          <div style={{ position:'absolute', top:'100%', left:0, right:0, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:8,
                            boxShadow:'0 4px 16px rgba(0,0,0,0.15)', zIndex:200, maxHeight:140, overflowY:'auto', marginTop:2 }}>
                            {blockingResults.map(t => (
                              <button key={t.id} onClick={() => addBlockedBy(t.id)}
                                style={{ display:'flex', alignItems:'center', gap:6, width:'100%', padding:'6px 10px',
                                  border:'none', background:'transparent', cursor:'pointer', textAlign:'left', fontSize:11,
                                  color:'var(--text-primary)', fontFamily:'inherit' }}
                                onMouseEnter={e => (e.currentTarget as HTMLElement).style.background='var(--surface-subtle)'}
                                onMouseLeave={e => (e.currentTarget as HTMLElement).style.background='transparent'}>
                                <span style={{ flex:1, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>{t.title}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </FieldRow>

                {/* Dependencies: Blocks (tasks this task is blocking) */}
                {(blocksTasks.length > 0 || canEdit) && (
                  <FieldRow label="Blocks">
                    <ArrowRightLeft className="h-3.5 w-3.5" style={{ color: 'var(--text-muted)' }}/>
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {blocksTasks.map(t => (
                        <div key={t.id} style={{ display:'flex', alignItems:'center', gap:6, padding:'2px 8px', borderRadius:6,
                          background:'rgba(234,179,8,0.08)', border:'1px solid rgba(234,179,8,0.25)', fontSize:11 }}>
                          <span style={{
                            width:6, height:6, borderRadius:'50%', flexShrink:0,
                            background: t.status === 'completed' ? '#16a34a' : '#94a3b8',
                          }}/>
                          <span style={{ flex:1, color:'var(--text-secondary)', overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>
                            {t.title}
                          </span>
                          <span style={{ fontSize:10, color: t.status === 'completed' ? '#16a34a' : 'var(--text-muted)', flexShrink:0 }}>
                            {t.status === 'completed' ? '✓ done' : t.status.replace('_',' ')}
                          </span>
                          {canEdit && (
                            <button onClick={() => removeBlocksTask(t.id)}
                              style={{ background:'none', border:'none', cursor:'pointer', color:'#b45309', padding:0, display:'flex', flexShrink:0 }}>
                              <X style={{ width:10, height:10 }}/>
                            </button>
                          )}
                        </div>
                      ))}
                      {canEdit && (
                        <div style={{ position:'relative' }}>
                          <div style={{ display:'flex', alignItems:'center', gap:4 }}>
                            <input
                              value={blocksSearch}
                              onChange={e => { setBlocksSearch(e.target.value); searchBlocksTasks(e.target.value) }}
                              onBlur={() => setTimeout(() => setBlocksResults([]), 220)}
                              placeholder="Search task this blocks…"
                              style={{ flex:1, fontSize:11, padding:'3px 8px', borderRadius:6, border:'1px solid var(--border)',
                                background:'var(--surface-subtle)', color:'var(--text-primary)', outline:'none', fontFamily:'inherit', width:'100%' }}
                            />
                          </div>
                          {blocksResults.length > 0 && (
                            <div style={{ position:'absolute', top:'100%', left:0, right:0, background:'var(--surface)', border:'1px solid var(--border)', borderRadius:8,
                              boxShadow:'0 4px 16px rgba(0,0,0,0.15)', zIndex:200, maxHeight:140, overflowY:'auto', marginTop:2 }}>
                              {blocksResults.map(t => (
                                <button key={t.id} onClick={() => addBlocksTask(t.id)}
                                  style={{ display:'flex', alignItems:'center', gap:6, width:'100%', padding:'6px 10px',
                                    border:'none', background:'transparent', cursor:'pointer', textAlign:'left', fontSize:11,
                                    color:'var(--text-primary)', fontFamily:'inherit' }}
                                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.background='var(--surface-subtle)'}
                                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.background='transparent'}>
                                  <span style={{ flex:1, overflow:'hidden', whiteSpace:'nowrap', textOverflow:'ellipsis' }}>{t.title}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </FieldRow>
                )}
              </div>

              {/* ── Recurring: triggered instances history ── */}
              {(task as any).is_recurring && (
                <div style={{ borderTop: '1px solid var(--border)', marginTop: 4 }}>
                  <button
                    onClick={async () => {
                      const nowOpen = !recurHistoryOpen
                      setRecurHistoryOpen(nowOpen)
                      if (nowOpen && !recurHistoryLoaded) {
                        const res = await fetch(`/api/tasks?parent_recurring_id=${task.id}&limit=50`).catch(() => null)
                        const d = res ? await res.json().catch(() => ({})) : {}
                        setRecurHistory((d.data ?? []).sort((a: any, b: any) =>
                          (b.created_at ?? '') > (a.created_at ?? '') ? 1 : -1
                        ))
                        setRecurHistoryLoaded(true)
                      }
                    }}
                    style={{
                      width: '100%', display: 'flex', alignItems: 'center', gap: 8,
                      padding: '10px 20px', background: 'none', border: 'none', cursor: 'pointer',
                      textAlign: 'left', fontFamily: 'inherit',
                    }}>
                    <Repeat2 style={{ width: 13, height: 13, color: '#0d9488', flexShrink: 0 }} />
                    <span style={{ fontSize: 12, fontWeight: 700, color: '#0d9488', flex: 1 }}>
                      Triggered instances {recurHistoryLoaded ? `(${recurHistory.length})` : ''}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{recurHistoryOpen ? '▾' : '▸'}</span>
                  </button>
                  {recurHistoryOpen && (
                    <div style={{ padding: '0 20px 14px' }}>
                      {!recurHistoryLoaded ? (
                        <p style={{ fontSize: 12, color: 'var(--text-muted)' }}>Loading…</p>
                      ) : recurHistory.length === 0 ? (
                        <p style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>No instances triggered yet.</p>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {recurHistory.map((inst: any) => {
                            const statusColor = inst.status === 'completed' ? '#16a34a' : inst.status === 'in_review' ? '#7c3aed' : '#64748b'
                            const statusBg = inst.status === 'completed' ? 'rgba(22,163,74,0.1)' : inst.status === 'in_review' ? 'rgba(124,58,237,0.1)' : 'rgba(100,116,139,0.1)'
                            return (
                              <div key={inst.id} style={{
                                display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px',
                                borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface-subtle)',
                                fontSize: 12,
                              }}>
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <p style={{ margin: 0, color: 'var(--text-secondary)', overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                                    {inst.due_date ? new Date(inst.due_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : new Date(inst.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                                  </p>
                                </div>
                                <span style={{ fontSize: 10, padding: '2px 7px', borderRadius: 99, fontWeight: 600, background: statusBg, color: statusColor, flexShrink: 0 }}>
                                  {inst.status.replace('_', ' ')}
                                </span>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* ── Custom fields ── */}
              {customFieldDefs.length > 0 && task && (
                <div className="px-5 pb-3">
                  <CustomFieldsPanel
                    taskId={task.id}
                    fieldDefs={customFieldDefs}
                    existing={(task as any).custom_fields ?? {}}
                    onSaved={fields => {}}
                  />
                </div>
              )}
              </>
            )}

            {/* ── Attachments ── */}
            {tab === 'attachments' && (
              <div className="px-5 py-4">
                {/* CA compliance required documents checklist */}
                {caHeaders.length > 0 && (
                  <div className="mb-4 rounded-xl p-3" style={{ background: '#fffbeb', border: '1px solid #fde68a' }}>
                    <p className="text-xs font-semibold mb-2" style={{ color: '#92400e' }}>
                      Required documents ({attachments.length}/{caHeaders.length} uploaded)
                    </p>
                    <div className="flex flex-col gap-1">
                      {caHeaders.map((header, i) => {
                        const uploaded = i < attachments.length
                        return (
                          <div key={header} className="flex items-center gap-2">
                            <span style={{
                              width: 16, height: 16, borderRadius: '50%', flexShrink: 0,
                              display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                              fontSize: 10, fontWeight: 700,
                              background: uploaded ? '#d1fae5' : '#fef3c7',
                              color: uploaded ? '#065f46' : '#92400e',
                              border: `1px solid ${uploaded ? '#6ee7b7' : '#fde68a'}`,
                            }}>
                              {uploaded ? '✓' : i + 1}
                            </span>
                            <span className="text-xs" style={{ color: uploaded ? '#065f46' : '#78350f' }}>
                              {header}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
                {/* Chase client docs button — shown when task has a client and needs docs */}
                {clientId && (caHeaders.length > attachments.length || attachments.length === 0) && (
                  <div className="mb-3">
                    {!chaserDraft && (
                      <button
                        type="button"
                        disabled={chaserLoading}
                        onClick={async () => {
                          if (!task) return
                          setChaserLoading(true)
                          try {
                            const r = await fetch('/api/ai/draft-chaser', {
                              method: 'POST', headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ taskId: task.id }),
                            })
                            const d = await r.json().catch(() => null)
                            // An empty draft used to open a box with copy
                            // buttons that put nothing on the clipboard.
                            if (!r.ok || !d?.email) {
                              toast.error(d?.error ?? 'The AI could not draft that. Try again.')
                              return
                            }
                            setChaserDraft(d)
                          } catch {
                            toast.error('The AI could not be reached. Nothing has been changed.')
                          } finally { setChaserLoading(false) }
                        }}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 6,
                          fontSize: 12, fontWeight: 600, padding: '6px 14px', borderRadius: 8,
                          border: '1px solid var(--brand-border)', background: 'var(--brand-light)',
                          color: 'var(--brand)', cursor: chaserLoading ? 'wait' : 'pointer',
                          opacity: chaserLoading ? 0.6 : 1 }}>
                        <Sparkles style={{ width: 13, height: 13 }}/>
                        {chaserLoading ? 'Drafting…' : 'Draft client follow-up'}
                      </button>
                    )}
                    {chaserDraft && (
                      <div style={{ borderRadius: 10, border: '1px solid var(--border)', overflow: 'hidden' }}>
                        <div style={{ display: 'flex', gap: 0, borderBottom: '1px solid var(--border)' }}>
                          {(['email','whatsapp'] as const).map(ch => (
                            <button key={ch} type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(chaserDraft[ch])
                                  .then(() => toast.success(`${ch === 'email' ? 'Email' : 'WhatsApp'} draft copied`))
                              }}
                              style={{ flex: 1, padding: '7px 10px', fontSize: 11, fontWeight: 600,
                                background: 'var(--surface-subtle)', border: 'none', cursor: 'pointer',
                                color: 'var(--brand)', borderRight: ch === 'email' ? '1px solid var(--border)' : 'none' }}>
                              {ch === 'email' ? '📧 Copy email' : '💬 Copy WhatsApp'}
                            </button>
                          ))}
                          <button type="button" onClick={() => setChaserDraft(null)}
                            style={{ padding: '7px 10px', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)' }}>
                            <X style={{ width: 12, height: 12 }}/>
                          </button>
                        </div>
                        <p style={{ fontSize: 11, color: 'var(--text-muted)', padding: '8px 12px', lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
                          {chaserDraft.email}
                        </p>
                      </div>
                    )}
                  </div>
                )}

                {/* Mode toggle */}
                <div className="flex gap-1 mb-3 p-1 rounded-lg" style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border-light)', width: 'fit-content' }}>
                  <button
                    onClick={() => setAttachMode('file')}
                    className="text-xs font-medium px-3 py-1.5 rounded-md transition-colors"
                    style={{
                      background: attachMode === 'file' ? 'var(--surface)' : 'transparent',
                      color: attachMode === 'file' ? 'var(--text-primary)' : 'var(--text-muted)',
                      border: attachMode === 'file' ? '1px solid var(--border)' : '1px solid transparent',
                    }}>
                    Upload file
                  </button>
                  <button
                    onClick={() => setAttachMode('link')}
                    className="text-xs font-medium px-3 py-1.5 rounded-md transition-colors flex items-center gap-1"
                    style={{
                      background: attachMode === 'link' ? 'var(--surface)' : 'transparent',
                      color: attachMode === 'link' ? 'var(--text-primary)' : 'var(--text-muted)',
                      border: attachMode === 'link' ? '1px solid var(--border)' : '1px solid transparent',
                    }}>
                    <Link2 className="h-3 w-3" />
                    Paste link
                  </button>
                  <button
                    onClick={markAsNil}
                    disabled={uploading}
                    className="text-xs font-medium px-3 py-1.5 rounded-md transition-colors flex items-center gap-1"
                    title="Mark as NIL — records that this document is not available"
                    style={{
                      background: 'transparent',
                      color: 'var(--text-muted)',
                      border: '1px solid transparent',
                      cursor: uploading ? 'not-allowed' : 'pointer',
                      opacity: uploading ? 0.6 : 1,
                    }}
                    onMouseEnter={e => {
                      const el = e.currentTarget as HTMLElement
                      el.style.background = 'rgba(220,38,38,0.07)'
                      el.style.color = '#dc2626'
                      el.style.borderColor = 'rgba(220,38,38,0.25)'
                    }}
                    onMouseLeave={e => {
                      const el = e.currentTarget as HTMLElement
                      el.style.background = 'transparent'
                      el.style.color = 'var(--text-muted)'
                      el.style.borderColor = 'transparent'
                    }}>
                    <span style={{ fontSize:10 }}>⊘</span>
                    Mark as NIL
                  </button>
                </div>

                {attachMode === 'file' ? (
                  <div
                    onClick={() => fileInputRef.current?.click()}
                    className="rounded-xl p-6 text-center cursor-pointer transition-colors mb-4"
                    style={{
                      border: '2px dashed var(--border)',
                      background: 'var(--surface-subtle)',
                    }}
                    onMouseEnter={e => {
                      (e.currentTarget as HTMLElement).style.borderColor = 'var(--brand)'
                      ;(e.currentTarget as HTMLElement).style.background = 'var(--brand-light)'
                    }}
                    onMouseLeave={e => {
                      (e.currentTarget as HTMLElement).style.borderColor = 'var(--border)'
                      ;(e.currentTarget as HTMLElement).style.background = 'var(--surface-subtle)'
                    }}>
                    {uploading
                      ? <p className="text-sm font-medium" style={{ color: 'var(--brand)' }}>Uploading…</p>
                      : <>
                        <div className="text-3xl mb-2">📎</div>
                        <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>Click to upload a file</p>
                        <p className="text-xs mt-1" style={{ color: 'var(--text-muted)' }}>PDF, Word, Excel, images, ZIP, Tally (TDF/TDL/XML) · Max 100 MB</p>
                      </>
                    }
                    <input ref={fileInputRef} type="file" className="hidden" onChange={uploadFile}
                      accept=".pdf,.doc,.docx,.xls,.xlsx,.png,.jpg,.jpeg,.gif,.webp,.txt,.csv,.zip,.tdf,.tdl,.tally,.xml,.json"/>
                  </div>
                ) : (
                  <div className="rounded-xl p-4 mb-4 space-y-2" style={{ border: '1px solid var(--border)', background: 'var(--surface-subtle)' }}>
                    <input
                      type="text"
                      value={driveUrl}
                      onChange={e => setDriveUrl(e.target.value)}
                      placeholder="Paste Google Drive, Notion, or any link… (or type nil)"
                      className="w-full text-sm rounded-lg px-3 py-2 outline-none"
                      style={{ border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-primary)' }}
                    />
                    <input
                      type="text"
                      value={driveTitle}
                      onChange={e => setDriveTitle(e.target.value)}
                      placeholder="Title (optional)"
                      className="w-full text-sm rounded-lg px-3 py-2 outline-none"
                      style={{ border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-primary)' }}
                    />
                    <button
                      onClick={addDriveLink}
                      disabled={uploading || !driveUrl.trim()}
                      className="w-full text-sm font-medium py-2 rounded-lg transition-colors"
                      style={{
                        background: 'var(--brand)',
                        color: '#fff',
                        border: 'none',
                        cursor: uploading || !driveUrl.trim() ? 'not-allowed' : 'pointer',
                        opacity: uploading || !driveUrl.trim() ? 0.6 : 1,
                      }}>
                      {uploading ? 'Adding…' : 'Add link'}
                    </button>
                  </div>
                )}

                {attachments.length === 0
                  ? <p className="text-xs text-center py-4" style={{ color: 'var(--text-muted)' }}>No files attached yet</p>
                  : <div className="space-y-2">
                    {attachments.map(att => {
                      const isNilAtt = att.drive_url === 'nil'
                      const isLink = !isNilAtt && (att.attachment_type === 'link' || att.drive_url)
                      const isImg  = att.mime_type?.startsWith('image/')
                      const icon   = isLink ? null : att.mime_type?.includes('pdf') ? '📄' : isImg ? '🖼️' :
                                     att.mime_type?.includes('sheet') || att.mime_type?.includes('excel') ? '📊' :
                                     att.mime_type?.includes('word') ? '📝' : '📎'
                      const kb = att.file_size ? (att.file_size > 1024*1024
                        ? (att.file_size/1024/1024).toFixed(1) + ' MB'
                        : (att.file_size/1024).toFixed(0) + ' KB') : ''
                      return (
                        <div key={att.id}
                          className="flex items-center gap-3 p-3 rounded-xl group transition-colors"
                          style={{ background: isNilAtt ? 'rgba(217,119,6,0.06)' : 'var(--surface-subtle)',
                            border: `1px solid ${isNilAtt ? 'rgba(217,119,6,0.25)' : 'var(--border-light)'}` }}>
                          {isNilAtt
                            ? <span className="text-2xl flex-shrink-0">🚫</span>
                            : isLink
                              ? <ExternalLink className="h-5 w-5 flex-shrink-0" style={{ color: 'var(--brand)' }} />
                              : <span className="text-2xl flex-shrink-0">{icon}</span>
                          }
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium truncate" style={{ color: isNilAtt ? '#92400e' : 'var(--text-primary)' }}>
                              {isNilAtt ? 'Not available' : att.file_name}
                            </p>
                            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
                              {isNilAtt ? 'Marked N/A' : isLink ? 'Link' : kb}{att.uploader?.name ? ` · ${att.uploader.name}` : ''}
                            </p>
                          </div>
                          {isNilAtt
                            ? <span style={{ fontSize: 10, fontWeight: 700, color: '#d97706',
                                background: 'rgba(217,119,6,0.15)', padding: '2px 7px', borderRadius: 4, flexShrink: 0 }}>
                                N/A
                              </span>
                            : isLink
                            ? <a href={att.drive_url} target="_blank" rel="noopener noreferrer"
                                className="text-xs font-medium px-2 py-1 rounded transition-colors flex-shrink-0"
                                style={{ color: 'var(--brand)' }}>
                                Open
                              </a>
                            : <div className="flex items-center gap-1 flex-shrink-0">
                                <button onClick={() => viewAttachment(att.storage_path, att.mime_type, att.file_name)}
                                  className="text-xs font-medium px-2 py-1 rounded transition-colors"
                                  style={{ color: 'var(--brand)' }}>
                                  View
                                </button>
                                <button onClick={() => downloadAttachment(att.storage_path, att.file_name)}
                                  title="Download"
                                  className="text-xs px-1 py-1 rounded transition-colors"
                                  style={{ color: 'var(--text-muted)' }}>
                                  ↓
                                </button>
                              </div>
                          }
                          <button onClick={() => deleteAttachment(att.id, att.storage_path)}
                            className="text-xs px-1 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0"
                            style={{ color: '#f87171' }}>
                            ✕
                          </button>
                        </div>
                      )
                    })}
                  </div>
                }
              </div>
            )}

            {/* ── Comments ── */}
            {tab === 'comments' && (
              <div className="px-5 py-4">
                <div className="flex gap-3 mb-4">
                  <Avatar name={myName} size="sm" />
                  <div className="flex-1">
                    <MentionTextarea
                      value={comment}
                      onChange={setComment}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault()
                          sendComment()
                        }
                      }}
                      placeholder="Write a comment… (Enter to send, Shift+Enter for new line, @ to mention)"
                      rows={2}
                      members={members}
                      className="w-full text-sm rounded-lg px-3 py-2 outline-none transition-all"
                      style={{
                        border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    {comment.trim() && (
                      <button onClick={sendComment} disabled={sending}
                        className="mt-1.5 flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white rounded-lg transition-colors disabled:opacity-50"
                        style={{ background: 'var(--brand)' }}>
                        <Send className="h-3 w-3" />{sending ? 'Sending…' : 'Send'}
                      </button>
                    )}
                  </div>
                </div>
                {loadingComments && !comments.length && (
                  <p className="text-xs text-center py-4" style={{ color: 'var(--text-muted)' }}>Loading…</p>
                )}
                {comments.length > 0 ? (
                  <div className="space-y-3 mb-4">
                    {[...comments].reverse().map((cm: any) => (
                      <div key={cm.id} className="flex gap-3">
                        <Avatar name={cm.author?.name ?? '?'} size="sm" />
                        <div className="flex-1 min-w-0">
                          <div className="flex items-baseline gap-2 mb-1">
                            <span className="text-xs font-semibold" style={{ color: 'var(--text-primary)' }}>{cm.author?.name ?? 'Unknown'}</span>
                            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                              {new Date(cm.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })}
                            </span>
                          </div>
                          <div className="text-sm rounded-lg px-3 py-2 leading-relaxed whitespace-pre-wrap"
                            style={{ color: 'var(--text-primary)', background: 'var(--surface-subtle)', border: '1px solid var(--border-light)' }}>
                            <CommentText text={cm.content} members={members}/>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  !loadingComments && <p className="text-xs text-center py-6 mb-4" style={{ color: 'var(--text-muted)' }}>No comments yet — be the first to add one</p>
                )}
              </div>
            )}

            {/* ── Time ── */}
            {tab === 'time' && (
              <div className="px-5 py-6 text-center">
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                  Log time on the{' '}
                  <a href="/time" style={{ color: 'var(--brand)' }} className="underline">Time tracking</a>{' '}
                  page and link it to this task.
                </p>
              </div>
            )}

            {/* ── Activity / History tab ── */}
            {tab === 'activity' && (() => {
              const isRecurringOrCA = (task as any).is_recurring || (task as any).custom_fields?._ca_compliance === true

              // Shared activity log renderer
              const ActivityLog = () => (
                <>
                  {activityLoading && <p className="text-sm text-center py-8" style={{ color: 'var(--text-muted)' }}>Loading history…</p>}
                  {!activityLoading && activityLog.length === 0 && (
                    <p className="text-sm text-center py-8" style={{ color: 'var(--text-muted)' }}>No activity recorded yet.</p>
                  )}
                  {!activityLoading && activityLog.length > 0 && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                      {activityLog.map((entry: any, i: number) => {
                        const actor = members.find(m => m.id === entry.actor_id)?.name ?? 'Someone'
                        const date  = new Date(entry.created_at)
                        const dateStr = date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })
                        const timeStr = date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
                        return (
                          <div key={entry.id} style={{ display: 'flex', gap: 10, paddingBottom: 12, position: 'relative' }}>
                            {i < activityLog.length - 1 && (
                              <div style={{ position: 'absolute', left: 7, top: 16, bottom: 0, width: 2, background: 'var(--border-light)' }}/>
                            )}
                            <div style={{ width: 16, height: 16, borderRadius: '50%', flexShrink: 0, marginTop: 2,
                              background: 'var(--surface-subtle)', border: '2px solid var(--border)',
                              display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1 }}>
                              <div style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--brand)' }}/>
                            </div>
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <p style={{ margin: '0 0 2px', fontSize: 12, color: 'var(--text-primary)' }}>
                                <strong>{actor}</strong>{' '}
                                <span style={{ color: 'var(--text-secondary)' }}>{entry.action.replace(/_/g, ' ')}</span>
                                {entry.new_value && entry.new_value !== entry.old_value && (
                                  <span style={{ color: 'var(--text-muted)' }}>
                                    {entry.old_value ? ` from "${entry.old_value}"` : ''}{' → '}<em>"{entry.new_value}"</em>
                                  </span>
                                )}
                              </p>
                              <p style={{ margin: 0, fontSize: 10, color: 'var(--text-muted)' }}>{dateStr} · {timeStr}</p>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </>
              )

              if (!isRecurringOrCA) {
                // Simple single-column view for regular tasks
                return (
                  <div className="px-5 py-4">
                    <ActivityLog />
                  </div>
                )
              }

              // Split 50/50 view: left = triggered instances, right = change log
              return (
                <div style={{ display: 'flex', height: '100%', minHeight: 300 }}>
                  {/* Left half — triggered instances */}
                  <div style={{ flex: 1, borderRight: '1px solid var(--border)', padding: '14px 16px', overflowY: 'auto' }}>
                    <p style={{ margin: '0 0 10px', fontSize: 10, fontWeight: 800, color: 'var(--brand)',
                      textTransform: 'uppercase', letterSpacing: '0.07em', display: 'flex', alignItems: 'center', gap: 5 }}>
                      <Repeat2 style={{ width: 11, height: 11 }}/> Triggered instances
                    </p>
                    {!recurHistoryLoaded ? (
                      <button
                        onClick={async () => {
                          const res = await fetch(`/api/tasks?parent_recurring_id=${task.id}&limit=50`).catch(() => null)
                          const d = res ? await res.json().catch(() => ({})) : {}
                          setRecurHistory((d.data ?? []).sort((a: any, b: any) =>
                            (b.created_at ?? '') > (a.created_at ?? '') ? 1 : -1
                          ))
                          setRecurHistoryLoaded(true)
                        }}
                        style={{ fontSize: 12, color: 'var(--brand)', background: 'none', border: '1px solid var(--brand-border)',
                          padding: '4px 12px', borderRadius: 6, cursor: 'pointer', fontFamily: 'inherit' }}>
                        Load instances
                      </button>
                    ) : recurHistory.length === 0 ? (
                      <p style={{ fontSize: 12, color: 'var(--text-muted)', fontStyle: 'italic' }}>No instances triggered yet.</p>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {recurHistory.map((inst: any) => {
                          const statusColor = inst.status === 'completed' ? '#16a34a' : inst.status === 'in_review' ? '#7c3aed' : '#64748b'
                          const statusBg = inst.status === 'completed' ? 'rgba(22,163,74,0.1)' : inst.status === 'in_review' ? 'rgba(124,58,237,0.1)' : 'rgba(100,116,139,0.1)'
                          return (
                            <div key={inst.id} style={{ padding: '6px 9px', borderRadius: 7,
                              border: '1px solid var(--border)', background: 'var(--surface-subtle)', fontSize: 11 }}>
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                                <span style={{ color: 'var(--text-secondary)' }}>
                                  {inst.due_date
                                    ? new Date(inst.due_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
                                    : new Date(inst.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                                </span>
                                <span style={{ fontSize: 10, padding: '2px 6px', borderRadius: 99, fontWeight: 600, background: statusBg, color: statusColor, flexShrink: 0 }}>
                                  {inst.status.replace('_', ' ')}
                                </span>
                              </div>
                              {inst.completed_at && inst.status === 'completed' && (
                                <p style={{ margin: '2px 0 0', fontSize: 10, color: '#16a34a' }}>
                                  ✓ {new Date(inst.completed_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                                </p>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>

                  {/* Right half — change log */}
                  <div style={{ flex: 1, padding: '14px 16px', overflowY: 'auto' }}>
                    <p style={{ margin: '0 0 10px', fontSize: 10, fontWeight: 800, color: 'var(--text-muted)',
                      textTransform: 'uppercase', letterSpacing: '0.07em' }}>
                      Change log
                    </p>
                    <ActivityLog />
                  </div>
                </div>
              )
            })()}
          </>
        )}
      </div>

      {/* ── Project picker modal ── */}
      {showProjectPicker && (
        <div
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 10000,
            display: 'flex', alignItems: 'center', justifyContent: 'center' }}
          onClick={() => setShowProjectPicker(false)}
        >
          <div
            style={{ background: 'var(--surface)', borderRadius: 14, padding: 24, width: 380,
              boxShadow: '0 24px 64px rgba(0,0,0,0.35)', border: '1px solid var(--border)' }}
            onClick={e => e.stopPropagation()}
          >
            <h3 style={{ margin: '0 0 4px', fontSize: 15, fontWeight: 700, color: 'var(--text-primary)' }}>
              Add to Project
            </h3>
            <p style={{ margin: '0 0 16px', fontSize: 12, color: 'var(--text-muted)' }}>
              Select a project to move this task into.
            </p>
            {loadingProjects ? (
              <p style={{ fontSize: 13, color: 'var(--text-muted)', textAlign: 'center', padding: '12px 0' }}>
                Loading projects…
              </p>
            ) : availableProjects.length === 0 ? (
              <p style={{ fontSize: 13, color: 'var(--text-muted)', textAlign: 'center', padding: '12px 0' }}>
                No projects found.
              </p>
            ) : (
              <select
                value={selectedProjectId}
                onChange={e => setSelectedProjectId(e.target.value)}
                style={{ width: '100%', padding: '9px 12px', borderRadius: 8,
                  border: '1px solid var(--border)', background: 'var(--surface)',
                  color: 'var(--text-primary)', fontSize: 13, marginBottom: 16, outline: 'none' }}
              >
                <option value="">Select a project…</option>
                {availableProjects.map(p => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <button
                onClick={() => setShowProjectPicker(false)}
                style={{ padding: '7px 16px', borderRadius: 8, border: '1px solid var(--border)',
                  background: 'transparent', color: 'var(--text-primary)', fontSize: 13, cursor: 'pointer' }}
              >
                Cancel
              </button>
              <button
                onClick={confirmAddToProject}
                disabled={!selectedProjectId || converting || loadingProjects}
                style={{ padding: '7px 18px', borderRadius: 8, border: 'none',
                  background: 'var(--brand)', color: '#fff', fontSize: 13, fontWeight: 600,
                  cursor: !selectedProjectId || converting || loadingProjects ? 'not-allowed' : 'pointer',
                  opacity: !selectedProjectId || converting || loadingProjects ? 0.6 : 1 }}
              >
                {converting ? 'Moving…' : 'Add to Project'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Attachment preview overlay ── */}
      {previewAtt && (
        <div
          style={{
            position: 'fixed', inset: 0, zIndex: 9999,
            background: 'rgba(0,0,0,0.9)', backdropFilter: 'blur(4px)',
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          }}
          onClick={() => setPreviewAtt(null)}
        >
          {/* Toolbar */}
          <div
            style={{
              position: 'absolute', top: 0, left: 0, right: 0,
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '14px 20px',
              background: 'rgba(0,0,0,0.55)', backdropFilter: 'blur(8px)',
              borderBottom: '1px solid rgba(255,255,255,0.08)',
            }}
            onClick={e => e.stopPropagation()}
          >
            <span style={{ fontSize: 13, fontWeight: 600, color: '#e2e8f0', maxWidth: '60%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {previewAtt.name}
            </span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                onClick={() => downloadAttachment(previewAtt.storagePath, previewAtt.name)}
                style={{
                  background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)',
                  color: '#e2e8f0', borderRadius: 8, padding: '6px 14px',
                  fontSize: 12, fontWeight: 600, cursor: 'pointer',
                }}
              >
                ↓ Download
              </button>
              <button
                onClick={() => setPreviewAtt(null)}
                style={{
                  background: 'rgba(255,255,255,0.1)', border: '1px solid rgba(255,255,255,0.2)',
                  color: '#e2e8f0', borderRadius: 8, padding: '6px 14px',
                  fontSize: 12, fontWeight: 600, cursor: 'pointer',
                }}
              >
                ✕ Close
              </button>
            </div>
          </div>

          {/* Content */}
          <div
            style={{ maxWidth: '92vw', maxHeight: '80vh', marginTop: 64 }}
            onClick={e => e.stopPropagation()}
          >
            {previewAtt.mimeType?.startsWith('image/') ? (
              <img
                src={previewAtt.url}
                alt={previewAtt.name}
                style={{ maxWidth: '92vw', maxHeight: '80vh', borderRadius: 10, objectFit: 'contain', boxShadow: '0 24px 80px rgba(0,0,0,0.6)' }}
              />
            ) : previewAtt.mimeType?.includes('pdf') ? (
              <iframe
                src={previewAtt.url}
                title={previewAtt.name}
                style={{ width: '80vw', height: '80vh', border: 'none', borderRadius: 10 }}
              />
            ) : (
              <video
                src={previewAtt.url}
                controls
                autoPlay
                style={{ maxWidth: '92vw', maxHeight: '80vh', borderRadius: 10, boxShadow: '0 24px 80px rgba(0,0,0,0.6)' }}
              />
            )}
          </div>
        </div>
      )}
    </>
  )

  if (!portalRoot) return null
  return createPortal(panelJsx, portalRoot)
}

function RecurringTemplateBanner({ task, canEdit, onDone }: { task: any; canEdit: boolean; onDone?: () => void }) {
  const [busy, setBusy]       = useState(false)
  const [done, setDone]       = useState(false)
  const [err,  setErr]        = useState<string | null>(null)
  const slotDate  = task?._slot_date as string | undefined
  const todayStr  = new Date().toISOString().split('T')[0]
  const isPastSlot = !!slotDate && slotDate <= todayStr

  async function completeOccurrence() {
    if (!slotDate) return
    // Optimistically mark done immediately
    setDone(true); setBusy(true); setErr(null)
    setTimeout(() => onDone?.(), 600)
    try {
      const res  = await fetch(`/api/tasks/${task.id}/complete-occurrence`, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ date: slotDate }),
      })
      const json = await res.json()
      if (!res.ok) { setDone(false); setErr(json.error ?? 'Failed') }
    } catch { setDone(false); setErr('Network error') }
    finally   { setBusy(false) }
  }

  return (
    <div style={{
      display: 'flex', alignItems: 'flex-start', gap: 8, marginBottom: 10,
      padding: '10px 12px', borderRadius: 8,
      background: 'rgba(99,102,241,0.07)', border: '1px solid rgba(99,102,241,0.18)',
    }}>
      <span style={{ fontSize: 14, flexShrink: 0, marginTop: 1 }}>🔁</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        {done ? (
          <span style={{ fontSize: 11, color: '#16a34a', fontWeight: 700 }}>✓ Occurrence marked done!</span>
        ) : (
          <>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.5 }}>
              This is a <strong style={{ color: '#4f46e5' }}>recurring task template</strong>.
              {isPastSlot
                ? ' This occurrence was not yet spawned. You can mark it done below.'
                : ' Each occurrence is completed individually when it is generated on its due date.'}
            </span>
            {canEdit && isPastSlot && (
              <div style={{ marginTop: 7 }}>
                <button
                  onClick={completeOccurrence}
                  disabled={busy}
                  style={{
                    padding: '5px 14px', borderRadius: 7, fontSize: 12, fontWeight: 700,
                    background: busy ? '#e2e8f0' : '#4f46e5',
                    color: busy ? '#94a3b8' : '#fff',
                    border: 'none', cursor: busy ? 'not-allowed' : 'pointer',
                  }}
                >
                  {busy ? 'Marking done…' : `Complete occurrence (${slotDate})`}
                </button>
                {err && <span style={{ fontSize: 11, color: '#dc2626', marginLeft: 8 }}>{err}</span>}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 py-2.5 last:border-0"
      style={{ borderBottom: '1px solid var(--border-light)' }}>
      <div className="w-24 text-xs flex-shrink-0" style={{ color: 'var(--text-muted)' }}>{label}</div>
      <div className="flex items-center gap-2 flex-1 min-w-0">{children}</div>
    </div>
  )
}

function FieldCard({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ padding: '8px 0', borderBottom: '1px solid var(--border-light)' }}>
      <p style={{ margin: '0 0 3px', fontSize: 10, fontWeight: 700, color: 'var(--text-muted)',
        textTransform: 'uppercase', letterSpacing: '0.06em' }}>{label}</p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>{children}</div>
    </div>
  )
}