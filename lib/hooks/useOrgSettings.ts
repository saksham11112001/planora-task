'use client'
import { useState, useEffect, useCallback } from 'react'
import { useAppStore } from '@/store/appStore'
import { getCountry, DEFAULT_COUNTRY, type CountryProfile } from '@/lib/locale/countries'

export interface CustomFieldDef {
  key: string; label: string; type: 'text' | 'date' | 'number' | 'textarea' | 'select'; placeholder?: string; options?: string[]
}
export interface TaskFields {
  [key: string]: { visible: boolean; mandatory: boolean }
}
export type RolePermissions = Record<string, Record<string, boolean>>
export interface NavFeatures {
  one_time_tasks:     boolean
  recurring_tasks:    boolean
  projects:           boolean
  clients:            boolean
  time_tracking:      boolean
  reports:            boolean
  calendar:           boolean
  import_data:        boolean
  team:               boolean
  permissions:        boolean
  ca_compliance_mode: boolean
  attendance:         boolean
  crm:                boolean
}
interface OrgSettings {
  customFields:     CustomFieldDef[]
  taskFields:       TaskFields
  caComplianceMode: boolean
  navFeatures:      NavFeatures
  rolePermissions:  RolePermissions | null
  /** Flat per-user permission overrides for the currently signed-in user.
   *  Only contains keys that have been explicitly set; unset keys fall back to rolePermissions. */
  userPermissions:  Record<string, boolean> | null
  /** ISO country code for the org (drives currency, timezone, pricing). Default 'IN'. */
  country:          string
  loading:          boolean
}

const DEFAULT_TASK_FIELDS: TaskFields = {
  assignee:        { visible: true, mandatory: false },
  due_date:        { visible: true, mandatory: false },
  priority:        { visible: true, mandatory: false },
  client:          { visible: true, mandatory: false },
  attachment:      { visible: true, mandatory: false },
  approver:        { visible: true, mandatory: false },
  description:     { visible: true, mandatory: false },
  estimated_hours: { visible: true, mandatory: false },
}

// All nav items ON by default, compliance OFF by default
const DEFAULT_NAV: NavFeatures = {
  one_time_tasks:     true,
  recurring_tasks:    true,
  projects:           true,
  clients:            true,
  time_tracking:      true,
  reports:            true,
  calendar:           true,
  import_data:        true,
  team:               true,
  permissions:        false,
  // New module: off until an admin turns it on in Settings -> Features, so
  // no existing firm gets an unexplained HR page in their sidebar.
  ca_compliance_mode: false,
  attendance:         false,
  // New module: off until an admin enables it in Settings -> Features.
  crm:                false,
}

// Global state shared across all hook instances
let _cache: OrgSettings | null = null
let _cacheOrgId: string | null = null
let _listeners: Array<(s: OrgSettings) => void> = []
/**
 * The fetch currently in flight, if any. Without this, every consumer that
 * mounts in the same commit sees `_cache === null` and starts its own
 * fetchSettings() — five HTTP requests each. On /dashboard the Sidebar and the
 * page body mount together, so a cold load made ten requests for one answer.
 * fetchSettings() never rejects (it resolves to a fallback), so every waiter is
 * served and the slot is always cleared.
 */
let _inflight: Promise<OrgSettings> | null = null

function fetchSettingsOnce(): Promise<OrgSettings> {
  if (!_inflight) {
    _inflight = fetchSettings().finally(() => { _inflight = null })
  }
  return _inflight
}

function notifyAll(s: OrgSettings, orgId?: string) {
  _cache = s
  if (orgId) _cacheOrgId = orgId
  _listeners.forEach(fn => fn(s))
}

