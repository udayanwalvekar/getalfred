// His other AI agents on this Mac: the Claude Code, Codex and Antigravity sessions he runs in his terminals (and in
// the apps, where they write the same records), and the A2A agents he connected (src/lib/a2a.ts: those come from
// the bridge, not from files). Read-only: nothing here starts, stops or types into a session.
//
//  - Claude Code keeps one small file per running session in ~/.claude/sessions/<pid>.json (name, folder,
//    busy / idle / waiting, since when) and the conversation in ~/.claude/projects/<folder>/<session>.jsonl.
//    Measured on Claude Code 2.1.332. A message TO one goes through Claude Code's own cross-session messaging
//    (the session's SendMessage tool, by the name listed here), never through these files.
//  - Codex keeps each conversation in ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (its first line says the
//    folder and what started it; task_started / task_complete / approval requests follow). Measured on Codex
//    CLI 0.172.0. A message to one goes through `codex queue --thread <id> --message <text>` (Codex's own
//    command); the session picks it up at its next turn.
//  - Antigravity CLI (`agy`: Google's agent for the terminal, on Gemini; Gemini CLI's own users on Google's
//    consumer plans moved to it in June 2026) keeps one summary row per conversation in
//    ~/.gemini/antigravity-cli/conversation_summaries.db (SQLite; opened read-only): its folder (workspace_uris),
//    CASCADE_RUN_STATUS_RUNNING or _IDLE, a title or the first ask, times. An agy that has a conversation open
//    holds presence/<conversation id>.lock open (what `agy conversations list` shows as "active"). Measured on agy
//    1.5.20. Only conversations open in an agy he runs are listed: not `agy -p` runs other tools start, not
//    subagents. No "waits for you": the summary has no such state. Antigravity has no way to take a message from
//    outside while one is open (no A2A card, no outside command; its Remote Control goes through Google's servers
//    and a browser), so a message to one is typed into the Terminal.app tab it runs in (src/lib/terminal-tab.ts).
//  - Gemini CLI and Cursor's CLI (cursor-agent): no session records Alfred can read, so they are found by their
//    process, in front of a terminal; listed as "open in Terminal" (no working / idle), and reached the same way,
//    by typing into their tab. Cursor's app (the editor) has no supported way for another program to list or
//    message its chats, so it is not here. Gemini CLI's own A2A server, when someone runs it, needs a token, so
//    it is not reached as an A2A agent either.

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { type Run, cliOf, cwdsOf, inFront, progName, psRecent, run as runProcess } from './terminal-tab.ts'

export type AgentState = 'working' | 'idle' | 'waiting'
export type AgentKind = 'claude' | 'codex' | 'antigravity' | 'gemini' | 'cursor' | 'a2a'
export type Agent = {
  kind: AgentKind
  /**
   * what he calls it, and what a message is addressed to (Claude: the session name; Codex: "Codex <folder>";
   * Antigravity: "Antigravity <folder>"; A2A: the name it was connected under)
   */
  name: string
  /** Claude: the session name for SendMessage; Codex: the thread id for `codex queue`; Antigravity: the conversation id; A2A: its card's address */
  address: string
  /** a stable key across ticks (session id / thread id) */
  key: string
  cwd: string
  folder: string
  state: AgentState
  waitingFor?: string
  /** ms: when it entered this state */
  since: number
  /** started from an app (Claude desktop, Codex app) rather than a terminal */
  app: boolean
  lastAsk?: string
  lastSaid?: string
  /** Codex: its whole last answer (the A2A address passes it back as the task's result) */
  lastSaidFull?: string
  /** Codex: when the last user message and the last finished turn were (ms) */
  lastAskAt?: number
  lastDoneAt?: number
  /** Codex: when the turn that just finished started (ms) */
  turnStartedAt?: number
  /** Codex: how many turns have finished in this session (a new one = it just finished) */
  turnsDone?: number
  /** Codex: how many approval requests it has made (a new one = it waits for him) */
  approvals?: number
  /** A2A: its card did not answer just now */
  down?: boolean
  /** Antigravity, Gemini CLI, Cursor: its process (a message to it is typed into the Terminal tab that process is in front of) */
  pid?: number
  /** false = we can't see whether it works or waits (Gemini CLI, Cursor: listed as open in Terminal) */
  stateKnown?: boolean
}

