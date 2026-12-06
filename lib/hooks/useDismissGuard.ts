'use client'
/**
 * Don't throw away what someone just typed.
 *
 *     const requestClose = useDismissGuard(dirty, onClose)
 *
 * Use `requestClose` for the dismissals that happen BY ACCIDENT -- Escape and
 * a click on the backdrop -- and leave the X and Cancel buttons calling
 * onClose directly. Those two are someone saying "throw this away"; asking
 * again is nagging. Escape and a stray click outside are not: people press
 * Escape to shut a dropdown and click past a dialog by missing it, and on
 * these forms that silently binned a half-filled invoice.
 *
 * With nothing typed it closes immediately, so the guard is invisible until it
 * has something to protect.
 *
 * On the interaction with Escape: the confirmation opens on top and takes
 * ownership of Escape (see escapeStack), so Escape then answers the
 * confirmation -- keep editing -- rather than reaching the form underneath.
 * That is the right way round; the key that caused the problem cannot also
 * confirm it.
 */
import { useCallback, useRef } from 'react'
import { confirmAction } from '@/store/appStore'
import { DISCARD_CONFIRM } from '@/lib/ui/confirmRequest'

export function useDismissGuard(isDirty: boolean, onClose: () => void): () => void {
  // Both through refs so the returned function is stable for the life of the
  // component. It is handed to useEscapeToClose and to onClick, and a fresh
  // identity every render would re-register the key listener constantly.
  const dirty = useRef(isDirty)
  dirty.current = isDirty
  const close = useRef(onClose)
  close.current = onClose

  return useCallback(() => {
    if (!dirty.current) { close.current(); return }
    void confirmAction(DISCARD_CONFIRM).then(ok => { if (ok) close.current() })
  }, [])
}