async function fetchSettings(): Promise<OrgSettings> {
  try {
    // Fast path: ONE request instead of five. Each of the old five paid its
    // own middleware pass + auth + org lookup, mostly reading the same row —
    // a visible chunk of first-page-load time. Same payload shapes.
    let customRes: any, fieldsRes: any, featuresRes: any, permissionsRes: any, localeRes: any
    const boot = await fetch('/api/settings/bootstrap')
      .then(r => (r.ok ? r.json() : null)).catch(() => null)
    if (boot?.data) {
      customRes      = { data: boot.data.custom_fields }
      fieldsRes      = { data: boot.data.task_fields }
      featuresRes    = { data: boot.data.features }
      permissionsRes = { data: boot.data.permissions }
      localeRes      = { data: boot.data.locale }
    } else {
      // Fallback: the original five-request path (kept for resilience)
      ;[customRes, fieldsRes, featuresRes, permissionsRes, localeRes] = await Promise.all([
        fetch('/api/settings/custom-fields').then(r => r.json()).catch(() => ({ data: [] })),
        fetch('/api/settings/fields').then(r => r.json()).catch(() => ({ data: null })),
        fetch('/api/settings/features').then(r => r.json()).catch(() => ({ data: {} })),
        fetch('/api/settings/permissions').then(r => r.json()).catch(() => ({ data: null })),
        fetch('/api/settings/locale').then(r => r.json()).catch(() => ({ data: null })),
      ])
    }
    const raw = featuresRes.data ?? {}
    const nav: NavFeatures = {
      one_time_tasks:     raw.one_time_tasks     !== undefined ? raw.one_time_tasks     : true,
      recurring_tasks:    raw.recurring_tasks    !== undefined ? raw.recurring_tasks    : true,
      projects:           raw.projects           !== undefined ? raw.projects           : true,
      clients:            raw.clients            !== undefined ? raw.clients            : true,
      time_tracking:      raw.time_tracking      !== undefined ? raw.time_tracking      : true,
      reports:            raw.reports            !== undefined ? raw.reports            : true,
      calendar:           raw.calendar           !== undefined ? raw.calendar           : true,
      import_data:        raw.import_data        !== undefined ? raw.import_data        : true,
      team:               raw.team               !== undefined ? raw.team               : true,
      permissions:        raw.permissions        !== undefined ? raw.permissions        : false,
      ca_compliance_mode: raw.ca_compliance_mode !== undefined ? raw.ca_compliance_mode : false,
      attendance:         raw.attendance         !== undefined ? raw.attendance         : false,
      crm:                raw.crm                !== undefined ? raw.crm                : false,
    }

    // The ICAI catalogue is the only statutory catalogue that exists. An org
    // in a country without one has no business seeing CA Compliance, DSC
    // Expiry, Notices, Pending Docs, Annual Calendar or Missed Tasks in its
    // sidebar, whatever the stored toggle says — so the country decides and
    // the toggle only applies where the catalogue does. getCountry() falls
    // back to India for anything it does not recognise, and /api/settings/
    // locale no longer sniffs the IP, so no existing org can lose this.
    const resolvedCountry: string = localeRes?.data?.country ?? DEFAULT_COUNTRY
    if (getCountry(resolvedCountry).complianceCatalogue !== 'icai') {
      nav.ca_compliance_mode = false
    }
    // permissionsRes.data is now { role_permissions, user_permissions } or null (legacy shape)
    const permData = permissionsRes.data
    const rolePermissions: RolePermissions | null =
      permData && typeof permData === 'object' && 'role_permissions' in permData
        ? (permData as any).role_permissions ?? null
        : permData ?? null
    const userPermissions: Record<string, boolean> | null =
      permData && typeof permData === 'object' && 'user_permissions' in permData
        ? (permData as any).user_permissions ?? null
        : null

    return {
      customFields:     customRes.data ?? [],
      taskFields:       fieldsRes.data ? { ...DEFAULT_TASK_FIELDS, ...fieldsRes.data } : DEFAULT_TASK_FIELDS,
      caComplianceMode: nav.ca_compliance_mode,
      navFeatures:      nav,
      rolePermissions,
      userPermissions,
      country:          resolvedCountry,
      loading:          false,
    }
  } catch {
    return { customFields: [], taskFields: DEFAULT_TASK_FIELDS, caComplianceMode: false, navFeatures: DEFAULT_NAV, rolePermissions: null, userPermissions: null, country: DEFAULT_COUNTRY, loading: false }
  }
}

export function useOrgSettings(): OrgSettings {
  const orgId = useAppStore(s => s.session?.org.id ?? null)
  const [state, setState] = useState<OrgSettings>(
    _cache ?? { customFields: [], taskFields: DEFAULT_TASK_FIELDS, caComplianceMode: false, navFeatures: DEFAULT_NAV, rolePermissions: null, userPermissions: null, country: DEFAULT_COUNTRY, loading: true }
  )

  useEffect(() => {
    // Register as listener so we get notified when any instance refreshes
    _listeners.push(setState)

    // Clear cache if the org has changed since last fetch
    if (orgId && _cacheOrgId && _cacheOrgId !== orgId) {
      _cache = null
      _cacheOrgId = null
    }

    // If we have cache use it, otherwise fetch
    if (_cache) {
      setState(_cache)
    } else {
      fetchSettingsOnce().then(s => notifyAll(s, orgId ?? undefined))
    }

    return () => {
      _listeners = _listeners.filter(fn => fn !== setState)
    }
  }, [orgId])

  return state
}

