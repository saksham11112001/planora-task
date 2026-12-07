'use client'
import Link                       from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useState, useEffect, useRef, useCallback } from 'react'
import {
  CheckSquare,
  Home, ListTodo, Users2, FolderOpen,
  RefreshCw, Users, BarChart2, Settings, Plus,
  ChevronDown, ChevronRight, Clock, Zap, X, Upload,
  Calendar, Shield, LogOut, FileCheck, ArrowRight, Eye, Receipt, Copy, Check, Activity, BookOpen, ShieldAlert,
  ChevronsUpDown, FileQuestion, CalendarDays, Building2, Handshake, ExternalLink,
  CalendarCheck,
  FileWarning,
  Target, AlertTriangle,
  ClipboardCheck,
} from 'lucide-react'
import { cn }            from '@/lib/utils/cn'
import { createClient }  from '@/lib/supabase/client'
import { useAppStore }   from '@/store/appStore'
import { toast }         from '@/store/appStore'
import { PlanBadge }     from '@/components/ui/Badge'
import { useOrgSettings } from '@/lib/hooks/useOrgSettings'
import { useEscapeToClose } from '@/lib/hooks/useEscapeToClose'
import { canUseFeature, PLAN_LIMITS, type PlanKey } from '@/lib/utils/planGate'

interface Project { id: string; name: string; color: string; status?: string }

let _projectCache: Project[] = []
let _cacheTime    = 0
const CACHE_TTL   = 60_000

// Lightweight task-count cache shared across nav renders
let _countCache = { overdue: 0 }
let _countCacheTime = 0

// Pending approvals waiting on the signed-in user. Kept in its own cache with
// its own timer rather than folded into _countCache, so the existing overdue
// badge keeps its current behaviour exactly.
let _apprCache = 0
let _apprCacheTime = 0
// Which org the cached number belongs to. The sidebar carries an org switcher,
// and without this the TTL below would keep showing the previous org's approval
// count for up to 45 seconds after switching.
let _apprCacheOrg: string | null = null
const COUNT_CACHE_TTL = 45_000