export type AgentSources = {
  /** look nowhere (a bridge given no sources: tests, sandboxes); the real bridge passes its own */
  none?: boolean
  claudeDir?: string
  codexDir?: string
  now?: number
  /** is this process still running? */
  alive?: (pid: number) => boolean
  /** folders of the assistant's own session: never listed (it is the one he is talking to) */
  selfCwds?: string[]
  /** Codex sessions touched this long ago or less are listed */
  codexWindowMs?: number
  /**
   * Antigravity CLI's folder (default ~/.gemini/antigravity-cli). null = never look. Sources pointed at made-up
   * Claude or Codex folders (tests, the sim) never fall back to the real Antigravity folder either.
   */
  antigravityDir?: string | null
  /** which Antigravity conversations an agy process has open right now, and whether that agy is a headless run (tests replace it) */
  antigravityOpen?: (dir: string) => Map<string, AgyOpen>
  /** Gemini CLI and Cursor CLI processes in front of a terminal (tests replace it; made-up folders = none) */
  terminalClis?: () => Agent[]
}
export type AgyOpen = { headless: boolean; app: boolean; pid: number }

const TAIL_BYTES = 256 * 1024

function tail(path: string, bytes = TAIL_BYTES): string {
  try {
    const st = statSync(path)
    const len = Math.min(st.size, bytes)
    const buf = Buffer.alloc(len)
    const fd = openSync(path, 'r')
    try { readSync(fd, buf, 0, len, st.size - len) } finally { closeSync(fd) }
    const text = buf.toString('utf8')
    return st.size > len ? text.slice(text.indexOf('\n') + 1) : text
  } catch { return '' }
}

function head(path: string, bytes = 64 * 1024): string {
  try {
    const fd = openSync(path, 'r')
    const buf = Buffer.alloc(bytes)
    let n = 0
    try { n = readSync(fd, buf, 0, bytes, 0) } finally { closeSync(fd) }
    return buf.subarray(0, n).toString('utf8')
  } catch { return '' }
}

const lines = (text: string) => text.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)

