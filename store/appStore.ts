import { create } from 'zustand'
import { normaliseConfirm, flattenForNative, type ConfirmInput, type NormalisedConfirm } from '../lib/ui/confirmRequest.ts'

interface User    { id: string; name: string; email: string; avatar_url: string | null }
interface Org     {
  id: string; name: string; slug: string; plan_tier: string; logo_color: string
  status: string | null; trial_ends_at: string | null
  trial_started_at?: string | null; trial_extension_days?: number
  referral_code?: string | null; join_code?: string | null
}
export interface OrgSummary { id: string; name: string; logo_color: string; role: string }
interface Session { user: User; org: Org; role: string; workspaceId: string | null; allOrgs: OrgSummary[] }

interface AppState {
  session: Session | null
  sidebarOpen: boolean
  searchOpen: boolean
  setSession: (s: Session) => void
  clearSession: () => void
  setSidebarOpen: (v: boolean) => void
  setSearchOpen: (v: boolean) => void
}

export const useAppStore = create<AppState>((set) => ({
  session:     null,
  sidebarOpen: true,
  searchOpen:  false,
  setSession:  (s) => set({ session: s }),
  clearSession: () => set({ session: null }),
  setSidebarOpen: (v) => set({ sidebarOpen: v }),
  setSearchOpen:  (v) => set({ searchOpen: v }),
}))

/* Toast store */

/** Optional call to action on a toast.
 *
 *  Added for the pending-payment nudge: telling somebody a payment is
 *  unfinished and giving them no way to finish it just moves the dead end.
 *  Every existing caller omits it and is unaffected. */
export interface ToastAction { label: string; href: string }

interface Toast {
  id: string
  type: 'success'|'error'|'info'|'warning'
  message: string
  action?: ToastAction
  /** Milliseconds before auto-dismiss. Omitted, the type decides. */
  duration?: number
}
interface ToastState { toasts: Toast[]; push: (t: Omit<Toast,'id'>) => void; remove: (id: string) => void }

export const useToastStore = create<ToastState>((set) => ({
  toasts: [],
  push: (t) => {
    const id = Math.random().toString(36).slice(2)
    set(s => ({ toasts: [...s.toasts, { ...t, id }] }))
    // Errors and warnings stay visible longer (8s); success/info auto-dismiss
    // after 3.5s. A toast carrying an action gets longer still — three and a
    // half seconds is not enough to read a message and decide to act on it.
    // An explicit duration wins over all of it.
    const delay = t.duration
      ?? (t.action ? 12000
        : t.type === 'error' || t.type === 'warning' ? 8000
        : 3500)
    setTimeout(() => set(s => ({ toasts: s.toasts.filter(x => x.id !== id) })), delay)
  },
  remove: (id) => set(s => ({ toasts: s.toasts.filter(x => x.id !== id) })),
}))

export const toast = {
  success: (message: string, action?: ToastAction) =>
    useToastStore.getState().push({ type: 'success', message, action }),
  error:   (message: string, action?: ToastAction) =>
    useToastStore.getState().push({ type: 'error',   message, action }),
  info:    (message: string, action?: ToastAction) =>
    useToastStore.getState().push({ type: 'info',    message, action }),
  // The renderer has carried warning styling all along; nothing could reach it
  // until now because the type union stopped at info.
  warning: (message: string, action?: ToastAction) =>
    useToastStore.getState().push({ type: 'warning', message, action }),
}

/* Confirmation store
 *
 * Mirrors the toast store above deliberately: same shape, same import, so
 * calling confirmAction() feels like calling toast.error().
 *
 * The important property is that it CANNOT HANG. confirmAction returns a
 * promise resolved by the dialog, so if no dialog were mounted the promise
 * would never settle and the button would simply do nothing for ever — a far
 * worse outcome than the native dialog it replaces. The host registers itself
 * here, and with no host registered the call falls straight back to
 * window.confirm. Every route group therefore keeps working whether or not it
 * mounts the host.
 */
export interface PendingConfirm extends NormalisedConfirm {
  id: string
  resolve: (answer: boolean) => void
}

interface ConfirmState {
  pending: PendingConfirm | null
  hosts:   number
  request: (p: PendingConfirm) => void
  answer:  (id: string, value: boolean) => void
  registerHost:   () => void
  unregisterHost: () => void
}

export const useConfirmStore = create<ConfirmState>((set, get) => ({
  pending: null,
  hosts:   0,
  request: (p) => set({ pending: p }),
  answer: (id, value) => {
    const cur = get().pending
    // Ignore an answer for a dialog that is no longer the open one, so a
    // late click cannot resolve whatever replaced it.
    if (!cur || cur.id !== id) return
    set({ pending: null })
    cur.resolve(value)
  },
  registerHost:   () => set(s => ({ hosts: s.hosts + 1 })),
  unregisterHost: () => set(s => ({ hosts: Math.max(0, s.hosts - 1) })),
}))

/**
 * Ask before doing something irreversible. Drop-in for `confirm()`:
 *
 *     if (!(await confirmAction('Delete this task?'))) return
 *
 *     if (!(await confirmAction({
 *       title: 'Delete 12 tasks?',
 *       body: 'They move to Trash, where they can be restored for 30 days.',
 *       confirmLabel: 'Delete 12 tasks',
 *       destructive: true,
 *     }))) return
 */
export function confirmAction(input: ConfirmInput): Promise<boolean> {
  const shaped = normaliseConfirm(input)
  const state  = useConfirmStore.getState()

  // No host: use the browser's own dialog rather than return an answer nobody
  // gave. Server-side there is no window either, and refusing is the only
  // safe default for something destructive.
  if (state.hosts === 0) {
    if (typeof window === 'undefined') return Promise.resolve(false)
    return Promise.resolve(window.confirm(flattenForNative(shaped)))
  }

  // One at a time. A second question stacked on the first cannot be answered
  // honestly, so it is declined rather than silently queued behind a dialog
  // the user has already forgotten about.
  if (state.pending) return Promise.resolve(false)

  return new Promise<boolean>((resolve) => {
    useConfirmStore.getState().request({
      ...shaped,
      id: Math.random().toString(36).slice(2),
      resolve,
    })
  })
}

/* Universal Filter store */
export interface FilterState {
  search:        string
  clientId:      string[]   // multi-select
  priority:      string[]   // multi-select
  status:        string[]   // multi-select
  assigneeId:    string[]   // multi-select
  creatorId:     string[]   // multi-select
  dueDateFrom:   string
  dueDateTo:     string
  createdFrom:   string
  createdTo:     string
  updatedFrom:   string
  updatedTo:     string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setFilter:     (key: keyof Omit<FilterState, 'setFilter' | 'resetFilters'>, value: any) => void
  resetFilters:  () => void
}

export const useFilterStore = create<FilterState>((set) => ({
  search:        '',
  clientId:      [],
  priority:      [],
  status:        [],
  assigneeId:    [],
  creatorId:     [],
  dueDateFrom:   '',
  dueDateTo:     '',
  createdFrom:   '',
  createdTo:     '',
  updatedFrom:   '',
  updatedTo:     '',
  setFilter:     (key, value) => set({ [key]: value }),
  resetFilters:  () => set({
    search: '', clientId: [], priority: [], status: [], assigneeId: [], creatorId: [],
    dueDateFrom: '', dueDateTo: '',
    createdFrom: '', createdTo: '',
    updatedFrom: '', updatedTo: '',
  }),
}))
