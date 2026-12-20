// When Claude itself can't answer: her plan is at its usage limit, or the Mac's Claude login has lapsed (FB-4, FB-5 in
// the fresh-user stories, 12 Dec 2026). The bridge stays connected and every message reaches the session, so before
// this nothing looked broken: she got "On it." (or nothing) and then silence, once for 14.5 hours (8 Dec 2026).
//
// Read the way ccd reads a chat (src/lib/ccd.ts stoppedAtLimit): Claude Code writes the refusal into the session's
// own chat file as an assistant line with isApiErrorMessage (a "<synthetic>" model). Only lines written since the
// session started count; a real answer after them means it has carried on.
//
// What happens with it (scripts/watchdog.ts, every 20 s):
//   - she is told once per spell, in one fixed line from the bridge (no model): what happened and what to do;
//   - while it lasts, a new message of hers gets a short "still" line instead of "On it." (at most every 10 minutes);
//   - what she sent meanwhile is handed to a fresh session after the limit resets (or every 30 minutes when the time
//     can't be read);
//   - the first real answer ends the spell.
//
// A lapsed sign-in is mended first, quietly (19 Dec 2026: a LOGIN report from a friend's Mac, no logs). Most Alfreds run
// on the Mac's own claude.ai login, the one the person's own Claude Code uses too: Claude Code renews it in the keychain
// from whichever process gets there first, and a login refused in one long-running session is often fine again for a
// fresh one (code.claude.com/docs/en/errors#not-logged-in, #login-expired). So a login refusal gets a quiet fresh session
// at once, on the next sign-in this Mac has (a saved token that was refused is set aside, a ccd account passed over);
// she is told only when that one is refused too (or after LOGIN_TELL_MS, never silence). Then the watchdog watches the
// sign-in itself (watchSignin) and hands over what waited within minutes of it changing, with nothing asked of her.
// The report says which sign-in and how it was refused, as fixed words (blockedCode): LOGIN_MAC_EXPIRED and the like.

import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PRODUCT } from './product.ts'

export type BlockedKind = 'limit' | 'login' | 'account'
/**
 * Which sign-in the session was started on (scripts/run-session.sh notes it in SIGNIN_FILE): Alfred's own saved token
 * (file or keychain item), the Mac's own Claude Code login, an account ccd added, or ccd's pick of the Mac's login.
 */
export type SigninSource = 'TOKEN' | 'MAC' | 'CCD' | 'CCD_MAIN'
/** How Claude Code said the sign-in was refused, as a fixed word (never its words). */
export type LoginWhy = 'TIME_LIMIT' | 'EXPIRED' | 'NO_LOGIN' | 'REVOKED' | 'REFUSED' | 'KEYCHAIN' | 'OTHER'
export type Seen =
  | { state: 'blocked'; kind: BlockedKind; resets: string | null; at: number; why?: LoginWhy }
  | { state: 'answered'; at: number }
  | { state: 'quiet' }

const LIMIT_ERRORS = new Set(['usage_limit_reached', 'model_requires_usage_credits'])

/** What the session's chat file says since `sinceMs`: the last refusal, a real answer after it, or nothing yet. */
export function readBlocked(jsonl: string, sinceMs: number): Seen {
  let seen: Seen = { state: 'quiet' }
  for (const raw of jsonl.split('\n')) {
    if (!raw.trim()) continue
    let d: any
    try { d = JSON.parse(raw) } catch { continue }
    if (d.type !== 'assistant' || d.isSidechain) continue
    const at = Date.parse(d.timestamp ?? '')
    if (!(at >= sinceMs)) continue
    if (d.isApiErrorMessage) {
      const text = textOf(d.message?.content)
      const kind = kindOf(d, text)
      if (kind) seen = { state: 'blocked', kind, resets: kind === 'limit' ? resetsText(text) : null, at, ...(kind === 'login' ? { why: loginWhy(text) } : {}) }
    } else if (d.message?.model !== '<synthetic>') {
      seen = { state: 'answered', at }
    }
  }
  return seen
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join(' ')
}

function kindOf(d: any, text: string): BlockedKind | null {
  if (d.error === 'oauth_org_not_allowed' || /organization has disabled/i.test(text)) return 'account'
  if (LIMIT_ERRORS.has(d.apiError) || (d.error === 'rate_limit' && /you.ve (hit|reached) your .*limit/i.test(text))) return 'limit'
  if (d.error === 'authentication_failed' || LOGIN_WORDS.test(text)) return 'login'
  return null
}

