'use client'
import { useState, useRef, useEffect, useTransition } from 'react'
import { useRouter }     from 'next/navigation'
import { Search, Plus, Bell, ChevronDown, CheckSquare, FolderOpen,
         Users2, LogOut, Settings, Clock, RefreshCw, Zap, X,
         CheckCheck, AlertCircle, Menu, User, MessageSquarePlus, Paperclip, Send,
         Mail, Phone } from 'lucide-react'
import Link              from 'next/link'
import { ThemeToggle }   from '@/components/theme/ThemeToggle'
import { createClient }  from '@/lib/supabase/client'
import { useAppStore, toast } from '@/store/appStore'
import { cn }            from '@/lib/utils/cn'
import { fmtDate }       from '@/lib/utils/format'

/**
 * One row of activity_log. The bell used to read `task_activity`, which is
 * referenced in exactly two places in the codebase and both are SELECTs —
 * nothing has ever inserted a row, there is no trigger, and its RLS grants only
 * `activity_read`, so an insert would be refused anyway. The bell therefore said
 * "All caught up!" to every user in every org, permanently. activity_log is the
 * table the task and invoice routes really write to.
 */
interface Notif {
  id: string; action: string
  entity_type: string; entity_id?: string | null; entity_name?: string | null
  actor_name?: string; meta?: Record<string, unknown> | null
  created_at: string
}

/** How often the badge re-checks while a tab sits open. */
const NOTIF_POLL_MS = 90_000

