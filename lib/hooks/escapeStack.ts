/**
 * Who owns the Escape key right now.
 *
 * WHY A STACK AND NOT JUST A LISTENER PER MODAL
 * ---------------------------------------------
 * 23 overlays in this app could not be dismissed with Escape at all: you
 * pressed it, nothing happened, and you went looking for the X. Fixing that
 * with one window listener per modal creates a worse bug than the one it
 * fixes — when a picker is open on top of a dialog, both listeners fire and
 * Escape closes the whole stack, throwing away the dialog the person was
 * halfway through filling in.
 *
 * Escape means "back out of the thing on top", once. So registrations go on a
 * stack and only the topmost one is allowed to act.
 *
 * Kept as a pure module with no React and no DOM so the ordering rules can be
 * tested directly, which is the part that actually goes wrong.
 */

export type EscapeToken = { readonly id: number }

let nextId = 1
const stack: EscapeToken[] = []

/** Claim the Escape key. Call `release` when the overlay closes or unmounts. */
export function pushEscapeOwner(): EscapeToken {
  const token: EscapeToken = { id: nextId++ }
  stack.push(token)
  return token
}

/**
 * Give up the claim.
 *
 * Removes by identity rather than popping, because overlays do not always
 * close in the order they opened — closing the dialog underneath a picker is
 * unusual but entirely possible, and popping blindly would then hand Escape
 * to a token that is already gone.
 */
export function releaseEscapeOwner(token: EscapeToken): void {
  const i = stack.lastIndexOf(token)
  if (i !== -1) stack.splice(i, 1)
}

/** True only for the most recently registered live owner. */
export function isTopmostEscapeOwner(token: EscapeToken): boolean {
  return stack.length > 0 && stack[stack.length - 1] === token
}

/** How many overlays currently claim Escape. For tests and debugging. */
export function escapeOwnerCount(): number {
  return stack.length
}

/** Test-only: drop every claim so one test cannot leak into the next. */
export function resetEscapeOwners(): void {
  stack.length = 0
}