// Claude Code's own words for a refused sign-in (code.claude.com/docs/en/errors, Authentication; Claude Code 2.1.353)
const LOGIN_WORDS = /login expired|please run \/login|oauth token has expired|invalid api key|reached its time limit|not logged in|token revoked|sign-in was not accepted|authentication required|session expired|could not be refreshed|failed to authenticate/i

/** The refusal's words as one fixed word: what kind of lapse it was. Order matters: the most telling first. */
export function loginWhy(text: string): LoginWhy {
  if (/reached its time limit/i.test(text)) return 'TIME_LIMIT'          // the login's end date: using it never extends it
  if (/keychain|credential store/i.test(text)) return 'KEYCHAIN'          // the Mac's keychain could not be read (locked)
  if (/revoked/i.test(text)) return 'REVOKED'
  if (/not logged in|authentication required|no usable credential|could not resolve authentication/i.test(text)) return 'NO_LOGIN'
  if (/expired|could not be refreshed/i.test(text)) return 'EXPIRED'      // its renewal was refused (another program renewed it)
  if (/invalid|not accepted|rejected|does not have access/i.test(text)) return 'REFUSED'
  return 'OTHER'
}

/** "You've hit your weekly limit · resets Dec 7 at 9:30am (Asia/Calcutta)" -> "Dec 7 at 9:30am" */
export function resetsText(text: string): string | null {
  const m = text.match(/resets\s+(?:at\s+)?([^·\n()]{2,40}?)\s*(?:\(|·|$)/i)
  const t = m?.[1]?.trim().replace(/[.,]+$/, '')
  return t && /\d/.test(t) ? t : null
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/**
 * When the limit resets, in this Mac's time (Claude Code shows it in local time): "3:45pm", "3pm", "Dec 7 at 9:30am",
 * "15:45". null = can't tell. A time with no date that has passed today is tomorrow's.
 */
export function resetAt(text: string | null, now: number): number | null {
  if (!text) return null
  // the time: "9:30am", "3pm", "15:45" (a bare number, like the 7 in "Dec 7", is not a time)
  const tm = [...text.matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?![\w:])/gi)].find(x => x[2] != null || x[3] != null)
  if (!tm) return null
  let h = Number(tm[1]), min = Number(tm[2] ?? 0)
  const ap = tm[3]?.toLowerCase()
  if (ap === 'pm' && h < 12) h += 12
  if (ap === 'am' && h === 12) h = 0
  if (h > 23 || min > 59) return null
  const n = new Date(now)
  const dm = text.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i)
  if (dm) {
    const d = new Date(n.getFullYear(), MONTHS.indexOf(dm[1]!.toLowerCase()), Number(dm[2]), h, min)
    if (d.getTime() < now - 2 * 86400_000) d.setFullYear(d.getFullYear() + 1)
    return d.getTime()
  }
  const d = new Date(n.getFullYear(), n.getMonth(), n.getDate(), h, min)
  if (d.getTime() <= now) d.setDate(d.getDate() + 1)
  return d.getTime()
}

/**
 * The spell the watchdog keeps between ticks (in its own state file). `refusedAt` = the newest refusal's own time
 * (from the chat file), so a time-only reset ("3:45pm") is the next 3:45 after it, whenever the watchdog looks.
 * `told` = what she was told last ("limit|3:45pm"): a new kind or a new reset time is told again, a repeat never.
 */
export type Spell = {
  kind: BlockedKind; resets: string | null; since: number; refusedAt?: number; told: string[]; lastRetryAt: number | null
  /** a lapsed sign-in: which one was refused last, how, and whether Alfred's saved token was refused earlier in it */
  source?: SigninSource | null; why?: LoginWhy | null; fromToken?: boolean
}

export type BlockedStep = {
  spell: Spell | null
  /** tell her (POST /claude-blocked with this); waiting = a message of hers is unanswered */
  tell: { kind: BlockedKind; resets: string | null; waiting: boolean } | null
  /** the spell ended: the bridge stops saying "still" */
  clear: boolean
  /** hand everything unanswered to a fresh session now (a watchdog restart, nothing said); the caller notes the
   *  attempt with retried() only when the restart really happens */
  retry: string | null
}