export function Header({ onMenuClick }: { onMenuClick?: () => void } = {}) {
  const router       = useRouter()
  const [,startT]    = useTransition()
  const { session, searchOpen, setSearchOpen } = useAppStore()
  const [createOpen,    setCreateOpen]    = useState(false)
  const [profileOpen,   setProfileOpen]   = useState(false)
  const [bellOpen,      setBellOpen]      = useState(false)
  const [reportOpen,    setReportOpen]    = useState(false)
  const [reportText,    setReportText]    = useState('')
  const [reportFiles,   setReportFiles]   = useState<File[]>([])
  const [reportSending, setReportSending] = useState(false)
  const [notifs,        setNotifs]        = useState<Notif[]>([])
  const [unread,        setUnread]        = useState(0)
  const [nLoading,      setNLoading]      = useState(false)
  const createRef   = useRef<HTMLDivElement>(null)
  const profileRef  = useRef<HTMLDivElement>(null)
  const bellRef     = useRef<HTMLDivElement>(null)
  const reportFileRef = useRef<HTMLInputElement>(null)

  const name = session?.user.name ?? session?.user.email?.split('@')[0] ?? 'U'

  // Close dropdowns on outside click
  useEffect(() => {
    function handle(e: MouseEvent) {
      if (createRef.current  && !createRef.current.contains(e.target as Node))  setCreateOpen(false)
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) setProfileOpen(false)
      if (bellRef.current    && !bellRef.current.contains(e.target as Node))    setBellOpen(false)
    }
    document.addEventListener('mousedown', handle)
    return () => document.removeEventListener('mousedown', handle)
  }, [])

  // Keyboard shortcut
  useEffect(() => {
    function handle(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); setSearchOpen(true) }
    }
    document.addEventListener('keydown', handle)
    return () => document.removeEventListener('keydown', handle)
  }, [setSearchOpen])

  const NOTIF_READ_KEY = 'upfloat_notif_read_ts'

  /**
   * The read marker is a timestamp in localStorage, so it is per browser: the
   * same events read on a laptop still count as unread on a phone. Fixing that
   * properly needs a per-user column server-side; this at least seeds the marker
   * on first run so a user who has never opened the bell is not greeted by a
   * badge counting months of history they have already lived through.
   */
  function lastReadAt(): string {
    if (typeof window === 'undefined') return new Date().toISOString()
    const stored = localStorage.getItem(NOTIF_READ_KEY)
    if (stored) return stored
    const now = new Date().toISOString()
    try { localStorage.setItem(NOTIF_READ_KEY, now) } catch { /* private mode */ }
    return now
  }

  // bellOpen, readable from a long-lived listener. The visibility handler below
  // is registered once, so closing over bellOpen directly would have frozen it
  // at its first-render value and the guard would never have fired.
  const bellOpenRef = useRef(bellOpen)
  useEffect(() => { bellOpenRef.current = bellOpen }, [bellOpen])

  function markRead() {
    try { localStorage.setItem(NOTIF_READ_KEY, new Date().toISOString()) } catch { /* private mode */ }
    setUnread(0)
  }

  /**
   * `silent` is for the poll and the focus refresh: it updates the badge without
   * flashing the "Loading…" state in a dropdown the user may be reading.
   */
  async function fetchNotifs(opts: { silent?: boolean } = {}) {
    if (!session) return
    if (!opts.silent) setNLoading(true)
    try {
      const sb    = createClient()
      const orgId = session.org.id
      const me    = session.user.id
      // Your own actions are not news to you. user_id is nullable (the actor's
      // row may have been deleted), and in PostgREST a bare .neq on a NULL
      // column drops that row, so those are kept back explicitly.
      const notMe = `user_id.is.null,user_id.neq.${me}`

      const { data } = await sb
        .from('activity_log')
        .select('id, action, entity_type, entity_id, entity_name, user_name, meta, created_at')
        .eq('org_id', orgId)
        .or(notMe)
        .order('created_at', { ascending: false })
        .limit(30)

      setNotifs((data ?? []).map((d: any) => ({
        id:          d.id,
        action:      d.action,
        entity_type: d.entity_type,
        entity_id:   d.entity_id,
        entity_name: d.entity_name,
        actor_name:  d.user_name ?? undefined,
        meta:        d.meta ?? null,
        created_at:  d.created_at,
      })))

      // Counted by the database, not by filtering the page above: the old code
      // counted unread within the 15 rows it had fetched, so once more than 15
      // things had happened the number was simply wrong.
      const { count } = await sb
        .from('activity_log')
        .select('id', { count: 'exact', head: true })
        .eq('org_id', orgId)
        .or(notMe)
        .gt('created_at', lastReadAt())
      setUnread(count ?? 0)
    } catch {}
    if (!opts.silent) setNLoading(false)
  }

  function openBell() {
    const wasOpen = bellOpen
    setBellOpen(b => !b)
    setCreateOpen(false); setProfileOpen(false)
    if (!wasOpen) {
      // Order matters, and not by accident: fetchNotifs() reads the marker
      // after an await, so the marker is written first and the count it then
      // computes is correct rather than merely racing to the right answer.
      markRead()
      fetchNotifs()
    }
  }

  /**
   * Load the badge on mount, then keep it current.
   *
   * This is the fix that matters most. fetchNotifs() used to be called from
   * exactly one place — openBell — so `unread` started at 0 and stayed there.
   * The red badge never appeared on page load, which means every assignment,
   * approval and status change produced no visible signal at all: the only way
   * to discover that anything had happened was to click a grey bell on the
   * off-chance. A notification you have to go looking for cannot bring anyone
   * back to the app.
   *
   * Also refreshes when the tab regains focus, because these tabs stay open all
   * day and a 90-second poll should not be the only thing keeping it honest.
   */
  useEffect(() => {
    if (!session) return
    fetchNotifs({ silent: true })

    const id = setInterval(() => {
      if (document.visibilityState === 'visible') fetchNotifs({ silent: true })
    }, NOTIF_POLL_MS)

    function onVisible() {
      if (document.visibilityState === 'visible' && !bellOpenRef.current) fetchNotifs({ silent: true })
    }
    document.addEventListener('visibilitychange', onVisible)

    return () => {
      clearInterval(id)
      document.removeEventListener('visibilitychange', onVisible)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.org.id, session?.user.id])

  /** Where a notification actually takes you. */
  function notifHref(n: Notif): string | null {
    if (!n.entity_id) return null
    if (n.entity_type === 'task')    return `/tasks?task=${encodeURIComponent(n.entity_id)}`
    if (n.entity_type === 'invoice') return '/invoices'
    if (n.entity_type === 'client')  return `/clients/${encodeURIComponent(n.entity_id)}`
    return null
  }

  /**
   * Keyed on what the routes actually write. The previous map was keyed on
   * 'task_created', 'task_assigned', 'comment_added' and friends — none of which
   * are written anywhere in the codebase. activity_log uses dotted names
   * ('task.created', 'invoice.status_changed'), so every single notification
   * fell through to the default and read "Someone updated a task".
   */
  const STATUS_WORD: Record<string, string> = {
    todo: 'To do', in_progress: 'In progress', in_review: 'In review',
    pending_senior: 'Pending from Senior', pending_client: 'Pending from Client',
    pending: 'Pending', completed: 'Completed', blocked: 'Blocked',
  }

  function actionLabel(n: Notif) {
    const who  = n.actor_name ?? 'Someone'
    const what = n.entity_name
      ? `"${n.entity_name.slice(0, 32)}"`
      : n.entity_type === 'invoice' ? 'an invoice' : 'a task'
    const to   = typeof n.meta?.to === 'string' ? n.meta.to as string : null

    switch (n.action) {
      case 'task.assigned': {
        const toId   = typeof n.meta?.to_id   === 'string' ? n.meta.to_id   as string : null
        const toName = typeof n.meta?.to_name === 'string' ? n.meta.to_name as string : null
        if (toId && toId === session?.user.id) return `${who} assigned you ${what}`
        return toName ? `${who} assigned ${what} to ${toName}` : `${who} assigned ${what}`
      }
      case 'task.submitted': {
        const forMe = typeof n.meta?.approver_id === 'string' && n.meta.approver_id === session?.user.id
        return forMe ? `${who} submitted ${what} for your review`
                     : `${who} submitted ${what} for review`
      }
      case 'task.approved': {
        const mine = typeof n.meta?.assignee_id === 'string' && n.meta.assignee_id === session?.user.id
        return mine ? `${who} approved your ${what}` : `${who} approved ${what}`
      }
      case 'task.rejected': {
        const mine = typeof n.meta?.assignee_id === 'string' && n.meta.assignee_id === session?.user.id
        return mine ? `${who} sent ${what} back to you` : `${who} sent ${what} back`
      }
      case 'client.uploaded': {
        const doc = typeof n.meta?.doc_type_name === 'string' ? n.meta.doc_type_name as string
                  : typeof n.meta?.file_name     === 'string' ? n.meta.file_name     as string
                  : null
        const period = typeof n.meta?.period_key === 'string' ? ` (${n.meta.period_key})` : ''
        return doc ? `${who} uploaded ${doc}${period}` : `${who} uploaded a document${period}`
      }
      case 'task.commented':         return `${who} commented on ${what}`
      case 'task.created':           return `${who} created ${what}`
      case 'task.completed':         return `${who} completed ${what}`
      case 'task.status_changed':    return to
        ? `${who} moved ${what} to ${STATUS_WORD[to] ?? to.replace(/_/g, ' ')}`
        : `${who} updated ${what}`
      case 'invoice.created':        return `${who} raised ${what}`
      case 'invoice.status_changed': return to
        ? `${who} marked ${what} ${to.replace(/_/g, ' ')}`
        : `${who} updated ${what}`
      default:                       return `${who} updated ${what}`
    }
  }

  async function handleLogout() {
    const sb = createClient()
    await sb.auth.signOut()
    router.push('/login')
  }

  async function submitReport() {
    if (!reportText.trim() && reportFiles.length === 0) return
    setReportSending(true)
    try {
      const fd = new FormData()
      fd.append('message', reportText.trim())
      fd.append('url', typeof window !== 'undefined' ? window.location.href : '')
      reportFiles.forEach(f => fd.append('files', f))
      // This was a bare await inside an empty catch, and the dialog closed and
      // cleared itself regardless. A problem report that never reached the
      // server looked exactly like one that did — on the button whose entire
      // job is telling us something is broken.
      let ok = false
      try {
        const res = await fetch('/api/report-issue', { method: 'POST', body: fd })
        ok = res.ok
      } catch { ok = false }
      if (ok) {
        setReportOpen(false); setReportText(''); setReportFiles([])
        toast.success('Thanks — your report has been sent')
      } else {
        // Deliberately keeps the dialog open and the text intact, so nothing
        // the user typed is lost to a retry.
        toast.error('Could not send your report. Please check your connection and try again.')
      }
    } catch {}
    setReportSending(false)
  }

  const CREATE_ITEMS = [
    { icon: CheckSquare, label: 'New task',    href: '/inbox?new=1' },
    { icon: FolderOpen,  label: 'New project', href: '/projects/new' },
    { icon: Users2,      label: 'New client',  href: '/clients/new' },
    { icon: Clock,       label: 'Log time',    href: '/time' },
    { icon: RefreshCw,   label: 'Repeat task', href: '/recurring?new=1' },
  ]

  return (
    <header style={{
      height: 54, background: 'var(--surface)',
      borderBottom: '1px solid var(--border)',
      display: 'flex', alignItems: 'center',
      padding: '0 16px', gap: 10, flexShrink: 0, zIndex: 30,
    }}>

      {/* Hamburger — mobile only */}
      <button
        onClick={onMenuClick}
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          width: 36, height: 36, borderRadius: 8, border: 'none',
          background: 'transparent', cursor: 'pointer', flexShrink: 0,
          color: 'var(--text-secondary)',
        }}
        className="mobile-menu-btn"
        aria-label="Open menu"
      >
        <Menu style={{ width: 20, height: 20 }}/>
      </button>

      {/* Search */}
      <button onClick={() => setSearchOpen(true)}
        style={{
          flex: 1, maxWidth: 300,
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '6px 12px', borderRadius: 8,
          border: '1.5px solid var(--border)', background: 'var(--surface-subtle)',
          cursor: 'pointer', transition: 'all 0.15s',
        }}
        onMouseEnter={e => { e.currentTarget.style.borderColor = 'var(--brand)'; e.currentTarget.style.background = 'var(--brand-light)' }}
        onMouseLeave={e => { e.currentTarget.style.borderColor = 'var(--border)'; e.currentTarget.style.background = 'var(--surface-subtle)' }}>
        <Search style={{ width: 14, height: 14, color: 'var(--text-muted)', flexShrink: 0 }}/>
        <span style={{ flex: 1, textAlign: 'left', fontSize: 13, color: 'var(--text-muted)' }}>Search tasks, projects…</span>
        <kbd style={{ fontSize: 10, background: 'var(--surface)', border: '1px solid var(--border)',
          padding: '2px 5px', borderRadius: 4, color: 'var(--text-muted)', fontFamily: 'inherit' }}>Ctrl+K</kbd>
      </button>

      <div className="flex-1"/>

      {/* Create */}
      <div className="relative" ref={createRef}>
        <button onClick={() => { setCreateOpen(!createOpen); setProfileOpen(false); setBellOpen(false) }}
          aria-expanded={createOpen}
          aria-haspopup="menu"
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '6px 14px', borderRadius: 8,
            background: 'var(--brand)', color: '#fff',
            border: 'none', cursor: 'pointer',
            fontSize: 13, fontWeight: 500,
            boxShadow: '0 1px 3px rgba(13,148,136,0.3)',
            transition: 'all 0.15s',
          }}
          onMouseEnter={e => { e.currentTarget.style.background = 'var(--brand-dark)'; e.currentTarget.style.boxShadow = '0 2px 8px rgba(13,148,136,0.4)' }}
          onMouseLeave={e => { e.currentTarget.style.background = 'var(--brand)'; e.currentTarget.style.boxShadow = '0 1px 3px rgba(13,148,136,0.3)' }}>
          <Plus style={{ width: 15, height: 15 }}/> Create <ChevronDown style={{ width: 12, height: 12, opacity: 0.8 }}/>
        </button>
        {createOpen && (
          <div className="menu-in" style={{position:'absolute',right:0,top:'100%',marginTop:6,borderRadius:12,boxShadow:'0 10px 40px rgba(0,0,0,0.15)',padding:'6px 0',zIndex:1000,minWidth:200,background:'var(--surface)',border:'1px solid var(--border)'}}>
            {CREATE_ITEMS.map(({ icon: Icon, label, href }) => (
              <Link key={href} href={href} onClick={() => setCreateOpen(false)}
                style={{ display:'flex', alignItems:'center', gap:10, padding:'9px 14px',
                  fontSize:13, color:'var(--text-primary)', textDecoration:'none',
                  transition:'background 0.1s', borderRadius:6, margin:'2px 4px' }}
                onMouseEnter={e=>(e.currentTarget.style.background='var(--brand-light)')}
                onMouseLeave={e=>(e.currentTarget.style.background='transparent')}>
                <div style={{ width:28, height:28, borderRadius:7, background:'var(--surface-subtle)',
                  display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
                  <Icon style={{ width:14, height:14, color:'var(--brand)' }}/>
                </div>
                {label}
              </Link>
            ))}
          </div>
        )}
      </div>

      <ThemeToggle/>

      {/* Report issue */}
      <button onClick={() => { setReportOpen(true); setCreateOpen(false); setBellOpen(false); setProfileOpen(false) }}
        title="Report an issue"
        aria-label="Report an issue"
        style={{ width:34, height:34, borderRadius:8, border:'none',
          background:'transparent', cursor:'pointer', display:'flex', alignItems:'center',
          justifyContent:'center', color:'var(--text-muted)', transition:'all 0.15s', flexShrink:0 }}
        onMouseEnter={e=>{e.currentTarget.style.background='rgba(234,179,8,0.1)';e.currentTarget.style.color='#d97706'}}
        onMouseLeave={e=>{e.currentTarget.style.background='transparent';e.currentTarget.style.color='var(--text-muted)'}}>
        <MessageSquarePlus style={{ width:16, height:16 }}/>
      </button>

      {/* Bell */}
      <div className="relative" ref={bellRef}>
        <button onClick={openBell}
          aria-label={unread > 0 ? `Activity — ${unread} unread` : 'Activity'}
          aria-expanded={bellOpen}
          title="Activity"
          style={{ position:'relative', width:34, height:34, borderRadius:8, border:'none',
            background:'transparent', cursor:'pointer', display:'flex', alignItems:'center',
            justifyContent:'center', color:'var(--text-muted)', transition:'all 0.15s' }}
          onMouseEnter={e=>{e.currentTarget.style.background='var(--border-light)';e.currentTarget.style.color='var(--text-primary)'}}
          onMouseLeave={e=>{e.currentTarget.style.background='transparent';e.currentTarget.style.color='var(--text-muted)'}}>
          <Bell style={{ width:16, height:16 }}/>
          {unread > 0 && (
            <span className="absolute -top-0.5 -right-0.5 h-4 w-4 flex items-center justify-center rounded-full text-white font-bold"
              style={{ background: '#dc2626', fontSize: 9 }}>{unread > 9 ? '9+' : unread}</span>
          )}
        </button>

        {bellOpen && (
          <div className="absolute right-0 top-full mt-1.5 rounded-xl shadow-xl w-80" style={{ background: 'var(--surface)', border: '1px solid var(--border)', zIndex: 1000 }}>
            <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
              <span style={{ fontSize:14, fontWeight:600, color:'var(--text-primary)' }}>Activity</span>
              <button onClick={() => setBellOpen(false)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', alignItems: 'center' }}>
                <X className="h-4 w-4"/>
              </button>
            </div>

            {nLoading ? (
              <div style={{ padding: '32px 0', textAlign: 'center', fontSize: 13, color: 'var(--text-muted)' }}>Loading…</div>
            ) : notifs.length === 0 ? (
              <div style={{ padding: '32px 0', textAlign: 'center' }}>
                <CheckCheck style={{ width: 32, height: 32, color: 'var(--border)', margin: '0 auto 8px' }}/>
                <p style={{ fontSize: 13, color: 'var(--text-muted)' }}>All caught up!</p>
              </div>
            ) : (
              <div className="max-h-80 overflow-y-auto">
                {notifs.map(n => {
                  const href = notifHref(n)
                  const good = n.action.endsWith('.completed') || n.action.endsWith('.approved')
                  const bad  = n.action.endsWith('.rejected')
                  return (
                  <div key={n.id}
                    style={{ display:'flex', gap:10, padding:'10px 14px',
                      borderBottom:'1px solid var(--border-light)',
                      cursor: href ? 'pointer' : 'default',
                      transition:'background 0.1s' }}
                    onMouseEnter={e=>(e.currentTarget.style.background='var(--surface-subtle)')}
                    onMouseLeave={e=>(e.currentTarget.style.background='transparent')}
                    /* Used to push `/tasks` while ignoring the id it was handed,
                       so the bell announced that something had happened and then
                       dropped you on an unfiltered list to find it yourself. The
                       cursor now stays default when there is genuinely nowhere
                       to go, rather than offering a click that does nothing. */
                    onClick={() => { if (href) { router.push(href); setBellOpen(false) } }}>
                    <div className="h-7 w-7 rounded-full flex items-center justify-center flex-shrink-0 mt-0.5"
                      style={{ background: bad ? 'rgba(220,38,38,0.12)'
                        : good ? 'rgba(22,163,74,0.12)'
                        : n.entity_type === 'invoice' ? 'rgba(202,138,4,0.12)'
                        : 'rgba(13,148,136,0.12)' }}>
                      {bad
                        ? <AlertCircle className="h-3.5 w-3.5 text-red-500"/>
                        : good
                        ? <CheckCheck className="h-3.5 w-3.5 text-green-500"/>
                        : <Zap className="h-3.5 w-3.5 text-teal-500"/>}
                    </div>
                    <div className="flex-1 min-w-0">
                      <p style={{ fontSize:12, color:"var(--text-primary)", lineHeight:1.45 }}>{actionLabel(n)}</p>
                      <p style={{ fontSize:11, color:"var(--text-muted)", marginTop:3 }}>{fmtDate(n.created_at)}</p>
                    </div>
                  </div>
                  )
                })}
              </div>
            )}
            <div className="px-4 py-2 border-t" style={{ borderColor: 'var(--border)' }}>
              <Link href="/tasks" onClick={() => setBellOpen(false)}
                style={{ fontSize:12, color:'var(--brand)', fontWeight:500, textDecoration:'none',
                  display:'flex', alignItems:'center', gap:4 }}>
                View all tasks <svg viewBox="0 0 10 10" fill="none" style={{width:10,height:10}}><path d="M2 5h6M5 2l3 3-3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
              </Link>
            </div>
          </div>
        )}
      </div>

      {/* Profile */}
      <div className="relative" ref={profileRef}>
        <button onClick={() => { setProfileOpen(!profileOpen); setCreateOpen(false); setBellOpen(false) }}
          aria-label="Account menu"
          aria-expanded={profileOpen}
          title="Account"
          style={{ width:32, height:32, borderRadius:'50%', border:'2px solid var(--border)',
            display:'flex', alignItems:'center', justifyContent:'center',
            color:'#fff', fontSize:12, fontWeight:600, cursor:'pointer',
            background: session?.org.logo_color ?? 'var(--brand)',
            transition:'all 0.15s', flexShrink:0 }}
          onMouseEnter={e=>e.currentTarget.style.boxShadow='0 0 0 3px var(--brand-border)'}
          onMouseLeave={e=>e.currentTarget.style.boxShadow='none'}>
          {name[0]?.toUpperCase()}
        </button>
        {profileOpen && (
          <div className="menu-in" style={{position:'absolute',right:0,top:'100%',marginTop:6,borderRadius:12,boxShadow:'0 10px 40px rgba(0,0,0,0.15)',padding:'6px 0',zIndex:1000,minWidth:200,background:'var(--surface)',border:'1px solid var(--border)'}}>
            <div className="px-3 py-2 border-b" style={{ borderColor: 'var(--border)' }}>
              <p style={{fontSize:12,fontWeight:600,color:'var(--text-primary)',overflow:'hidden',whiteSpace:'nowrap',textOverflow:'ellipsis'}}>{name}</p>
              <p style={{fontSize:11,color:'var(--text-muted)',overflow:'hidden',whiteSpace:'nowrap',textOverflow:'ellipsis'}}>{session?.user.email}</p>
            </div>
            <Link href="/profile" onClick={() => setProfileOpen(false)}
              style={{display:'flex',alignItems:'center',gap:10,padding:'8px 12px',fontSize:13,color:'var(--text-primary)',textDecoration:'none',transition:'background 0.1s'}} onMouseEnter={e=>(e.currentTarget.style.background='var(--border-light)')} onMouseLeave={e=>(e.currentTarget.style.background='transparent')}>
              <User style={{width:14,height:14,color:'var(--text-muted)',flexShrink:0}}/> My profile
            </Link>
            <div style={{ margin: '4px 8px', borderTop: '1px solid var(--border)' }}/>
            <Link href="/settings" onClick={() => setProfileOpen(false)}
              style={{display:'flex',alignItems:'center',gap:10,padding:'8px 12px',fontSize:13,color:'var(--text-primary)',textDecoration:'none',transition:'background 0.1s'}} onMouseEnter={e=>(e.currentTarget.style.background='var(--border-light)')} onMouseLeave={e=>(e.currentTarget.style.background='transparent')}>
              <Settings style={{width:14,height:14,color:'var(--text-muted)',flexShrink:0}}/>Settings
            </Link>
            <button onClick={handleLogout}
              style={{display:'flex',alignItems:'center',gap:10,padding:'8px 12px',fontSize:13,color:'#dc2626',background:'transparent',border:'none',cursor:'pointer',width:'100%',textAlign:'left',transition:'background 0.1s'}}
              onMouseEnter={e=>(e.currentTarget.style.background='rgba(220,38,38,0.08)')}
              onMouseLeave={e=>(e.currentTarget.style.background='transparent')}>
              <LogOut className="h-4 w-4"/>Sign out
            </button>
          </div>
        )}
      </div>
      {/* ── Report issue modal ── */}
      {reportOpen && (
        <div style={{ position:'fixed', inset:0, zIndex:9999, display:'flex', alignItems:'center', justifyContent:'center',
          background:'rgba(0,0,0,0.45)', backdropFilter:'blur(4px)' }}
          onClick={e => { if (e.target === e.currentTarget) { setReportOpen(false); setReportText(''); setReportFiles([]) } }}>
          <div style={{ background:'var(--surface)', borderRadius:16, boxShadow:'0 20px 60px rgba(0,0,0,0.25)',
            padding:24, width:'100%', maxWidth:500, display:'flex', flexDirection:'column', gap:16 }}
            onClick={e => e.stopPropagation()}>

            {/* Header */}
            <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between' }}>
              <div style={{ display:'flex', alignItems:'center', gap:10 }}>
                <div style={{ width:36, height:36, borderRadius:10, background:'rgba(234,179,8,0.1)',
                  border:'1px solid rgba(234,179,8,0.3)', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  <AlertCircle style={{ width:18, height:18, color:'#d97706' }}/>
                </div>
                <div>
                  <p style={{ fontSize:15, fontWeight:700, color:'var(--text-primary)', margin:0 }}>Report an issue</p>
                  <p style={{ fontSize:11, color:'var(--text-muted)', margin:0 }}>Describe the problem and attach a screenshot if needed</p>
                </div>
              </div>
              <button onClick={() => { setReportOpen(false); setReportText(''); setReportFiles([]) }}
                style={{ background:'none', border:'none', cursor:'pointer', color:'var(--text-muted)',
                  display:'flex', alignItems:'center', padding:4, borderRadius:6 }}>
                <X style={{ width:16, height:16 }}/>
              </button>
            </div>

            {/* Textarea */}
            <textarea
              value={reportText}
              onChange={e => setReportText(e.target.value)}
              placeholder="Describe the issue… (what happened, steps to reproduce, what you expected)"
              rows={5}
              style={{ width:'100%', resize:'vertical', fontSize:13,
                border:'1.5px solid var(--border)', borderRadius:10,
                padding:'10px 12px', outline:'none', fontFamily:'inherit',
                background:'var(--surface-subtle)', color:'var(--text-primary)',
                boxSizing:'border-box', lineHeight:1.5 }}
              onFocus={e => { e.currentTarget.style.borderColor = '#d97706' }}
              onBlur={e => { e.currentTarget.style.borderColor = 'var(--border)' }}
            />

            {/* File upload */}
            <div>
              <input ref={reportFileRef} type="file" multiple accept="image/*,.pdf,.zip,.txt"
                style={{ display:'none' }} onChange={e => setReportFiles(Array.from(e.target.files ?? []))}/>
              <button onClick={() => reportFileRef.current?.click()}
                style={{ display:'flex', alignItems:'center', gap:6, padding:'7px 14px', borderRadius:8,
                  border:'1.5px dashed var(--border)', background:'var(--surface-subtle)',
                  color:'var(--text-muted)', fontSize:12, cursor:'pointer', fontFamily:'inherit',
                  width:'100%', justifyContent:'center', transition:'all 0.15s' }}
                onMouseEnter={e => { e.currentTarget.style.borderColor='#d97706'; e.currentTarget.style.color='#d97706' }}
                onMouseLeave={e => { e.currentTarget.style.borderColor='var(--border)'; e.currentTarget.style.color='var(--text-muted)' }}>
                <Paperclip style={{ width:13, height:13 }}/>
                {reportFiles.length > 0
                  ? `${reportFiles.length} file${reportFiles.length > 1 ? 's' : ''} attached — click to change`
                  : 'Attach screenshot or file (optional)'}
              </button>
              {reportFiles.length > 0 && (
                <div style={{ display:'flex', flexWrap:'wrap', gap:4, marginTop:6 }}>
                  {reportFiles.map((f, i) => (
                    <span key={i} style={{ fontSize:11, padding:'2px 8px', borderRadius:99,
                      background:'rgba(234,179,8,0.1)', color:'#d97706', border:'1px solid rgba(234,179,8,0.25)' }}>
                      {f.name}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Direct contact — some problems are faster to explain to a human
                than to type into a form, so the details sit right here rather
                than tucked away in the sidebar. */}
            <div style={{ borderTop:'1px solid var(--border)', paddingTop:14,
              display:'flex', alignItems:'center', gap:10, flexWrap:'wrap' }}>
              <span style={{ fontSize:12, color:'var(--text-muted)' }}>Or reach us directly:</span>
              <a href="mailto:info@upfloat.co"
                style={{ display:'inline-flex', alignItems:'center', gap:5, fontSize:12, fontWeight:600,
                  color:'var(--brand)', textDecoration:'none', padding:'4px 10px', borderRadius:99,
                  background:'var(--brand-light)', border:'1px solid var(--brand-border)' }}>
                <Mail style={{ width:12, height:12 }}/> info@upfloat.co
              </a>
              <a href="tel:+918506064704"
                style={{ display:'inline-flex', alignItems:'center', gap:5, fontSize:12, fontWeight:600,
                  color:'var(--brand)', textDecoration:'none', padding:'4px 10px', borderRadius:99,
                  background:'var(--brand-light)', border:'1px solid var(--brand-border)' }}>
                <Phone style={{ width:12, height:12 }}/> +91 85060 64704
              </a>
            </div>

            {/* Actions */}
            <div style={{ display:'flex', justifyContent:'flex-end', gap:8, paddingTop:4 }}>
              <button onClick={() => { setReportOpen(false); setReportText(''); setReportFiles([]) }}
                style={{ padding:'7px 16px', borderRadius:8, border:'1px solid var(--border)',
                  background:'transparent', color:'var(--text-secondary)',
                  fontSize:13, cursor:'pointer', fontFamily:'inherit' }}>
                Cancel
              </button>
              <button onClick={submitReport}
                disabled={reportSending || (!reportText.trim() && reportFiles.length === 0)}
                style={{ display:'flex', alignItems:'center', gap:6, padding:'7px 18px', borderRadius:8,
                  border:'none', background: reportText.trim() || reportFiles.length > 0 ? '#d97706' : 'var(--border)',
                  color: reportText.trim() || reportFiles.length > 0 ? '#fff' : 'var(--text-muted)',
                  fontSize:13, fontWeight:600, cursor: reportText.trim() || reportFiles.length > 0 ? 'pointer' : 'default',
                  fontFamily:'inherit', opacity: reportSending ? 0.7 : 1, transition:'all 0.15s' }}>
                <Send style={{ width:13, height:13 }}/>
                {reportSending ? 'Sending…' : 'Submit report'}
              </button>
            </div>
          </div>
        </div>
      )}
    </header>
  )
}