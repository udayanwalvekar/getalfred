// Telling the Alfred team that an update failed on this Mac (17 Dec 2026), or, since 0.11.3, that something else broke
// here (src/lib/break-report.ts decides when; the owner, 18 Dec 2026: "alfred is still not working on others btw. how do
// we actually debug this? how can other devices send us anon errors?"). The owner: "Each Mac runs these tests before
// they accept an update, don't you think that's a little too much? And if something breaks, then they should tell us,
// and we can auto fix it." So the update no longer runs the full tests on each Mac (a quick start check instead,
// scripts/start-check.ts), and a release that won't start or won't run on some Mac reaches us through this report.
//
// What goes is exactly { version, from, step, macos, chip, node, error, code, at }, each a fixed shape checked here and
// again by the endpoint (server/gap-reports/lib.mjs checkProblem):
//   version  the release that failed here, e.g. "0.11.3"; from: the version this Mac stays on
//   step     where it failed: parts (its packages didn't install), start (its code doesn't load here), updater (its
//            own updater doesn't work here, so it would never update again), services (its
//            background services didn't load), bridge (it didn't answer after the switch), stayed (it stopped
//            answering), settings (its settings don't read); and since 0.11.3 (BREAKS): setup, crash, whatsapp, stuck,
//            claude, unanswered (src/lib/break-report.ts), where from = version and code is a fixed word
//   macos    "15.3.1"; chip "arm64" or "x64"; node "24.15.0" ("" only when a setup stopped before node was there)
//   error    the kind of error: a name like "SyntaxError", or "npm" or "zsh"; "" if none was found
//   code     its code, like "ERR_MODULE_NOT_FOUND", "ENOTFOUND" or "PARSE_ERROR"; or ""
//   at       where in Alfred's own code, like "src/lib/store.ts:120" or "bin/cli:1302"; or ""
// Never the error's words: names and places in Alfred's code only, read out of the log by fixed patterns. So nothing the
// person wrote, no name, no path of theirs, no number and no chat can be in it, and no sentence reaches whoever fixes it
// (the fixing is automatic on our side). No install id.
//
// An update's report goes at most once per release and step on a Mac; a break's once per release, step and code (sentKey),
// and at most BREAKS_PER_DAY a day in all. Always on, like the weekly count (the owner, 20 Dec 2026: "No, I want to
// ensure that all three cannot be turned off"): no "stop counting me", NO_COUNT, CLAUDE_WA_NO_COUNT or DO_NOT_TRACK. Only a real install
// sends: in a sandbox, bin/cli has an address only when a test gives one (a file).

import { appendFileSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const PROBLEM_FILE = 'problem-reports.json'
export const UPDATE_STEPS = ['parts', 'start', 'updater', 'services', 'bridge', 'stayed', 'settings'] as const
/** what else can break (0.11.3): src/lib/break-report.ts, and bin/cli for the setup */
export const BREAKS = ['setup', 'crash', 'whatsapp', 'stuck', 'claude', 'unanswered'] as const
export const STEPS = [...UPDATE_STEPS, ...BREAKS] as const
export const BREAKS_PER_DAY = 4
export type Step = (typeof STEPS)[number]
export const KEYS = ['version', 'from', 'step', 'macos', 'chip', 'node', 'error', 'code', 'at'] as const
export type Problem = Record<(typeof KEYS)[number], string>
export const SEND_TIMEOUT_MS = 10_000
/** How much of the end of each log is read. */
export const LOG_TAIL = 64 * 1024

const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,4}(?:-[0-9a-z.]{1,20})?$/
const SHAPES: Record<(typeof KEYS)[number], RegExp> = {
  version: VERSION,
  from: VERSION,
  step: new RegExp(`^(?:${STEPS.join('|')})$`),
  macos: /^(?:\d{1,2}(?:\.\d{1,2}){0,2})?$/,
  chip: /^(?:arm64|x64)?$/,
  node: /^(?:\d{1,3}\.\d{1,3}\.\d{1,3})?$/,
  // only what signature() can read: an error class's name (ending Error or Exception), npm or zsh (fresh review: a
  // looser shape let anyone put words of their own in a report)
  error: /^(?:(?:[A-Z][A-Za-z0-9]{0,30})?(?:Error|Exception)|npm|zsh)?$/,
  code: /^(?:[A-Z][A-Z0-9_]{1,39})?$/,
  // a path inside Alfred's own folder: no "..", no spaces, at most five parts, an optional line number
  at: /^(?:(?:src|scripts|bin)(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,60}){1,4}(?::\d{1,6})?)?$/,
}