export const RETRY_UNKNOWN_MS = 30 * 60_000
/** a lapsed sign-in nobody has fixed yet: a fresh session this often anyway (watchSignin usually sees the fix first) */
export const RETRY_LOGIN_MS = 30 * 60_000
/** an account its organization switched off */
export const RETRY_ACCOUNT_MS = 60 * 60_000
/** a lapsed sign-in is told when a fresh session was refused too, or after this long whatever happened (never silence) */
export const LOGIN_TELL_MS = 10 * 60_000
/** never two retries closer than this, whatever the reset time says */
export const RETRY_MIN_GAP_MS = 5 * 60_000
/** a session that ccd started gets this long to move to another account by itself before she is told */
export const CCD_GRACE_MS = 6 * 60_000
/** a fix at the Mac ("fix Alfred's sign-in": `<name> claude-check` found Claude answering) asks for a retry now */
export const RETRY_NOW_FILE = 'claude-retry-now'
/** the watchdog's restart reasons for a retry start with this (the hand-over then includes messages handed over before) */
export const RETRY_REASON = 'Claude refused before: '
export const toldKey = (kind: BlockedKind, resets: string | null) => `${kind}|${resets ?? ''}`

export function stepBlocked(o: {
  now: number; seen: Seen | null; prev: Spell | null; waiting: boolean; busy: boolean; viaCcd: boolean; retryNow?: boolean
  /** the sign-in the live session started on (sessionSignin) */
  source?: SigninSource | null
  /** when the sign-in on this Mac last changed (watchSignin): a fix made since the last retry gets one now */
  signinChangedAt?: number | null
}): BlockedStep {
  const out: BlockedStep = { spell: o.prev, tell: null, clear: false, retry: null }
  const seen = o.seen ?? { state: 'quiet' }
  if (seen.state === 'answered') {
    if (o.prev) { out.spell = null; out.clear = true }
    return out
  }
  if (seen.state === 'blocked') {
    const s: Spell = o.prev ? { ...o.prev, told: [...o.prev.told] } : { kind: seen.kind, resets: seen.resets, since: seen.at, told: [], lastRetryAt: null }
    s.kind = seen.kind
    s.refusedAt = Math.max(s.refusedAt ?? 0, seen.at)
    if (seen.resets) s.resets = seen.resets
    if (seen.kind === 'login') {
      s.why = seen.why ?? 'OTHER'
      if (o.source) s.source = o.source
      if (o.source === 'TOKEN') s.fromToken = true
    }
    out.spell = s
    // ccd moves a limited session to another account by itself (the watchdog's own rule): give that its chance first
    const grace = o.viaCcd && s.kind !== 'login' ? CCD_GRACE_MS : 0
    // a lapsed sign-in: a fresh session on the next sign-in this Mac has goes first; told only when that one is refused
    // too (its refusal came after the retry), or after LOGIN_TELL_MS when no retry could happen (busy, nothing waiting)
    const mendFirst = s.kind === 'login' && !(s.lastRetryAt != null && seen.at > s.lastRetryAt) && o.now - s.since < LOGIN_TELL_MS
    const key = toldKey(s.kind, s.kind === 'limit' ? s.resets : null)
    if (!s.told.includes(key) && o.now - s.since >= grace && !mendFirst) {
      out.tell = { kind: s.kind, resets: s.resets, waiting: o.waiting }
      s.told.push(key)
    }
  } else if (o.prev?.kind === 'login' && !o.prev.told.length && o.now - o.prev.since >= LOGIN_TELL_MS) {
    // the fresh session has said nothing at all for ten minutes (never got what waited, or refused in words not known
    // here): she is told all the same, never left with silence (fresh review, 20 Dec 2026)
    out.spell = { ...o.prev, told: [toldKey('login', null)] }
    out.tell = { kind: 'login', resets: null, waiting: o.waiting }
  }
  const s = out.spell
  if (!s || !o.waiting || o.busy) return out
  if (!s.told.length && s.kind !== 'login') return out
  const sinceLast = o.now - (s.lastRetryAt ?? 0)
  const fixedSince = o.signinChangedAt != null && o.signinChangedAt > (s.lastRetryAt ?? 0)
  if (o.now >= retryDue(s) || ((o.retryNow || fixedSince) && sinceLast >= 60_000)) {
    out.retry = RETRY_REASON + (s.kind === 'limit' ? 'the plan limit should have reset; handing over what waited' : 'trying again after the sign-in problem')
  }
  return out
}

/** When to hand what waited to a fresh session next. */
export function retryDue(s: Spell): number {
  const at = s.refusedAt ?? s.since
  const last = s.lastRetryAt ?? 0
  let due: number
  if (s.kind === 'limit') {
    const r = resetAt(s.resets, at)
    due = r != null && r > at ? r + 60_000 : Math.max(at, last) + RETRY_UNKNOWN_MS
  } else if (s.kind === 'login' && s.lastRetryAt == null) due = at   // the first one at once: often that mends it
  else due = Math.max(at, last) + (s.kind === 'login' ? RETRY_LOGIN_MS : RETRY_ACCOUNT_MS)
  return Math.max(due, last + RETRY_MIN_GAP_MS)
}

