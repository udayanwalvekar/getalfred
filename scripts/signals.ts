// Gathers the live signals the watchdog and the idle rollover decide on. Read-only:
// the bridge's database is opened read-only, the bridge is asked over loopback HTTP
// with a short timeout, tmux/ps are only read. Cheap: one tick is a few ms of local
// reads plus one HTTP call; no model calls.

import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lastActivity, parsePs, type ProcRow } from '../src/lib/idle.ts'
import { type Health, parseSessionConf, type QueueState, queueState } from '../src/lib/watchdog.ts'
import { HOME_DIR, KIT_DIR, PORT, STATE_DIR, TMUX_BIN, TMUX_NAME } from '../src/lib/paths.ts'
import { isOn, readSettings, sessionTag } from '../src/lib/features.ts'
import { addonsDirFor, addonsStamp } from '../src/lib/addons.ts'
import { connectStamp } from '../src/lib/connect.ts'
import { appsStamp } from '../src/lib/apps.ts'

export { PORT, STATE_DIR }
export const ROOT = KIT_DIR
export const NAME = TMUX_NAME
export const TMUX = TMUX_BIN
export const TRANSCRIPTS = process.env.CLAUDE_WA_TRANSCRIPTS
  ?? join(homedir(), '.claude', 'projects', HOME_DIR.replace(/[^A-Za-z0-9]/g, '-'))
export const SESSION_CONF = process.env.CLAUDE_WA_SESSION_CONF ?? join(HOME_DIR, 'session.conf')
export const ROLLOVERS = join(STATE_DIR, 'rollovers')

export const run = (cmd: string, args: string[]): string | null => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }) } catch { return null }
}

export function newestJsonl(dir: string, depth = 3): number | null {
  if (!existsSync(dir)) return null
  let newest = 0
  const walk = (d: string, left: number) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory() && left > 0) walk(p, left - 1)
      else if (e.isFile() && e.name.endsWith('.jsonl')) newest = Math.max(newest, statSync(p).mtimeMs)
    }
  }
  walk(dir, depth)
  return newest || null
}

/** The end (last `bytes`) of one chat file, from a whole line on, or null (not there, unreadable). */
export function transcriptTail(path: string, bytes = 512_000): string | null {
  let fd: number | null = null
  try {
    const size = statSync(path).size
    fd = openSync(path, 'r')
    const n = Math.min(bytes, size)
    const buf = Buffer.alloc(n)
    readSync(fd, buf, 0, n, size - n)
    const text = buf.toString('utf8')
    return n < size ? text.slice(text.indexOf('\n') + 1) : text
  } catch {
    return null
  } finally {
    if (fd != null) closeSync(fd)
  }
}

/**
 * Did any session transcript of this folder receive one of these WhatsApp message ids?
 * Only files written since `sinceMs` are read, and only their last 4 MB.
 */
export function transcriptsMention(dir: string, ids: string[], sinceMs: number): boolean | null {
  if (!existsSync(dir)) return null
  const want = ids.filter(Boolean)
  if (!want.length) return null
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
    const p = join(dir, e.name)
    const st = statSync(p)
    if (st.mtimeMs < sinceMs) continue
    const len = Math.min(st.size, 4 * 1024 * 1024)
    const buf = Buffer.alloc(len)
    const fd = openSync(p, 'r')
    try { readSync(fd, buf, 0, len, st.size - len) } finally { closeSync(fd) }
    const text = buf.toString('utf8')
    if (want.some(id => text.includes(id))) return true
  }
  return false
}

export function readRollovers(): number[] {
  if (!existsSync(ROLLOVERS)) return []
  return readFileSync(ROLLOVERS, 'utf8').split('\n').map(Number).filter(n => n > 0)
}

export function readCursor(): number | null {
  const p = join(STATE_DIR, 'channel-cursor')
  const n = existsSync(p) ? Number(readFileSync(p, 'utf8')) : NaN
  return Number.isFinite(n) ? n : null
}

export function readHeartbeat(): { pid: number; at: number } | null {
  try {
    const j = JSON.parse(readFileSync(join(STATE_DIR, 'channel-heartbeat'), 'utf8'))
    return Number(j.pid) > 0 && Number(j.at) > 0 ? { pid: Number(j.pid), at: Number(j.at) } : null
  } catch { return null }
}

