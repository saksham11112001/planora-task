/**
 * Decide what the model is allowed to see before it sees anything.
 *
 * WHY THIS IS NOT "SEND THE ORG AND LET THE MODEL SORT IT OUT"
 * -----------------------------------------------------------
 * A working firm has thousands of clients. Sending all of them costs real
 * money on every keystroke-initiated request, and — the part that actually
 * bites — it makes the answer worse. Asked to pick "Sharma" out of two
 * thousand names, a model will confidently pick a Sharma. Asked to pick out
 * of the three that genuinely resemble what the person typed, it picks the
 * right one or admits it cannot tell. Narrowing the candidate list is an
 * accuracy measure first and a cost measure second.
 *
 * So this module does the matching that does not need a model: plain token
 * overlap between what the person typed and the names on file. What survives
 * is small, relevant, and — because `parseToolCall` only accepts ids that
 * appear here — also the complete set of things the assistant can touch this
 * turn. A client that was never shown cannot be written to by mistake.
 *
 * Pure and synchronous. The caller does the database work and hands the rows
 * in; that keeps the interesting logic testable without a database.
 */

/** Words that match everything and therefore distinguish nothing. */
const STOPWORDS = new Set([
  'a','an','and','are','as','at','be','by','can','could','did','do','does','for','from',
  'get','give','go','had','has','have','he','her','him','his','how','i','if','in','into',
  'is','it','its','just','like','make','me','my','need','new','not','of','on','or','our',
  'out','please','put','set','she','should','show','so','some','take','that','the','their',
  'them','then','there','these','they','this','to','up','us','want','was','we','were','what',
  'when','which','who','will','with','would','you','your',
  // Domain words that appear in nearly every client name in this product and
  // would therefore match every client in the book.
  'ltd','limited','pvt','private','llp','inc','co','company','and','associates','assoc',
  'enterprises','enterprise','industries','traders','trading','group','firm','sons','bros',
])

/** Tokens shorter than this are too weak to match on their own. */
const MIN_TOKEN = 3

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean)
}

/** Prompt tokens worth matching against. Stopwords and noise removed. */
export function promptTokens(prompt: string): Set<string> {
  return new Set(tokenize(prompt).filter((t) => t.length >= MIN_TOKEN && !STOPWORDS.has(t)))
}

export interface NamedRow { id: string; name: string }

/**
 * How strongly one row's name answers to what the person typed.
 * 0 means no, and no is the common and correct answer.
 */
export function scoreName(name: string, tokens: Set<string>, prompt: string): number {
  if (!name) return 0
  const lowerPrompt = prompt.toLowerCase()
  const lowerName = name.toLowerCase().trim()

  // The whole name appearing verbatim is as certain as this gets, and it
  // beats token overlap because it survives names made entirely of
  // stopword-ish parts ("The Sons Co").
  if (lowerName.length >= MIN_TOKEN && lowerPrompt.includes(lowerName)) return 100

  const nameTokens = tokenize(name).filter((t) => t.length >= MIN_TOKEN && !STOPWORDS.has(t))
  if (!nameTokens.length) return 0

  let hits = 0
  for (const t of nameTokens) if (tokens.has(t)) hits++
  if (!hits) return 0

  // Matching two of a two-token name is far stronger evidence than matching
  // two of a nine-token one, so score on the share matched, not the count.
  return Math.round((hits / nameTokens.length) * 90) + hits
}

export interface SelectOptions {
  /** Most clients to pass through. Beyond this the list stops being a shortlist. */
  maxClients?: number
  maxTasks?: number
  maxMembers?: number
  /**
   * Members are few and are referred to by first name, nickname or "me", so
   * below this count they all go through unfiltered — the match would do more
   * harm than good. Above it, they are filtered like anything else.
   */
  membersAlwaysBelow?: number
}

export interface OrgContext {
  clients?: NamedRow[]
  members?: NamedRow[]
  tasks?: NamedRow[]
}

