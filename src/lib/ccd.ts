// ccd: the owner's tool (its own README has the rest) that keeps several Claude accounts on a Mac and starts Claude
// Code on the one with the most room. His rule (7 Dec 2026): "We have to make sure Alfred or all the packages that I
// build, they should always use CCD. If the person has CCD, if not, then you can use whatever command they have."
//
// So every Claude call Alfred makes goes through ccd when this Mac has it, and the way it always did when not:
//   - found: `ccd` on the PATH, in ~/.local/bin or ~/.local/share/ccd; `ccd version` must say 1.2.0 or later (the
//     first that lets a program ask: CCD_SKIP, `ccd-account=<key>` on stderr, exit 75 = no account has room). A
//     newer word is never sent to an older ccd: 1.4.2 reads any word it doesn't know as words for Claude.
//   - only with at least one account added to it (`ccd add`): with none, ccd has nothing more than the login.
//   - looked up at most every 12 hours (and at each start); nothing is asked over the network to find it.
//   - the call itself: the same words, started as `ccd <words>` instead of `claude <words>`, with CCD_SKIP set.
//     ccd checks the accounts (~1.3 s with 5), puts the chosen account's token in that one call's environment and
//     becomes claude. It never falls back to the login by itself then: when it starts nothing (75 = no account has
//     room, 1 = could not check), the call runs the old way, and ccd rests for 10 minutes.
//   - Alfred's own saved token (`claude setup-token`, kept because the Mac's login could not be used from the
//     background) means the login is passed over: CCD_SKIP=main.
// The token never passes through here: ccd reads its own Keychain items.

import { execFile, execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

export const CCD_MIN = [1, 2, 0] as const
/** how long a finding (ccd here or not) is trusted */
export const CCD_RECHECK_MS = 12 * 3600_000
/** after ccd started nothing (no room, or could not check), calls go the old way for this long */
export const CCD_REST_MS = 10 * 60_000
/** an account the main session stopped at a usage limit on is passed over at the next starts for this long */
export const LIMITED_FOR_MS = 60 * 60_000
/** an account whose sign-in Claude refused in the main session (src/lib/claude-blocked.ts) is passed over this long */
export const REFUSED_FOR_MS = 6 * 3600_000

export type Ccd = { path: string; version: string }

function versionOk(v: string): boolean {
  const n = v.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((n[i] ?? 0) !== CCD_MIN[i]) return (n[i] ?? 0) > CCD_MIN[i]
  }
  return true
}

/** ccd's settings folder, the way ccd itself finds it */
export function ccdHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CCD_HOME || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'ccd')
}

/** the keys of the accounts added with `ccd add` (names only; tokens are in the Keychain, never read here) */
export function addedKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const d = JSON.parse(readFileSync(join(ccdHome(env), 'config.json'), 'utf8'))
    return Array.isArray(d?.accounts) ? d.accounts.map((a: any) => String(a?.key ?? '')).filter((k: string) => /^[\w.@-]+$/.test(k)) : []
  } catch { return [] }
}
export const addedAccounts = (env: NodeJS.ProcessEnv = process.env): number => addedKeys(env).length

function runnable(p: string): boolean {
  try { accessSync(p, constants.X_OK); return true } catch { return false }
}

/**
 * ccd on this Mac, new enough and with an added account, or null (with why, for the log).
 * CLAUDE_WA_CCD: "0" or "off" = never use it; a path = that program (tests). The tests and the update's self-check run
 * with CLAUDE_WA_NO_CONFIG=1 and the person's real HOME: they never look for the person's own ccd.
 */