/** The watchdog really restarted the session for a retry: noted, so the next one is measured from it. */
export const retried = (s: Spell, now: number): Spell => ({ ...s, lastRetryAt: now })

// ------------------------------------------------------------------------------------------- which sign-in, and its fix

/** How the live session was signed in, written by scripts/run-session.sh at every start: {"source","fp","at"}. */
export const SIGNIN_FILE = 'session-signin.json'
/**
 * Alfred's saved token that Claude refused: {"fp","at"}. Set aside (scripts/run-session.sh, ClaudeAuth) until a new one
 * is saved or TOKEN_REFUSED_FOR_MS has passed (a passing refusal must not keep a Mac whose own login can't be used from
 * the background off its token for good; fresh review, 20 Dec 2026). The watchdog also takes the mark back when the
 * Mac's login is refused after it, so the tries go back and forth between the two.
 */
export const TOKEN_REFUSED_FILE = 'claude-token-refused.json'
export const TOKEN_REFUSED_FOR_MS = 6 * 3600_000
const FP = /^[0-9a-f]{16}$/

/** A token's print: the first 16 hex of its SHA-256, without any whitespace (run-session.sh does the same with
 *  `shasum -a 256 | cut -c1-16`). Never the token. */
export const tokenPrint = (token: string): string => createHash('sha256').update(token.replace(/\s+/g, '')).digest('hex').slice(0, 16)

/** The sign-in the session started at or after `startedAt` was started on, as run-session.sh noted it; null = unknown. */
export function sessionSignin(stateDir: string, startedAt: number | null): { source: 'token' | 'keychain' | 'login' | 'ccd'; fp: string | null } | null {
  try {
    const d = JSON.parse(readFileSync(join(stateDir, SIGNIN_FILE), 'utf8'))
    if (startedAt == null || typeof d?.at !== 'number' || d.at < startedAt - 5000) return null
    if (!['token', 'keychain', 'login', 'ccd'].includes(d.source)) return null
    return { source: d.source, fp: typeof d.fp === 'string' && FP.test(d.fp) ? d.fp : null }
  } catch { return null }
}

/** The fixed word for it: a session ccd started is ccd's (on the Mac's login when ccd picked `main`). */
export function signinSource(note: { source: string } | null, ccdAccount: string | null): SigninSource | null {
  if (ccdAccount) return ccdAccount === 'main' ? 'CCD_MAIN' : 'CCD'
  if (!note) return null
  return note.source === 'token' || note.source === 'keychain' ? 'TOKEN' : note.source === 'login' ? 'MAC' : null
}

/** The print of the saved token Claude refused in the last TOKEN_REFUSED_FOR_MS, or null. */
export function refusedTokenPrint(stateDir: string, now = Date.now()): string | null {
  try {
    const d = JSON.parse(readFileSync(join(stateDir, TOKEN_REFUSED_FILE), 'utf8'))
    if (typeof d?.at !== 'number' || now - d.at >= TOKEN_REFUSED_FOR_MS) return null
    return typeof d.fp === 'string' && FP.test(d.fp) ? d.fp : null
  } catch { return null }
}
/** The Mac's own login was refused after the token was set aside: the token gets its turn again at the next start. */
export function clearTokenRefused(stateDir: string): void {
  try { unlinkSync(join(stateDir, TOKEN_REFUSED_FILE)) } catch { /* not there */ }
}
export function markTokenRefused(stateDir: string, fp: string, now: number): void {
  if (!FP.test(fp)) return
  const p = join(stateDir, TOKEN_REFUSED_FILE)
  writeFileSync(p + '.tmp', JSON.stringify({ fp, at: now }), { mode: 0o600 })
  renameSync(p + '.tmp', p)
}

/**
 * The problem report's code for Claude refusing (src/lib/break-report.ts): LIMIT, ACCOUNT, or for a lapsed sign-in
 * LOGIN_<which sign-in>_<how>, e.g. LOGIN_MAC_EXPIRED, LOGIN_TOKEN_REVOKED, LOGIN_MAC_AFTER_TOKEN_NO_LOGIN (the saved
 * token was refused, and then the Mac's login too). Fixed words only; LOGIN when it can't say more.
 */
export function blockedCode(s: Pick<Spell, 'kind' | 'source' | 'why' | 'fromToken'>): string {
  if (s.kind !== 'login') return s.kind.toUpperCase()
  const src = s.source === 'MAC' && s.fromToken ? 'MAC_AFTER_TOKEN' : s.source
  const code = ['LOGIN', src, s.why].filter(Boolean).join('_')
  return /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : 'LOGIN'
}