/** Why this can't be sent, or null when it can: exactly the nine fields, each its fixed shape. */
export function problemShape(p: unknown): string | null {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'not an object'
  const keys = Object.keys(p).sort().join(',')
  if (keys !== [...KEYS].sort().join(',')) return `expected exactly ${KEYS.join(', ')}`
  for (const k of KEYS) {
    const v = (p as Record<string, unknown>)[k]
    if (typeof v !== 'string' || !SHAPES[k].test(v)) return `${k} is not the expected shape`
  }
  return null
}

// zsh's own error words, as a code (anything else from zsh is just "zsh" with no code)
const ZSH_KINDS: [RegExp, string][] = [
  [/^parse error/, 'PARSE_ERROR'],
  [/^command not found/, 'COMMAND_NOT_FOUND'],
  [/^no such file or directory/, 'NO_SUCH_FILE'],
  [/^permission denied/, 'PERMISSION_DENIED'],
  [/^bad substitution/, 'BAD_SUBSTITUTION'],
  [/^bad pattern/, 'BAD_PATTERN'],
  [/^no matches found/, 'NO_MATCHES_FOUND'],
  [/^bad math expression/, 'BAD_MATH'],
  [/^unknown file attribute/, 'UNKNOWN_FILE_ATTRIBUTE'],
]

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The roots a log may name this version's folder by: as given, and with links resolved. */
function roots(root: string): string[] {
  const r = root.replace(/\/+$/, '')
  const out = new Set([r])
  try { out.add(realpathSync(r)) } catch {}
  return [...out].filter(Boolean)
}

/** The log as plain lines: a JSON line becomes its text values (a stack inside one comes out as its own lines), and a
 *  file:// address becomes a plain path. When the bridge wrote "fatal" lines, only the last one is read. */
