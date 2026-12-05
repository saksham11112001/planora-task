'use client'
/**
 * One box, one sentence, one thing done.
 *
 * The flow is deliberately short: the person types what they want, the server
 * comes back with a plain-English description of exactly one action, and they
 * press Enter. Nothing is written until they do.
 *
 * Two decisions worth keeping:
 *
 *  - Reads run immediately; writes always ask. Showing someone their overdue
 *    list does not need a confirmation step and adding one would make this
 *    slower than the screens it is meant to replace. Creating or changing a
 *    task always shows the sentence first, because the cost of a wrong guess
 *    is a wrong task in a real firm's books.
 *  - The confirmation sentence comes from the server, not from this file. If
 *    the UI composed its own description it could drift from what is actually
 *    sent, and the sentence would stop being a safeguard.
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import { Sparkles, ArrowRight, Check, X, Loader2, AlertCircle } from 'lucide-react'
import { mutateJson } from '@/lib/http/mutate'
import { safeFetchJson } from '@/lib/http/safeFetch'
import { applyResidualFilter, type ResidualFilter } from '@/lib/assistant/actions'
import { toast } from '@/store/appStore'

interface ProposalResponse {
  kind: 'proposal'
  action: { kind: string }
  description: string
  needsConfirmation: boolean
  request: { url: string; method: 'POST' | 'PATCH' | 'GET'; body?: Record<string, unknown>; filter?: ResidualFilter }
  note: string | null
}
interface ReplyResponse { kind: 'reply'; text: string }
type Interpretation = ProposalResponse | ReplyResponse

interface FoundTask { id: string; title: string; due_date: string | null; status: string }

type Phase =
  | { at: 'thinking' }
  | { at: 'reply';    text: string }
  | { at: 'confirm';  proposal: ProposalResponse }
  | { at: 'working' }
  | { at: 'done';     message: string }
  | { at: 'results';  tasks: FoundTask[]; description: string }
  | { at: 'error';    message: string }

export function AssistantPanel({
  prompt, onClose, onChanged,
}: {
  prompt: string
  onClose: () => void
  /** Fired after a write lands, so the page behind can refresh itself. */
  onChanged?: () => void
}) {
  const [phase, setPhase] = useState<Phase>({ at: 'thinking' })
  // The panel can be dismissed mid-request; without this, a late response
  // would set state on an unmounted component or, worse, re-open it.
  const live = useRef(true)
  // Set on the way IN as well as cleared on the way out. React StrictMode runs
  // mount -> unmount -> mount on the same instance in development, and refs
  // survive that, so a cleanup-only version left this false for good: every
  // response was then discarded and the panel hung on "Working out what you
  // mean…" forever. Production never double-invokes, so this was invisible
  // except where it would be seen first — in dev.
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])

  // Callbacks are held in refs, not in dependency arrays, and this is not
  // tidiness — it is the difference between one paid API call and one per
  // render. The parent passes `onChanged={() => router.refresh()}`, a fresh
  // function every render; if that reached the interpret effect's deps, every
  // keystroke upstream would re-ask Claude and bill for it.
  const onChangedRef = useRef(onChanged)
  const onCloseRef   = useRef(onClose)
  onChangedRef.current = onChanged
  onCloseRef.current   = onClose

  const run = useCallback(async (p: ProposalResponse) => {
    if (live.current) setPhase({ at: 'working' })

    if (p.request.method === 'GET') {
      const res = await safeFetchJson<{ data?: FoundTask[] }>(p.request.url)
      if (!live.current) return
      if (!res.ok) { setPhase({ at: 'error', message: res.error }); return }
      // The task list route cannot filter on dates or title text, so the rest
      // of the question is answered here rather than left silently unasked.
      const rows = applyResidualFilter(res.data?.data ?? [], p.request.filter ?? {})
      setPhase({ at: 'results', tasks: rows, description: p.description })
      return
    }

    const res = await mutateJson(p.request.url, {
      method: p.request.method,
      body: p.request.body,
    })
    if (!live.current) return
    if (!res.ok) {
      // mutateJson has already shown the reason as a toast; keep the panel
      // open and silent rather than saying it twice.
      setPhase({ at: 'error', message: res.error ?? 'That did not go through.' })
      return
    }
    onChangedRef.current?.()
    toast.success(p.action.kind === 'create_task' ? 'Task created' : 'Task updated')
    setPhase({ at: 'done', message: p.description })
  }, [])

  // Which prompt has already been sent. React StrictMode runs effects twice in
  // development, and the `cancelled` flag below only stops the second response
  // from being used — the request still goes out and is still billed. This
  // stops it being sent at all.
  const askedFor = useRef<string | null>(null)

  useEffect(() => {
    if (askedFor.current === prompt) return
    askedFor.current = prompt

    let cancelled = false
    ;(async () => {
      const res = await safeFetchJson<Interpretation>('/api/assistant/interpret', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
      })
      if (cancelled || !live.current) return
      if (!res.ok) { setPhase({ at: 'error', message: res.error }); return }

      const data = res.data
      if (data.kind === 'reply') { setPhase({ at: 'reply', text: data.text }); return }
      // A read needs no permission from anyone — just do it.
      if (!data.needsConfirmation) { void run(data); return }
      setPhase({ at: 'confirm', proposal: data })
    })()
    return () => { cancelled = true }
    // `run` is stable by construction (empty deps above), so the prompt is the
    // only thing that should ever re-trigger an interpretation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prompt])

  // Enter confirms, Escape cancels — the whole point is not reaching for a mouse.
  useEffect(() => {
    if (phase.at !== 'confirm') return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter')  { e.preventDefault(); void run(phase.proposal) }
      if (e.key === 'Escape') { e.preventDefault(); onCloseRef.current() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, run])

  const shell = (children: React.ReactNode) => (
    <div style={{ padding: '18px 20px' }}>{children}</div>
  )

  if (phase.at === 'thinking' || phase.at === 'working') {
    return shell(
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--text-muted)', fontSize: 14 }}>
        <Loader2 className="h-4 w-4 animate-spin" />
        {phase.at === 'thinking' ? 'Working out what you mean…' : 'Doing it…'}
      </div>,
    )
  }

  if (phase.at === 'error') {
    return shell(
      <div>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 14, color: 'var(--text)' }}>
          <AlertCircle className="h-4 w-4 flex-shrink-0" style={{ marginTop: 2, color: 'rgba(220,38,38,0.9)' }} />
          <span>{phase.message}</span>
        </div>
        <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 8, marginLeft: 26 }}>
          Nothing was changed.
        </p>
      </div>,
    )
  }

  if (phase.at === 'reply') {
    return shell(
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 14, color: 'var(--text)' }}>
        <Sparkles className="h-4 w-4 flex-shrink-0" style={{ marginTop: 2, color: 'var(--brand)' }} />
        <span>{phase.text}</span>
      </div>,
    )
  }

  if (phase.at === 'done') {
    return shell(
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 14, color: 'var(--text)' }}>
        <Check className="h-4 w-4 flex-shrink-0" style={{ marginTop: 2, color: 'rgba(5,150,105,0.95)' }} />
        <span>{phase.message}</span>
      </div>,
    )
  }

  if (phase.at === 'results') {
    return (
      <div>
        <div style={{ padding: '14px 20px 8px', fontSize: 12, fontWeight: 600, color: 'var(--text-muted)' }}>
          {phase.description} — {phase.tasks.length} {phase.tasks.length === 1 ? 'task' : 'tasks'}
        </div>
        {phase.tasks.length === 0 ? (
          <div style={{ padding: '8px 20px 18px', fontSize: 14, color: 'var(--text-muted)' }}>
            Nothing matches that.
          </div>
        ) : (
          <div style={{ maxHeight: 320, overflowY: 'auto', paddingBottom: 8 }}>
            {phase.tasks.map((t) => (
              <div key={t.id}
                style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '9px 20px', fontSize: 14, color: 'var(--text)' }}>
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</span>
                {t.due_date && (
                  <span style={{ fontSize: 12, color: 'var(--text-muted)', flexShrink: 0 }}>{t.due_date}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  // ── Confirm ───────────────────────────────────────────────────────────────
  return (
    <div style={{ padding: '18px 20px' }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, marginBottom: 14 }}>
        <Sparkles className="h-4 w-4 flex-shrink-0" style={{ marginTop: 2, color: 'var(--brand)' }} />
        <div>
          <p style={{ fontSize: 14, color: 'var(--text)', lineHeight: 1.45 }}>{phase.proposal.description}</p>
          {phase.proposal.note && (
            <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>{phase.proposal.note}</p>
          )}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 26 }}>
        <button onClick={() => void run(phase.proposal)}
          style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 8,
            background: 'var(--brand)', color: '#fff', fontSize: 13, fontWeight: 600, border: 'none', cursor: 'pointer' }}>
          <Check className="h-3.5 w-3.5" /> Do it
          <kbd style={{ fontSize: 10, opacity: 0.75, marginLeft: 2 }}>↵</kbd>
        </button>
        <button onClick={onClose}
          style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 8,
            background: 'transparent', color: 'var(--text-muted)', fontSize: 13, border: '1px solid var(--border)', cursor: 'pointer' }}>
          <X className="h-3.5 w-3.5" /> Cancel
        </button>
      </div>
    </div>
  )
}

/** The row in the search palette that hands the typed text to the assistant. */
export function AssistantHint({ query, onPick }: { query: string; onPick: () => void }) {
  return (
    <button onClick={onPick}
      style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%', padding: '11px 20px',
        background: 'transparent', border: 'none', cursor: 'pointer', textAlign: 'left' }}>
      <Sparkles className="h-4 w-4 flex-shrink-0" style={{ color: 'var(--brand)' }} />
      <span style={{ flex: 1, fontSize: 14, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        Ask the assistant to <strong style={{ fontWeight: 600 }}>{query}</strong>
      </span>
      <ArrowRight className="h-3.5 w-3.5 flex-shrink-0" style={{ color: 'var(--text-muted)' }} />
    </button>
  )
}