/**
 * Watching the sign-in itself while a lapse lasts, so a fix made anywhere on the Mac (she signs in again in her own
 * Claude Code or the Claude app, a new token, `ccd add`) is picked up in minutes, with nothing more asked of her.
 * `read` gives the sign-in's stamp now (scripts/watchdog.ts: `claude auth status` for the Mac's login, the token's
 * print, ccd's accounts), or null when it can't tell. Read at most every SIGNIN_CHECK_MS; `changedAt` = when it last
 * differed from what it was when the lapse began.
 */
export const SIGNIN_CHECK_MS = 2 * 60_000
export type SigninWatch = { source: SigninSource | null; base: string | null; at: number; changedAt: number | null }
export function watchSignin(prev: SigninWatch | null, o: { now: number; active: boolean; source: SigninSource | null; read: () => string | null }): SigninWatch | null {
  if (!o.active) return null
  if (prev && prev.source === o.source && o.now - prev.at < SIGNIN_CHECK_MS) return prev
  const stamp = o.read()
  if (!prev || prev.source !== o.source || prev.base == null) return { source: o.source, base: stamp, at: o.now, changedAt: prev?.source === o.source ? prev.changedAt : null }
  if (stamp != null && stamp !== prev.base) return { source: o.source, base: stamp, at: o.now, changedAt: o.now }
  return { ...prev, at: o.now }
}

// ---------------------------------------------------------------------------------------------------- her words

const where = () => `At your Mac, open the Claude app and say: fix ${PRODUCT.title}'s sign-in.`

/** The one line when the spell starts (the bridge says it, no model). */
export function blockedLine(kind: BlockedKind, resets: string | null, waiting = true): string {
  // waiting = a message of hers is unanswered; otherwise a timed task (the morning brief) ran into it
  if (kind === 'limit') return `Your Claude plan has hit its usage limit${resets ? ` until ${resets}` : ''}. ${waiting ? "I'll answer what you sent once it resets." : "Anything you send waits till then."}`
  if (kind === 'account') return `Claude won't run on this account any more (it says the organization turned it off). ${where()}`
  // said only after a fresh session on the Mac's next sign-in was refused too; the watchdog hands over what waited by
  // itself within minutes of the sign-in changing (watchSignin), so the promise holds with nothing else from her
  return `Claude needs you to sign in again on your Mac. ${where()} ${waiting ? "I'll answer what you sent once you have." : 'Anything you send waits till you have.'}`
}

/** A new message while it lasts (instead of "On it."). */
export function stillLine(kind: BlockedKind, resets: string | null): string {
  if (kind === 'limit') return `Still at your Claude plan's limit${resets ? ` (it resets ${resets})` : ''}. I'll answer this then.`
  return `I still can't reach Claude: it needs you to sign in again on your Mac. ${where()}`
}

/** The bridge's record of the spell, so a restart of the bridge keeps it. */
export type BridgeSpell = { kind: BlockedKind; resets: string | null; since: string; stillAt?: number }
export const SPELL_FILE = 'claude-blocked.json'
export function readSpell(stateDir: string): BridgeSpell | null {
  try {
    const d = JSON.parse(readFileSync(join(stateDir, SPELL_FILE), 'utf8'))
    return d && (d.kind === 'limit' || d.kind === 'login' || d.kind === 'account') ? d : null
  } catch { return null }
}
export function writeSpell(stateDir: string, s: BridgeSpell | null): void {
  const p = join(stateDir, SPELL_FILE)
  writeFileSync(p + '.tmp', JSON.stringify(s))
  renameSync(p + '.tmp', p)
}

/** The live session's chat id, written by scripts/run-session.sh at every start (ccd or not). */
export const SESSION_CHAT_FILE = 'session-chat.json'
export function sessionChat(stateDir: string, startedAt: number | null): string | null {
  try {
    const d = JSON.parse(readFileSync(join(stateDir, SESSION_CHAT_FILE), 'utf8'))
    if (startedAt == null || typeof d?.at !== 'number' || !/^[0-9a-f-]{36}$/.test(d?.sessionId ?? '')) return null
    return d.at >= startedAt - 5000 ? d.sessionId : null
  } catch { return null }
}
/** The chat id the newest session start noted, for readers that don't know when the session started (the bridge). */
export function lastSessionChat(stateDir: string): string | null {
  try {
    const d = JSON.parse(readFileSync(join(stateDir, SESSION_CHAT_FILE), 'utf8'))
    return /^[0-9a-f-]{36}$/.test(d?.sessionId ?? '') ? d.sessionId : null
  } catch { return null }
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