export function readIntended(): { model: string; effort: string; tag: string } | null {
  try {
    const m = parseSessionConf(readFileSync(SESSION_CONF, 'utf8'))
    return m ? { ...m, tag: (s => sessionTag(s, undefined, [(isOn(s, 'addons') ? addonsStamp(addonsDirFor(STATE_DIR), STATE_DIR) : '') + appsStamp(STATE_DIR), connectStamp(STATE_DIR) ? `c:${connectStamp(STATE_DIR)}` : ''].filter(Boolean).join('|')))(readSettings(STATE_DIR)) } : null
  } catch { return null }
}

/** fresh chat after a quiet spell: switched on? */
export function freshChatOn(): boolean { return isOn(readSettings(STATE_DIR), 'freshChat') }

/** The bridge's own tables, read-only. null = unreadable. */
export function bridgeDb(cursor: number | null): (QueueState & { lastInboundAt: number | null; lastOutboundAt: number | null }) | null {
  const path = join(STATE_DIR, 'bridge.sqlite3')
  if (!existsSync(path)) return null
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout=2000')
      return { ...queueState(db, cursor), ...lastActivity(db) }
    } finally { db.close() }
  } catch { return null }
}

/** GET /health with a short timeout. A frozen bridge = no answer. */
export async function bridgeHealth(timeoutMs = 4000): Promise<{ health: (Health & Record<string, any>) | null; error?: string }> {
  try {
    const token = readFileSync(join(STATE_DIR, 'token'), 'utf8').trim()
    const r = await fetch(`http://127.0.0.1:${PORT}/health`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) return { health: null, error: `HTTP ${r.status}` }
    return { health: await r.json() as any }
  } catch (e) {
    const m = String((e as Error)?.message ?? e)
    return { health: null, error: /abort|timeout/i.test(m) ? `no answer in ${timeoutMs / 1000} s` : m.slice(0, 120) }
  }
}

export async function bridgePost(path: string, body: unknown, timeoutMs = 20_000): Promise<any> {
  const token = readFileSync(join(STATE_DIR, 'token'), 'utf8').trim()
  const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
    method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`)
  return j
}

/** Can this Mac reach WhatsApp at all? macOS's own reachability answer, no traffic sent. null = unknown. */
export function networkReachable(): boolean | null {
  const out = run('/usr/sbin/scutil', ['-r', 'web.whatsapp.com'])
  if (out == null) return null
  if (/Not Reachable/i.test(out)) return false
  return /Reachable/i.test(out) ? true : null
}

export function tmuxSession(): { startedAt: number; rootPid: number } | null {
  const info = run(TMUX, ['display', '-p', '-t', `=${NAME}:`, '#{session_created} #{pane_pid}'])?.trim().split(/\s+/)
  if (!info?.[0] || !info[1]) return null
  return { startedAt: Number(info[0]) * 1000, rootPid: Number(info[1]) }
}

export const capturePane = () => run(TMUX, ['capture-pane', '-p', '-t', `=${NAME}:`]) // exact: never another session whose name starts the same
export const processList = (): ProcRow[] | null => { const o = run('/bin/ps', ['-axo', 'pid=,ppid=,command=']); return o ? parsePs(o) : null }

/** pids under rootPid (any depth) */
export function descendants(rows: ProcRow[], rootPid: number): Set<number> {
  const kids = new Map<number, number[]>()
  for (const r of rows) (kids.get(r.ppid) ?? kids.set(r.ppid, []).get(r.ppid)!).push(r.pid)
  const out = new Set<number>()
  const stack = [...(kids.get(rootPid) ?? [])]
  while (stack.length) {
    const p = stack.pop()!
    if (out.has(p)) continue
    out.add(p)
    stack.push(...(kids.get(p) ?? []))
  }
  return out
}

/**
 * Command line of the live claude process under the pane (scripts/run-session.sh execs into it). Shells
 * and env wrappers that merely carry the same arguments are skipped; a claude installed with npm shows
 * as "node …/cli.js", the native installer's as ".../claude".
 */
export function claudeCommand(rows: ProcRow[], rootPid: number): string | null {
  const under = descendants(rows, rootPid)
  const wrapper = /^(\S*\/)?(zsh|bash|sh|env|tmux|sleep)(\s|$)/
  const r = rows.filter(r => under.has(r.pid) && r.command.includes('--dangerously-load-development-channels') && !wrapper.test(r.command)).at(-1)
  return r?.command ?? null
}
