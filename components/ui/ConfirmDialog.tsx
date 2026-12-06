'use client'
/**
 * The product's own confirmation dialog, in place of window.confirm.
 *
 * Mounted once, next to ToastContainer. Everything else calls
 * `confirmAction()` and awaits a boolean, so the call sites read almost
 * exactly as they did.
 *
 * What it does that the browser's dialog could not:
 *
 *  - Names the action on the button that performs it. "Delete 12 tasks"
 *    rather than "OK", so the dangerous button is the one that is read.
 *  - Separates the question from its consequence, so there is somewhere to say
 *    "they can be restored for 30 days" without a run-on sentence.
 *  - Uses the app's own surfaces and respects dark mode, instead of appearing
 *    as browser chrome that makes the page look broken on a phone.
 *  - Focuses Cancel, not the destructive button. A stray Enter should not
 *    delete anything — and Escape cancels, through the same stack every other
 *    overlay in the app now uses.
 */
import { useEffect, useRef } from 'react'
import { AlertTriangle } from 'lucide-react'
import { useConfirmStore } from '@/store/appStore'
import { useEscapeToClose } from '@/lib/hooks/useEscapeToClose'

export function ConfirmDialogHost() {
  const { pending, answer, registerHost, unregisterHost } = useConfirmStore()

  // Tells confirmAction() a real dialog exists. Without a host registered it
  // falls back to window.confirm rather than returning a promise that never
  // settles. Registered on mount and released on unmount — set on the way in
  // as well as cleared on the way out, because StrictMode runs
  // mount -> unmount -> mount in development.
  useEffect(() => {
    registerHost()
    return () => unregisterHost()
  }, [registerHost, unregisterHost])

  useEscapeToClose(!!pending, () => { if (pending) answer(pending.id, false) })

  const cancelRef  = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (pending) cancelRef.current?.focus()
  }, [pending])

  // aria-modal promises focus stays inside, and window.confirm gave that for
  // free. Only two things in here can take focus, so Tab and Shift+Tab both
  // just swap between them.
  function trapTab(e: React.KeyboardEvent) {
    if (e.key !== 'Tab') return
    e.preventDefault()
    const next = document.activeElement === cancelRef.current ? confirmRef.current : cancelRef.current
    next?.focus()
  }

  if (!pending) return null

  const danger = pending.destructive
  const confirmBg = danger ? 'rgba(185,28,28,0.95)' : 'var(--brand)'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
      aria-describedby={pending.body ? 'confirm-body' : undefined}
      onKeyDown={trapTab}
      onClick={e => { if (e.target === e.currentTarget) answer(pending.id, false) }}
      style={{
        position: 'fixed', inset: 0, zIndex: 100000,
        display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20,
        background: 'rgba(15,23,42,0.5)', backdropFilter: 'blur(4px)',
      }}>
      <div
        style={{
          width: '100%', maxWidth: 420, borderRadius: 14,
          background: 'var(--surface)', border: '1px solid var(--border)',
          boxShadow: '0 20px 50px rgba(0,0,0,0.25)', overflow: 'hidden',
        }}>
        <div style={{ padding: '20px 22px 16px', display: 'flex', gap: 13, alignItems: 'flex-start' }}>
          {danger && (
            <div style={{
              flexShrink: 0, width: 32, height: 32, borderRadius: 8,
              background: 'rgba(185,28,28,0.1)', display: 'flex',
              alignItems: 'center', justifyContent: 'center',
            }}>
              <AlertTriangle style={{ width: 17, height: 17, color: 'rgba(185,28,28,0.95)' }} />
            </div>
          )}
          <div style={{ minWidth: 0 }}>
            <p id="confirm-title" style={{
              fontSize: 15, fontWeight: 650, color: 'var(--text-primary)',
              lineHeight: 1.35, margin: 0,
            }}>
              {pending.title}
            </p>
            {pending.body && (
              <p id="confirm-body" style={{
                fontSize: 13, color: 'var(--text-secondary)',
                lineHeight: 1.5, margin: '7px 0 0',
              }}>
                {pending.body}
              </p>
            )}
          </div>
        </div>

        <div style={{
          display: 'flex', justifyContent: 'flex-end', gap: 8,
          padding: '12px 22px 18px',
        }}>
          <button
            ref={cancelRef}
            onClick={() => answer(pending.id, false)}
            style={{
              padding: '8px 15px', borderRadius: 8, fontSize: 13, fontWeight: 600,
              background: 'var(--surface)', color: 'var(--text-secondary)',
              border: '1px solid var(--border)', cursor: 'pointer', fontFamily: 'inherit',
            }}>
            {pending.cancelLabel}
          </button>
          <button
            ref={confirmRef}
            onClick={() => answer(pending.id, true)}
            style={{
              padding: '8px 15px', borderRadius: 8, fontSize: 13, fontWeight: 600,
              background: confirmBg, color: '#fff',
              border: 'none', cursor: 'pointer', fontFamily: 'inherit',
            }}>
            {pending.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
