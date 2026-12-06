'use client'
/**
 * Escape closes the thing on top. One hook, so 23 overlays behave the same.
 *
 *     useEscapeToClose(open, () => setOpen(false))
 *
 * Deliberate choices:
 *
 *  - Only registers while `active` is true, so a closed overlay never reacts
 *    to a key pressed somewhere else entirely.
 *  - Only the topmost overlay acts (see escapeStack), so Escape backs out one
 *    layer at a time instead of collapsing a half-filled form.
 *  - Ignores an event something else already handled (`defaultPrevented`), so
 *    an inline editor that uses Escape to revert a field keeps that meaning
 *    and does not also close the dialog around it.
 *  - Takes the callback through a ref, so callers do not have to wrap it in
 *    useCallback to avoid re-registering on every render.
 *  - `capture: false` keeps it behind React's own handlers, which attach at
 *    the root container — a child that handles Escape runs first.
 */
import { useEffect, useRef } from 'react'
import { pushEscapeOwner, releaseEscapeOwner, isTopmostEscapeOwner } from './escapeStack'

export function useEscapeToClose(active: boolean, onEscape: () => void): void {
  const handler = useRef(onEscape)
  handler.current = onEscape

  useEffect(() => {
    if (!active) return
    const token = pushEscapeOwner()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (e.defaultPrevented) return
      // An IME candidate window also swallows Escape; closing the dialog
      // underneath it would be surprising mid-word.
      if (e.isComposing) return
      if (!isTopmostEscapeOwner(token)) return
      handler.current()
    }

    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      releaseEscapeOwner(token)
    }
  }, [active])
}