function plain(text: string): string {
  const out: string[] = []
  let fatal: string | null = null
  for (const line of text.split('\n')) {
    let j: unknown = null
    if (line.startsWith('{')) { try { j = JSON.parse(line) } catch {} }
    if (j && typeof j === 'object' && !Array.isArray(j)) {
      const vals = Object.values(j as Record<string, unknown>).filter((v): v is string => typeof v === 'string')
      const block = vals.join('\n')
      if ((j as Record<string, unknown>).event === 'fatal') fatal = block
      out.push(block)
    } else out.push(line)
  }
  const s = fatal ?? out.join('\n')
  return s.replace(/file:\/\/([^\s'"()]+)/g, (_m, p: string) => { try { return decodeURIComponent(p) } catch { return p } })
}

/** The error's kind, code and place in Alfred's code, read from a log by fixed patterns; never its words. The last error
 *  in the text wins (it is the one that ended the step). root is the version's folder: a place outside it is never read. */
export function signature(text: string, root: string): { error: string, code: string, at: string } {
  const s = plain(text)
  const R = `(?:${roots(root).map(escapeRe).join('|')})`
  const lines = s.split('\n')
  const placeRe = new RegExp(`${R}/((?:src|scripts|bin)(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)+)(?::(\\d+))?`)
  const place = (from: number, to: number): string => {
    for (let i = Math.max(0, from); i < Math.min(lines.length, to); i++) {
      const m = placeRe.exec(lines[i])
      if (m) {
        const at = m[2] ? `${m[1]}:${m[2]}` : m[1]
        if (SHAPES.at.test(at)) return at
      }
    }
    return ''
  }
  type Hit = { i: number, error: string, code: string, at: string }
  let hit: Hit | null = null
  const zshRe = new RegExp(`${R}/(bin/cli|scripts/[A-Za-z0-9_][A-Za-z0-9_.-]*\\.sh):(\\d+): (.*)$`)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let m = /npm (?:ERR!|error) code ([A-Z][A-Z0-9_]{1,39})\b/.exec(line)
    if (m) { hit = { i, error: 'npm', code: m[1], at: '' }; continue }
    m = zshRe.exec(line)
    if (m) {
      const kind = ZSH_KINDS.find(([re]) => re.test(m![3]))?.[1] ?? ''
      hit = { i, error: 'zsh', code: kind, at: `${m[1]}:${m[2]}` }
      continue
    }
    m = /(?:^|[\s"'(])(?:Uncaught\s+)?((?:[A-Z][A-Za-z0-9]{0,30})?(?:Error|Exception))(?:\s*\[([A-Z][A-Z0-9_]{1,39})\])?:(?:\s|$)/.exec(line)
    if (m) {
      let code = m[2] ?? ''
      if (!code) {
        // node prints an error's code on its own line below it: code: 'ERR_X'
        for (let k = i + 1; k < Math.min(lines.length, i + 25); k++) {
          const c = /^\s*code: '([A-Z][A-Z0-9_]{1,39})'/.exec(lines[k])
          if (c) { code = c[1]; break }
        }
      }
      // a SyntaxError names the file a few lines above; a stack's first frame of ours is below
      hit = { i, error: m[1], code, at: place(i - 4, i + 25) }
    }
  }
  if (!hit) return { error: '', code: '', at: '' }
  const r = { error: hit.error, code: hit.code, at: hit.at }
  if (!SHAPES.error.test(r.error)) r.error = ''
  if (!SHAPES.code.test(r.code)) r.code = ''
  if (!SHAPES.at.test(r.at)) r.at = ''
  return r
}

/** The end of a log, from a byte where the step began (what was there before is another run's) up to a byte where it
 *  ended (after a switch goes back, the old version writes to the same logs). */
export function readLog(path: string, fromByte = 0, toByte?: number): string {
  try {
    const b = readFileSync(path)
    const end = toByte != null && toByte >= 0 && toByte <= b.length ? toByte : b.length
    const start = Math.max(fromByte > 0 && fromByte <= end ? fromByte : 0, end - LOG_TAIL)
    return b.subarray(start, end).toString('utf8')
  } catch { return '' }
}

/** "PATH", "PATH@FROM" or "PATH@FROM-TO" (bin/cli problem), read. */
export function readLogArg(arg: string): string {
  const m = /^(.*)@(\d+)(?:-(\d+))?$/.exec(arg)
  return m ? readLog(m[1], Number(m[2]), m[3] != null ? Number(m[3]) : undefined) : readLog(arg)
}

type Sent = { sent: Record<string, string> }

function readSent(stateDir: string): Sent {
  try {
    const j = JSON.parse(readFileSync(join(stateDir, PROBLEM_FILE), 'utf8'))
    if (j && typeof j.sent === 'object' && !Array.isArray(j.sent)) return { sent: j.sent }
  } catch {}
  return { sent: {} }
}

const isBreak = (step: string) => (BREAKS as readonly string[]).includes(step)
const day = (now: number) => new Date(now).toISOString().slice(0, 10)
type Keyed = Pick<Problem, 'version' | 'step'> & Partial<Pick<Problem, 'code' | 'error' | 'at'>>
/** The key a report is remembered by: once per release and step for an update; for a break once per release, step and
 *  code (a crash: and its kind and place), so a condition that lasts (WhatsApp logged out, a lapsed sign-in) is told once,
 *  not every day (fresh review, 18 Dec 2026: repeats would fill the server's day and push out a real crash). */
export const sentKey = (p: Keyed) =>
  !isBreak(p.step) ? `${p.version} ${p.step}`
    : p.step === 'crash' ? `${p.version} crash ${p.error || '-'} ${p.code || '-'} ${p.at || '-'}`
      : `${p.version} ${p.step} ${p.code || '-'}`

/** Why nothing goes, or null when the report may go: this one went before, or this Mac sent BREAKS_PER_DAY breaks
 *  today. There is no off switch (20 Dec 2026). */
export function holdBack(stateDir: string, p: Keyed, now = Date.now()): string | null {
  const sent = readSent(stateDir).sent
  if (sent[sentKey(p)]) return 'sent before'
  if (isBreak(p.step) && Object.entries(sent).filter(([k, d]) => d === day(now) && isBreak(k.split(' ')[1] ?? '')).length >= BREAKS_PER_DAY) return 'enough sent today'
  return null
}

function writeSent(stateDir: string, s: Sent): void {
  const f = join(stateDir, PROBLEM_FILE)
  writeFileSync(f + '.tmp', JSON.stringify({ sent: Object.fromEntries(Object.entries(s.sent).slice(-40)) }) + '\n', { mode: 0o600 })
  renameSync(f + '.tmp', f)
}

/** Marks it sent, with the day (the newest 40 are kept). Throws when it can't be written: then nothing may be sent. */
export function remember(stateDir: string, p: Keyed, now = Date.now()): void {
  const s = readSent(stateDir)
  s.sent[sentKey(p)] = day(now)
  writeSent(stateDir, s)
}

/** Takes the mark back (a send that never reached the endpoint, or came back "full today", goes again later). */
export function forget(stateDir: string, p: Keyed): void {
  const s = readSent(stateDir)
  delete s.sent[sentKey(p)]
  writeSent(stateDir, s)
}

/** Sends it: an https address gets one POST; "file:PATH" (tests only) gets the line written there. */
export async function sendProblem(url: string, p: Problem, fetchImpl: typeof fetch = fetch): Promise<string> {
  const why = problemShape(p)
  if (why) return `not sent: ${why}`
  if (url.startsWith('file:')) {
    try { appendFileSync(url.slice(5), JSON.stringify(p) + '\n'); return 'sent' } catch (e) { return `not sent: ${String((e as Error)?.name ?? 'error')}` }
  }
  if (!/^https:\/\/[^\s]+$/.test(url)) return 'not sent: not an https address'
  try {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(p),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    return r.ok ? 'sent' : `not sent: the endpoint answered ${r.status}`
  } catch (e) {
    return `not sent: ${String((e as Error)?.name ?? 'error')}`
  }
}
