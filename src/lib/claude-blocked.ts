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
//     can't be read; every hour for a lapsed login, in case it was renewed on the Mac);
//   - the first real answer ends the spell.

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PRODUCT } from './product.ts'

export type BlockedKind = 'limit' | 'login' | 'account'
export type Seen =
  | { state: 'blocked'; kind: BlockedKind; resets: string | null; at: number }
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
      if (kind) seen = { state: 'blocked', kind, resets: kind === 'limit' ? resetsText(text) : null, at }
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
  if (d.error === 'authentication_failed' || /login expired|please run \/login|oauth token has expired|invalid api key/i.test(text)) return 'login'
  return null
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
export type Spell = { kind: BlockedKind; resets: string | null; since: number; refusedAt?: number; told: string[]; lastRetryAt: number | null }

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
export const RETRY_LOGIN_MS = 60 * 60_000
/** never two retries closer than this, whatever the reset time says */
export const RETRY_MIN_GAP_MS = 5 * 60_000
/** a session that ccd started gets this long to move to another account by itself before she is told */
export const CCD_GRACE_MS = 6 * 60_000
/** a fix at the Mac ("fix Alfred's sign-in": `<name> claude-check` found Claude answering) asks for a retry now */
export const RETRY_NOW_FILE = 'claude-retry-now'
/** the watchdog's restart reasons for a retry start with this (the hand-over then includes messages handed over before) */
export const RETRY_REASON = 'Claude refused before: '
export const toldKey = (kind: BlockedKind, resets: string | null) => `${kind}|${resets ?? ''}`

export function stepBlocked(o: { now: number; seen: Seen | null; prev: Spell | null; waiting: boolean; busy: boolean; viaCcd: boolean; retryNow?: boolean }): BlockedStep {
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
    out.spell = s
    // ccd moves a limited session to another account by itself (the watchdog's own rule): give that its chance first
    const grace = o.viaCcd && s.kind !== 'login' ? CCD_GRACE_MS : 0
    const key = toldKey(s.kind, s.kind === 'limit' ? s.resets : null)
    if (!s.told.includes(key) && o.now - s.since >= grace) {
      out.tell = { kind: s.kind, resets: s.resets, waiting: o.waiting }
      s.told.push(key)
    }
  }
  const s = out.spell
  if (!s || !o.waiting || o.busy || !s.told.length) return out
  if (o.now >= retryDue(s) || (o.retryNow && o.now - (s.lastRetryAt ?? 0) >= 60_000)) {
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
  } else due = Math.max(at, last) + RETRY_LOGIN_MS
  return Math.max(due, last + RETRY_MIN_GAP_MS)
}

/** The watchdog really restarted the session for a retry: noted, so the next one is measured from it. */
export const retried = (s: Spell, now: number): Spell => ({ ...s, lastRetryAt: now })

// ---------------------------------------------------------------------------------------------------- her words

const where = () => `At your Mac, open the Claude app and say: fix ${PRODUCT.title}'s sign-in.`

/** The one line when the spell starts (the bridge says it, no model). */
export function blockedLine(kind: BlockedKind, resets: string | null, waiting = true): string {
  // waiting = a message of hers is unanswered; otherwise a timed task (the morning brief) ran into it
  if (kind === 'limit') return `Your Claude plan has hit its usage limit${resets ? ` until ${resets}` : ''}. ${waiting ? "I'll answer what you sent once it resets." : "Anything you send waits till then."}`
  if (kind === 'account') return `Claude won't run on this account any more (it says the organization turned it off). ${where()}`
  return `Claude needs you to sign in again on your Mac. ${where()}`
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
