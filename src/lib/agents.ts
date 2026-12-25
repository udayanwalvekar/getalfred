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
//    CLI 0.172.0. A message to one goes through `codex queue --thread <id> --message <text> --resume` (Codex's own
//    command; --resume wakes a chat that sits idle). It lands in the rollout as a user response_item (no
//    user_message event), then task_complete carries the answer (measured on Codex CLI 0.177.4, 13 Dec 2026).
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
import { secretProblem } from './secret-words.ts'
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
  /** Codex: its rollout file (an answer to a queued message is read from it) */
  file?: string
  /** Codex: its whole last answer (the A2A address passes it back as the task's result) */
  lastSaidFull?: string
  /** when he last wrote to it himself (ms): not a helper, a timer or another agent */
  lastAskAt?: number
  /** Codex: when its last finished turn was (ms) */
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
  // ---- what a finished or working chat says (Claude Code and Codex; 25 Dec 2026) ----
  /** its closing words of the last turn that ended, every word (never sent as they are: answerFor) */
  final?: string
  /** ms: when it said them (which answer this is) */
  finalAt?: number
  /** its last turn stopped on an error of the service's ("You've hit your weekly limit ..."), in those words */
  error?: string
  /** he stopped it himself */
  interrupted?: boolean
  /** its turn is over but its closing words are not in its file yet: look again */
  unsettled?: boolean
  /** the last thing it said in the job it is on, and when */
  now?: string
  nowAt?: number
  /** the plain name of the step it is on ("Run the signup tests"), and when it began */
  step?: string
  stepAt?: number
  /** Codex: what it was asked lately, and its last finished turns */
  asks?: { at: number; words: string }[]
  turns?: CodexTurn[]
  /** Codex: its last turn ended with no words and no error (he stopped it) */
  silent?: boolean
  /** Claude Code: it stopped talking, these helpers of its still work */
  helpers?: number
  /** Claude Code: its turn is over, a command it started still runs (a build, or a preview left open) */
  command?: boolean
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

/** Words that may leave the Mac: nothing with a key, a token or a password in it. */
const open = (t: string | undefined): string | undefined => (t && !secretProblem(t) ? t : undefined)

/** What a Claude Code conversation file tells about the chat. */
export type ChatNews = Pick<Agent, 'lastAsk' | 'lastSaid' | 'lastAskAt' | 'final' | 'finalAt' | 'error' | 'interrupted' | 'now' | 'nowAt' | 'step' | 'stepAt' | 'helpers'> & {
  /** the last thing in the file is a step, not words: a turn that is over has more to come */
  cut?: boolean
}

/**
 * Did he write this himself? Claude Code also writes helpers that came back, timers, other agents' messages and its own
 * notes as user entries: `origin.kind` says who (2.1.357: human | task-notification | peer | channel | plugin); an
 * entry without it is his unless it is marked meta or opens with one of Claude Code's own tags.
 */
function hisOwn(e: any, t: string): boolean {
  if (e.isMeta || e.isCompactSummary) return false
  const kind = typeof e.origin === 'string' ? e.origin : e.origin?.kind
  if (kind) return kind === 'human'
  return !/^\s*<(command-|local-command|system-reminder|cross-session|channel|task-notification)/.test(t)
}

/** What a step without a plain line of its own is called. Never a command, a file or an address. */
const STEP: Record<string, string> = {
  Read: 'Reading files', Grep: 'Searching the files', Glob: 'Searching the files', Edit: 'Changing files', Write: 'Changing files', NotebookEdit: 'Changing files',
  WebSearch: 'Searching the web', WebFetch: 'Reading a web page',
}

/**
 * His ask and the last whole answer, once they have scrolled out of the part of a chat's file that is read at every look
 * (a long job; a chat that was just compacted: 300 KB of Claude Code's own notes go behind the answer).
 */
const older = new Map<string, { ask?: string; at: number; final?: string; finalAt?: number; looked?: boolean }>()
const FAR_BYTES = 4 * 1024 * 1024

/**
 * What he last asked, what it last said, its last whole answer and what it is doing now, from its file. midTurn = the
 * chat is in a turn right now: its words so far are not an answer yet, the last answer is the one before.
 */
