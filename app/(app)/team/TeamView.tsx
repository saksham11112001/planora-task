'use client'
import { useState }        from 'react'
import { createPortal }    from 'react-dom'
import { useRouter }       from 'next/navigation'
import { UserPlus, Mail, Crown, Shield, User, ChevronDown, Check, Plus, X, Send, Pencil, Activity, SlidersHorizontal } from 'lucide-react'
import { cn }         from '@/lib/utils/cn'
import { toast }      from '@/store/appStore'
import { fmtDate, localDayStr } from '@/lib/utils/format'
import { UserPermissionsPanel } from '../settings/members/UserPermissionsPanel'
import type { RolePermissions } from '@/lib/hooks/useOrgSettings'
import { useEscapeToClose } from '@/lib/hooks/useEscapeToClose'
import { useDismissGuard } from '@/lib/hooks/useDismissGuard'
import { mutateJson } from '@/lib/http/mutate'

const ROLES = ['admin','manager','member','viewer'] as const
const ROLE_DESC: Record<string, string> = {
  owner:   'Full access, billing, can delete org',
  admin:   'Full access except billing & org deletion',
  manager: 'Create/assign tasks, invite members, view reports',
  member:  'Create own tasks, update assigned tasks',
  viewer:  'Read-only — can view but not edit anything',
}
const ROLE_ICONS: Record<string, any> = { owner: Crown, admin: Shield, manager: UserPlus, member: User, viewer: User }
const ROLE_COLORS: Record<string, string> = {
  owner: '#ca8a04', admin: '#7c3aed', manager: '#0d9488', member: '#64748b', viewer: '#94a3b8'
}

interface InviteRow { email: string; role: 'admin'|'manager'|'member'|'viewer' }
interface Member {
  id: string; memberId: string; name: string; email: string; avatar_url: string | null
  role: string; joined_at: string; tasks_30d: number; done_30d: number; inprog_30d?: number
  phone_number?: string | null
  permissions: Record<string, boolean> | null
  heatmap: Record<string, number>
}

// ── Heatmap helpers ──────────────────────────────────────────────────────────

function buildHeatmapWeeks(heatmap: Record<string, number>) {
  const today      = new Date()
  const todayStr   = localDayStr(today)
  const dayOfWeek  = today.getDay() // 0=Sun … 6=Sat
  const sinceMonday = (dayOfWeek + 6) % 7  // days since last Monday

  // Oldest Monday = 11 full weeks back + sinceMonday more days
  const startDate = new Date(today)
  startDate.setDate(today.getDate() - sinceMonday - 11 * 7)

  // Build 7 rows (Mon–Sun) × 12 columns (weeks)
  const rows: { date: string; count: number; label: string; isFuture: boolean }[][] = []
  for (let d = 0; d < 7; d++) {
    const row: { date: string; count: number; label: string; isFuture: boolean }[] = []
    for (let w = 0; w < 12; w++) {
      const cell = new Date(startDate)
      cell.setDate(startDate.getDate() + w * 7 + d)
      const dateStr = localDayStr(cell)
      row.push({
        date:     dateStr,
        count:    heatmap[dateStr] ?? 0,
        label:    cell.toLocaleDateString('en-IN', { weekday: 'short', month: 'short', day: 'numeric' }),
        isFuture: dateStr > todayStr,
      })
    }
    rows.push(row)
  }
  return rows
}

function heatColor(count: number, isFuture: boolean): string {
  if (isFuture)    return 'var(--border-light)'
  if (count === 0) return 'var(--border)'
  if (count === 1) return 'rgba(13,148,136,0.30)'
  if (count === 2) return 'rgba(13,148,136,0.55)'
  if (count === 3) return 'rgba(13,148,136,0.75)'
  return 'rgba(13,148,136,0.92)'
}

const DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const MEDAL_COLORS = ['#ca8a04', '#94a3b8', '#cd7f32']