/** One line of what someone wrote: no newlines, no tags, cut at n characters. */
export function oneLine(s: string | undefined, n = 60): string | undefined {
  if (!s) return undefined
  // no tags, and no Markdown marks: on WhatsApp "**0.17 ms**" would show its stars
  const t = s.replace(/<[^>]{1,80}>/g, ' ').replace(/\*\*|__|`+|^#+\s*/gm, '').replace(/\s+/g, ' ').trim()
  if (!t) return undefined
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t
}

function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = content.filter((c: any) => c?.type === 'text' && typeof c.text === 'string').map((c: any) => c.text)
    return parts.length ? parts.join(' ') : undefined
  }
  return undefined
}

/** Claude Code's folder name for a working folder: every character that is not a letter or digit becomes "-". */
export const projectSlug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-')

/** The last thing he asked and the last thing it said, from a Claude Code conversation file. */
export function claudeTranscriptSummary(path: string): { lastAsk?: string; lastSaid?: string } {
  const out: { lastAsk?: string; lastSaid?: string } = {}
  for (const e of lines(tail(path))) {
    if (e.type === 'user' && !e.isMeta && !e.isSidechain) {
      const t = textOf(e.message?.content)
      // tool results and command echoes are not his words
      if (t && !/^\s*<(command-|local-command|system-reminder|cross-session|channel)/.test(t) && !t.startsWith('[Request interrupted')) out.lastAsk = t
    } else if (e.type === 'assistant' && !e.isSidechain) {
      const t = textOf(e.message?.content)
      if (t) out.lastSaid = t
    }
  }
  return { lastAsk: oneLine(out.lastAsk), lastSaid: oneLine(out.lastSaid, 90) }
}

export function claudeAgents(o: AgentSources = {}): Agent[] {
  const dir = o.claudeDir ?? join(homedir(), '.claude')
  const sessions = join(dir, 'sessions')
  if (!existsSync(sessions)) return []
  const alive = o.alive ?? ((pid: number) => { try { process.kill(pid, 0); return true } catch (e: any) { return e?.code === 'EPERM' } })
  const self = new Set((o.selfCwds ?? []).filter(Boolean))
  const out: Agent[] = []
  for (const f of readdirSync(sessions)) {
    if (!f.endsWith('.json')) continue
    let s: any
    try { s = JSON.parse(readFileSync(join(sessions, f), 'utf8')) } catch { continue }
    if (!s || typeof s.pid !== 'number' || !s.sessionId || !alive(s.pid)) continue
    const cwd = String(s.cwd ?? '')
    if (self.has(cwd)) continue
    // `claude -p` runs other programs start (this assistant's own quick talker among them) are not sessions he talks to
    if (s.entrypoint === 'sdk-cli' || /^(\/private)?\/(var\/folders|tmp)\//.test(cwd) && s.nameSource !== 'user') continue
    const status = String(s.status ?? 'idle')
    const state: AgentState = status === 'busy' ? 'working' : status === 'waiting' || status === 'blocked' ? 'waiting' : 'idle'
    const tr = join(dir, 'projects', projectSlug(cwd), `${s.sessionId}.jsonl`)
    const sum = existsSync(tr) ? claudeTranscriptSummary(tr) : {}
    const name = String(s.name || basename(cwd) || `claude-${s.pid}`)
    out.push({
      kind: 'claude', name, address: name, key: `claude:${s.sessionId}`, cwd, folder: basename(cwd) || cwd, state,
      waitingFor: typeof s.waitingFor === 'string' ? s.waitingFor : undefined,
      since: Number(s.statusUpdatedAt ?? s.updatedAt ?? s.startedAt ?? 0) || 0,
      app: !!s.entrypoint && s.entrypoint !== 'cli', ...sum,
    })
  }
  return out.sort((a, b) => b.since - a.since)
}

/** Every rollout file under ~/.codex/sessions touched within the window (the folders are by day). */
function recentRollouts(root: string, sinceMs: number): string[] {
  const out: string[] = []
  const walk = (d: string, depth: number) => {
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(d, e.name)
      if (e.isDirectory() && depth > 0) walk(p, depth - 1)
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try { if (statSync(p).mtimeMs >= sinceMs) out.push(p) } catch { /* gone */ }
      }
    }
  }
  walk(root, 3)
  return out
}

export function codexAgents(o: AgentSources = {}): Agent[] {
  const root = join(o.codexDir ?? join(homedir(), '.codex'), 'sessions')
  if (!existsSync(root)) return []
  const now = o.now ?? Date.now()
  const window = o.codexWindowMs ?? 3 * 3600_000
  const self = new Set((o.selfCwds ?? []).filter(Boolean))
  const out: Agent[] = []
  for (const p of recentRollouts(root, now - window)) {
    const meta = lines(head(p).split('\n')[0] ?? '')[0]
    const m = meta?.type === 'session_meta' ? meta.payload ?? {} : null
    if (!m?.id) continue
    // runs another tool started (codex exec) are not sessions he talks to
    if (m.originator === 'codex_exec' || m.source === 'exec') continue
    const cwd = String(m.cwd ?? '')
    if (self.has(cwd)) continue
    let lastStart = 0, lastDone = 0, lastApproval = 0, turnsDone = 0, approvals = 0, turnStartedAt = 0, lastAskAt = 0
    let lastAsk: string | undefined, lastSaid: string | undefined
    for (const e of lines(tail(p))) {
      const t = Date.parse(e.timestamp ?? '') || 0
      const pl = e.payload ?? {}
      if (e.type !== 'event_msg') continue
      if (pl.type === 'task_started') { lastStart = t; turnStartedAt = t }
      else if (pl.type === 'task_complete') { lastDone = t; turnsDone++; if (pl.last_agent_message) lastSaid = pl.last_agent_message }
      else if (pl.type === 'user_message' && typeof pl.message === 'string') { lastAsk = pl.message; lastAskAt = t }
      else if (pl.type === 'agent_message' && typeof pl.message === 'string') lastSaid = pl.message
      else if (/approval_request$/.test(String(pl.type))) { lastApproval = t; approvals++ }
    }
    let mtime: number
    try { mtime = statSync(p).mtimeMs } catch { continue } // deleted while we looked
    let state: AgentState = 'idle', since = lastDone || mtime
    if (lastApproval > Math.max(lastDone, lastStart - 1) && lastApproval >= lastStart) { state = 'waiting'; since = lastApproval }
    else if (lastStart > lastDone && now - mtime < 10 * 60_000) { state = 'working'; since = lastStart }
    const folder = basename(cwd) || cwd
    out.push({
      kind: 'codex', name: `Codex ${folder}`, address: String(m.id), key: `codex:${m.id}`, cwd, folder, state, since,
      app: /desktop|app/i.test(String(m.originator ?? '')) || m.source === 'vscode',
      lastAsk: oneLine(lastAsk), lastSaid: oneLine(lastSaid, 90), lastSaidFull: lastSaid?.slice(0, 4000), lastAskAt, lastDoneAt: lastDone, turnStartedAt, turnsDone, approvals,
      waitingFor: state === 'waiting' ? 'your OK' : undefined,
    })
  }
  return out.sort((a, b) => b.since - a.since)
}

/** Is this agy command line a run with no person at it (`agy -p ...`, stream-json input)? */
export function agyHeadless(args: string): boolean {
  return /(?:^|\s)(?:-p|--print|--prompt)(?:=|\s|$)|(?:^|\s)--input-format(?:=|\s)/.test(args)
}

/**
 * The conversations agy processes have open right now: every running `agy`, its command line, and the
 * presence/<id>.lock it holds open (ps and lsof; read-only, about 100 ms). Nothing found = an empty map.
 */
export function antigravityOpenNow(dir: string, r: Run = runProcess): Map<string, AgyOpen> {
  const out = new Map<string, AgyOpen>()
  const how = new Map<number, AgyOpen>()
  for (const p of psRecent(r)) {
    if (progName(p.comm) !== 'agy') continue
    // `agy acp`: an editor (Zed, JetBrains) runs it for a person, so it counts as theirs, from an app
    const acp = /^\S*agy\s+acp(?:\s|$)/.test(p.args)
    how.set(p.pid, { headless: !acp && agyHeadless(p.args), app: acp, pid: p.pid })
  }
  if (!how.size) return out
  const lockDir = join(dir, 'presence') + '/'
  let pid = 0
  // only the presence folder, no name lookups: fast, and nothing waits on DNS
  for (const line of r('/usr/sbin/lsof', ['-n', '-P', '-a', '-p', [...how.keys()].join(','), '+d', join(dir, 'presence'), '-Fpn']).stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && line.startsWith(lockDir, 1)) {
      const id = line.slice(1 + lockDir.length).match(/^([0-9a-f-]{36})\.lock$/)?.[1]
      const h = how.get(pid)
      // the one he runs wins over a headless run on the same conversation
      if (id && h && !(out.get(id) && !out.get(id)!.headless)) out.set(id, h)
    }
  }
  return out
}

/** Gemini CLI and Cursor's CLI in front of a terminal, one per terminal. */
export function terminalCliAgents(o: AgentSources = {}, r: Run = runProcess): Agent[] {
  if (o.terminalClis) return o.terminalClis()
  if (o.claudeDir !== undefined || o.codexDir !== undefined || o.antigravityDir !== undefined) return []
  const found = new Map<string, { pid: number; kind: 'gemini' | 'cursor' }>()
  for (const p of psRecent(r)) {
    const kind = cliOf(p)
    if (kind && inFront(p) && !found.has(p.tty)) found.set(p.tty, { pid: p.pid, kind })
  }
  if (!found.size) return []
  const cwds = cwdsOf([...found.values()].map(x => x.pid), r)
  const self = new Set((o.selfCwds ?? []).filter(Boolean))
  const out: Agent[] = []
  for (const [tty, { pid, kind }] of found) {
    const cwd = cwds.get(pid) ?? ''
    if (self.has(cwd)) continue
    const folder = basename(cwd) || tty
    out.push({
      kind, name: `${kind === 'gemini' ? 'Gemini CLI' : 'Cursor'} ${folder}`, address: String(pid), key: `${kind}:${tty}:${pid}`, cwd, folder,
      state: 'idle', since: 0, app: false, pid, stateKnown: false,
    })
  }
  return out
}

/** "2026-11-29 23:17:13.349481+00:00" (Antigravity's times) -> ms; 0 when unreadable */
const agyTime = (s: unknown) => (typeof s === 'string' && Date.parse(s.replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1'))) || 0

export function antigravityAgents(o: AgentSources = {}): Agent[] {
  const dir = o.antigravityDir !== undefined ? o.antigravityDir
    : o.claudeDir !== undefined || o.codexDir !== undefined ? null : join(homedir(), '.gemini', 'antigravity-cli')
  if (!dir) return []
  const dbPath = join(dir, 'conversation_summaries.db')
  if (!existsSync(dbPath)) return []
  const open = (o.antigravityOpen ?? antigravityOpenNow)(dir)
  const ids = [...open].filter(([, v]) => !v.headless).map(([id]) => id)
  if (!ids.length) return []
  let rows: any[] = []
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 })
    rows = db.prepare(`SELECT conversation_id, title, preview, last_modified_time, last_user_input_time, workspace_uris, status, parent_conversation_id, killed
      FROM conversation_summaries WHERE conversation_id IN (${ids.map(() => '?').join(',')})`).all(...ids) as any[]
  } catch { return [] } finally { try { db?.close() } catch { /* closed */ } }
  const self = new Set((o.selfCwds ?? []).filter(Boolean))
  const out: Agent[] = []
  for (const r of rows) {
    if (r.parent_conversation_id || Number(r.killed)) continue
    let cwd = ''
    try { const u = JSON.parse(String(r.workspace_uris ?? '[]'))[0]; cwd = typeof u === 'string' && u.startsWith('file:') ? fileURLToPath(u) : '' } catch { /* no folder */ }
    if (self.has(cwd)) continue
    const working = /RUNNING|BUSY|CANCELING/.test(String(r.status ?? ''))
    const folder = basename(cwd) || 'Antigravity'
    const id = String(r.conversation_id)
    out.push({
      kind: 'antigravity', name: cwd ? `Antigravity ${folder}` : 'Antigravity', address: id, key: `antigravity:${id}`, cwd, folder,
      state: working ? 'working' : 'idle',
      since: working ? agyTime(r.last_user_input_time) || agyTime(r.last_modified_time) : agyTime(r.last_modified_time),
      app: !!open.get(id)?.app, pid: open.get(id)?.pid,
      // what agy itself shows as the conversation's title: its title, or else its first ask
      lastAsk: oneLine(String(r.title || r.preview || '')),
    })
  }
  return out.sort((a, b) => b.since - a.since)
}

export function listAgents(o: AgentSources = {}): Agent[] {
  if (o.none) return []
  return uniqueNames([...claudeAgents(o), ...codexAgents(o), ...antigravityAgents(o), ...terminalCliAgents(o)])
}

/** Two agents with one name ("Antigravity web" twice): the later ones get " 2", " 3" (by key, so it holds from look to look). */
export function uniqueNames(list: Agent[]): Agent[] {
  const by = new Map<string, Agent[]>()
  for (const a of list) by.set(a.name.toLowerCase(), [...(by.get(a.name.toLowerCase()) ?? []), a])
  for (const same of by.values()) {
    if (same.length < 2) continue
    same.sort((x, y) => (x.key < y.key ? -1 : 1)).forEach((a, i) => { if (i) a.name = `${a.name} ${i + 1}` })
  }
  return list
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  return h < 24 ? `${h} h` : `${Math.round(h / 24)} d`
}

/** One line per agent, the way he reads it on his phone. */
export function renderAgents(list: Agent[], now = Date.now()): string {
  if (!list.length) return 'No Claude Code, Codex or Antigravity sessions are running on your laptop right now.'
  const row = (a: Agent) => {
    const state = a.down ? 'not answering right now'
      : a.stateKnown === false ? 'open in Terminal'
      : a.state === 'working' ? `working, ${ago(now - a.since)}`
      : a.state === 'waiting' ? `waiting for you${a.waitingFor && a.waitingFor !== 'your OK' ? ` (${oneLine(a.waitingFor, 30)})` : ''}`
      : a.since ? `idle, ${ago(now - a.since)}` : 'idle'
    const what = a.down ? undefined : a.state === 'working' ? a.lastAsk : a.lastSaid ?? a.lastAsk
    const where = a.kind === 'claude' ? ` (${a.folder})` : a.kind === 'a2a' ? ' (A2A)' : ''
    return `• *${a.name}*${where}${a.app ? ', app' : ''}: ${state}${what ? ` · “${oneLine(what, 50)}”` : ''}`
  }
  const working = list.filter(a => a.state !== 'idle')
  const idle = list.filter(a => a.state === 'idle')
  const shown = [...working, ...idle].slice(0, 12)
  const more = list.length - shown.length
  return [`Your agents right now:`, '', ...shown.map(row), ...(more > 0 ? [`…and ${more} more, idle.`] : []), '', 'Say "tell <name> to …" to send one a message.'].join('\n')
}

/** "what are my agents doing?" and its close cousins. Anything looser goes to the session (it has the same list). */
export function isAgentsAsk(text: string): boolean {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/[?.!]+$/g, '').replace(/\s+/g, ' ').trim()
  return /^(?:what(?:'s|s| is| are)|how(?:'s| are| is)) (?:my |the )?(?:agents|other agents|ai agents|claude(?: code)?(?: and codex)?(?: agents| sessions)?|codex(?: agents| sessions)?|(?:gemini|antigravity|agy|cursor|a2a)(?: agents?| sessions| cli)?|sessions|terminals)(?: (?:doing|up to|running|at))?$/.test(t)
    || /^(?:my )?agents(?: status)?$/.test(t)
    || /^(?:list|show) (?:me )?(?:my )?(?:agents|sessions)$/.test(t)
}

/**
 * Pings: a session that worked at least `minBusyMs` and stopped, or one that now waits for him. The first
 * look only learns what is there (nothing old is announced); every line is said once.
 */
export class AgentWatcher {
  private last = new Map<string, Agent>()
  /** when he was last told an agent waits for him: one that drops out of the list for a moment is not announced twice */
  private toldWaiting = new Map<string, number>()
  /** agents he just sent a message (typed into their terminal): the next time each is done is said, however short */
  private asked = new Map<string, number>()
  private seeded = false
  private o: { minBusyMs?: number }
  constructor(o: { minBusyMs?: number } = {}) { this.o = o }
  /** He just passed this agent a message: say when it is done with it, even if that takes under 2 minutes. */
  expect(key: string, at = Date.now()): void { this.asked.set(key, at) }
  tick(list: Agent[], now = Date.now()): string[] {
    const min = this.o.minBusyMs ?? 2 * 60_000
    const out: string[] = []
    const next = new Map(list.map(a => [a.key, a]))
    for (const [k, at] of this.asked) if (now - at > 3600_000) this.asked.delete(k)
    if (this.seeded) {
      for (const a of list) {
        const was = this.last.get(a.key)
        const label = a.kind === 'claude' ? `${a.name} (${a.folder})` : a.name
        // A2A agents: the bridge tells him their answers itself (src/lib/a2a.ts); Gemini CLI, Cursor: no state to watch
        if (a.kind === 'a2a' || a.stateKnown === false) continue
        if (a.kind !== 'codex') {
          const asked = this.asked.get(a.key)
          const done = `✅ ${label} is done${a.lastSaid ? `: “${oneLine(a.lastSaid, 80)}”` : '.'}`
          if (a.state === 'waiting' && was?.state !== 'waiting' && now - (this.toldWaiting.get(a.key) ?? 0) > 10 * 60_000) {
            this.toldWaiting.set(a.key, now)
            out.push(`✋ ${label} is waiting for you${a.waitingFor ? `: ${oneLine(a.waitingFor, 40)}` : ''}.`)
          }
          // a turn that began after his message is the one that answers it
          else if (was?.state === 'working' && a.state === 'idle' && (now - was.since >= min || (asked !== undefined && was.since >= asked - 1000))) { out.push(done); this.asked.delete(a.key) }
          // a short answer to his message that came and went between two looks
          else if (asked !== undefined && was?.state === 'idle' && a.state === 'idle' && a.since > asked && a.since > was.since) { out.push(done); this.asked.delete(a.key) }
        } else {
          if ((a.approvals ?? 0) > (was?.approvals ?? 0) && a.state === 'waiting') out.push(`✋ ${label} is waiting for your OK.`)
          else if ((a.turnsDone ?? 0) > (was?.turnsDone ?? 0) && a.state === 'idle' && a.turnStartedAt && a.since - a.turnStartedAt >= min) {
            out.push(`✅ ${label} is done${a.lastSaid ? `: “${oneLine(a.lastSaid, 80)}”` : '.'}`)
          }
        }
      }
    }
    this.last = next
    this.seeded = true
    return out
  }
}
