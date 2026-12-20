// The self-healing watchdog: one tick every 20 s from scripts/session-keeper.sh.
//
//   node scripts/watchdog.ts tick
//     prints at most one line for the keeper (nothing = nothing to do or say):
//       restart_bridge <reason>
//       note reconnected in place: <reason>       (the bridge's own link, no restart: POST /reconnect)
//       restart_session <queued> <reason>
//       roll <queued> <reason>                    (fresh chat after a quiet spell)
//       notified <what happened>                  (it told him / handed Claude his waiting messages)
//       note <condition>                          (only when the condition changes)
//   node scripts/watchdog.ts status
//     the health state and the last failures (no message text, no ids)
//
// Rules: src/lib/watchdog.ts (tested). State: <state>/watchdog.json. Failure record:
// <state>/watchdog.log, one JSON line per action or changed condition, so a repeat is
// diagnosable after the fact (with the bridge's own bridge.log: event_loop_stall, http_slow,
// send_timeout, history_copy_timeout).

import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { IDLE_ROLLOVER_MS, decideRollover, paneBusy, processBusy, type Signals } from '../src/lib/idle.ts'
import { UNPICKED_MS, type WatchState, decideWatch, emptyState } from '../src/lib/watchdog.ts'
import { addedKeys, ccdHome, noteLimited, noteRefused, sessionAccount, stoppedAtLimit } from '../src/lib/ccd.ts'
import {
  RETRY_NOW_FILE, RETRY_REASON, type SigninSource, type SigninWatch, type Spell, blockedCode, clearTokenRefused, markTokenRefused, readBlocked, retried,
  sessionChat, sessionSignin, signinSource, stepBlocked, tokenPrint, watchSignin,
} from '../src/lib/claude-blocked.ts'
import { CLAUDE_BIN, TOKEN_FILE, childEnv, cleanToken, keychainItem, readKeychain } from '../src/lib/reactpick.ts'
import { TOKEN_KEYCHAIN, TOKEN_KEYCHAIN_FILE } from '../src/lib/paths.ts'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { type LinkAlertState, phoneAlertStep } from '../src/lib/linkalert.ts'
import { type FallbackScan, scanFallback } from '../src/lib/fallback.ts'
import { readPhoneAlertConfig, sendPhoneAlert } from '../src/lib/phonealert.ts'
import { isOn, readSettings } from '../src/lib/features.ts'
import { KIT_DIR, STANDIN } from '../src/lib/paths.ts'
import { type Break, type BreakState, decideBreaks } from '../src/lib/break-report.ts'
import { forget, holdBack, problemShape, remember, sendProblem, sentKey, type Problem } from '../src/lib/problem-report.ts'
import { execFileSync } from 'node:child_process'
import {
  STATE_DIR, TRANSCRIPTS, bridgeDb, freshChatOn, bridgeHealth, bridgePost, capturePane, claudeCommand, descendants, newestJsonl,
  transcriptTail, networkReachable, processList, readCursor, readHeartbeat, readIntended, readRollovers, tmuxSession, transcriptsMention,
} from './signals.ts'

const STATE = join(STATE_DIR, 'watchdog.json')
const LOG = join(STATE_DIR, 'watchdog.log')
const IDLE_MS = Number(process.env.CLAUDE_WA_IDLE_MS ?? IDLE_ROLLOVER_MS)

type Saved = WatchState & {
  lastNote?: string
  /** WhatsApp ids already found in a session transcript (so they are not searched again) */
  seenIds?: string[]
  lastScanAt?: number
  /** Claude refusing to answer (plan limit, lapsed login): the spell she was told about (src/lib/claude-blocked.ts) */
  blocked?: Spell | null
  /** the phone alert if WhatsApp drops: what has been said about the current outage (src/lib/linkalert.ts) */
  linkAlert?: LinkAlertState
  /** how far into the live session's chat file the fallback check has read, and what it saw (src/lib/fallback.ts) */
  fallbackScan?: FallbackScan | null
  /** what the break reports have read and when a send last failed (src/lib/break-report.ts) */
  breaks?: BreakSaved
  /** while a sign-in lapse lasts: the sign-in's stamp, so a fix made anywhere on the Mac is seen (claude-blocked.ts) */
  signin?: SigninWatch | null
}