export function Sidebar({ onClose }: { onClose?: () => void } = {}) {
  // onClose is only passed for the mobile drawer; on desktop there is
  // nothing to dismiss, so the hook stays inactive.
  useEscapeToClose(!!onClose, () => onClose?.())
  const pathname    = usePathname()
  const router      = useRouter()
  const { session } = useAppStore()
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [projects, setProjects]         = useState<Project[]>(_projectCache)
  const [flyoutOpen,    setFlyoutOpen]    = useState(false)
  const [allProjects,   setAllProjects]   = useState<Project[]>([])
  const [flyoutLoading, setFlyoutLoading] = useState(false)
  const [overdueCount,  setOverdueCount]  = useState(_countCache.overdue)
  const [approvalsCount, setApprovalsCount] = useState(_apprCache)
  const [orgSwitcherOpen, setOrgSwitcherOpen] = useState(false)
  const [switching, setSwitching]             = useState(false)
  const fetchRef      = useRef(false)
  const countFetchRef = useRef(false)
  const apprFetchRef  = useRef(false)
  const flyoutRef     = useRef<HTMLDivElement>(null)
  const orgSwitcherRef = useRef<HTMLDivElement>(null)

  // Derive role-based values BEFORE any useEffect that references them
  const plan      = session?.org.plan_tier ?? 'free'
  const isPaid    = plan !== 'free'
  const role      = session?.role ?? ''
  // plan_tier arrives off the session as a bare string. Narrow it against the
  // plan table before it reaches the gate, failing closed to 'free' so an
  // unrecognised tier can never unlock a paid feature.
  const planKey: PlanKey = (plan in PLAN_LIMITS ? plan : 'free') as PlanKey
  const userName  = session?.user.name ?? session?.user.email?.split('@')[0] ?? ''
  const userInit  = userName[0]?.toUpperCase() ?? 'U'
  const canManage = ['owner','admin','manager'].includes(role)

  useEffect(() => {
    const now = Date.now()
    if (now - _cacheTime < CACHE_TTL && _projectCache.length > 0) {
      setProjects(_projectCache); return
    }
    if (fetchRef.current) return
    fetchRef.current = true
    fetch('/api/projects?limit=100')
      .then(r => r.json()).then(d => {
        if (Array.isArray(d.data)) { _projectCache = d.data; _cacheTime = Date.now(); setProjects(d.data) }
      }).catch(() => {}).finally(() => { fetchRef.current = false })
  }, [])

  useEffect(() => { if (pathname === '/projects') _cacheTime = 0 }, [pathname])

  // Fetch active task count for My Tasks badge
  useEffect(() => {
    if (countFetchRef.current) return
    const now = Date.now()
    if (now - _countCacheTime < COUNT_CACHE_TTL) return // still fresh

    countFetchRef.current = true

    fetch('/api/tasks?mine=true&top_level=true&exclude_recurring=true')
      .then(r => r.json())
      .catch(() => ({ data: [] }))
      .then((myData) => {
        const ov = Array.isArray(myData.data)
          ? myData.data.filter((t: any) => {
              if (['completed', 'cancelled'].includes(t.status)) return false
              if (t.custom_fields?._ca_compliance === true && t.custom_fields?._triggered !== true) return false
              return true
            }).length
          : 0

        _countCache = { overdue: ov }
        _countCacheTime = Date.now()
        setOverdueCount(ov)
      }).catch(() => {}).finally(() => { countFetchRef.current = false })
  // Re-fetch whenever the user navigates (pathname change) but rate-limited by cache TTL
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname])

  /**
   * Count the tasks sitting in this user's approval queue.
   *
   * There was no number anywhere in the app for this, and no link either: the
   * Approvals page was reachable only from two email templates. A manager with
   * a dozen submissions waiting on them had nothing in the product telling them
   * so, while the juniors who submitted the work sat blocked in 'in_review'.
   *
   * Filters match app/(app)/approvals/ApprovalsFetcher.tsx exactly, including
   * the is_archived test, so the badge can never disagree with the list the
   * page then shows.
   */
  useEffect(() => {
    const orgId = session?.org.id
    const uid   = session?.user.id
    if (!orgId || !uid || !canUseFeature(planKey, 'approvals')) return
    if (apprFetchRef.current) return
    if (_apprCacheOrg !== orgId) {
      _apprCache     = 0
      _apprCacheTime = 0
      setApprovalsCount(0)
    } else if (Date.now() - _apprCacheTime < COUNT_CACHE_TTL) {
      return
    }

    apprFetchRef.current = true
    let cancelled = false
    ;(async () => {
      try {
        const { count } = await createClient()
          .from('tasks')
          .select('id', { count: 'exact', head: true })
          .eq('org_id', orgId)
          .eq('approver_id', uid)
          .eq('status', 'in_review')
          .eq('approval_status', 'pending')
          .neq('is_archived', true)
        if (cancelled) return
        _apprCache     = count ?? 0
        _apprCacheTime = Date.now()
        _apprCacheOrg  = orgId
        setApprovalsCount(_apprCache)
      } catch {
        // Leave the badge showing whatever it last knew rather than clearing it
        // to zero, which would read as "nothing to approve".
      } finally {
        apprFetchRef.current = false
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, session?.org.id, session?.user.id, planKey])

  // Close flyout on outside click
  useEffect(() => {
    if (!flyoutOpen) return
    function handler(e: MouseEvent) {
      if (flyoutRef.current && !flyoutRef.current.contains(e.target as Node)) {
        setFlyoutOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [flyoutOpen])

  // Close org switcher on outside click
  useEffect(() => {
    if (!orgSwitcherOpen) return
    function handler(e: MouseEvent) {
      if (orgSwitcherRef.current && !orgSwitcherRef.current.contains(e.target as Node)) {
        setOrgSwitcherOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [orgSwitcherOpen])

  async function switchOrg(orgId: string) {
    if (switching || orgId === session?.org.id) return
    setSwitching(true)
    try {
      const res = await fetch('/api/org/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ org_id: orgId }),
      })
      if (!res.ok) {
        toast.error('Failed to switch workspace')
        setSwitching(false)
        return
      }
    } catch {
      toast.error('Failed to switch workspace')
      setSwitching(false)
      return
    }
    window.location.href = '/dashboard'
  }

  const openFlyout = useCallback(async () => {
    setFlyoutOpen(true)
    if (allProjects.length > 0) return
    setFlyoutLoading(true)
    try {
      const r = await fetch('/api/projects?limit=100')
      const d = await r.json()
      if (Array.isArray(d.data)) setAllProjects(d.data)
    } catch {} finally { setFlyoutLoading(false) }
  }, [allProjects.length])

  function isActive(href: string, exact = false) {
    if (exact) return pathname === href
    return pathname === href || pathname.startsWith(href + '/')
  }

  const { navFeatures } = useOrgSettings()
  const nav = navFeatures

  return (
    <>
    <aside style={{ width: 236, background: '#0f172a', display: 'flex', flexDirection: 'column', height: '100%' }}>

      {/* ── Brand ── */}
      <div style={{ borderBottom: '1px solid rgba(255,255,255,0.08)', flexShrink: 0, position: 'relative' }}
        ref={orgSwitcherRef}>
        <div style={{ padding: '13px 12px', display: 'flex', alignItems: 'center', gap: 9 }}>
          <div style={{ width: 27, height: 27, borderRadius: 7, background: session?.org.logo_color ?? '#0d9488',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: '#fff', fontWeight: 700, fontSize: 13, flexShrink: 0 }}>
            <Zap className="h-4 w-4 text-white"/>
          </div>
          {/* Org name — always clickable to open workspace switcher */}
          <button
            onClick={() => setOrgSwitcherOpen(o => !o)}
            disabled={switching}
            title="Switch or create a workspace"
            style={{ flex: 1, background: 'none', border: 'none', padding: 0, cursor: 'pointer',
              display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, textAlign: 'left' }}>
            <span style={{ color: '#fff', fontWeight: 600, fontSize: 13, overflow: 'hidden',
              whiteSpace: 'nowrap', textOverflow: 'ellipsis', flex: 1 }}>
              {session?.org.name ?? 'upFloat'}
            </span>
            <ChevronsUpDown style={{ width: 13, height: 13, color: 'rgba(255,255,255,0.35)', flexShrink: 0 }}/>
          </button>
          <PlanBadge plan={plan}/>
          {onClose && (
            <button aria-label="Close menu" title="Close menu" onClick={onClose}
              style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.4)',
                cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center', flexShrink: 0 }}>
              <X className="h-4 w-4"/>
            </button>
          )}
        </div>

        {/* Org switcher dropdown — always available */}
        {orgSwitcherOpen && (
          <div className="menu-in" style={{
            position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 200,
            background: '#1e293b', border: '1px solid rgba(255,255,255,0.12)',
            borderTop: 'none', borderRadius: '0 0 10px 10px',
            boxShadow: '0 8px 24px rgba(0,0,0,0.5)',
            overflow: 'hidden',
            display: 'flex', flexDirection: 'column',
            maxHeight: '70vh',
          }}>
            <p style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase',
              color: 'rgba(255,255,255,0.3)', padding: '8px 12px 4px', flexShrink: 0 }}>
              My workspaces
            </p>
            <div style={{ overflowY: 'auto', flex: 1, scrollbarWidth: 'thin',
              scrollbarColor: 'rgba(255,255,255,0.15) transparent' }}>
            {(session?.allOrgs ?? []).map(org => {
              const isCurrent = org.id === session?.org.id
              return (
                <button key={org.id}
                  onClick={() => { setOrgSwitcherOpen(false); switchOrg(org.id) }}
                  disabled={isCurrent || switching}
                  style={{
                    width: '100%', display: 'flex', alignItems: 'center', gap: 9,
                    padding: '9px 12px', background: isCurrent ? 'rgba(20,184,166,0.12)' : 'none',
                    border: 'none', cursor: isCurrent ? 'default' : 'pointer',
                    textAlign: 'left', transition: 'background 0.12s',
                  }}
                  onMouseEnter={e => { if (!isCurrent) (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.06)' }}
                  onMouseLeave={e => { if (!isCurrent) (e.currentTarget as HTMLElement).style.background = 'none' }}>
                  <div style={{ width: 22, height: 22, borderRadius: 5,
                    background: org.logo_color, flexShrink: 0,
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    color: '#fff', fontSize: 10, fontWeight: 700 }}>
                    {org.name[0]?.toUpperCase()}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ color: isCurrent ? '#2dd4bf' : '#fff', fontSize: 12, fontWeight: isCurrent ? 600 : 400,
                      margin: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                      {org.name}
                    </p>
                    <p style={{ color: 'rgba(255,255,255,0.35)', fontSize: 10, margin: 0,
                      textTransform: 'capitalize' }}>
                      {org.role}
                    </p>
                  </div>
                  {isCurrent && (
                    <Check style={{ width: 13, height: 13, color: '#2dd4bf', flexShrink: 0 }}/>
                  )}
                </button>
              )
            })}
            </div>{/* end scrollable org list */}

            {/* Divider */}
            <div style={{ height: 1, background: 'rgba(255,255,255,0.08)', margin: '4px 12px', flexShrink: 0 }}/>

            {/* New organisation — navigates to onboarding entry screen */}
            <button
              onClick={() => { setOrgSwitcherOpen(false); router.push('/onboarding') }}
              style={{
                width: '100%', display: 'flex', alignItems: 'center', gap: 9,
                padding: '9px 12px', background: 'none', border: 'none',
                cursor: 'pointer', textAlign: 'left', transition: 'background 0.12s',
                color: 'rgba(255,255,255,0.55)',
              }}
              onMouseEnter={e => {
                (e.currentTarget as HTMLElement).style.background = 'rgba(13,148,136,0.12)'
                ;(e.currentTarget as HTMLElement).style.color = '#2dd4bf'
              }}
              onMouseLeave={e => {
                (e.currentTarget as HTMLElement).style.background = 'none'
                ;(e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.55)'
              }}>
              <div style={{ width: 22, height: 22, borderRadius: 5, flexShrink: 0,
                background: 'rgba(255,255,255,0.07)',
                border: '1px dashed rgba(255,255,255,0.18)',
                display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Plus style={{ width: 12, height: 12 }}/>
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <p style={{ fontSize: 12, fontWeight: 500, margin: 0, color: 'inherit' }}>
                  New organisation
                </p>
                <p style={{ fontSize: 10, color: 'rgba(255,255,255,0.3)', margin: 0 }}>
                  Create or join a workspace
                </p>
              </div>
            </button>

            <div style={{ height: 6 }}/>
          </div>
        )}
      </div>

      {/* ── Scrollable nav ── */}
      <nav style={{ flex: 1, overflowY: 'auto', padding: '8px', scrollbarWidth: 'none' }}>

        {/* PERSONAL */}
        <GL>Personal</GL>
        <SI href="/dashboard" active={isActive('/dashboard', true)} icon={<Home        className="h-4 w-4"/>} label="Home"/>
        <SI href="/tasks"     active={isActive('/tasks',    true)}  icon={<CheckSquare className="h-4 w-4"/>} label="My tasks" badge={overdueCount > 0 ? overdueCount : undefined}/>
        {/* Approvals had no entry in this sidebar at all — the only links to it
            anywhere were in two email templates, so the page was reachable only
            by typing the URL. Shown to managers and above, and to anyone who is
            named approver on something (which is a per-task assignment, not a
            role, so a plain member can have a queue). Hidden on free, where the
            page itself answers with an UpgradeWall. */}
        {canUseFeature(planKey, 'approvals')
          && (canManage || approvalsCount > 0)
          && <SI href="/approvals" active={isActive('/approvals')} icon={<ClipboardCheck className="h-4 w-4"/>} label="Approvals"
                 badge={approvalsCount > 0 ? approvalsCount : undefined}/>}
        {nav.calendar && <SI href="/calendar" active={isActive('/calendar')} icon={<Calendar className="h-4 w-4"/>} label="Calendar"/>}
        <Div/>

        {/* TASKS */}
        <GL>Tasks</GL>
        {nav.one_time_tasks && (
          <div className="group/nav" style={{ position:'relative', display:'flex', alignItems:'center', margin:'1px 4px' }}>
            <Link href="/inbox" prefetch={true}
              style={{
                flex:1, display:'flex', alignItems:'center', gap:9,
                padding:'7px 10px', borderRadius:7, fontSize:13,
                textDecoration:'none', transition:'all 0.12s',
                background: isActive('/inbox') ? 'rgba(20,184,166,0.18)' : 'transparent',
                color: isActive('/inbox') ? '#fff' : 'rgba(255,255,255,0.6)',
                fontWeight: isActive('/inbox') ? 600 : 400,
                borderLeft: isActive('/inbox') ? '3px solid #14b8a6' : '3px solid transparent',
              }}
              onMouseEnter={e => { if (!isActive('/inbox')) { (e.currentTarget as HTMLElement).style.background='rgba(255,255,255,0.08)'; (e.currentTarget as HTMLElement).style.color='#fff' } }}
              onMouseLeave={e => { if (!isActive('/inbox')) { (e.currentTarget as HTMLElement).style.background='transparent'; (e.currentTarget as HTMLElement).style.color='rgba(255,255,255,0.6)' } }}>
              <ListTodo className="h-4 w-4"/><span style={{ flex:1 }}>Quick tasks</span>
            </Link>
            <Link href="/inbox?new=1"
              className="opacity-0 group-hover/nav:opacity-100 transition-opacity"
              style={{ position:'absolute', right:6, display:'flex', alignItems:'center', justifyContent:'center',
                width:18, height:18, borderRadius:4, color:'rgba(255,255,255,0.4)', textDecoration:'none',
                background:'rgba(255,255,255,0.08)' }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color='#fff'; (e.currentTarget as HTMLElement).style.background='rgba(13,148,136,0.3)' }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color='rgba(255,255,255,0.4)'; (e.currentTarget as HTMLElement).style.background='rgba(255,255,255,0.08)' }}
              title="Add quick task">
              <Plus className="h-3 w-3"/>
            </Link>
          </div>
        )}
        {nav.recurring_tasks && (
          <div className="group/nav" style={{ position:'relative', display:'flex', alignItems:'center', margin:'1px 4px' }}>
            <Link href="/recurring" prefetch={true}
              style={{
                flex:1, display:'flex', alignItems:'center', gap:9,
                padding:'7px 10px', borderRadius:7, fontSize:13,
                textDecoration:'none', transition:'all 0.12s',
                background: isActive('/recurring') ? 'rgba(20,184,166,0.18)' : 'transparent',
                color: isActive('/recurring') ? '#fff' : 'rgba(255,255,255,0.6)',
                fontWeight: isActive('/recurring') ? 600 : 400,
                borderLeft: isActive('/recurring') ? '3px solid #14b8a6' : '3px solid transparent',
              }}
              onMouseEnter={e => { if (!isActive('/recurring')) { (e.currentTarget as HTMLElement).style.background='rgba(255,255,255,0.08)'; (e.currentTarget as HTMLElement).style.color='#fff' } }}
              onMouseLeave={e => { if (!isActive('/recurring')) { (e.currentTarget as HTMLElement).style.background='transparent'; (e.currentTarget as HTMLElement).style.color='rgba(255,255,255,0.6)' } }}>
              <RefreshCw className="h-4 w-4"/><span style={{ flex:1 }}>Repeat tasks</span>
            </Link>
            <Link href="/recurring?new=1"
              className="opacity-0 group-hover/nav:opacity-100 transition-opacity"
              style={{ position:'absolute', right:6, display:'flex', alignItems:'center', justifyContent:'center',
                width:18, height:18, borderRadius:4, color:'rgba(255,255,255,0.4)', textDecoration:'none',
                background:'rgba(255,255,255,0.08)' }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color='#fff'; (e.currentTarget as HTMLElement).style.background='rgba(13,148,136,0.3)' }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color='rgba(255,255,255,0.4)'; (e.currentTarget as HTMLElement).style.background='rgba(255,255,255,0.08)' }}
              title="Add repeat task">
              <Plus className="h-3 w-3"/>
            </Link>
          </div>
        )}
        <Div/>

        {/* WORK */}
        <GL>Work</GL>
        <div style={{ display: 'flex', alignItems: 'center', padding: '5px 10px 2px' }}>
          {/* Chevron toggles inline list; "Projects" text navigates to /projects page */}
          <button onClick={() => setProjectsOpen(p => !p)}
            style={{ background: 'none', border: 'none', cursor: 'pointer',
              display: 'flex', alignItems: 'center', padding: '2px 5px 2px 0',
              color: 'rgba(255,255,255,0.65)', flexShrink: 0 }}>
            {projectsOpen ? <ChevronDown className="h-3 w-3"/> : <ChevronRight className="h-3 w-3"/>}
          </button>
          <Link href="/projects"
            style={{ flex: 1, fontSize: 10, fontWeight: 700, letterSpacing: '0.07em',
              textTransform: 'uppercase', color: 'rgba(255,255,255,0.65)', textDecoration: 'none',
              transition: 'color 0.12s' }}
            onMouseEnter={e => (e.currentTarget as HTMLElement).style.color = '#fff'}
            onMouseLeave={e => (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.65)'}>
            Projects
          </Link>
          <Link href="/projects/new" onClick={() => { _cacheTime = 0 }}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center',
              width: 20, height: 20, borderRadius: 4, color: 'rgba(255,255,255,0.65)', textDecoration: 'none' }}
            className="hover:bg-white/10 hover:text-white transition-colors"
            title="New project">
            <Plus className="h-3 w-3"/>
          </Link>
        </div>
        {projectsOpen && (
          <div>
            {projects.slice(0, 3).map(p => (
              <Link key={p.id} href={`/projects/${p.id}`}
                className={cn('flex items-center gap-2.5 px-3 py-1.5 rounded-md text-sm transition-colors',
                  pathname.startsWith(`/projects/${p.id}`)
                    ? 'bg-white/15 text-white font-medium'
                    : 'text-white/60 hover:bg-white/10 hover:text-white')}>
                <span className="h-2.5 w-2.5 rounded-sm flex-shrink-0" style={{ background: p.color }}/>
                <span className="truncate text-xs">{p.name}</span>
              </Link>
            ))}
            {projects.length > 3 && (
              <button
                onClick={openFlyout}
                style={{
                  width: '100%', display: 'flex', alignItems: 'center', gap: 6,
                  padding: '5px 12px', background: 'none', border: 'none',
                  cursor: 'pointer', fontFamily: 'inherit',
                  color: 'rgba(255,255,255,0.4)', fontSize: 11, fontWeight: 500,
                  transition: 'color 0.12s',
                }}
                onMouseEnter={e => (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.8)'}
                onMouseLeave={e => (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.4)'}>
                <ChevronRight className="h-3 w-3" style={{ flexShrink: 0 }}/>
                Show {projects.length - 3} more
              </button>
            )}
          </div>
        )}
        {nav.clients && <SI href="/clients"    active={isActive('/clients', true)} icon={<Users2    className="h-4 w-4"/>} label="Clients"/>}
        {/* Sits immediately above Clients: a lead becomes a client. */}
        {nav.crm && <SI href="/leads" active={isActive('/leads')} icon={<Target className="h-4 w-4"/>} label="Leads"/>}
        {nav.clients && <SI href="/clients/health" active={isActive('/clients/health')} icon={<Activity className="h-4 w-4"/>} label="Client Health"/>}
        {nav.ca_compliance_mode && <SI href="/compliance" active={isActive('/compliance')} icon={<FileCheck className="h-4 w-4"/>} label="CA Compliance"/>}
        {nav.ca_compliance_mode && <SI href="/clients/dsc-expiry" active={isActive('/clients/dsc-expiry')} icon={<ShieldAlert className="h-4 w-4"/>} label="DSC Expiry"/>}
        {/* Scoped to CA compliance mode, like DSC Expiry — statutory notices
            only mean something to a firm running the compliance module. */}
        {nav.ca_compliance_mode && <SI href="/notices" active={isActive('/notices')} icon={<FileWarning className="h-4 w-4"/>} label="Notices"/>}
        {nav.ca_compliance_mode && <SI href="/compliance/pending-docs" active={isActive('/compliance/pending-docs')} icon={<FileQuestion className="h-4 w-4"/>} label="Pending Docs"/>}
        {/* Manager and above only — the page and its API both enforce it too. */}
        {nav.ca_compliance_mode && ['owner','admin','manager'].includes(role) &&
          <SI href="/compliance/missed" active={isActive('/compliance/missed')} icon={<AlertTriangle className="h-4 w-4"/>} label="Missed Tasks"/>}
        {nav.ca_compliance_mode && <SI href="/compliance/annual-calendar" active={isActive('/compliance/annual-calendar')} icon={<CalendarDays className="h-4 w-4"/>} label="Annual Calendar"/>}
        <Div/>

        {/* ORGANISATION */}
        <GL>Organisation</GL>
        {nav.team && <SI href="/team"    active={isActive('/team')}    icon={<Users    className="h-4 w-4"/>} label="Team"/>}

        {nav.time_tracking && isPaid && <SI href="/time" active={isActive('/time')} icon={<Clock className="h-4 w-4"/>} label="Time tracking"/>}
        {/* Off by default — an admin enables it in Settings -> Features. */}
        {nav.attendance && <SI href="/attendance" active={isActive('/attendance')} icon={<CalendarCheck className="h-4 w-4"/>} label="Attendance"/>}
        {nav.reports && isPaid && <SI href="/reports" active={isActive('/reports')} icon={<BarChart2 className="h-4 w-4"/>} label="Reports"/>}
        {canManage && <SI href="/invoices" active={isActive('/invoices')} icon={<Receipt className="h-4 w-4"/>} label="Invoices"/>}
        <SI href="/monitor" active={isActive('/monitor')} icon={<Eye className="h-4 w-4"/>} label="Monitor"/>
        {['owner','admin'].includes(role) && <SI href="/activity" active={isActive('/activity')} icon={<Activity className="h-4 w-4"/>} label="Activity log"/>}
        <Div/>

        {/* TOOLS */}
        <GL>Tools</GL>
        {canManage && (
          <a
            href="https://msme.upfloat.co"
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: 'flex', alignItems: 'center', gap: 9,
              padding: '7px 10px', borderRadius: 7, fontSize: 13,
              textDecoration: 'none', transition: 'all 0.12s', margin: '1px 4px',
              background: 'transparent', color: 'rgba(255,255,255,0.6)', fontWeight: 400,
              borderLeft: '3px solid transparent',
            }}
            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.08)'; (e.currentTarget as HTMLElement).style.color = '#fff' }}
            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = 'transparent'; (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.6)' }}
          >
            <Building2 className="h-4 w-4" />
            <span style={{ flex: 1 }}>MSME Tracker</span>
            <ExternalLink className="h-3 w-3" style={{ opacity: 0.5 }} />
          </a>
        )}
        <SI href="/partners/dashboard" active={isActive('/partners/dashboard')} icon={<Handshake className="h-4 w-4"/>} label="Partner Portal"/>
        {nav.import_data && <SI href="/import" active={isActive('/import')} icon={<Upload className="h-4 w-4"/>} label="Import data"/>}
        {canManage && (
          <SI href="/settings/permissions" active={isActive('/settings/permissions')} icon={<Shield className="h-4 w-4"/>} label="Permissions"/>
        )}
        <SI href="/walkthrough" active={isActive('/walkthrough')} icon={<BookOpen className="h-4 w-4"/>} label="Onboarding tour"/>
        {/* Settings scrolls with nav instead of being frozen */}
        <SI href="/settings" active={isActive('/settings')} icon={<Settings className="h-4 w-4"/>} label="Settings"/>

      </nav>

      {/* ── Trial banner ── */}
      <TrialBanner/>

      {/* ── Bottom fixed section — single line ── */}
      <div style={{ padding: '8px', borderTop: '1px solid rgba(255,255,255,0.08)', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 8 }}>

          {/* Avatar with hover tooltip */}
          <div style={{ position: 'relative', flexShrink: 0 }} className="group">
            <Link href="/profile"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'center',
                width: 30, height: 30, borderRadius: '50%',
                background: session?.org.logo_color ?? '#0d9488',
                color: '#fff', fontSize: 12, fontWeight: 700,
                textDecoration: 'none', flexShrink: 0 }}>
              {userInit}
            </Link>

            {/* Tooltip card — appears on hover above avatar */}
            <div style={{
              position: 'absolute', bottom: 'calc(100% + 8px)', left: 0,
              background: '#1e293b',
              border: '1px solid rgba(255,255,255,0.12)',
              borderRadius: 10, padding: '10px 12px', minWidth: 200,
              pointerEvents: 'none', zIndex: 50,
              opacity: 0, transform: 'translateY(6px)',
              transition: 'opacity 0.15s ease, transform 0.15s ease',
            }}
              className="group-hover:opacity-100 group-hover:!translate-y-0">
              {/* User row */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 8 }}>
                <div style={{ width: 34, height: 34, borderRadius: '50%',
                  background: session?.org.logo_color ?? '#0d9488',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  color: '#fff', fontSize: 13, fontWeight: 700, flexShrink: 0 }}>
                  {userInit}
                </div>
                <div style={{ minWidth: 0 }}>
                  <p style={{ color: '#fff', fontSize: 12, fontWeight: 600, margin: 0,
                    overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                    {userName}
                  </p>
                  <p style={{ color: 'rgba(255,255,255,0.4)', fontSize: 10, margin: 0,
                    overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                    {session?.user.email}
                  </p>
                </div>
              </div>
              {/* Org + role row */}
              <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 8,
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ fontSize: 10, color: 'rgba(255,255,255,0.35)',
                  overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                  {session?.org.name}
                </span>
                {canManage
                  ? <Link href="/team" style={{ textDecoration: 'none', flexShrink: 0, pointerEvents: 'auto' }}>
                      <span style={{ fontSize: 9, fontWeight: 700, padding: '2px 8px', borderRadius: 99,
                        background: role === 'owner' ? 'rgba(249,115,22,0.25)' : 'rgba(13,148,136,0.25)',
                        color: role === 'owner' ? '#fb923c' : '#2dd4bf',
                        textTransform: 'uppercase', letterSpacing: '0.05em', cursor: 'pointer' }}>
                        {role}
                      </span>
                    </Link>
                  : <span style={{ fontSize: 9, fontWeight: 700, padding: '2px 8px', borderRadius: 99,
                      background: 'rgba(255,255,255,0.08)', color: 'rgba(255,255,255,0.35)',
                      textTransform: 'uppercase', letterSpacing: '0.05em', flexShrink: 0 }}>
                      {role}
                    </span>
                }
              </div>
            </div>
          </div>

          {/* Name — truncated, links to profile */}
          <Link href="/profile"
            style={{ flex: 1, minWidth: 0, textDecoration: 'none' }}>
            <p style={{ color: '#fff', fontSize: 12, fontWeight: 500, margin: 0,
              overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
              {userName}
            </p>
          </Link>

          {/* Sign out — icon only */}
          <LogoutIconButton />
        </div>
      </div>

    </aside>

    {/* ── Projects Flyout Panel ── */}
    {flyoutOpen && (
      <div ref={flyoutRef} style={{
        position: 'fixed', left: 236, top: 0, height: '100vh', width: 252,
        background: '#0f172a', borderRight: '1px solid rgba(255,255,255,0.1)',
        boxShadow: '6px 0 28px rgba(0,0,0,0.45)', zIndex: 300,
        display: 'flex', flexDirection: 'column',
      }}>
        {/* Header */}
        <div style={{ padding: '13px 14px', borderBottom: '1px solid rgba(255,255,255,0.08)',
          display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <FolderOpen style={{ width: 15, height: 15, color: 'rgba(255,255,255,0.4)', flexShrink: 0 }}/>
          <span style={{ color: '#fff', fontWeight: 600, fontSize: 13, flex: 1 }}>Projects</span>
          <button onClick={() => setFlyoutOpen(false)}
            style={{ background: 'none', border: 'none', color: 'rgba(255,255,255,0.35)',
              cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center' }}
            className="hover:text-white transition-colors">
            <X style={{ width: 15, height: 15 }}/>
          </button>
        </div>

        {/* Scrollable project list */}
        <div style={{ flex: 1, overflowY: 'auto', padding: '6px 8px', scrollbarWidth: 'none' }}>
          {flyoutLoading && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center',
              padding: '28px 0', gap: 8 }}>
              <div style={{ width: 14, height: 14, border: '2px solid rgba(255,255,255,0.15)',
                borderTopColor: '#14b8a6', borderRadius: '50%',
                animation: 'spin 0.7s linear infinite' }}/>
              <span style={{ color: 'rgba(255,255,255,0.35)', fontSize: 12 }}>Loading…</span>
            </div>
          )}
          {!flyoutLoading && allProjects.length === 0 && (
            <p style={{ color: 'rgba(255,255,255,0.3)', fontSize: 12, textAlign: 'center', padding: '24px 0' }}>
              No projects yet
            </p>
          )}
          {allProjects.map(p => (
            <Link key={p.id} href={`/projects/${p.id}`}
              onClick={() => setFlyoutOpen(false)}
              className={cn('flex items-center gap-2.5 px-3 py-2 rounded-md transition-colors',
                pathname.startsWith(`/projects/${p.id}`)
                  ? 'bg-white/15 text-white font-medium'
                  : 'text-white/55 hover:bg-white/10 hover:text-white')}
              style={{ textDecoration: 'none' }}>
              <span style={{ width: 9, height: 9, borderRadius: 3, background: p.color, flexShrink: 0, display: 'inline-block' }}/>
              <span style={{ fontSize: 12, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', flex: 1 }}>
                {p.name}
              </span>
              {p.status && p.status !== 'active' && (
                <span style={{ fontSize: 9, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em',
                  color: p.status === 'completed' ? '#2dd4bf' : p.status === 'on_hold' ? '#f59e0b' : 'rgba(255,255,255,0.3)',
                  flexShrink: 0 }}>
                  {p.status.replace('_', ' ')}
                </span>
              )}
            </Link>
          ))}
        </div>

        {/* Footer — show all link */}
        <div style={{ padding: '8px', borderTop: '1px solid rgba(255,255,255,0.08)', flexShrink: 0 }}>
          <Link href="/projects" onClick={() => setFlyoutOpen(false)}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              padding: '9px 12px', borderRadius: 8,
              background: 'rgba(13,148,136,0.14)',
              border: '1px solid rgba(13,148,136,0.25)',
              color: '#2dd4bf', textDecoration: 'none',
              fontSize: 12, fontWeight: 600, transition: 'all 0.15s' }}
            className="hover:bg-teal-500/20 transition-colors">
            <FolderOpen style={{ width: 13, height: 13 }}/>
            All projects
            <ArrowRight style={{ width: 12, height: 12, marginLeft: 2 }}/>
          </Link>
        </div>
      </div>
    )}
    </>
  )
}

function TrialBanner() {
  const { session } = useAppStore()
  const [copied, setCopied] = useState(false)

  const trialEnd     = session?.org.trial_ends_at
  const trialStart   = session?.org.trial_started_at
  const extDays      = session?.org.trial_extension_days ?? 0
  const referralCode = session?.org.referral_code
  const isTrialing   = session?.org.status === 'trialing' && trialEnd

  if (!isTrialing) return null

  const totalDays = 14 + extDays
  const startMs   = trialStart
    ? new Date(trialStart).getTime()
    : new Date(trialEnd!).getTime() - totalDays * 86_400_000
  const dayUsed   = Math.min(totalDays, Math.max(1, Math.ceil((Date.now() - startMs) / 86_400_000)))
  const daysLeft  = Math.max(0, Math.ceil((new Date(trialEnd!).getTime() - Date.now()) / 86_400_000))
  const progress  = Math.min(1, dayUsed / totalDays)
  const urgent    = daysLeft <= 3

  function copyCode() {
    if (!referralCode) return
    navigator.clipboard.writeText(referralCode).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    })
  }

  return (
    <div style={{ margin: '0 8px 6px', borderRadius: 10,
      background: urgent
        ? 'linear-gradient(135deg,rgba(239,68,68,0.2),rgba(239,68,68,0.1))'
        : 'linear-gradient(135deg,rgba(13,148,136,0.25),rgba(124,58,237,0.2))',
      border: `1px solid ${urgent ? 'rgba(239,68,68,0.3)' : 'rgba(255,255,255,0.1)'}`,
      overflow: 'hidden',
    }}>
      {/* Top: day progress */}
      <Link href="/settings/billing" style={{ display: 'block', padding: '10px 12px 8px', textDecoration: 'none' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <div style={{ width: 6, height: 6, borderRadius: '50%', background: urgent ? '#f87171' : '#14b8a6' }}/>
            <span style={{ fontSize: 11, fontWeight: 700, color: 'rgba(255,255,255,0.9)' }}>
              {daysLeft === 0 ? 'Trial ends today!' : `Day ${dayUsed} / ${totalDays}`}
            </span>
          </div>
          <span style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)' }}>
            {daysLeft > 0 ? `${daysLeft}d left` : 'Expired'}
          </span>
        </div>
        {/* Progress bar */}
        <div style={{ height: 3, borderRadius: 99, background: 'rgba(255,255,255,0.1)', overflow: 'hidden' }}>
          <div style={{
            height: '100%', borderRadius: 99,
            width: `${Math.round(progress * 100)}%`,
            background: urgent ? '#f87171' : '#14b8a6',
            transition: 'width 0.4s ease',
          }}/>
        </div>
        <p style={{ fontSize: 10, color: 'rgba(255,255,255,0.4)', marginTop: 5, lineHeight: 1.4 }}>
          Upgrade to keep all features →
        </p>
      </Link>

      {/* Bottom: referral code copy row */}
      {referralCode && (
        <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', padding: '7px 12px',
          display: 'flex', alignItems: 'center', gap: 6 }}>
          <span style={{ fontSize: 10, color: 'rgba(255,255,255,0.35)', flexShrink: 0 }}>Referral:</span>
          <span style={{ fontSize: 10, fontWeight: 700, color: 'rgba(255,255,255,0.7)',
            letterSpacing: '0.08em', flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
            {referralCode.slice(0,4)}-{referralCode.slice(4)}
          </span>
          <button onClick={copyCode}
            title={copied ? 'Copied!' : 'Copy referral code'}
            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 3, display: 'flex',
              alignItems: 'center', color: copied ? '#14b8a6' : 'rgba(255,255,255,0.35)',
              transition: 'color 0.15s', flexShrink: 0 }}>
            {copied ? <Check style={{ width: 12, height: 12 }}/> : <Copy style={{ width: 12, height: 12 }}/>}
          </button>
        </div>
      )}
    </div>
  )
}

function GL({ children }: { children: React.ReactNode }) {
  return (
    <p style={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase',
      color: 'rgba(255,255,255,0.3)', padding: '5px 10px 2px', userSelect: 'none' }}>
      {children}
    </p>
  )
}

function Div() {
  return <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', margin: '6px 0' }}/>
}

function SI({ href, active, icon, label, badge }: {
  href: string; active: boolean; icon: React.ReactNode; label: string; badge?: number
}) {
  return (
    <Link href={href} prefetch={true}
      style={{
        display: 'flex', alignItems: 'center', gap: 9,
        padding: '7px 10px', borderRadius: 7, fontSize: 13,
        textDecoration: 'none', transition: 'all 0.12s', margin: '1px 4px',
        background: active ? 'rgba(20,184,166,0.18)' : 'transparent',
        color: active ? '#fff' : 'rgba(255,255,255,0.6)',
        fontWeight: active ? 600 : 400,
        borderLeft: active ? '3px solid #14b8a6' : '3px solid transparent',
      }}
      onMouseEnter={e => { if (!active) { (e.currentTarget as HTMLElement).style.background = 'rgba(255,255,255,0.08)'; (e.currentTarget as HTMLElement).style.color = '#fff' } }}
      onMouseLeave={e => { if (!active) { (e.currentTarget as HTMLElement).style.background = 'transparent'; (e.currentTarget as HTMLElement).style.color = 'rgba(255,255,255,0.6)' } }}>
      {icon}
      <span style={{ flex: 1 }}>{label}</span>
      {badge != null && badge > 0 && (
        <span style={{
          minWidth: 18, height: 18, borderRadius: 99,
          background: '#dc2626', color: '#fff',
          fontSize: 10, fontWeight: 700, lineHeight: 1,
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          padding: '0 4px', flexShrink: 0,
        }}>
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </Link>
  )
}

function LogoutIconButton() {
  const [signingOut, setSigningOut] = useState(false)
  async function logout() {
    if (signingOut) return
    setSigningOut(true)
    try {
      const sb = createClient()
      await Promise.race([
        sb.auth.signOut(),
        new Promise(resolve => setTimeout(resolve, 3000)),
      ])
    } catch {}
    window.location.href = '/'
  }
  return (
    <button
      onClick={logout}
      disabled={signingOut}
      title={signingOut ? 'Signing out…' : 'Sign out'}
      aria-label={signingOut ? 'Signing out' : 'Sign out'}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: 28, height: 28, borderRadius: 6,
        background: 'transparent', border: 'none',
        color: 'rgba(255,100,100,0.65)', cursor: 'pointer',
        flexShrink: 0, transition: 'all 0.12s',
      }}
      onMouseEnter={e => {
        (e.currentTarget as HTMLElement).style.background = 'rgba(239,68,68,0.12)'
        ;(e.currentTarget as HTMLElement).style.color = '#f87171'
      }}
      onMouseLeave={e => {
        (e.currentTarget as HTMLElement).style.background = 'transparent'
        ;(e.currentTarget as HTMLElement).style.color = 'rgba(255,100,100,0.65)'
      }}>
      <LogOut style={{ width: 15, height: 15 }}/>
    </button>
  )
}