/** Convenience hook: full country profile (currency, timezone, locale, pricing) for the org. */
export function useCountry(): CountryProfile {
  const { country } = useOrgSettings()
  return getCountry(country)
}

// Call this after saving a feature toggle - refreshes ALL hook instances immediately
export async function refreshOrgSettings() {
  const s = await fetchSettings()
  notifyAll(s)
}

// DEFAULT_PERMISSIONS for client-side fallback (mirrors permissionGate.ts)
const DEFAULT_PERMISSIONS: RolePermissions = {
  'tasks.create':       { admin: true, manager: true,  member: true,  viewer: false },
  'tasks.edit':         { admin: true, manager: true,  member: false, viewer: false },
  'tasks.edit_own':     { admin: true, manager: true,  member: true,  viewer: false },
  'tasks.delete':       { admin: true, manager: true,  member: false, viewer: false },
  'tasks.complete':     { admin: true, manager: true,  member: true,  viewer: false },
  'tasks.view_all':     { admin: true, manager: true,  member: false, viewer: false },
  'tasks.view_my':      { admin: true, manager: true,  member: true,  viewer: true  },
  'tasks.bulk_actions': { admin: true, manager: true,  member: false, viewer: false },
  'tasks.assign':       { admin: true, manager: true,  member: false, viewer: false },
  'tasks.approve':      { admin: true, manager: true,  member: false, viewer: false },
  'projects.create':    { admin: true, manager: true,  member: false, viewer: false },
  'projects.edit':      { admin: true, manager: true,  member: false, viewer: false },
  'projects.delete':    { admin: true, manager: false, member: false, viewer: false },
  'projects.view_all':  { admin: true, manager: true,  member: true,  viewer: true  },
  'clients.create':     { admin: true, manager: true,  member: false, viewer: false },
  'clients.edit':       { admin: true, manager: true,  member: false, viewer: false },
  'clients.delete':     { admin: true, manager: false, member: false, viewer: false },
  'clients.view':       { admin: true, manager: true,  member: true,  viewer: true  },
  'recurring.create':   { admin: true, manager: true,  member: false, viewer: false },
  'recurring.edit':     { admin: true, manager: true,  member: false, viewer: false },
  'recurring.delete':   { admin: true, manager: false, member: false, viewer: false },
  'reports.view_own':   { admin: true, manager: true,  member: true,  viewer: true  },
  // Owner/admin only by default -- see the note in lib/utils/permissionGate.ts.
  'reports.view_all':   { admin: true, manager: false, member: false, viewer: false },
  'time.log':           { admin: true, manager: true,  member: true,  viewer: false },
  'time.view_all':      { admin: true, manager: true,  member: false, viewer: false },
  'team.invite':        { admin: true, manager: false, member: false, viewer: false },
  'team.remove':        { admin: true, manager: false, member: false, viewer: false },
  'team.change_role':   { admin: true, manager: false, member: false, viewer: false },
  'settings.org':             { admin: true, manager: false, member: false, viewer: false },
  'settings.tasks':           { admin: true, manager: false, member: false, viewer: false },
  'compliance.view':          { admin: true, manager: true,  member: true,  viewer: false },
  'compliance.edit':          { admin: true, manager: true,  member: false, viewer: false },
  'compliance.assign':        { admin: true, manager: true,  member: false, viewer: false },
  'compliance.manage_tasks':  { admin: true, manager: false, member: false, viewer: false },
}

/**
 * Client-side permission check. Returns true if `role` can do `permission`.
 *
 * Resolution order (mirrors server-side permissionGate.ts):
 *   1. owner / admin              → always true
 *   2. userPermissions[key]       → per-user override if the key is present
 *   3. rolePermissions[key][role] → org-wide role grid
 *   4. DEFAULT_PERMISSIONS        → hardcoded fallback
 *
 * `userPermissions` is optional — callers that don't have it yet still work correctly.
 */
export function checkPermission(
  rolePermissions: RolePermissions | null,
  role: string,
  permission: string,
  userPermissions?: Record<string, boolean> | null,
): boolean {
  if (role === 'owner' || role === 'admin') return true
  // Per-user override takes priority
  if (userPermissions != null && permission in userPermissions) {
    return userPermissions[permission] === true
  }
  const perms = rolePermissions ?? DEFAULT_PERMISSIONS
  const row = perms[permission] ?? DEFAULT_PERMISSIONS[permission]
  if (!row) return false
  return row[role] === true
}

// Kept for backward compatibility
export function clearOrgSettingsCache() {
  _cache = null
}