export function findCcd(env: NodeJS.ProcessEnv = process.env): { ccd: Ccd | null; why: string } {
  const look = lookFor(env)
  if ('done' in look) return look.done
  let older: string | null = null
  for (const p of look.places) {
    let out = ''
    try {
      out = execFileSync(p, ['version'], { env: look.env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    } catch { continue }
    const j = judge(p, out, look.env)
    if (j === 'older') { older = out.trim().slice(4); continue }
    if (j) return j
  }
  return { ccd: null, why: older ? `ccd ${older} is older than ${CCD_MIN.join('.')}` : 'no ccd on this Mac' }
}

/** findCcd without holding up the caller (the bridge looks again every 12 hours while messages come in) */
export async function findCcdAsync(env: NodeJS.ProcessEnv = process.env): Promise<{ ccd: Ccd | null; why: string }> {
  const look = lookFor(env)
  if ('done' in look) return look.done
  let older: string | null = null
  for (const p of look.places) {
    const out = await new Promise<string | null>(res => execFile(p, ['version'], { env: look.env, encoding: 'utf8', timeout: 5000 }, (e, so) => res(e ? null : so)))
    if (out == null) continue
    const j = judge(p, out, look.env)
    if (j === 'older') { older = out.trim().slice(4); continue }
    if (j) return j
  }
  return { ccd: null, why: older ? `ccd ${older} is older than ${CCD_MIN.join('.')}` : 'no ccd on this Mac' }
}

function lookFor(env: NodeJS.ProcessEnv): { done: { ccd: null; why: string } } | { places: string[]; env: NodeJS.ProcessEnv } {
  const set = env.CLAUDE_WA_CCD?.trim()
  if (set === '0' || set === 'off') return { done: { ccd: null, why: 'switched off (CLAUDE_WA_CCD)' } }
  if (!set && env.CLAUDE_WA_NO_CONFIG === '1') return { done: { ccd: null, why: 'not looked for (tests)' } }
  const home = env.HOME || homedir()
  const all = set ? [set]
    : [...(env.PATH ?? '').split(delimiter).filter(Boolean).map(d => join(d, 'ccd')),
      join(home, '.local', 'bin', 'ccd'), join(home, '.local', 'share', 'ccd', 'ccd')]
  return { places: [...new Set(all)].filter(p => existsSync(p) && runnable(p)), env: { ...env, HOME: home } }
}

/** what `ccd version` said: ccd to use, 'older', ccd with no account (a final answer), or null (not ccd) */
function judge(p: string, out: string, env: NodeJS.ProcessEnv): { ccd: Ccd | null; why: string } | 'older' | null {
  const m = out.match(/^ccd (\d+\.\d+\.\d+)\s*$/m)
  if (!m) return null
  if (!versionOk(m[1]!)) return 'older'
  if (addedAccounts(env) < 1) return { ccd: null, why: `ccd ${m[1]} has no account added (ccd add)` }
  return { ccd: { path: p, version: m[1]! }, why: `ccd ${m[1]}` }
}

type Found = { ccd: Ccd | null; why: string }
/**
 * The finding, kept for CCD_RECHECK_MS, and the rest after ccd started nothing. One per process. The first look is
 * made at once (the bridge makes it at start); later ones run in the background and the old finding serves meanwhile,
 * so a message never waits on `ccd version`.
 */
export class CcdState {
  private found: { at: number } & Found | null = null
  private looking = false
  private restUntil = 0
  private o: { find?: () => Found; findAsync?: () => Promise<Found>; now?: () => number; log?: (event: string, data: Record<string, unknown>) => void }
  constructor(o: CcdState['o'] = {}) { this.o = o }
  private now(): number { return (this.o.now ?? Date.now)() }
  /** the bridge's log, for what was found and when ccd started nothing */
  attach(log: (event: string, data: Record<string, unknown>) => void): void { this.o.log = log }

  private take(f: Found): void {
    const was = this.found?.why
    this.found = { at: this.now(), ...f }
    if (f.why !== was) this.o.log?.('ccd', { found: !!f.ccd, why: f.why })
  }

  /** ccd to start this call with, or null = the old way */
  current(): Ccd | null {
    if (!this.found) this.take((this.o.find ?? findCcd)())
    else if (this.now() - this.found.at >= CCD_RECHECK_MS && !this.looking) {
      this.looking = true
      ;(this.o.findAsync ?? findCcdAsync)().then(f => this.take(f), () => {}).finally(() => { this.looking = false })
    }
    if (this.now() < this.restUntil) return null
    return this.found!.ccd
  }

  /** ccd was asked and started nothing (no room, could not check, or too slow to pick): the old way for CCD_REST_MS */
  rest(code: number | null): void {
    this.restUntil = this.now() + CCD_REST_MS
    this.o.log?.('ccd_started_nothing', { code })
  }
}

export const ccdState = new CcdState()

/**
 * The environment for one call through ccd: CCD_SKIP set (even empty) so ccd names the account it picked and never
 * falls back to the login by itself; `main` (the Mac's login) passed over when Alfred has its own saved token.
 */
export function ccdEnv(env: NodeJS.ProcessEnv, o: { ownToken: boolean; skip?: string[] }): NodeJS.ProcessEnv {
  const skip = [...(o.ownToken ? ['main'] : []), ...(o.skip ?? [])]
  return { ...env, CCD_SKIP: [...new Set(skip)].join(',') }
}

/** The account ccd started a call on (`ccd-account=<key>` on stderr), or null = ccd started nothing. */
export function ccdAccount(stderr: string | null | undefined): string | null {
  const m = [...(stderr ?? '').matchAll(/^ccd-account=(\S+)\s*$/gm)]
  return m.length ? m[m.length - 1]![1]! : null
}

// --------------------------------------------------------------------------------------------- the main session

/** Where the session-starting script notes the account ccd started the session on. */
export const SESSION_ACCOUNT_FILE = 'session-account.json'
/** Accounts the session stopped at a usage limit on, each with when to try it again. */
export const LIMITED_FILE = 'ccd-limited.json'
/** Accounts whose sign-in Claude refused in the session (a lapsed or revoked login), each with when to try it again. */
export const REFUSED_FILE = 'ccd-refused.json'

export function readJson<T>(path: string): T | null {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return null }
}
export function writeJson(path: string, v: unknown): void {
  writeFileSync(path + '.tmp', JSON.stringify(v))
  renameSync(path + '.tmp', path)
}

/** accounts still passed over (their time not up) */
export function limitedNow(stateDir: string, now = Date.now()): string[] {
  const d = readJson<Record<string, number>>(join(stateDir, LIMITED_FILE)) ?? {}
  return Object.entries(d).filter(([k, until]) => /^[\w.@-]+$/.test(k) && typeof until === 'number' && until > now).map(([k]) => k)
}
export function noteLimited(stateDir: string, account: string, now = Date.now(), file = LIMITED_FILE, forMs = LIMITED_FOR_MS): void {
  if (!/^[\w.@-]+$/.test(account)) return
  const path = join(stateDir, file)
  const d = readJson<Record<string, number>>(path) ?? {}
  for (const [k, until] of Object.entries(d)) if (typeof until !== 'number' || until <= now) delete d[k]
  d[account] = now + forMs
  writeJson(path, d)
}
/** Accounts whose sign-in was refused, still passed over (kept apart from the limited ones: those count for "the old way"). */
export function refusedNow(stateDir: string, now = Date.now()): string[] {
  const d = readJson<Record<string, number>>(join(stateDir, REFUSED_FILE)) ?? {}
  return Object.entries(d).filter(([k, until]) => /^[\w.@-]+$/.test(k) && typeof until === 'number' && until > now).map(([k]) => k)
}
export const noteRefused = (stateDir: string, account: string, now = Date.now()): void => noteLimited(stateDir, account, now, REFUSED_FILE, REFUSED_FOR_MS)

/**
 * The account the live session was started on through ccd, and its chat's id (its file is <transcripts>/<id>.jsonl),
 * if it was (noted at or after `startedAt`).
 */
export function sessionAccount(stateDir: string, startedAt: number | null): { account: string; sessionId: string } | null {
  const d = readJson<{ account?: string; at?: number; sessionId?: string }>(join(stateDir, SESSION_ACCOUNT_FILE))
  if (!d?.account || typeof d.at !== 'number' || startedAt == null || !/^[0-9a-f-]{36}$/.test(d.sessionId ?? '')) return null
  return d.at >= startedAt - 5000 ? { account: d.account, sessionId: d.sessionId! } : null
}

const LIMITS = new Set(['usage_limit_reached', 'model_requires_usage_credits'])

/**
 * Has this chat stopped at a usage limit (or at "your organization has disabled Claude subscription access") since
 * `sinceMs`, and not answered since? Read the way ccd reads a chat
 * (Claude Code writes the limit into the chat's file as an API error line): only lines at or after `sinceMs` count,
 * so a chat that was carried over and still shows the old limit is not sent on again.
 */
export function stoppedAtLimit(jsonl: string, sinceMs: number): boolean {
  let limited = false
  for (const raw of jsonl.split('\n')) {
    if (!raw.trim()) continue
    let d: any
    try { d = JSON.parse(raw) } catch { continue }
    if ((d.type !== 'user' && d.type !== 'assistant') || d.isSidechain) continue
    const at = Date.parse(d.timestamp ?? '')
    if (!(at >= sinceMs)) continue
    if (d.type !== 'assistant') continue
    if (d.isApiErrorMessage) {
      const text = JSON.stringify(d.message?.content ?? '').toLowerCase()
      if (LIMITS.has(d.apiError) || d.error === 'oauth_org_not_allowed'
        || (d.error === 'rate_limit' && /you.ve (hit|reached) your .*limit/.test(text))) limited = true
    } else if (d.message?.model !== '<synthetic>') {
      limited = false // it answered after the limit: it has carried on since
    }
  }
  return limited
}
