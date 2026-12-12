// The self-healing watchdog: one tick every 20 s from scripts/session-keeper.sh.
//
//   node scripts/watchdog.ts tick
//     prints at most one line for the keeper (nothing = nothing to do or say):
//       restart_bridge <reason>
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

import { appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IDLE_ROLLOVER_MS, decideRollover, paneBusy, processBusy, type Signals } from '../src/lib/idle.ts'
import { UNPICKED_MS, type WatchState, decideWatch, emptyState } from '../src/lib/watchdog.ts'
import { noteLimited, sessionAccount, stoppedAtLimit } from '../src/lib/ccd.ts'
import { RETRY_NOW_FILE, RETRY_REASON, type Spell, readBlocked, retried, sessionChat, stepBlocked } from '../src/lib/claude-blocked.ts'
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
  const block = stepBlocked({ now, seen: tmux && chatTail ? readBlocked(chatTail, tmux.startedAt) : null, prev: prev.blocked ?? null, waiting: waiting.length > 0, busy: !!busy, viaCcd: !!onAccount, retryNow })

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
  }, prev)
  if (limit && action.do === 'restart_session' && action.reason.startsWith('usage limit')) {
    noteLimited(STATE_DIR, limit.account) // the next start passes it over for an hour
    record('usage_limit', { account: limit.account })
  }
  // a retry counts only once the session really restarts for it (a skipped restart is tried again next tick)
  const spell = block.spell && block.retry && action.do === 'restart_session' && action.reason === block.retry ? retried(block.spell, now) : block.spell
  const out: Saved = { ...state, lastNote: prev.lastNote, seenIds: [...seenIds].slice(-50), lastScanAt, blocked: spell }
  // her one line about it (the bridge says it, no model); if the bridge can't be reached, it is tried again next tick
  if (block.tell || block.clear) {
    try {
      await bridgePost('/claude-blocked', block.tell ? { kind: block.tell.kind, resets: block.tell.resets, waiting: block.tell.waiting } : { kind: null }, 90_000)
      if (block.tell) record('claude_blocked', { kind: block.tell.kind, resets: block.tell.resets })
      else record('claude_answers_again', {})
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
  } else {
    line = action.do === 'restart_bridge' ? `restart_bridge ${action.reason}` : `${action.do} ${action.queued} ${action.reason}`
    record(action.do, { reason: action.reason, ...facts })
    out.lastNote = ''
  }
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