function load(): Saved {
  try { return { ...emptyState(), ...JSON.parse(readFileSync(STATE, 'utf8')) } } catch { return emptyState() }
}
function save(s: Saved): void {
  writeFileSync(STATE + '.tmp', JSON.stringify(s))
  renameSync(STATE + '.tmp', STATE)
}
function record(event: string, data: Record<string, unknown>): void {
  try {
    appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), event, ...data }) + '\n')
    if (statSync(LOG).size > 2_000_000) writeFileSync(LOG, readFileSync(LOG, 'utf8').split('\n').slice(-3000).join('\n'))
  } catch { /* best effort */ }
}
// ---------------------------------------------------------------------------------------------------------------------
// When something broke that the watchdog could not mend, the Alfred team hears where (src/lib/break-report.ts says when
// and what; src/lib/problem-report.ts the shape and the once-per-release). Owner, 18 Dec 2026: "how can other devices
// send us anon errors?" Only a real install sends; a stand-in or a test only to the file its test names.
// A break waits in the watchdog's state until it is sent (a crash is seen once: offline then, it must not be lost). It
// is marked sent BEFORE it goes, so a Mac that can't write its state (a full disk) sends nothing rather than the same
// report every 20 s (fresh review); the mark is taken back when the endpoint was not reached or was full for the day.
const SEND_RETRY_MS = 10 * 60_000
const PENDING_DAYS = 3
type Pending = Break & { since: number }
type BreakSaved = BreakState & { sendFailedAt?: number; fullUntil?: number; pending?: Pending[] }
function breakUrl(): string | null {
  // an installed version lives in <app>/versions/<version>: a checkout (a test run, a builder's copy) never sends
  if (STANDIN || process.env.CLAUDE_WA_NO_CONFIG || basename(dirname(KIT_DIR)) !== 'versions') {
    const f = process.env.CLAUDE_WA_PROBLEM_URL ?? ''
    return f.startsWith('file:') ? f : null
  }
  try {
    const u = JSON.parse(readFileSync(join(KIT_DIR, 'product.json'), 'utf8')).problemReports
    return typeof u === 'string' && /^https:\/\/[\w.-]+\/\S+$/.test(u) ? u : null
  } catch { return null }
}
function ownVersion(): string {
  try { return String(JSON.parse(readFileSync(join(KIT_DIR, 'package.json'), 'utf8')).version ?? '') } catch { return '' }
}
function macosVersion(): string {
  try {
    const v = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8', timeout: 5000 }).trim()
    return /^\d{1,2}(?:\.\d{1,2}){0,2}$/.test(v) ? v : ''
  } catch { return '' }
}
/** bytes [from, to) of a file, read in place (bridge.log is never rotated: never the whole file each tick) */
function readRange(file: string, from: number, to: number): string {
  const n = Math.max(0, to - from)
  if (!n) return ''
  const fd = openSync(file, 'r')
  try {
    const b = Buffer.alloc(n)
    const got = readSync(fd, b, 0, n, from)
    return b.subarray(0, got).toString('utf8')
  } finally { closeSync(fd) }
}
const nextUtcDay = (now: number) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) }
type BreakInput = {
  now: number
  health: { status: string; statusSinceMs?: number | null; lastDisconnectCode?: number | null; logoutCode?: string | null; replacedLastHour?: number | null } | null
  note: string | null
  blocked: Spell['kind'] | null
  /** its code: which sign-in lapsed and how (claude-blocked.ts blockedCode) */
  blockedCode: string | null
  oldestUnanswered: { at: number; delivered: boolean } | null
}
async function reportBreaks(prev: BreakSaved | undefined, o: BreakInput): Promise<BreakSaved | undefined> {
  const before = prev ?? {}
  try {
    const file = join(STATE_DIR, 'bridge.log')
    let size = -1
    try { size = statSync(file).size } catch { /* no log yet */ }
    const { breaks, state } = decideBreaks(before, {
      now: o.now, root: KIT_DIR, health: o.health, note: o.note, blocked: o.blocked, blockedCode: o.blockedCode, oldestUnanswered: o.oldestUnanswered,
      bridgeLog: size >= 0 ? { size, read: (from, to) => readRange(file, from, to) } : null,
      network: () => networkReachable(),
    })
    const out: BreakSaved = { ...state, sendFailedAt: before.sendFailedAt, fullUntil: before.fullUntil }
    const url = breakUrl()
    if (!url) return out
    const version = ownVersion()
    const pending: Pending[] = (before.pending ?? []).filter(x => o.now - x.since < PENDING_DAYS * 86_400_000)
    for (const b of breaks) {
      const k = sentKey({ version, ...b })
      // sent before: never queued again (no off switch since 20 Dec 2026)
      const held = holdBack(STATE_DIR, { version, ...b }, o.now)
      if (pending.some(x => sentKey({ version, ...x }) === k) || (held && held !== 'enough sent today')) continue
      pending.push({ ...b, since: o.now })
    }
    out.pending = pending.slice(-8)
    const later = (out.sendFailedAt != null && o.now - out.sendFailedAt < SEND_RETRY_MS) || (out.fullUntil != null && o.now < out.fullUntil)
    if (!out.pending.length || later) return out
    let macos: string | null = null
    const left: Pending[] = []
    for (let i = 0; i < out.pending.length; i++) {
      const b = out.pending[i]!
      macos ??= macosVersion()
      const p: Problem = { version, from: version, step: b.step, macos, chip: process.arch === 'arm64' || process.arch === 'x64' ? process.arch : '', node: process.versions.node, error: b.error, code: b.code, at: b.at }
      const held = holdBack(STATE_DIR, p, o.now)
      if (held === 'enough sent today') { left.push(b); out.fullUntil = nextUtcDay(o.now); continue }   // tomorrow
      if (held) continue                                            // off, or it went before
      if (problemShape(p)) { record('break_report', { step: b.step, result: `not sent: ${problemShape(p)}` }); continue }
      try { remember(STATE_DIR, p, o.now) } catch {
        record('break_report', { step: b.step, code: b.code, result: 'not sent: the state folder can\'t be written' })
        left.push(...out.pending.slice(i)); break
      }
      const r = await sendProblem(url, p)
      record('break_report', { step: b.step, code: b.code, error: b.error, at: b.at, result: r })
      const answered = /^not sent: the endpoint answered (\d+)$/.exec(r)
      const again = answered && (answered[1] === '429' || answered[1]!.startsWith('5'))
      if (r === 'sent' || (answered && !again)) continue   // done (a refused shape, too: sending it again changes nothing)
      // not reached (offline), full for today, or the server failing (a 5xx, or 503 while it is off): it goes again
      // later, at most once a day for an answer
      try { forget(STATE_DIR, p) } catch { /* then it stays marked: lost, never a loop */ }
      if (again) out.fullUntil = nextUtcDay(o.now)
      else out.sendFailedAt = o.now
      left.push(...out.pending.slice(i))
      break
    }
    out.pending = left
    return out
  } catch (e) {
    record('break_report_error', { error: String((e as Error)?.message ?? e).slice(0, 200) })
    return before
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// A lapsed Claude sign-in (src/lib/claude-blocked.ts has the why): what changes when someone fixes it, never a secret.
/** Alfred's own saved token's print (file first, then the keychain item), '-' for none, null when the keychain item
 *  could not be read this time (so a passing failure never looks like a change) */
function savedTokenPrint(): string | null {
  let t: string | null = null
  try { t = cleanToken(readFileSync(join(STATE_DIR, TOKEN_FILE), 'utf8')) } catch { /* none */ }
  const kc = t ? null : keychainItem(TOKEN_KEYCHAIN, TOKEN_KEYCHAIN_FILE)
  if (!t && kc) { t = readKeychain(kc); if (!t) return null }
  return t ? tokenPrint(t) : '-'
}
/** The sign-in's stamp now (watchSignin), or null when it can't tell. */
function signinStamp(source: SigninSource | null): string | null {
  try {
    const token = savedTokenPrint()
    if (token == null) return null
    if (source === 'TOKEN') return `token ${token}`
    if (source === 'CCD') return `ccd ${statSync(join(ccdHome(), 'config.json')).mtimeMs} ${addedKeys().join(',')}`
    // the Mac's own login (also ccd's "main"): Claude Code's own answer, read from the keychain; and a new saved token
    const r = spawnSync(CLAUDE_BIN, ['auth', 'status', '--json'], { env: childEnv(null), cwd: tmpdir(), encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] })
    const j = JSON.parse(r.stdout || 'null')
    if (!j || typeof j.loggedIn !== 'boolean') return null
    return `login ${j.loggedIn} ${String(j.authMethod ?? '')} ${String(j.loginExpiresAt ?? '')} token ${token}`
  } catch { return null }
}

/** a condition's identity without its changing numbers, so the log gets changes only */
const noteKey = (n: string) => n.replace(/\d+(\.\d+)?/g, '#')

async function tick(): Promise<number> {
  const now = Date.now()
  const prev = load()
  const { health, error } = await bridgeHealth()
  const cursor = readCursor()
  const db = bridgeDb(cursor)
  const tmux = tmuxSession()
  const procs = tmux ? processList() : null
  const pane = tmux ? capturePane() : null
  // "input prompt not visible" = stuck on some other screen: that is not work in progress.
  const screen = pane != null ? paneBusy(pane) : null
  const busy = tmux && procs ? ((screen === 'input prompt not visible' ? null : screen) ?? processBusy(procs, tmux.rootPid)) : null
  const hb = readHeartbeat()

  // Did the session get his newest delivered, unanswered message? (Getting it in order means it got
  // the older ones too.) Only looked up once it has waited past the pick-up limit; found ids are
  // cached, a miss is re-checked at most once a minute.
  const waiting = db && cursor != null ? db.unanswered.filter(u => u.seq <= cursor) : []
  const target = waiting.at(-1)
  const seenIds = new Set(prev.seenIds ?? [])
  let lastScanAt = prev.lastScanAt ?? 0
  let unansweredSeen: boolean | null = null
  if (target?.id && now - target.at > UNPICKED_MS) {
    if (seenIds.has(target.id)) unansweredSeen = true
    else if (now - lastScanAt >= 60_000) {
      lastScanAt = now
      unansweredSeen = transcriptsMention(TRANSCRIPTS, [target.id], target.at - 60_000)
      if (unansweredSeen) seenIds.add(target.id)
    }
  }
  const linkDown = health?.status === 'reconnecting' || health?.status === 'connecting'
  // A session ccd started (src/lib/ccd.ts) that stopped at its account's usage limit: started again, ccd picks another.
  // Read from this session's own chat file (its id was given at start), never another chat's in the same folder.
  const onAccount = tmux ? sessionAccount(STATE_DIR, tmux.startedAt) : null
  const tail = onAccount ? transcriptTail(join(TRANSCRIPTS, `${onAccount.sessionId}.jsonl`)) : null
  const limit = onAccount && tmux && tail && stoppedAtLimit(tail, tmux.startedAt) ? { account: onAccount.account } : null
  // Claude itself refusing, ccd or not (her plan's limit, a lapsed login): told once, what waited handed over later.
  const chatId = tmux ? sessionChat(STATE_DIR, tmux.startedAt) : null
  const chatTail = chatId ? (onAccount?.sessionId === chatId ? tail : transcriptTail(join(TRANSCRIPTS, `${chatId}.jsonl`))) : null
  // "fix Alfred's sign-in" at the Mac found Claude answering again (`<name> claude-check`): retry now, not in an hour
  const retryNowFile = join(STATE_DIR, RETRY_NOW_FILE)
  const retryNow = existsSync(retryNowFile)
  if (retryNow) { try { unlinkSync(retryNowFile) } catch { /* gone */ } }
  // Claude moving the session to another model (a safeguard fallback, any model): its own chat file, read on from where
  // the last tick stopped, so the record is never missed however much is written after it; kept until a fresh session.
  const fallbackScan = tmux && chatId ? scanFallback(join(TRANSCRIPTS, `${chatId}.jsonl`), chatId, prev.fallbackScan, tmux.startedAt - 5000) : (prev.fallbackScan ?? null)
  const fallback = tmux && chatId ? fallbackScan?.found ?? null : null
  // Which sign-in the live session started on (run-session.sh notes it), and while a lapse lasts, the sign-in itself:
  // a fix made anywhere on the Mac (signed in again, a new token, ccd add) hands over what waited within minutes.
  const signinNote = tmux ? sessionSignin(STATE_DIR, tmux.startedAt) : null
  const source = tmux ? signinSource(signinNote, onAccount?.account ?? null) : null
  const lapse = prev.blocked?.kind === 'login' ? prev.blocked : null
  const watchOn = lapse?.source ?? source
  const signin = watchSignin(prev.signin ?? null, { now, active: !!lapse, source: watchOn, read: () => signinStamp(watchOn) })
  if (signin?.changedAt != null && signin.changedAt !== prev.signin?.changedAt) record('claude_signin_changed', { source: watchOn })
  const block = stepBlocked({
    now, seen: tmux && chatTail ? readBlocked(chatTail, tmux.startedAt) : null, prev: prev.blocked ?? null, waiting: waiting.length > 0, busy: !!busy,
    viaCcd: !!onAccount, retryNow, source, signinChangedAt: signin?.changedAt ?? null,
  })

  const sig: Signals = {
    sessionStartedAt: tmux?.startedAt ?? null,
    rootPid: tmux?.rootPid ?? null,
    lastInboundAt: db?.lastInboundAt ?? null,
    lastOutboundAt: db?.lastOutboundAt ?? null,
    pane,
    processes: procs,
    newestTranscriptWriteAt: newestJsonl(TRANSCRIPTS),
    recentRollovers: readRollovers(),
    channelCursor: cursor,
    queued: db?.queued ?? null,
    bridgeResponding: !!health,
    bridgeStatus: health?.status ?? null,
    bridgeStatusSince: health?.statusSinceMs ?? null,
    lastHisMessageAt: db?.lastHisMessageAt ?? null,
    lastReplyAt: db?.lastReplyAt ?? null,
    unansweredSeen,
  }
  const { action, state } = decideWatch({
    now,
    health,
    healthError: error,
    network: linkDown ? networkReachable() : null,
    queue: db,
    channelCursor: cursor,
    session: {
      running: !!tmux,
      startedAt: tmux?.startedAt ?? null,
      busy,
      claudeArgs: tmux && procs ? claudeCommand(procs, tmux.rootPid) : null,
    },
    heartbeat: hb,
    channelInSession: hb && tmux && procs ? descendants(procs, tmux.rootPid).has(hb.pid) : null,
    unansweredSeen,
    intended: readIntended(),
    rollover: tmux && freshChatOn() ? decideRollover(sig, now, IDLE_MS) : null,
    limit,
    retryBlocked: block.retry,
    fallback,
    transcriptWriteAt: sig.newestTranscriptWriteAt,
  }, prev)
  if (fallback && action.do === 'restart_session' && action.reason.startsWith('Claude moved')) record('model_fallback', { from: fallback.from, to: fallback.to })
  if (limit && action.do === 'restart_session' && action.reason.startsWith('usage limit')) {
    noteLimited(STATE_DIR, limit.account) // the next start passes it over for an hour
    record('usage_limit', { account: limit.account })
  }
  // a retry counts only once the session really restarts for it (a skipped restart is tried again next tick)
  const retrying = !!(block.spell && block.retry && action.do === 'restart_session' && action.reason === block.retry)
  const spell = retrying ? retried(block.spell!, now) : block.spell
  // A lapsed sign-in: the fresh session starts on the next sign-in this Mac has. The sign-in this session was refused on
  // (its refusal came in this session) is set aside: Alfred's saved token until a new one is saved, a ccd account for a
  // few hours. The Mac's own login is read afresh by the new session (renewed by another program, or signed in again).
  if (retrying && spell?.kind === 'login' && tmux && (spell.refusedAt ?? 0) >= tmux.startedAt - 5000) {
    try {
      if (source === 'TOKEN' && signinNote?.fp) markTokenRefused(STATE_DIR, signinNote.fp, now)
      // the Mac's login, tried because the token was set aside, is refused too: the token gets its turn again (a passing
      // refusal of the token must not keep it out; the tries go back and forth until one answers)
      if (source === 'MAC' && spell.fromToken) clearTokenRefused(STATE_DIR)
      if ((source === 'CCD' || source === 'CCD_MAIN') && onAccount) noteRefused(STATE_DIR, onAccount.account, now)
    } catch { /* then the same sign-in is tried again: she is told when it is refused again */ }
    record('claude_login_retry', { source, why: spell.why ?? null, told: spell.told.length > 0 })
  }
  const out: Saved = { ...state, lastNote: prev.lastNote, seenIds: [...seenIds].slice(-50), lastScanAt, blocked: spell, fallbackScan, signin: spell?.kind === 'login' ? signin : null }
  // her one line about it (the bridge says it, no model); if the bridge can't be reached, it is tried again next tick
  if (block.tell || block.clear) {
    try {
      await bridgePost('/claude-blocked', block.tell ? { kind: block.tell.kind, resets: block.tell.resets, waiting: block.tell.waiting } : { kind: null }, 90_000)
      if (block.tell) record('claude_blocked', { kind: block.tell.kind, resets: block.tell.resets, code: out.blocked ? blockedCode(out.blocked) : null })
      // mended = Claude answers again and she was never told (a lapsed sign-in fixed by the fresh session)
      else record('claude_answers_again', { kind: prev.blocked?.kind ?? null, mended: !prev.blocked?.told.length, code: prev.blocked ? blockedCode(prev.blocked) : null })
    } catch (e) {
      if (block.tell && out.blocked) out.blocked = { ...out.blocked, told: out.blocked.told.slice(0, -1) } // the bridge skips a repeat it did say
      if (block.clear) out.blocked = prev.blocked ?? null
      record('claude_blocked_not_told', { error: String((e as Error).message).slice(0, 200) })
    }
  }

  const facts = {
    bridge: health ? health.status : `no answer (${error})`,
    queued: db?.queued ?? null, cursor, unanswered: db?.unanswered.length ?? null,
    heartbeatAgeS: hb ? Math.round((now - hb.at) / 1000) : null, sessionBusy: busy,
    lastStall: health?.lastStall ?? null, sendTimeoutsInARow: health?.sendTimeoutsInARow ?? null,
  }
  let line = ''
  if (action.do === 'none') {
    // Healthy "ok" notes are not failures: they go to the keeper's log on change, not the failure record.
    if (noteKey(action.note) !== noteKey(prev.lastNote ?? '')) {
      line = `note ${action.note}`
      if (!/^ok\b/.test(action.note)) record('condition', { note: action.note, ...facts })
    }
    out.lastNote = action.note
  } else if (action.do === 'notify') {
    try {
      // Keyed by the restart time: a retry after a timeout changes nothing. The client waits longer than
      // the bridge's own 75 s request deadline, so it never gives up on a call that still completes.
      const r = await bridgePost('/recovered',
        // after a retry for Claude's refusal, everything still unanswered goes again (the last hand-over hit the refusal too)
        { upToSeq: action.upToSeq, reason: action.reason, tell: action.tell, key: String(action.since), again: action.reason.startsWith(RETRY_REASON) }, 90_000)
      const took = Math.round((now - action.since) / 1000)
      line = `notified ${r.told ? 'told him "Was stuck, back now"' : 'did not message him'}; `
        + `${r.nudged ? 'nudged Claude to resend any failed reply' : `handed Claude ${r.handed} unanswered message(s)`}; healthy ${took} s after the first restart`
      record('recovered', { reason: action.reason, told: r.told, handed: r.handed, nudged: r.nudged, healthyAfterS: took })
    } catch (e) {
      out.owed = { since: action.since, component: action.component, why: action.reason, tell: action.tell, upToSeq: action.upToSeq } // try again next tick
      line = `note could not tell him yet: ${(e as Error).message}`
    }
    out.lastNote = ''
  } else if (action.do === 'reconnect_bridge') {
    // the WhatsApp link stopped trying: the bridge reconnects it in place (no new process, no cut-off writes)
    try {
      const r = await bridgePost('/reconnect', { why: action.reason }, 15_000)
      line = `note reconnected in place (${r.did ?? 'asked'}): ${action.reason}`
      record('reconnect_in_place', { reason: action.reason, did: r.did ?? null, ...facts })
    } catch (e) {
      line = `note could not reconnect in place: ${(e as Error).message}`
      record('reconnect_in_place', { reason: action.reason, error: String((e as Error).message).slice(0, 200), ...facts })
    }
    out.lastNote = ''
  } else {
    line = action.do === 'restart_bridge' ? `restart_bridge ${action.reason}` : `${action.do} ${action.queued} ${action.reason}`
    record(action.do, { reason: action.reason, ...facts })
    out.lastNote = ''
  }
  // The phone alert if WhatsApp drops (rules: src/lib/linkalert.ts; the road: src/lib/phonealert.ts): nothing goes until
  // she asked for it in WhatsApp and the part is on. A stand-in install or a test run never reaches the internet with it.
  out.linkAlert = await phoneAlertStep(prev.linkAlert, {
    now, health, online: () => networkReachable(),
    cfg: isOn(readSettings(STATE_DIR), 'phoneAlert') ? readPhoneAlertConfig(STATE_DIR) : null,
    send: (cfg, push) => sendPhoneAlert(cfg, push, STANDIN || process.env.CLAUDE_WA_NO_CONFIG ? null : fetch),
    record,
  })
  const oldest = db?.unanswered[0]
  out.breaks = await reportBreaks(prev.breaks, {
    // Claude refusing counts once she was told (a session ccd started gets its minutes to move accounts first)
    now, health, note: action.do === 'none' ? action.note : null, blocked: out.blocked?.told.length ? out.blocked.kind : null,
    blockedCode: out.blocked?.told.length ? blockedCode(out.blocked) : null,
    oldestUnanswered: oldest ? { at: oldest.at, delivered: cursor != null && oldest.seq <= cursor } : null,
  })
  save(out)
  if (line) console.log(line)
  return 0
}

function status(): number {
  const s = load()
  console.log(JSON.stringify({ ...s, restartsLastHour: { bridge: s.restarts.bridge.length, session: s.restarts.session.length } }, null, 2))
  if (existsSync(LOG)) {
    const lines = readFileSync(LOG, 'utf8').trim().split('\n').slice(-15)
    console.log(`\nlast ${lines.length} failure-record lines (${LOG}):`)
    for (const l of lines) console.log(l)
  } else {
    console.log('\nno failures recorded yet')
  }
  return 0
}

const [mode] = process.argv.slice(2)
try {
  if (mode === 'tick') process.exit(await tick())
  if (mode === 'status') process.exit(status())
  console.error('usage: watchdog.ts tick | status')
  process.exit(2)
} catch (e) {
  console.log(`note watchdog error: ${(e as Error).message}`)
  record('watchdog_error', { error: String((e as Error)?.stack ?? e).slice(0, 500) })
  process.exit(2)
}