export function TeamView({ members: initialMembers, canManage, isAdmin = false, currentUserId, rolePermissions = null }: {
  members: Member[]; canManage: boolean; isAdmin?: boolean; currentUserId: string
  rolePermissions?: RolePermissions | null
}) {
  const router = useRouter()

  const [members, setMembers] = useState<Member[]>(initialMembers)
  const [permPanelMember, setPermPanelMember] = useState<Member | null>(null)

  function handlePermissionsSaved(memberId: string, newOverrides: Record<string, boolean> | null) {
    setMembers(prev => prev.map(m => m.memberId === memberId ? { ...m, permissions: newOverrides } : m))
  }

  const [showInvite,  setShowInvite]  = useState(false)
  const [showBulk,    setShowBulk]    = useState(false)
  const [bulkRows,    setBulkRows]    = useState<InviteRow[]>([{ email: '', role: 'member' }])
  const [bulkSending, setBulkSending] = useState(false)
  const [bulkResults, setBulkResults] = useState<{email:string;ok:boolean;msg:string}[]>([])
  const [invEmail,    setInvEmail]    = useState('')
  const [invRole,     setInvRole]     = useState<'manager'|'member'|'viewer'>('member')
  const [inviting,    setInviting]    = useState(false)
  const [roleEditing, setRoleEditing] = useState<string | null>(null)
  const [roleDropPos, setRoleDropPos] = useState<{ top: number; right: number } | null>(null)
  const [saving,      setSaving]      = useState<string | null>(null)
  const [removingId,  setRemovingId]  = useState<string | null>(null)
  const [removeConfirm, setRemoveConfirm] = useState<string | null>(null)
  const [editingMember, setEditingMember] = useState<Member | null>(null)
  const [editName,      setEditName]      = useState('')
  const [editPhone,     setEditPhone]     = useState('')
  const [editSaving,    setEditSaving]    = useState(false)

  // Both fields arrive seeded from the member, so dirty means changed, not
  // filled -- opening someone's details to read them is not unsaved work.
  const editDirty = !!editingMember && (
    editName  !== editingMember.name ||
    editPhone !== (editingMember.phone_number ?? '')
  )
  const closeEdit = useDismissGuard(editDirty, () => setEditingMember(null))
  useEscapeToClose(!!editingMember, closeEdit)
  const [showHeatmap, setShowHeatmap] = useState(false)

  // ── Leaderboard data ─────────────────────────────────────────────────────
  const ranked = [...members]
    .sort((a, b) => b.done_30d - a.done_30d)
    .slice(0, 3)

  // ── Single invite ──────────────────────────────────────────────────────────
  async function invite(e: React.FormEvent) {
    e.preventDefault()
    if (!invEmail.trim()) return
    setInviting(true)
    // Through the shared helper because a bare `await fetch` REJECTS when the
    // connection drops, which skipped setInviting(false) and left the button
    // saying "Inviting..." for ever with no error. `await res.json()` did the
    // same on a 502, which answers with an HTML page rather than JSON.
    const res = await mutateJson('/api/team', {
      method: 'POST', body: { email: invEmail.trim(), role: invRole },
    })
    setInviting(false)
    if (res.ok) { toast.success('Invite sent!'); setInvEmail(''); setShowInvite(false); router.refresh() }
  }

  // ── Bulk invite ────────────────────────────────────────────────────────────
  function addBulkRow() { setBulkRows(r => [...r, { email: '', role: 'member' }]) }
  function updateBulkRow(i: number, field: keyof InviteRow, value: string) {
    setBulkRows(r => r.map((row, idx) => idx === i ? { ...row, [field]: value } : row))
  }
  function removeBulkRow(i: number) { setBulkRows(r => r.filter((_, idx) => idx !== i)) }

  async function sendBulk() {
    const valid = bulkRows.filter(r => r.email.trim())
    if (!valid.length) { toast.error('Add at least one email'); return }
    setBulkSending(true); setBulkResults([])
    const results: {email:string;ok:boolean;msg:string}[] = []
    for (const row of valid) {
      // Per row, so one unreachable request does not abandon the rest of the
      // list. Before this, a throw on row 3 of 20 skipped rows 4-20 entirely
      // AND stranded the button — the person could not tell who had been
      // invited and who had not.
      try {
        const res = await fetch('/api/team', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: row.email.trim(), role: row.role }),
        })
        const d = await res.json().catch(() => ({}))
        results.push({ email: row.email, ok: res.ok, msg: res.ok ? 'Invited' : (d.error ?? 'Failed') })
      } catch {
        results.push({ email: row.email, ok: false, msg: 'Could not reach the server' })
      }
    }
    setBulkSending(false); setBulkResults(results)
    const succeeded = results.filter(r => r.ok).length
    const failed    = results.filter(r => !r.ok).length
    if (succeeded) toast.success(`${succeeded} invite${succeeded > 1 ? 's' : ''} sent!`)
    if (failed)    toast.error(`${failed} invite${failed > 1 ? 's' : ''} failed`)
    if (!failed) { setBulkRows([{ email: '', role: 'member' }]); setShowBulk(false); router.refresh() }
    else setBulkRows(bulkRows.filter((r, i) => !results[i]?.ok))
  }

  // ── Remove member ──────────────────────────────────────────────────────────
  async function removeMember(userId: string, memberName: string) {
    if (removeConfirm !== userId) {
      setRemoveConfirm(userId)
      setTimeout(() => setRemoveConfirm(c => c === userId ? null : c), 4000)
      return
    }
    setRemoveConfirm(null)
    // Optimistically remove from list
    const snapshot = members.find(m => m.id === userId)
    setMembers(p => p.filter(m => m.id !== userId))
    setRemovingId(userId)
    // The rollback goes to the helper so it runs on a DROPPED CONNECTION too.
    // Written out here it only ran for an error status: a network blip left
    // the person gone from the list and still a member on the server.
    const res = await mutateJson('/api/team', {
      method: 'PATCH', body: { user_id: userId, is_active: false },
    }, { rollback: () => { if (snapshot) setMembers(p => [...p, snapshot]) } })
    setRemovingId(null)
    if (res.ok) { toast.success(`${memberName} removed from the workspace`); router.refresh() }
  }

  // ── Role change ────────────────────────────────────────────────────────────
  async function changeRole(userId: string, newRole: string) {
    if (!userId || userId === 'undefined') { toast.error('Cannot identify member — please refresh and try again.'); return }
    // Optimistically update role
    const prevRole = members.find(m => m.id === userId)?.role
    setMembers(p => p.map(m => m.id === userId ? { ...m, role: newRole } : m))
    setRoleEditing(null); setRoleDropPos(null)
    setSaving(userId)
    // Same reason as removeMember: on a network failure the old code left the
    // new role on screen for ever, so the list claimed a permission change
    // that had not happened.
    const res = await mutateJson('/api/team', {
      method: 'PATCH', body: { user_id: userId, role: newRole },
    }, { rollback: () => {
      if (prevRole) setMembers(p => p.map(m => m.id === userId ? { ...m, role: prevRole } : m))
    } })
    setSaving(null)
    if (res.ok) { toast.success('Role updated'); router.refresh() }
  }

  // ── Edit member info ───────────────────────────────────────────────────────
  function openEditMember(m: Member) { setEditingMember(m); setEditName(m.name); setEditPhone(m.phone_number ?? '') }

  async function saveMemberEdit(e: React.FormEvent) {
    e.preventDefault()
    if (!editingMember || !editName.trim()) return
    // Optimistically apply name/phone changes
    const prevName = editingMember.name; const prevPhone = editingMember.phone_number
    setMembers(p => p.map(m => m.id === editingMember.id ? { ...m, name: editName.trim(), phone_number: editPhone.trim() || null } : m))
    setEditingMember(null)
    setEditSaving(true)
    try {
      const res = await fetch('/api/team', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: editingMember.id, name: editName.trim(), phone_number: editPhone.trim() || null }),
      })
      const d = await res.json().catch(() => ({}))
      if (res.ok) { toast.success('Member info updated'); router.refresh() }
      else {
        // Rollback
        setMembers(p => p.map(m => m.id === editingMember.id ? { ...m, name: prevName, phone_number: prevPhone } : m))
        toast.error(d.error ?? 'Failed to update member')
      }
    } catch {
      // The name was applied optimistically and the dialog already closed, so
      // without this rollback the list showed a new name that was never saved
      // and reverted only on the next refresh.
      setMembers(p => p.map(m => m.id === editingMember.id ? { ...m, name: prevName, phone_number: prevPhone } : m))
      toast.error('Could not reach the server — the change was not saved.')
    } finally {
      setEditSaving(false)
    }
  }

  return (
    <>
    <div className="flex-1 overflow-y-auto p-6" style={{ background: 'var(--surface-subtle)' }}>
      <div className="max-w-3xl mx-auto">

        {/* ── Header ── */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>Team</h1>
            <p className="text-sm mt-1" style={{ color: 'var(--text-muted)' }}>
              {members.length} member{members.length !== 1 ? 's' : ''}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowHeatmap(v => !v)}
              style={{
                display: 'flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 8,
                border: showHeatmap ? '1px solid var(--brand)' : '1px solid var(--border)',
                background: showHeatmap ? 'rgba(13,148,136,0.08)' : 'var(--surface)',
                color: showHeatmap ? 'var(--brand)' : 'var(--text-secondary)',
                fontSize: 12, fontWeight: showHeatmap ? 600 : 400, cursor: 'pointer', fontFamily: 'inherit',
              }}>
              <Activity style={{ width: 13, height: 13 }}/>
              Activity
            </button>
            {canManage && (
              <>
                <button onClick={() => { setShowBulk(false); setShowInvite(v => !v) }} className="btn btn-outline flex items-center gap-2">
                  <Mail className="h-4 w-4" /> Invite member
                </button>
                <button onClick={() => { setShowInvite(false); setShowBulk(v => !v); setBulkResults([]) }} className="btn btn-brand flex items-center gap-2">
                  <UserPlus className="h-4 w-4" /> Invite multiple
                </button>
              </>
            )}
          </div>
        </div>

        {/* ── Leaderboard ── */}
        {members.length >= 2 && (
          <div style={{ marginBottom: 20 }}>
            <p style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase',
              color: 'var(--text-muted)', marginBottom: 10 }}>
              Top performers · last 30 days
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: `repeat(${ranked.length}, 1fr)`, gap: 10 }}>
              {ranked.map((m, i) => {
                const rate    = m.tasks_30d ? Math.round((m.done_30d / m.tasks_30d) * 100) : 100
                const medal   = MEDAL_COLORS[i]
                const isFirst = i === 0
                return (
                  <div key={m.id} style={{
                    borderRadius: 12, padding: '14px 16px',
                    background: isFirst
                      ? 'linear-gradient(135deg,rgba(202,138,4,0.13),rgba(202,138,4,0.05))'
                      : 'var(--surface)',
                    border: `1.5px solid ${isFirst ? 'rgba(202,138,4,0.35)' : 'var(--border)'}`,
                    display: 'flex', flexDirection: 'column', gap: 8,
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 18, lineHeight: 1, flexShrink: 0 }}>
                        {i === 0 ? '🥇' : i === 1 ? '🥈' : '🥉'}
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <p style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)', margin: 0,
                          overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
                          {m.name}
                        </p>
                        <p style={{ fontSize: 10, color: 'var(--text-muted)', margin: 0, textTransform: 'capitalize' }}>{m.role}</p>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 4 }}>
                      <span style={{ fontSize: 28, fontWeight: 800, color: medal, lineHeight: 1 }}>{m.done_30d}</span>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>tasks done</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <div style={{ flex: 1, height: 4, borderRadius: 99, background: 'var(--border-light)' }}>
                        <div style={{ height: '100%', borderRadius: 99, background: medal, width: `${rate}%`, transition: 'width 0.5s ease' }}/>
                      </div>
                      <span style={{ fontSize: 10, fontWeight: 600, color: medal, flexShrink: 0 }}>{rate}%</span>
                    </div>
                    {isFirst && (
                      <div style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4,
                        padding: '3px 8px', borderRadius: 99, alignSelf: 'flex-start',
                        background: 'rgba(202,138,4,0.15)', border: '1px solid rgba(202,138,4,0.3)',
                      }}>
                        <span style={{ fontSize: 9, fontWeight: 700, color: '#b45309', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                          ⭐ Star performer
                        </span>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* ── Productivity heatmaps (toggle) ── */}
        {showHeatmap && members.length > 0 && (
          <div className="card p-5 mb-5">
            <p style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.07em', textTransform: 'uppercase',
              color: 'var(--text-muted)', marginBottom: 14 }}>
              Productivity heatmap · last 12 weeks
            </p>

            {/* Legend */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, marginBottom: 16 }}>
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>Less</span>
              {[0, 1, 2, 3, 4].map(n => (
                <div key={n} style={{ width: 11, height: 11, borderRadius: 2, background: heatColor(n, false) }}/>
              ))}
              <span style={{ fontSize: 10, color: 'var(--text-muted)' }}>More</span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {members.map(m => {
                const weeks = buildHeatmapWeeks(m.heatmap)
                const totalDone = Object.values(m.heatmap).reduce((s, n) => s + n, 0)
                return (
                  <div key={m.id}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                      <div style={{ width: 22, height: 22, borderRadius: '50%', flexShrink: 0,
                        background: ROLE_COLORS[m.role] ?? '#94a3b8', display: 'flex', alignItems: 'center',
                        justifyContent: 'center', color: '#fff', fontSize: 10, fontWeight: 700 }}>
                        {m.name[0]?.toUpperCase()}
                      </div>
                      <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{m.name}</span>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {totalDone > 0 ? `${totalDone} task${totalDone !== 1 ? 's' : ''} completed` : 'No completions'}
                      </span>
                    </div>

                    <div style={{ display: 'flex', gap: 4 }}>
                      {/* Day labels */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 1 }}>
                        {DAY_LABELS.map(label => (
                          <div key={label} style={{ height: 11, fontSize: 8, color: 'var(--text-muted)',
                            display: 'flex', alignItems: 'center', width: 20, flexShrink: 0 }}>
                            {label}
                          </div>
                        ))}
                      </div>
                      {/* Grid: 7 rows × 12 columns */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        {weeks.map((row, rowIdx) => (
                          <div key={rowIdx} style={{ display: 'flex', gap: 2 }}>
                            {row.map(cell => (
                              <div
                                key={cell.date}
                                title={cell.isFuture ? '' : `${cell.label}: ${cell.count} completed`}
                                style={{
                                  width: 11, height: 11, borderRadius: 2,
                                  background: heatColor(cell.count, cell.isFuture),
                                  cursor: cell.isFuture || cell.count === 0 ? 'default' : 'pointer',
                                  flexShrink: 0,
                                }}
                              />
                            ))}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* ── Single invite form ── */}
        {showInvite && (
          <form onSubmit={invite} className="card p-5 mb-6 flex gap-3 items-end flex-wrap">
            <div className="flex-1 min-w-[200px]">
              <label className="block text-xs font-semibold mb-1.5 uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>
                Email address
              </label>
              <input
                type="email" value={invEmail} onChange={e => setInvEmail(e.target.value)}
                placeholder="colleague@company.com" required autoFocus
                className="w-full px-3 py-2 rounded-lg text-sm outline-none transition-all"
                style={{ border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-primary)' }}
                onFocus={e => (e.currentTarget.style.borderColor = 'var(--brand)')}
                onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold mb-1.5 uppercase tracking-wide" style={{ color: 'var(--text-muted)' }}>Role</label>
              <select value={invRole} onChange={e => setInvRole(e.target.value as any)}
                className="px-3 py-2 rounded-lg text-sm outline-none"
                style={{ border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-primary)' }}>
                <option value="manager">Manager</option>
                <option value="member">Member</option>
                <option value="viewer">Viewer</option>
              </select>
            </div>
            <button type="submit" disabled={inviting} className="btn btn-brand flex items-center gap-2 disabled:opacity-50">
              <Mail className="h-4 w-4" /> {inviting ? 'Sending…' : 'Send invite'}
            </button>
            <button type="button" onClick={() => setShowInvite(false)} className="btn btn-outline">Cancel</button>
          </form>
        )}

        {/* ── Bulk invite panel ── */}
        {showBulk && (
          <div className="card p-5 mb-6">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <div>
                <p style={{ fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' }}>Invite multiple members</p>
                <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>Add emails one per row, set their role, then send all at once.</p>
              </div>
              <button onClick={() => { setShowBulk(false); setBulkResults([]) }}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 4 }}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 130px 32px', gap: 8, marginBottom: 6, padding: '0 4px' }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Email</span>
              <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Role</span>
              <span />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              {bulkRows.map((row, i) => {
                const result = bulkResults.find(r => r.email === row.email)
                return (
                  <div key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 130px 32px', gap: 8, alignItems: 'center' }}>
                    <div style={{ position: 'relative' }}>
                      <input
                        type="email" value={row.email}
                        onChange={e => updateBulkRow(i, 'email', e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addBulkRow() } }}
                        placeholder={`email${i + 1}@company.com`}
                        style={{
                          width: '100%', padding: '7px 10px', borderRadius: 8, fontSize: 13, outline: 'none',
                          border: `1px solid ${result ? (result.ok ? '#16a34a' : '#dc2626') : 'var(--border)'}`,
                          background: result ? (result.ok ? 'rgba(22,163,74,0.12)' : 'rgba(220,38,38,0.12)') : 'var(--surface)',
                          color: 'var(--text-primary)', boxSizing: 'border-box',
                        }}
                        onFocus={e => { if (!result) e.currentTarget.style.borderColor = 'var(--brand)' }}
                        onBlur={e => { if (!result) e.currentTarget.style.borderColor = 'var(--border)' }}
                      />
                      {result && (
                        <span style={{ position: 'absolute', right: 8, top: '50%', transform: 'translateY(-50%)',
                          fontSize: 11, fontWeight: 600, color: result.ok ? '#16a34a' : '#dc2626' }}>
                          {result.ok ? '✓ Sent' : result.msg}
                        </span>
                      )}
                    </div>
                    <select value={row.role} onChange={e => updateBulkRow(i, 'role', e.target.value as any)}
                      style={{ padding: '7px 10px', borderRadius: 8, fontSize: 13, outline: 'none', cursor: 'pointer',
                        border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text-primary)', fontFamily: 'inherit' }}>
                      <option value="admin">Admin</option>
                      <option value="manager">Manager</option>
                      <option value="member">Member</option>
                      <option value="viewer">Viewer</option>
                    </select>
                    <button onClick={() => removeBulkRow(i)} disabled={bulkRows.length === 1}
                      style={{ width: 32, height: 32, borderRadius: 8, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', cursor: bulkRows.length === 1 ? 'not-allowed' : 'pointer',
                        display: 'flex', alignItems: 'center', justifyContent: 'center',
                        color: 'var(--text-muted)', opacity: bulkRows.length === 1 ? 0.4 : 1 }}>
                      <X style={{ width: 13, height: 13 }} />
                    </button>
                  </div>
                )
              })}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <button onClick={addBulkRow}
                style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8,
                  border: '1px dashed var(--border)', background: 'transparent', cursor: 'pointer',
                  fontSize: 13, color: 'var(--text-muted)', fontFamily: 'inherit' }}>
                <Plus style={{ width: 14, height: 14 }} /> Add another
              </button>
              <div style={{ display: 'flex', gap: 8 }}>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', alignSelf: 'center' }}>
                  {bulkRows.filter(r => r.email.trim()).length} email{bulkRows.filter(r => r.email.trim()).length !== 1 ? 's' : ''}
                </span>
                <button onClick={sendBulk} disabled={bulkSending || !bulkRows.some(r => r.email.trim())}
                  className="btn btn-brand flex items-center gap-2 disabled:opacity-50">
                  <Send style={{ width: 14, height: 14 }} />
                  {bulkSending ? 'Sending…' : 'Send all invites'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── Members list ── */}
        <div className="card" style={{ overflow: 'visible' }}>
          {members.map((m, i) => {
            const RoleIcon  = ROLE_ICONS[m.role] ?? User
            const rate      = m.tasks_30d ? Math.round((m.done_30d / m.tasks_30d) * 100) : 0
            const isMe      = m.id === currentUserId
            const isOwner   = m.role === 'owner'
            const isSaving  = saving === m.id
            const isEditing = roleEditing === m.id

            return (
              <div key={m.id} className="flex items-center gap-4 px-5 py-4"
                style={{ borderBottom: i < members.length - 1 ? '1px solid var(--border-light)' : 'none' }}>

                {/* Avatar */}
                <div className="h-10 w-10 rounded-full flex items-center justify-center text-white font-bold flex-shrink-0"
                  style={{ background: ROLE_COLORS[m.role] ?? '#94a3b8', fontSize: 15 }}>
                  {m.name?.[0]?.toUpperCase() ?? '?'}
                </div>

                {/* Name + email */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-0.5">
                    <span className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>{m.name}</span>
                    {isMe && <span className="text-xs" style={{ color: 'var(--text-muted)' }}>(you)</span>}
                  </div>
                  <p className="text-xs truncate" style={{ color: 'var(--text-muted)' }}>{m.email}</p>
                </div>

                {/* Task stats */}
                <div className="hidden md:block text-center w-24">
                  <p className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>{m.done_30d}/{m.tasks_30d}</p>
                  {(m.inprog_30d ?? 0) > 0 && (
                    <p className="text-xs font-medium" style={{ color: 'var(--brand)' }}>{m.inprog_30d} in progress</p>
                  )}
                  <p className="text-xs" style={{ color: 'var(--text-muted)' }}>tasks done</p>
                  {m.tasks_30d > 0 && (
                    <div className="h-1 rounded-full mt-1.5 overflow-hidden" style={{ background: 'var(--border-light)' }}>
                      <div className="h-full rounded-full" style={{ width: `${rate}%`, background: 'var(--brand)' }} />
                    </div>
                  )}
                </div>

                {/* Joined date */}
                <div className="hidden md:block text-xs w-20 text-right" style={{ color: 'var(--text-muted)' }}>
                  {fmtDate(m.joined_at)}
                </div>

                {/* Role badge / editable dropdown */}
                <div style={{ flexShrink: 0 }}>
                  {canManage && !isMe && !isOwner ? (
                    <button
                      onClick={e => {
                        if (isEditing) { setRoleEditing(null); setRoleDropPos(null) }
                        else {
                          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                          setRoleDropPos({ top: rect.bottom + 6, right: window.innerWidth - rect.right })
                          setRoleEditing(m.id)
                        }
                      }}
                      disabled={isSaving}
                      title="Click to change role"
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all"
                      style={{
                        border: isEditing ? `1.5px solid ${ROLE_COLORS[m.role]}` : '1.5px dashed var(--border)',
                        color: isSaving ? 'var(--text-muted)' : ROLE_COLORS[m.role],
                        background: isEditing ? `${ROLE_COLORS[m.role]}10` : 'transparent', cursor: 'pointer',
                      }}
                      onMouseEnter={e => { if (!isEditing) { (e.currentTarget as HTMLElement).style.borderColor = ROLE_COLORS[m.role]; (e.currentTarget as HTMLElement).style.background = `${ROLE_COLORS[m.role]}10` } }}
                      onMouseLeave={e => { if (!isEditing) { (e.currentTarget as HTMLElement).style.borderColor = 'var(--border)'; (e.currentTarget as HTMLElement).style.background = 'transparent' } }}
                    >
                      <RoleIcon className="h-3.5 w-3.5" />
                      {isSaving ? 'Saving…' : m.role.charAt(0).toUpperCase() + m.role.slice(1)}
                      <ChevronDown className="h-3 w-3 transition-transform" style={{ color: 'var(--text-muted)', transform: isEditing ? 'rotate(180deg)' : 'rotate(0deg)' }} />
                    </button>
                  ) : (
                    <span className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold"
                      style={{ color: ROLE_COLORS[m.role], background: `${ROLE_COLORS[m.role]}15` }}>
                      <RoleIcon className="h-3.5 w-3.5" />
                      {m.role.charAt(0).toUpperCase() + m.role.slice(1)}
                    </span>
                  )}
                </div>

                {/* Per-user permission overrides (admin only) */}
                {isAdmin && !isMe && !isOwner && (() => {
                  const overrideCount = m.permissions ? Object.keys(m.permissions).length : 0
                  return (
                    <button
                      onClick={() => setPermPanelMember(m)}
                      title="Override individual permissions for this person"
                      style={{
                        display: 'flex', alignItems: 'center', gap: 5, padding: '5px 10px',
                        borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: 'pointer',
                        border: `1px solid ${overrideCount > 0 ? '#d97706' : 'var(--border)'}`,
                        background: overrideCount > 0 ? 'rgba(217,119,6,0.08)' : 'var(--surface-subtle)',
                        color: overrideCount > 0 ? '#b45309' : 'var(--text-muted)',
                        fontFamily: 'inherit', transition: 'all 0.12s', whiteSpace: 'nowrap', flexShrink: 0,
                      }}>
                      <SlidersHorizontal style={{ width: 11, height: 11, flexShrink: 0 }}/>
                      {overrideCount > 0 ? `${overrideCount} override${overrideCount !== 1 ? 's' : ''}` : 'Permissions'}
                    </button>
                  )
                })()}

                {/* Edit member info */}
                {canManage && !isMe && !isOwner && (
                  <div style={{ marginLeft: 4, flexShrink: 0 }}>
                    <button
                      onClick={() => openEditMember(m)}
                      title="Edit member info"
                      style={{ width: 28, height: 28, borderRadius: 7, border: '1px solid var(--border)',
                        background: 'var(--surface-subtle)', cursor: 'pointer', display: 'flex',
                        alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)',
                        transition: 'all 0.15s', flexShrink: 0 }}
                      onMouseEnter={e => {
                        (e.currentTarget as HTMLElement).style.background = 'rgba(37,99,235,0.10)'
                        ;(e.currentTarget as HTMLElement).style.borderColor = 'rgba(37,99,235,0.35)'
                        ;(e.currentTarget as HTMLElement).style.color = '#2563eb'
                      }}
                      onMouseLeave={e => {
                        (e.currentTarget as HTMLElement).style.background = 'var(--surface-subtle)'
                        ;(e.currentTarget as HTMLElement).style.borderColor = 'var(--border)'
                        ;(e.currentTarget as HTMLElement).style.color = 'var(--text-muted)'
                      }}>
                      <Pencil style={{ width: 12, height: 12 }} />
                    </button>
                  </div>
                )}

                {/* Remove member */}
                {canManage && !isMe && !isOwner && (
                  <div style={{ marginLeft: 8, flexShrink: 0 }}>
                    {removeConfirm === m.id ? (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 11, color: '#dc2626', fontWeight: 500 }}>Remove?</span>
                        <button
                          onClick={() => removeMember(m.id, m.name)}
                          disabled={removingId === m.id}
                          style={{ fontSize: 11, padding: '3px 10px', borderRadius: 6, border: 'none',
                            background: '#dc2626', color: '#fff', cursor: 'pointer', fontFamily: 'inherit', fontWeight: 600 }}>
                          {removingId === m.id ? '…' : 'Yes, remove'}
                        </button>
                        <button onClick={() => setRemoveConfirm(null)}
                          style={{ fontSize: 11, padding: '3px 8px', borderRadius: 6,
                            border: '1px solid var(--border)', background: 'var(--surface)',
                            color: 'var(--text-muted)', cursor: 'pointer', fontFamily: 'inherit' }}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => removeMember(m.id, m.name)}
                        title="Remove member"
                        style={{ width: 28, height: 28, borderRadius: 7, border: '1px solid var(--border)',
                          background: 'var(--surface-subtle)', cursor: 'pointer', display: 'flex',
                          alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)',
                          transition: 'all 0.15s', flexShrink: 0 }}
                        onMouseEnter={e => {
                          (e.currentTarget as HTMLElement).style.background = 'rgba(220,38,38,0.10)'
                          ;(e.currentTarget as HTMLElement).style.borderColor = 'rgba(220,38,38,0.35)'
                          ;(e.currentTarget as HTMLElement).style.color = '#dc2626'
                        }}
                        onMouseLeave={e => {
                          (e.currentTarget as HTMLElement).style.background = 'var(--surface-subtle)'
                          ;(e.currentTarget as HTMLElement).style.borderColor = 'var(--border)'
                          ;(e.currentTarget as HTMLElement).style.color = 'var(--text-muted)'
                        }}>
                        <svg width="13" height="13" viewBox="0 0 14 14" fill="none">
                          <path d="M9.5 3.5L7 6M7 6L4.5 3.5M7 6L4.5 8.5M7 6L9.5 8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                          <circle cx="7" cy="7" r="5.5" stroke="currentColor" strokeWidth="1.2"/>
                        </svg>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {/* ── Edit member modal ── */}
        {editingMember && (
          <div style={{
            position: 'fixed', inset: 0, zIndex: 1000,
            background: 'rgba(0,0,0,0.4)', backdropFilter: 'blur(2px)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}
            onClick={() => !editSaving && closeEdit()}>
            <div onClick={e => e.stopPropagation()}
              style={{
                background: 'var(--surface)', borderRadius: 14,
                boxShadow: '0 20px 60px rgba(0,0,0,0.22)',
                padding: '28px 28px 22px', width: 420, maxWidth: '92vw',
                border: '1px solid var(--border)',
              }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 20 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <div style={{ width: 36, height: 36, borderRadius: '50%', background: ROLE_COLORS[editingMember.role] ?? '#94a3b8',
                    display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: 14 }}>
                    {editingMember.name?.[0]?.toUpperCase() ?? '?'}
                  </div>
                  <div>
                    <p style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>Edit member</p>
                    <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: 0 }}>{editingMember.email}</p>
                  </div>
                </div>
                <button onClick={() => setEditingMember(null)} disabled={editSaving}
                  style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 4 }}>
                  <X className="h-4 w-4" />
                </button>
              </div>
              <form onSubmit={saveMemberEdit} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, textTransform: 'uppercase',
                    letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 6 }}>Full name</label>
                  <input
                    type="text" value={editName} onChange={e => setEditName(e.target.value)}
                    required autoFocus placeholder="e.g. Ravi Kumar"
                    style={{ width: '100%', padding: '8px 12px', borderRadius: 8, fontSize: 13, outline: 'none',
                      border: '1px solid var(--border)', background: 'var(--surface)',
                      color: 'var(--text-primary)', boxSizing: 'border-box' }}
                    onFocus={e => (e.currentTarget.style.borderColor = 'var(--brand)')}
                    onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: 11, fontWeight: 600, textTransform: 'uppercase',
                    letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 6 }}>
                    Phone number <span style={{ fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>(optional)</span>
                  </label>
                  <input
                    type="tel" value={editPhone} onChange={e => setEditPhone(e.target.value)}
                    placeholder="e.g. +91 98765 43210"
                    style={{ width: '100%', padding: '8px 12px', borderRadius: 8, fontSize: 13, outline: 'none',
                      border: '1px solid var(--border)', background: 'var(--surface)',
                      color: 'var(--text-primary)', boxSizing: 'border-box' }}
                    onFocus={e => (e.currentTarget.style.borderColor = 'var(--brand)')}
                    onBlur={e => (e.currentTarget.style.borderColor = 'var(--border)')}
                  />
                </div>
                <div style={{ height: 1, background: 'var(--border)', margin: '4px 0' }} />
                <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button type="button" onClick={() => setEditingMember(null)} disabled={editSaving}
                    style={{ padding: '8px 16px', borderRadius: 8, border: '1px solid var(--border)',
                      background: 'transparent', color: 'var(--text-secondary)', fontSize: 13,
                      fontWeight: 500, cursor: 'pointer', fontFamily: 'inherit', opacity: editSaving ? 0.5 : 1 }}>
                    Cancel
                  </button>
                  <button type="submit" disabled={editSaving || !editName.trim()}
                    style={{ padding: '8px 18px', borderRadius: 8, border: 'none',
                      background: 'var(--brand)', color: '#fff', fontSize: 13, fontWeight: 600,
                      cursor: editSaving ? 'not-allowed' : 'pointer', fontFamily: 'inherit',
                      display: 'flex', alignItems: 'center', gap: 6,
                      opacity: editSaving || !editName.trim() ? 0.6 : 1 }}>
                    {editSaving ? 'Saving…' : 'Save changes'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {members.length === 0 && (
          <div style={{ textAlign: 'center', padding: '40px 24px', color: 'var(--text-muted)', fontSize: 13 }}>
            No team members yet. Invite your colleagues above.
          </div>
        )}

      </div>
    </div>

    {permPanelMember && (
      <UserPermissionsPanel
        memberId={permPanelMember.memberId}
        memberName={permPanelMember.name}
        memberRole={permPanelMember.role}
        savedOverrides={permPanelMember.permissions}
        rolePermissions={rolePermissions}
        onClose={() => setPermPanelMember(null)}
        onSaved={newOverrides => handlePermissionsSaved(permPanelMember.memberId, newOverrides)}
      />
    )}

    {/* Role dropdown — portal-rendered so it's never clipped by overflow-y:auto */}
    {roleEditing && roleDropPos && createPortal(
      <>
        <div
          style={{ position: 'fixed', inset: 0, zIndex: 9100 }}
          onMouseDown={() => { setRoleEditing(null); setRoleDropPos(null) }}
        />
        <div
          onMouseDown={e => e.stopPropagation()}
          style={{
            position: 'fixed', top: roleDropPos.top, right: roleDropPos.right,
            borderRadius: 14, padding: '4px 0', minWidth: 260,
            background: 'var(--surface)', border: '1px solid var(--border)',
            boxShadow: '0 20px 48px rgba(0,0,0,0.22)', zIndex: 9101,
          }}>
          <p className="px-4 pb-2 pt-1.5 text-xs font-bold uppercase tracking-widest"
            style={{ color: 'var(--text-muted)', borderBottom: '1px solid var(--border-light)' }}>
            Change role
          </p>
          {ROLES.map(r => {
            const Icon     = ROLE_ICONS[r] ?? User
            const isCurrent = r === members.find(m => m.id === roleEditing)?.role
            return (
              <button key={r} onClick={() => changeRole(roleEditing, r)}
                className="w-full flex items-start gap-3 px-4 py-3 transition-colors text-left"
                style={{ background: isCurrent ? `${ROLE_COLORS[r]}10` : 'transparent', borderBottom: '1px solid var(--border-light)' }}
                onMouseEnter={e => { if (!isCurrent) (e.currentTarget as HTMLElement).style.background = 'var(--surface-subtle)' }}
                onMouseLeave={e => { if (!isCurrent) (e.currentTarget as HTMLElement).style.background = isCurrent ? `${ROLE_COLORS[r]}10` : 'transparent' }}
              >
                <Icon className="h-4 w-4 mt-0.5 flex-shrink-0" style={{ color: ROLE_COLORS[r] }} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-sm font-semibold" style={{ color: isCurrent ? ROLE_COLORS[r] : 'var(--text-primary)' }}>
                      {r.charAt(0).toUpperCase() + r.slice(1)}
                    </span>
                    {isCurrent && <Check className="h-3.5 w-3.5" style={{ color: ROLE_COLORS[r] }} />}
                  </div>
                  <p style={{ color: 'var(--text-muted)', fontSize: 11, lineHeight: 1.4, marginTop: 1 }}>
                    {ROLE_DESC[r]}
                  </p>
                </div>
              </button>
            )
          })}
        </div>
      </>,
      document.body
    )}
    </>
  )
}