export function claudeTranscriptSummary(path: string, midTurn = false): ChatNews {
  let ask: string | undefined, askAt = 0, touchAt = 0, said: string | undefined
  // its words since the last step: the run that is there when a turn ends is the answer
  let run: string[] = [], runAt = 0, cut = false, over = false
  let out: ChatNews = {}
  const at = (e: any) => Date.parse(e.timestamp ?? '') || 0
  const read = (text: string) => {
    ask = said = undefined; askAt = touchAt = runAt = 0; run = []; cut = over = false; out = {}
    for (const e of lines(text)) {
      if (e.isSidechain) continue
      if (e.type === 'user') {
        const t = textOf(e.message?.content)
        if (!t) { cut = true; continue } // a step's result
        if (t.startsWith('[Request interrupted')) { out.interrupted = true; continue }
        if (e.isMeta && !e.origin) continue // Claude Code's own notes inside a turn
        cut = true // whoever wrote it, an answer is still to come
        out.helpers = undefined
        if (!e.isMeta && /^\s*<(command-name|command-message|bash-input)\b/.test(t)) { touchAt = at(e); cut = false; continue } // "/clear", "!ls": he is at that chat
        if (!hisOwn(e, t)) continue
        ask = t; askAt = at(e)
        // a new job: what was said and done in the last one is not what it does now
        out.now = out.step = undefined; out.error = undefined; out.interrupted = undefined
        over = true
      } else if (e.type === 'assistant') {
        const content = Array.isArray(e.message?.content) ? e.message.content : []
        for (const c of content) {
          if (c?.type === 'text' && typeof c.text === 'string' && c.text.trim()) {
            if (e.isApiErrorMessage) { out.error = c.text.trim(); cut = false; continue }
            if (cut || over) run = []
            run.push(c.text.trim()); runAt = at(e); cut = over = false
            said = c.text; out.now = c.text.trim(); out.nowAt = runAt
            out.error = out.interrupted = out.helpers = undefined
          } else if (c?.type === 'tool_use') {
            cut = true; out.error = out.interrupted = out.helpers = undefined
            const plain = typeof c.input?.description === 'string' && c.input.description.trim() ? c.input.description.trim() : STEP[String(c.name)]
            if (plain) { out.step = plain; out.stepAt = at(e) }
          }
        }
      } else if (e.type === 'system' && e.subtype === 'turn_duration') {
        if (run.length && !out.error) { out.final = run.join('\n\n'); out.finalAt = runAt }
        out.helpers = Number(e.pendingBackgroundAgentCount) || undefined
        cut = false; over = true
      }
    }
  }
  read(tail(path))
  const known = older.get(path) ?? { at: 0 }
  if ((!ask && known.ask === undefined || !out.final && (midTurn || !run.length) && !known.final) && !known.looked) {
    // found once further back, then remembered; only the lines that can hold them, never the big ones in between
    known.looked = true
    read(tail(path, FAR_BYTES).split('\n').filter(l => /"type":"(?:user|assistant)"|"subtype":"turn_duration"/.test(l)).join('\n'))
  }
  // no "turn ended" line in the file (a setting of Claude Code's leaves it out): the last words are the answer once the chat is idle
  if (run.length && !over && !midTurn) { out.final = run.join('\n\n'); out.finalAt = runAt }
  if (ask) { known.ask = ask; known.at = askAt }
  if (out.final) { known.final = out.final; known.finalAt = out.finalAt }
  older.delete(path); older.set(path, known)
  if (older.size > 300) older.delete(older.keys().next().value!)
  return {
    ...out, final: known.final, finalAt: known.finalAt,
    lastAsk: oneLine(open(known.ask)), lastSaid: oneLine(open(said ?? known.final), 90), lastAskAt: Math.max(known.at, touchAt) || undefined, cut,
  }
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
    // 'shell' (2.1.357): its turn is over, a command it started still runs: not done yet
    const state: AgentState = status === 'busy' || status === 'shell' ? 'working' : status === 'waiting' || status === 'blocked' ? 'waiting' : 'idle'
    const tr = join(dir, 'projects', projectSlug(cwd), `${s.sessionId}.jsonl`)
    const { cut, ...sum }: ChatNews = existsSync(tr) ? claudeTranscriptSummary(tr, state !== 'idle' && status !== 'shell') : {}
    const since = Number(s.statusUpdatedAt ?? s.updatedAt ?? s.startedAt ?? 0) || 0
    const name = String(s.name || basename(cwd) || `claude-${s.pid}`)
    out.push({
      kind: 'claude', name, address: name, key: `claude:${s.sessionId}`, cwd, folder: basename(cwd) || cwd, state,
      waitingFor: typeof s.waitingFor === 'string' ? s.waitingFor : undefined,
      since, app: !!s.entrypoint && s.entrypoint !== 'cli', ...sum,
      ...(status === 'busy' ? {} : { helpers: undefined }), ...(status === 'shell' ? { command: true } : {}),
      // idle, but the last thing in its file is a step: its closing words are being written (at most half a minute)
      ...(cut && !sum.interrupted && !sum.error && status !== 'busy' && (o.now ?? Date.now()) - since < 30_000 ? { unsettled: true } : {}),
    })
  }
  // one chat open in two terminals is one chat: the copy that is at work, or the one used last
  out.sort((a, b) => Number(a.state === 'idle') - Number(b.state === 'idle') || b.since - a.since)
  return out.filter((a, i) => out.findIndex(x => x.key === a.key) === i).sort((a, b) => b.since - a.since)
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

/** What a user message in a Codex rollout says; undefined for Codex's own context blocks (environment, AGENTS.md). */
export function codexUserText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const t = content.filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join(' ').trim()
  if (!t || /^<(environment_context|user_instructions|user_shell_command|turn_aborted)\b/.test(t) || t.startsWith('# AGENTS.md instructions')) return undefined
  return t
}

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()

