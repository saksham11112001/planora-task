/**
 * Shaping a confirmation into something worth reading.
 *
 * WHY THIS EXISTS
 * ---------------
 * Every destructive action in the app went through window.confirm. That works,
 * but it is the weakest version of the thing it does:
 *
 *   - The buttons say OK and Cancel. "OK" to "Delete 12 tasks?" is the wrong
 *     word on the wrong button; the one that does the damage should say what
 *     the damage is.
 *   - It cannot separate the question from the consequence, so a message that
 *     explains itself becomes one long run-on line.
 *   - It is the browser's chrome, not the product's: unstyled, ignores dark
 *     mode entirely, and on a phone looks like the page has broken.
 *   - It freezes the whole tab while it is up.
 *
 * The shaping lives here, pure and apart from React, because the part that
 * actually matters — which button label a destructive action ends up with, and
 * what happens to a message that was written as one sentence — is logic, and
 * logic should be tested rather than eyeballed in a browser.
 */

export interface ConfirmOptions {
  /** The question. Short, and answerable. */
  title: string
  /** What will happen. Where the honest detail belongs. */
  body?: string
  /** The button that does the thing. Defaults by kind. */
  confirmLabel?: string
  cancelLabel?: string
  /** Styles the confirm button as destructive and defaults its label to "Delete". */
  destructive?: boolean
}

export interface NormalisedConfirm {
  title: string
  body: string | null
  confirmLabel: string
  cancelLabel: string
  destructive: boolean
}

/** The one-sentence form: `confirmAction('Delete this task?')`. */
export type ConfirmInput = string | ConfirmOptions

/**
 * Split a legacy one-liner into a question and its consequence.
 *
 * Existing messages were written for a single-line dialog, so they read
 * "Delete 3 tasks? They will be moved to Trash." — the question and the
 * consequence already separated by the question mark, just with nowhere to put
 * the second half. Splitting there turns every one of them into a proper
 * dialog with no rewriting, and leaves anything without that shape alone.
 */
export function splitQuestion(message: string): { title: string; body: string | null } {
  const trimmed = message.trim()
  const q = trimmed.indexOf('? ')
  if (q === -1) return { title: trimmed, body: null }
  const title = trimmed.slice(0, q + 1).trim()
  const body  = trimmed.slice(q + 2).trim()
  // A question so long it is really a paragraph is better left whole than
  // chopped at the first question mark.
  if (!body || title.length > 120) return { title: trimmed, body: null }
  return { title, body }
}

export function normaliseConfirm(input: ConfirmInput): NormalisedConfirm {
  if (typeof input === 'string') {
    const { title, body } = splitQuestion(input)
    // A string carries no intent, so it never gets the destructive styling —
    // guessing from the word "delete" would make the red button appear and
    // disappear depending on wording.
    return { title, body, confirmLabel: 'Continue', cancelLabel: 'Cancel', destructive: false }
  }

  const title = input.title.trim()
  const body  = input.body?.trim() || null
  return {
    title: title || 'Are you sure?',
    body,
    confirmLabel: input.confirmLabel?.trim() || (input.destructive ? 'Delete' : 'Continue'),
    cancelLabel:  input.cancelLabel?.trim()  || 'Cancel',
    destructive:  !!input.destructive,
  }
}

/** The single line a native fallback dialog has to work with. */
export function flattenForNative(n: NormalisedConfirm): string {
  return n.body ? `${n.title}\n\n${n.body}` : n.title
}

/**
 * One wording for every "you have unsaved changes" dismissal, so the question
 * reads the same everywhere it is asked.
 *
 * "Keep editing" rather than "Cancel": on a discard prompt, Cancel is
 * ambiguous -- cancel the closing, or cancel the form? -- and the ambiguous
 * word sits on the button that protects the work.
 */
export const DISCARD_CONFIRM: ConfirmOptions = {
  title: 'Discard what you have typed?',
  body: 'Nothing on this form has been saved yet. Closing it now loses it.',
  confirmLabel: 'Discard',
  cancelLabel: 'Keep editing',
  destructive: true,
}