export interface SelectedContext {
  clients: NamedRow[]
  members: NamedRow[]
  tasks: NamedRow[]
  /** Exactly what the model saw — the only ids `parseToolCall` will accept. */
  known: { clients: Set<string>; members: Set<string>; tasks: Set<string> }
  /** Name lookups for the confirmation sentence, so the user reads names. */
  names: { clients: Record<string, string>; members: Record<string, string>; tasks: Record<string, string> }
  /** True when a list was cut short, so the caller can say "showing the closest". */
  truncated: { clients: boolean; tasks: boolean; members: boolean }
}

function pick(rows: NamedRow[], tokens: Set<string>, prompt: string, max: number):
  { kept: NamedRow[]; truncated: boolean } {
  const scored: Array<{ row: NamedRow; score: number }> = []
  for (const row of rows) {
    const score = scoreName(row.name, tokens, prompt)
    if (score > 0) scored.push({ row, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return { kept: scored.slice(0, max).map((s) => s.row), truncated: scored.length > max }
}

export function selectContext(
  prompt: string,
  ctx: OrgContext,
  opts: SelectOptions = {},
): SelectedContext {
  const maxClients = opts.maxClients ?? 25
  const maxTasks   = opts.maxTasks ?? 25
  const maxMembers = opts.maxMembers ?? 50
  const alwaysBelow = opts.membersAlwaysBelow ?? 40

  const tokens = promptTokens(prompt)
  const allMembers = ctx.members ?? []

  const clientPick = pick(ctx.clients ?? [], tokens, prompt, maxClients)
  const taskPick   = pick(ctx.tasks ?? [], tokens, prompt, maxTasks)
  const memberPick = allMembers.length <= alwaysBelow
    ? { kept: allMembers.slice(0, maxMembers), truncated: allMembers.length > maxMembers }
    : pick(allMembers, tokens, prompt, maxMembers)

  const names = { clients: {} as Record<string, string>, members: {} as Record<string, string>, tasks: {} as Record<string, string> }
  for (const c of clientPick.kept) names.clients[c.id] = c.name
  for (const m of memberPick.kept) names.members[m.id] = m.name
  for (const t of taskPick.kept)   names.tasks[t.id]   = t.name

  return {
    clients: clientPick.kept,
    members: memberPick.kept,
    tasks: taskPick.kept,
    known: {
      clients: new Set(clientPick.kept.map((r) => r.id)),
      members: new Set(memberPick.kept.map((r) => r.id)),
      tasks:   new Set(taskPick.kept.map((r) => r.id)),
    },
    names,
    truncated: { clients: clientPick.truncated, tasks: taskPick.truncated, members: memberPick.truncated },
  }
}

/**
 * Render the shortlist for the model.
 *
 * Deliberately terse — this is the bulk of the per-request token cost, and a
 * JSON blob with repeated keys would roughly double it for no gain.
 */
export function renderContext(sel: SelectedContext, opts: { today: string; currentUserId: string; currentUserName: string }): string {
  const lines: string[] = []
  lines.push(`Today is ${opts.today} (Asia/Kolkata).`)
  lines.push(`The person asking is ${opts.currentUserName} (id ${opts.currentUserId}). "me", "my" and "mine" mean them.`)

  const block = (label: string, rows: NamedRow[], truncated: boolean) => {
    if (!rows.length) {
      lines.push(`\n${label}: none matched what they typed. Do not guess an id — leave the field out, or ask.`)
      return
    }
    lines.push(`\n${label}:`)
    for (const r of rows) lines.push(`  ${r.id}  ${r.name}`)
    if (truncated) lines.push('  (more exist — if none of these is clearly right, ask rather than pick)')
  }

  block('Clients that may match', sel.clients, sel.truncated.clients)
  block('People in this firm', sel.members, sel.truncated.members)
  block('Tasks that may match', sel.tasks, sel.truncated.tasks)
  return lines.join('\n')
}