/**
 * Codex's answer to one queued message: reads only what the rollout gained after `from` (its size when the message
 * was queued), finds that very message (its words, not any newer one: two messages queued close together each get
 * their own turn's answer) and the first finished turn after it. asked = Codex has taken it; answer = once done.
 */
export function codexAnswer(file: string, from: number, message: string): { asked: boolean; answer?: string } {
  let text = ''
  try {
    const size = statSync(file).size
    if (size <= from) return { asked: false }
    const buf = Buffer.alloc(size - from)
    const fd = openSync(file, 'r')
    try { readSync(fd, buf, 0, buf.length, from) } finally { closeSync(fd) }
    text = buf.toString('utf8')
  } catch { return { asked: false } }
  let asked = false, said: string | undefined
  for (const e of lines(text)) {
    const pl = e.payload ?? {}
    if (!asked) {
      const u = e.type === 'response_item' && pl.type === 'message' && pl.role === 'user' ? codexUserText(pl.content)
        : e.type === 'event_msg' && pl.type === 'user_message' && typeof pl.message === 'string' ? pl.message : undefined
      if (u && same(u, message)) asked = true
      continue
    }
    if (e.type === 'response_item' && pl.type === 'message' && pl.role === 'assistant') {
      const t = Array.isArray(pl.content) ? pl.content.filter((c: any) => c?.type === 'output_text' && typeof c.text === 'string').map((c: any) => c.text).join('\n') : ''
      if (t) said = t
    } else if (e.type === 'event_msg' && pl.type === 'task_complete') {
      return { asked, answer: String(pl.last_agent_message || said || '') }
    }
  }
  return { asked }
}

/** One finished turn of a Codex chat: what it was asked in it, and how it ended. */
export type CodexTurn = { startedAt: number; doneAt: number; asks: string[]; final?: string; error?: string; silent: boolean }
type CodexRead = {
  /** the file is read up to here; the next look reads only what was added since */
  at: number
  /** when the turn that runs now began; 0 = none runs */
  began: number
  lastStart: number; lastDone: number; lastApproval: number; approvals: number; turnsDone: number; firstAt: number
  asks: { at: number; words: string }[]; turnAsks: string[]; turns: CodexTurn[]
  lastSaid?: string; final?: string; finalAt: number; error?: string; silent: boolean
  now?: string; nowAt: number; turnSaid?: string
}
const codexRead = new Map<string, CodexRead>()
const STARTED = '"type":"task_started"', ENDED = '"type":"task_complete"'
/** One turn of his can write 100 MB (pictures, long command output): its beginning is looked for this far back, once. */
const TURN_BYTES = 192 * 1024 * 1024
const CHUNK = 4 * 1024 * 1024

/** Where a first look starts: at the turn that runs now (or ended last) and the answer before it, at least the last 256 KB. */
function codexFrom(fd: number, size: number): number {
  const recent = Math.max(0, size - TAIL_BYTES)
  const buf = Buffer.alloc(Math.min(CHUNK, size))
  let started = -1
  for (let end = size; end > 0 && size - end < TURN_BYTES;) {
    const start = Math.max(0, end - buf.length)
    const got = buf.subarray(0, readSync(fd, buf, 0, end - start, start))
    let cut = got.length
    if (started < 0) {
      cut = got.lastIndexOf(STARTED)
      if (cut >= 0) started = start + cut
    }
    if (started >= 0) {
      const before = cut > 0 ? got.subarray(0, cut).lastIndexOf(ENDED) : -1
      // its closing words are in that line: read from well before it, and the first whole line after that counts
      if (before >= 0) return Math.max(0, Math.min(recent, start + before - 1024))
      if (start === 0 || started - start > CHUNK / 2) return Math.max(0, Math.min(recent, started - 1024))
    }
    if (start === 0) break
    end = start + 64 // a mark cut in two by the edge is whole in the next piece
  }
  return started >= 0 ? Math.max(0, Math.min(recent, started - 1024)) : recent
}

function codexLine(s: CodexRead, e: any): void {
  const t = Date.parse(e.timestamp ?? '') || 0
  const pl = e.payload ?? {}
  s.firstAt ||= t
  const parts = (content: unknown) => (Array.isArray(content) ? content : []).filter((c: any) => typeof c?.text === 'string').map((c: any) => c.text).join('\n')
  const says = (words: string) => { if (words.trim()) { s.now = s.turnSaid = words.trim(); s.nowAt = t } }
  const asks = (words: string) => {
    s.now = undefined
    if (s.turnAsks.at(-1) !== words) s.turnAsks.push(words)
    s.asks = [...s.asks, { at: t, words }].slice(-20)
  }
  // a message queued with `codex queue` shows up only as a user response_item, never as a user_message event
  // (measured on Codex CLI 0.177.4, 13 Dec 2026): without this its answer was never matched to it
  if (e.type === 'response_item' && pl.type === 'message' && pl.role === 'user') { const said = codexUserText(pl.content); if (said) asks(said); return }
  // what it says while it works: an assistant message (0.177 and later), an item (0.179 and later) or an event (before)
  if (e.type === 'response_item' && pl.type === 'message' && pl.role === 'assistant') return says(parts(pl.content))
  if (e.type !== 'event_msg') return
  if (pl.type === 'task_started') { s.lastStart = s.began = t; s.error = s.now = s.turnSaid = undefined }
  else if (pl.type === 'task_complete') {
    // a turn that failed says so here (0.179: {last_agent_message: null, error: {message}}), one he stopped has no words:
    // the answer of the turn before is never taken for this one's
    const failed = typeof pl.error?.message === 'string' ? pl.error.message : typeof pl.error === 'string' ? pl.error : undefined
    const words = pl.last_agent_message ? String(pl.last_agent_message) : failed || s.error ? undefined : s.turnSaid
    if (failed) s.error = failed
    else if (words) s.error = undefined
    if (words) { s.lastSaid = s.final = words; s.finalAt = t }
    s.silent = !words && !s.error
    s.turns = [...s.turns, { startedAt: s.began || s.lastDone || s.firstAt, doneAt: t, asks: s.turnAsks, final: words, error: s.error, silent: s.silent }].slice(-20)
    s.lastDone = t; s.began = 0; s.turnsDone++; s.turnAsks = []
  }
  else if (pl.type === 'error' && typeof pl.message === 'string') s.error = pl.message
  else if (pl.type === 'user_message' && typeof pl.message === 'string') asks(pl.message)
  else if (pl.type === 'agent_message' && typeof pl.message === 'string') { s.lastSaid = pl.message; says(pl.message) }
  else if (pl.type === 'item_completed' && pl.item?.type === 'AgentMessage') says(parts(pl.item.content))
  else if (/approval_request$/.test(String(pl.type))) { s.lastApproval = t; s.approvals++ }
}

/** What a Codex chat's file says so far. The first look finds where its turn began; every later one reads only what is new. */
function codexState(path: string): CodexRead | null {
  let fd: number
  try { fd = openSync(path, 'r') } catch { return null }
  try {
    const size = statSync(path).size
    let s = codexRead.get(path)
    let whole = true
    if (!s || size < s.at) {
      s = { at: codexFrom(fd, size), began: 0, lastStart: 0, lastDone: 0, lastApproval: 0, approvals: 0, turnsDone: 0, firstAt: 0, asks: [], turnAsks: [], turns: [], finalAt: 0, nowAt: 0, silent: false }
      whole = s.at === 0
    }
    let left = Buffer.alloc(0)
    for (let pos = s.at; pos < size;) {
      const buf = Buffer.alloc(Math.min(CHUNK, size - pos))
      const n = readSync(fd, buf, 0, buf.length, pos)
      if (!n) break
      pos += n
      const text = left.length ? Buffer.concat([left, buf.subarray(0, n)]) : buf.subarray(0, n)
      let from = 0
      for (let nl = text.indexOf(10); nl >= 0; nl = text.indexOf(10, from)) {
        const line = text.subarray(from, nl)
        from = nl + 1
        if (!whole) { whole = true; continue } // the first look can start in the middle of a line
        // only lines that say something are opened, never the big ones in between (command output, pictures)
        if (!/"type":"(?:event_msg|message)"/.test(line.subarray(0, 400).toString('latin1'))) continue
        try { codexLine(s, JSON.parse(line.toString('utf8'))) } catch { /* not a record */ }
      }
      left = Buffer.from(text.subarray(from))
      s.at = pos - left.length // a line still being written is read at the next look
    }
    codexRead.delete(path); codexRead.set(path, s)
    if (codexRead.size > 200) codexRead.delete(codexRead.keys().next().value!)
    return s
  } catch { return null } finally { closeSync(fd) }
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
    // nor one of his Claude chats' own Codex runs (its Codex plugin): that Claude chat reads the answer
    if (/^claude/i.test(String(m.originator ?? ''))) continue
    // nor is a helper one of his chats started (source: {subagent: …}): its words are for that chat
    if (m.source && typeof m.source === 'object') continue
    const cwd = String(m.cwd ?? '')
    if (self.has(cwd)) continue
    const c = codexState(p)
    if (!c) continue
    const { lastStart, lastDone, lastApproval, lastSaid } = c
    let mtime: number
    try { mtime = statSync(p).mtimeMs } catch { continue } // deleted while we looked
    let state: AgentState = 'idle', since = lastDone || mtime
    if (lastApproval > Math.max(lastDone, lastStart - 1) && lastApproval >= lastStart) { state = 'waiting'; since = lastApproval }
    else if (lastStart > lastDone && now - mtime < 10 * 60_000) { state = 'working'; since = lastStart }
    const folder = basename(cwd) || cwd
    out.push({
      kind: 'codex', name: `Codex ${folder}`, address: String(m.id), key: `codex:${m.id}`, file: p, cwd, folder, state, since,
      app: /desktop|app/i.test(String(m.originator ?? '')) || m.source === 'vscode',
      lastAsk: oneLine(open(c.asks.at(-1)?.words)), lastSaid: oneLine(open(lastSaid), 90), lastSaidFull: lastSaid?.slice(0, 4000),
      final: c.final, finalAt: c.finalAt || undefined, error: c.error, ...(c.silent ? { silent: true } : {}), now: c.now, nowAt: c.nowAt || undefined,
      asks: c.asks, turns: c.turns, lastAskAt: c.asks.at(-1)?.at ?? 0, lastDoneAt: lastDone, turnStartedAt: lastStart, turnsDone: c.turnsDone, approvals: c.approvals,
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

/** "*web-fixes* (web)": how a chat is called on his phone. */
export const whoIs = (a: Pick<Agent, 'kind' | 'name' | 'folder'>): string => `*${a.name.replace(/\*/g, '')}*${a.kind === 'claude' ? ` (${a.folder})` : a.kind === 'a2a' ? ' (A2A)' : ''}`

/** its own words stand for what it does now this long; then the plain name of its step does */
export const NOW_FRESH_MS = 5 * 60_000
/** older news than this says how old it is, so a stuck chat shows */
export const NOW_OLD_MS = 10 * 60_000

/** What a working chat is doing now, in one line of its own words (never its thinking, a command or a path). */
export function nowLine(a: Agent, now = Date.now()): string | undefined {
  if (a.state !== 'working') return undefined
  if (a.command) return 'a command it started is still running'
  if (a.helpers) return `waiting for ${a.helpers} helper${a.helpers === 1 ? '' : 's'}`
  // the end of what it wrote says where it is; the start is often about what it found
  const said = oneLine(open(a.now)?.split(/\n\s*\n/).at(-1), 140)
  const step = a.step && !a.step.includes('/') ? oneLine(open(a.step), 80) : undefined
  const useStep = !!step && (!said || ((a.stepAt ?? 0) > (a.nowAt ?? 0) && now - (a.nowAt ?? 0) > NOW_FRESH_MS))
  const what = useStep ? step : said
  if (!what) return undefined
  const age = now - ((useStep ? a.stepAt : a.nowAt) || now)
  return age > NOW_OLD_MS ? `${what} (${ago(age)} ago)` : what
}

/** One line per agent, the way he reads it on his phone; a working chat adds what it is doing now. */
export function renderAgents(list: Agent[], now = Date.now()): string {
  if (!list.length) return 'No Claude Code, Codex or Antigravity sessions are running on your laptop right now.'
  const row = (a: Agent) => {
    const state = a.down ? 'not answering right now'
      : a.stateKnown === false ? 'open in Terminal'
      : a.state === 'working' ? `working, ${ago(now - a.since)}`
      : a.state === 'waiting' ? `waiting for you${a.waitingFor && a.waitingFor !== 'your OK' ? ` (${oneLine(a.waitingFor, 30)})` : ''}`
      : a.error ? `stopped on an error, ${ago(now - a.since)}`
      : a.since ? `idle, ${ago(now - a.since)}` : 'idle'
    const doing = a.down ? undefined : nowLine(a, now)
    const head = `• ${whoIs(a)}${a.app ? ', app' : ''}: ${state}`
    if (doing) return [head, ...(a.lastAsk ? [`You asked: ${a.lastAsk}`] : []), `Now: ${doing}`].join('\n')
    const what = a.down ? undefined : a.state === 'working' ? a.lastAsk : a.state === 'idle' && a.error ? open(a.error) : a.lastSaid ?? a.lastAsk
    return `${head}${what ? ` · “${oneLine(what, 50)}”` : ''}`
  }
  const working = list.filter(a => a.state !== 'idle')
  const idle = list.filter(a => a.state === 'idle')
  const shown = [...working, ...idle].slice(0, 12)
  const more = list.length - shown.length
  const rows = [...shown.map(row), ...(more > 0 ? [`…and ${more} more, idle.`] : [])]
  // a line of space around a chat that takes more than a line; the idle ones stay one tight list
  const text = rows.reduce((t, r, i) => (i ? `${t}${r.includes('\n') || rows[i - 1]!.includes('\n') ? '\n\n' : '\n'}${r}` : r), '')
  return [`Your agents right now:`, '', text, '', 'Say "show <name>" to read its last answer, or "tell <name> to …" to send it a message.'].join('\n')
}

/** "I'm on my phone": what is still being worked on, in one message. Null = nothing is. */
export function renderWorking(list: Agent[], now = Date.now()): string | null {
  const on = list.filter(a => a.state === 'working' && a.kind !== 'a2a')
  if (!on.length) return null
  const rows = on.slice(0, 12).map(a => { const what = nowLine(a, now) ?? (a.lastAsk ? `“${a.lastAsk}”` : undefined); return `• ${whoIs(a)}${what ? `: ${what}` : ''}` })
  return ['⏳ Still working:', '', ...rows, ...(on.length > 12 ? [`…and ${on.length - 12} more.`] : [])].join('\n')
}

/** "what are my agents doing?" and its close cousins. Anything looser goes to the session (it has the same list). */
export function isAgentsAsk(text: string): boolean {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/[?.!]+$/g, '').replace(/\s+/g, ' ').trim()
  return /^(?:what(?:'s|s| is| are)|how(?:'s| are| is)) (?:my |the )?(?:agents|other agents|ai agents|claude(?: code)?(?: and codex)?(?: agents| sessions)?|codex(?: agents| sessions)?|(?:gemini|antigravity|agy|cursor|a2a)(?: agents?| sessions| cli)?|sessions|terminals)(?: (?:doing|up to|running|at))?$/.test(t)
    || /^(?:my )?agents(?: status)?$/.test(t)
    || /^(?:list|show) (?:me )?(?:my )?(?:agents|sessions)$/.test(t)
}

const loose = (t: string) => t.toLowerCase().replace(/[’'"“”]/g, '').replace(/[-_\s]+/g, ' ').replace(/[?.!]+$/, '').trim()

/**
 * "show web-fixes", "what did web-fixes say?": the one chat he names, or null (then the words are for the session). A chat
 * whose name is one everyday word ("emails", "calendar", "priya") is meant only right after he saw it in a list or an
 * answer of a chat's (`justSaw`), and only as "show emails", or when he says "the emails chat".
 */
export function showAsk(text: string, names: string[], justSaw = true): string | null {
  const t = loose(text)
  if (t.length > 120) return null
  const said = /^(?:please )?show (?:me )?(.+)$/.exec(t)?.[1] ?? /^what did (.+?) (?:say|answer|reply|tell me)(?: last)?$/.exec(t)?.[1]
  if (!said) return null
  const ways = new Set([said, said.replace(/^the /, ''), said.replace(/^(?:the )?(.+?)s? (?:last |final )?(?:answer|reply|chat)$/, '$1'), said.replace(/^(?:the )?(.+?) (?:last |final )?(?:answer|reply|chat)$/, '$1')])
  const hits = names.filter(n => ways.has(loose(n)))
  if (hits.length !== 1) return null
  const word = loose(hits[0]!)
  const clear = /[ \d]/.test(word) || /\b(?:chat|answer|reply)$/.test(t) || (justSaw && new RegExp(`^(?:please )?show (?:me )?${word.replace(/[^a-z]/g, '.')}$`).test(t))
  return clear ? hits[0]! : null
}

// ---- What a chat's news looks like on his phone ----------------------------------------------------------------

/** News of one chat: it finished, it stopped on an error, a command of its still runs, or it waits for him. */
export type ChatEvent = {
  key: string
  kind: 'done' | 'still' | 'stopped' | 'waiting'
  agent: AgentKind
  /** its name and folder then (shown under its name now, when it is still open) */
  name: string
  folder: string
  /** ms: when it said this (his own words to that chat after it = he has read it there) */
  at: number
  /** one short line, for a list */
  line: string
  /** its closing words, every one. Never set when `secret`. */
  answer?: string
  /** a key or a password is in them: they stay on the Mac */
  secret?: boolean
  /** it answers a message he passed it from WhatsApp: always sent, also while he is at his Mac */
  asked?: boolean
}

export const KEPT_TEXT = 'Its answer has a key or password in it, so I left it on your Mac.'

/** The whole message for one chat's news. `clean` = the bridge's own marks out, WhatsApp's own bold (src/bridge.ts). */
export function chatMessage(e: Pick<ChatEvent, 'agent' | 'name' | 'folder' | 'line' | 'answer' | 'secret'> & { kind: ChatEvent['kind'] | 'last' }, clean: (t: string) => string): string {
  const who = whoIs({ kind: e.agent, name: e.name, folder: e.folder })
  const words = e.secret ? KEPT_TEXT : e.answer ? clean(e.answer) : ''
  if (e.kind === 'waiting' || (!words && e.agent === 'antigravity')) return e.line
  if (e.kind === 'stopped') return `⚠️ ${who} stopped${words ? `\n\n${words}` : '.'}`
  if (e.kind === 'still') return `⏳ ${who}: a command it started is still running. Its last words:\n\n${words}`
  if (e.kind === 'last') return `💬 ${who}, its last answer:\n\n${words}`
  return `✅ ${who}\n\n${words || 'It finished without a closing message.'}`
}

/** "show web-fixes": its last answer, and what it is on now if it works again. Null = this kind of agent keeps no answer that can be read. */
export function showMessage(a: Agent, clean: (t: string) => string, now = Date.now()): string | null {
  if (a.kind !== 'claude' && a.kind !== 'codex') return null
  const e = lastAnswer(a)
  const doing = nowLine(a, now)
  if (!e.answer && !e.secret) return `${whoIs(a)} hasn't finished anything yet.${doing ? `\n\nNow: ${clean(doing)}` : ''}`
  const said = chatMessage(a.state === 'working' && !a.command ? { ...e, kind: 'last' } : e, clean)
  return doing && !a.command ? `${said}\n\n⏳ Now: ${clean(doing)}` : said
}

/** More chats than this at once come as one list, a line each: never a flood. */
export const WHOLE_AT_ONCE = 3

export function chatList(events: ChatEvent[], clean: (t: string) => string): string {
  const row = (e: ChatEvent) => {
    const first = e.secret ? undefined : oneLine(clean(e.answer ?? '').split(/\n\s*\n/)[0], 80)
    return `${e.kind === 'stopped' ? '⚠️' : e.kind === 'still' ? '⏳' : '✅'} ${whoIs({ kind: e.agent, name: e.name, folder: e.folder })}${e.kind === 'stopped' ? ' stopped' : ''}${first ? `: “${first}”` : ''}`
  }
  return ['🖥️ From your laptop:', '', ...events.map(row), '', `Say "show ${events[0]!.name}" to read one whole.`].join('\n')
}

/** A chat's news from how it stands now ("show web-fixes"). */
export function lastAnswer(a: Agent): ChatEvent {
  const kind = a.state === 'idle' && a.error ? 'stopped' : a.command ? 'still' : 'done'
  return { key: a.key, kind, agent: a.kind, name: a.name, folder: a.folder, at: a.finalAt ?? a.since, line: '', ...words(kind === 'stopped' ? a.error : a.final ?? a.lastSaidFull) }
}
const words = (t: string | undefined): Pick<ChatEvent, 'answer' | 'secret'> => (!t ? {} : secretProblem(t) ? { secret: true } : { answer: t })

/** A command it started still runs this long after its closing words (a preview left open): they are said anyway. */
export const STILL_MS = 10 * 60_000
/** He was told "its answer comes here": that holds for a job this long. */
const ASKED_MS = 24 * 3600_000
/** The bridge itself waits this long for a Codex answer it promised to show (followCodex); a later one is news like any other. */
const SHOWN_MS = 6 * 3600_000
/** A chat that is not in the list is forgotten only after this long (its file is unreadable for a moment while it is written). */
const GONE_MS = 10 * 60_000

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
  /** the lines of the last tick that answer a message he passed an agent from WhatsApp (they always reach him) */
  answered = new Set<string>()
  private o: { minBusyMs?: number }
  constructor(o: { minBusyMs?: number } = {}) { this.o = o }
  /** He just passed this agent a message: say when it is done with it, even if that takes under 2 minutes. */
  expect(key: string, at = Date.now()): void { this.asked.set(key, at) }
  /** Codex: his messages from WhatsApp, by their words (the turn that took one is its answer). shown = the bridge brings that answer itself. */
  private told = new Map<string, { at: number; words: string; shown?: boolean; answered?: boolean }[]>()
  tell(key: string, words: string, o: { shown?: boolean; at?: number } = {}): void {
    this.told.set(key, [...(this.told.get(key) ?? []), { at: o.at ?? Date.now(), words, ...(o.shown ? { shown: true } : {}) }].slice(-20))
  }
  /** It never reached the chat. */
  untell(key: string, words: string): void { this.told.set(key, (this.told.get(key) ?? []).filter(m => m.answered || !same(m.words, words))) }
  /** when he last wrote to it at his Mac (a message he passed it from WhatsApp is not that) */
  wroteAt(a: Agent): number {
    const told = this.told.get(a.key)
    return !told || !a.asks ? a.lastAskAt ?? 0 : a.asks.filter(x => !told.some(m => same(m.words, x.words))).at(-1)?.at ?? 0
  }
  /** Chats in the middle of a job, since when; what was already said of them. Kept over a restart (`save` / `restore`). */
  private job = new Map<string, { from: number; told?: number; gone?: number }>()
  /** Codex: its last finished turn that was seen */
  private seen = new Map<string, number>()
  private tickedAt = 0
  /** what the last tick found, with the whole answers */
  events: ChatEvent[] = []

  /** What must outlive a restart: a chat that finishes while Alfred restarts is still said once. */
  save(): string { return JSON.stringify({ job: [...this.job], seen: [...this.seen], asked: [...this.asked], told: [...this.told].map(([k, l]) => [k, l.map(({ shown: _, ...m }) => m)]) }) }
  restore(text: string | null | undefined): void {
    try {
      const j = JSON.parse(text || 'null')
      if (!j) return
      this.job = new Map(j.job); this.seen = new Map(j.seen); this.asked = new Map(j.asked ?? []); this.told = new Map(j.told ?? [])
    } catch { /* starts from what is there now */ }
  }

  tick(list: Agent[], now = Date.now()): string[] {
    const min = this.o.minBusyMs ?? 2 * 60_000
    this.answered = new Set()
    this.events = []
    const say = (a: Agent, kind: ChatEvent['kind'], line: string, asked = false) => {
      if (kind !== 'waiting' && a.since && now - a.since > 24 * 3600_000) return // it ended while Alfred was off for days: no news
      this.events.push({ key: a.key, kind, agent: a.kind, name: a.name, folder: a.folder, at: (kind === 'done' || kind === 'still' || a.kind === 'codex' && kind === 'stopped' ? a.finalAt : undefined) ?? now, line, ...(kind === 'waiting' ? {} : words(kind === 'stopped' ? a.error : a.final)), ...(asked ? { asked } : {}) })
      if (asked) this.answered.add(line)
    }
    for (const [k, at] of this.asked) if (now - at > ASKED_MS) this.asked.delete(k)
    for (const [k, l] of this.told) { const keep = l.filter(m => now - m.at <= ASKED_MS); if (keep.length) this.told.set(k, keep); else this.told.delete(k) }
    const here = new Set(list.map(a => a.key))
    for (const [k, j] of this.job) {
      if (here.has(k)) { delete j.gone; continue }
      j.gone ??= now
      if (now - j.gone > GONE_MS) this.job.delete(k)
    }
    for (const a of list) {
      const was = this.last.get(a.key)
      const label = a.kind === 'claude' ? `${a.name} (${a.folder})` : a.name
      const quote = (t: string | undefined) => (t ? `: “${oneLine(t, 80)}”` : '')
      const doneLine = `✅ ${label} is done${quote(a.lastSaid) || '.'}`
      const stopped = `⚠️ ${label} stopped${quote(open(a.error)) || '.'}`
      // A2A agents: the bridge tells him their answers itself (src/lib/a2a.ts); Gemini CLI, Cursor: no state to watch
      if (a.kind === 'a2a' || a.stateKnown === false) continue
      if (a.kind === 'codex') {
        const last = this.seen.get(a.key) ?? (this.seeded ? this.tickedAt : Infinity)
        if (this.seeded && (a.approvals ?? 0) > (was?.approvals ?? 0) && a.state === 'waiting') say(a, 'waiting', `✋ ${label} is waiting for your OK.`)
        // each finished turn by itself: two of his messages are two answers, and the next one may have begun already
        for (const t of a.turns ?? []) {
          if (t.doneAt <= last) continue
          const mine = (this.told.get(a.key) ?? []).filter(m => !m.answered && t.asks.some(x => same(x, m.words)))
          for (const m of mine) m.answered = true
          if (t.silent || (mine.length && mine.every(m => m.shown && t.doneAt - m.at < SHOWN_MS))) continue // he stopped it, or its answer is shown another way
          const one = { ...a, final: t.final, finalAt: t.doneAt, error: t.error, since: t.doneAt }
          if (mine.length || t.doneAt - t.startedAt >= min) say(one, t.error ? 'stopped' : 'done', t.error ? `⚠️ ${label} stopped${quote(open(t.error)) || '.'}` : `✅ ${label} is done${quote(oneLine(t.final, 90)) || '.'}`, mine.length > 0)
        }
        this.seen.set(a.key, a.lastDoneAt ?? 0)
        continue
      }
      const asked = this.asked.get(a.key)
      if (a.state === 'waiting' && this.seeded && was?.state !== 'waiting' && now - (this.toldWaiting.get(a.key) ?? 0) > 10 * 60_000) {
        this.toldWaiting.set(a.key, now)
        say(a, 'waiting', `✋ ${label} is waiting for you${a.waitingFor ? `: ${oneLine(a.waitingFor, 40)}` : ''}.`)
      }
      let j = this.job.get(a.key)
      // a job runs from when the chat last sat idle (its helpers, a command it waits for and a question to him are all
      // part of it); with a command left running, his next ask there starts a new one
      if (j && was?.command && (a.lastAskAt ?? 0) >= was.since) this.job.set(a.key, j = { from: a.lastAskAt! })
      if (a.state !== 'idle' && !j) this.job.set(a.key, j = { from: a.since || now })
      if (a.unsettled) continue // its closing words are still being written: the next look has them
      // a turn that began after his message, or words that came after it, answer it
      // no new words since the job began (he only compacted or cleared the chat): its old answer is not news
      const stale = !a.error && !!a.finalAt && j !== undefined && a.finalAt < j.from - 60_000
      const answers = asked !== undefined && ((j !== undefined && j.from >= asked - 1000) || (a.finalAt ?? 0) > asked)
      if (a.state === 'idle') {
        if (j) {
          this.job.delete(a.key)
          const long = (a.since || now) - j.from >= min
          if (a.interrupted || (j.told !== undefined && j.told === a.finalAt)) { /* he stopped it himself; or this was said already */ }
          else if (a.error && (long || answers)) say(a, 'stopped', stopped, answers)
          else if (!a.error && !stale && (long || answers)) say(a, 'done', doneLine, answers)
          if (answers) this.asked.delete(a.key)
        } else if (asked !== undefined && was?.state === 'idle' && a.since > asked && a.since > was.since) {
          // a short answer to his message that came and went between two looks
          say(a, a.error ? 'stopped' : 'done', a.error ? stopped : doneLine, true)
          this.asked.delete(a.key)
        }
      } else if (j && a.command && a.final && j.told !== a.finalAt && now - a.since >= STILL_MS && (a.since - j.from >= min || answers)) {
        j.told = a.finalAt
        say(a, 'still', `⏳ ${label}: a command it started is still running${quote(a.lastSaid) || '.'}`, answers)
        if (answers) this.asked.delete(a.key)
      }
    }
    this.last = new Map(list.map(a => [a.key, a]))
    for (const k of this.seen.keys()) if (!here.has(k) && now - this.seen.get(k)! > 86_400_000) this.seen.delete(k)
    this.seeded = true
    this.tickedAt = now
    return this.events.map(e => e.line)
  }
}
