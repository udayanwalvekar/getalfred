// The self-healing watchdog's rules. scripts/watchdog.ts gathers the signals every
// 20 s (from session-keeper.sh) and calls decideWatch; the keeper carries out the
// one action it returns. Pure functions so every rule has a test.
//
// Why (incident 10 Nov 2026): a macOS privacy prompt froze the bridge from 13:54 to
// 17:04 UTC. Nothing noticed: his messages got no answer for 3 h, and the idle
// rollover even replaced the session in the middle of it. Now:
//   bridge not answering 2 checks in a row (~40 s)      -> restart the bridge
//   sends timing out                                     -> restart the bridge
//   WhatsApp link down > 3 min                           -> nothing while the bridge is still trying by itself; a link
//                                                           that stopped trying is reconnected in place, and only if that
//                                                           does not help, the bridge restarted (20 Dec 2026)
//   his message not handed to Claude for > 90 s         -> restart the session
//   Claude never picked his message up (2 min, idle)     -> restart the session
//   the session's channel not running (1 min, idle)      -> restart the session
//   session on the wrong model/effort (idle, no backlog) -> restart the session
//   Claude moved the session to another model (idle, its chat file still and WhatsApp up for 90 s) -> restart the session (fallback.ts)
// Restarts are rate-limited. After a restart that may have kept him waiting, once
// things are healthy the bridge tells him "Was stuck, back now" and hands Claude
// any message of his that got no reply. Nothing is replayed twice: the channel's
// saved position only moves past a row once Claude has it, and the "recovered" note
// lists only rows the channel already handed over.

import type { DatabaseSync } from 'node:sqlite'
import type { Decision } from './idle.ts'
import { notHis } from './debounce.ts'

export const HEALTH_FAILS_TO_RESTART = 2
export const LINK_DOWN_MS = 3 * 60_000
export const SEND_TIMEOUTS_TO_RESTART = 2
/** one send hung this long (timed from when it actually started) = the link is stuck */
export const SEND_STUCK_MS = 90_000
export const UNDELIVERED_MS = 90_000
export const UNPICKED_MS = 2 * 60_000
export const CHANNEL_STALE_MS = 90_000
export const CHANNEL_BAD_MS = 60_000
/** a session that just started is still booting (MCP start, channel prompt) */
export const SESSION_GRACE_MS = 2 * 60_000
export const MAX_RESTARTS_PER_HOUR = { bridge: 4, session: 4 }
/** give a restart time to work before the next one of the same thing */
export const MIN_RESTART_GAP_MS = 3 * 60_000
/**
 * The bridge tries the WhatsApp link again by itself, at least this often while it is down (its backoff stops at 60 s,
 * plus up to 30 s asking WhatsApp Web for its version and 20 s for the connection itself). A link down with a try this
 * recent is left alone: a fresh process is one more login for WhatsApp and does nothing the bridge isn't doing already.
 */
export const ATTEMPT_FRESH_MS = 3 * 60_000
/** stop waiting to tell him after this long without getting healthy (the failure log keeps it) */
export const OWED_NOTICE_MAX_MS = 30 * 60_000
/**
 * A session Claude moved to another model is restarted only once its chat file has been still this long: the bridge's
 * lost-reply guard sends an answer the old session left in its terminal within about half a minute of its turn's end.
 */
export const FALLBACK_QUIET_MS = 90_000

// ---------------------------------------------------------------------------
// Readers of the bridge's own tables (bridge.sqlite3). Work on a read-only handle and on
// a database from before the sent_ids.kind column (then every sent id counts as a reply).

export type Unanswered = { seq: number; at: number; id: string; text: string; handedOver?: boolean; own?: boolean }
export type QueueState = {
  queued: number
  /** his newest message that wants an answer (stickers don't) */
  lastHisMessageAt: number | null
  /** last time Claude handled him: a reply (text, file, draft preview) or its own reaction (✅); the bridge's 👀 and notices don't count */
  lastReplyAt: number | null
  /** his messages with no reply after them, oldest first (at most 20) */
  unanswered: Unanswered[]
  /** oldest queue row the channel hasn't handed to Claude yet */
  oldestUndeliveredAt: number | null
}

export function queueState(db: DatabaseSync, channelCursor: number | null): QueueState {
  const hasKind = (db.prepare('PRAGMA table_info(sent_ids)').all() as any[]).some(c => c.name === 'kind')
  const one = (sql: string, ...a: any[]) => {
    const r = db.prepare(sql).get(...a) as any
    return r?.t == null ? null : Number(r.t)
  }
  const lastReplyAt = one(hasKind ? "SELECT MAX(at) AS t FROM sent_ids WHERE kind IN ('reply','ack') OR kind IS NULL" : 'SELECT MAX(at) AS t FROM sent_ids')
  const handed = handedOverSeqs(db)
  const wantsAnswer = (p: any) => p.mediaType !== 'sticker' || !!p.text
  const parse = (r: any) => { try { return JSON.parse(r.payload) } catch { return {} } }
  const unanswered = (db.prepare("SELECT seq, at, payload FROM inbox WHERE kind='message' AND at > ? ORDER BY seq LIMIT 50")
    .all(lastReplyAt ?? 0) as any[]).map(r => ({ r, p: parse(r) })).filter(x => wantsAnswer(x.p)).slice(0, 20).map(({ r, p }) => {
    const words = String(p.text || p.transcript || (p.mediaType ? `[${p.mediaType}]` : '')), text = p.own ? words : notHis(words)
    const u: Unanswered = { seq: Number(r.seq), at: Number(r.at), id: String(p.id ?? ''), text }
    if (handed.has(u.seq)) u.handedOver = true
    if (p.own && (p.text || p.transcript)) u.own = true
    return u
  })
  const newestHis = (db.prepare("SELECT at, payload FROM inbox WHERE kind='message' ORDER BY seq DESC LIMIT 50").all() as any[])
    .find(r => wantsAnswer(parse(r)))
  return {
    queued: one('SELECT MAX(seq) AS t FROM inbox') ?? 0,
    lastHisMessageAt: newestHis ? Number(newestHis.at) : null,
    lastReplyAt,
    unanswered,
    oldestUndeliveredAt: channelCursor == null ? null : one('SELECT MIN(at) AS t FROM inbox WHERE seq > ?', channelCursor),
  }
}

/** queue rows already handed to Claude in a "recovered" note (bridge meta 'handed_over') */
export function handedOverSeqs(db: DatabaseSync): Set<number> {
  try {
    const r = db.prepare("SELECT v FROM meta WHERE k='handed_over'").get() as any
    return new Set((JSON.parse(r?.v ?? '[]') as any[]).map(Number))
  } catch { return new Set() }
}

/** `--model x --effort y` from the live claude command line, and the settings stamp in its name (`-n WhatsApp-<stamp>`) */
export function sessionModel(args: string | null): { model: string | null; effort: string | null; tag?: string | null } {
  if (!args) return { model: null, effort: null }
  const tag = args.match(/ -n WhatsApp-([0-9a-f]{6})(\s|$)/)?.[1] ?? null
  // the last of each: ccd (src/lib/ccd.ts) can put the person's own words for every chat before the session's
  const last = (re: RegExp) => [...args.matchAll(re)].at(-1)?.[1] ?? null
  return { model: last(/--model[= ](\S+)/g), effort: last(/--effort[= ](\S+)/g), ...(tag ? { tag } : {}) }
}

/** home/session.conf: MODEL=… EFFORT=… (the keeper reads the same file at every start) */
export function parseSessionConf(text: string): { model: string; effort: string } | null {
  const v = (k: string) => text.match(new RegExp(`^\\s*${k}=["']?([\\w.\\[\\]-]+)`, 'm'))?.[1] // e.g. opus[1m]
  const model = v('MODEL')
  const effort = v('EFFORT')
  return model && effort ? { model, effort } : null
}

// ---------------------------------------------------------------------------

export type Component = 'bridge' | 'session'

export type WatchState = {
  healthFails: number
  restarts: { bridge: number[]; session: number[] }
  /**
   * A restart happened: once healthy, tell him (if tell) and hand Claude what it lost. upToSeq is
   * frozen at the session-restart decision (rows the old session had and the new one won't get);
   * null after a bridge-only restart (the live session already has everything: list nothing).
   * since doubles as the idempotency key of the hand-over.
   */
  owed: { since: number; component: Component; why: string; tell: boolean; upToSeq: number | null } | null
  channelBadSince: number | null
  /** in-place reconnects asked of the bridge (ms), the last hour: a link that stopped trying gets one before any restart */
  reconnects?: number[]
}

export const emptyState = (): WatchState => ({ healthFails: 0, restarts: { bridge: [], session: [] }, owed: null, channelBadSince: null })

export type Health = {
  status: string
  statusSinceMs?: number | null
  sendTimeoutsInARow?: number | null
  /** WhatsApp's last disconnect code (440 = another client took over this login) */
  lastDisconnectCode?: number | null
  /** how long the send now running has been running (0 = none) */
  sendRunningForMs?: number | null
  /** a draft to other people is being sent right now */
  draftSending?: boolean | null
  /** ms of the bridge's last try at the WhatsApp link (a bridge before 0.11.4 doesn't say: then the old rule, a restart) */
  lastAttemptAt?: number | null
}

export type WatchInput = {
  now: number
  /** null = the bridge did not answer /health in time */
  health: Health | null
  healthError?: string
  /** can this Mac reach WhatsApp at all? (null = unknown; only checked while the link is down) */
  network?: boolean | null
  /** null = the bridge's database couldn't be read */
  queue: QueueState | null
  channelCursor: number | null
  session: {
    running: boolean
    startedAt: number | null
    /**
     * why the session is working right now (turn running, background agent/command), or null.
     * A screen with no chat prompt (stuck on a menu or login) is NOT busy: it is what gets repaired.
     */
    busy: string | null
    /** command line of the live claude process */
    claudeArgs: string | null
  }
  /** last heartbeat of the relaying channel (written every poll) */
  heartbeat: { pid: number; at: number } | null
  /** is that channel process part of the live session? (null = unknown) */
  channelInSession: boolean | null
  /** did the session's transcript receive any of his unanswered messages? (null = not checked) */
  unansweredSeen: boolean | null
  /** model and effort from home/session.conf; tag = the stamp of the switched-on parts (a session started with another is out of date) */
  intended: { model: string; effort: string; tag?: string | null } | null
  /** the idle-rollover decision for this tick (src/lib/idle.ts) */
  rollover: Decision | null
  /**
   * the session ccd started stopped at this account's usage limit (src/lib/ccd.ts). Only for a session started
   * through ccd: on one account, a restart would land on the same full account.
   */
  limit?: { account: string } | null
  /**
   * Claude refused to answer (plan limit, lapsed login) and the time has come to hand what waited to a fresh session
   * (src/lib/claude-blocked.ts decides when): the reason, or null.
   */
  retryBlocked?: string | null
  /**
   * Claude moved this session to another model mid-conversation (a fallback record in its chat file, any model:
   * src/lib/fallback.ts): degraded until a fresh session.
   */
  fallback?: { from: string | null; to: string | null; why: string } | null
  /** when any of the session's chat files was last written (ms), or null */
  transcriptWriteAt?: number | null
}

export type WatchAction =
  | { do: 'none'; note: string }
  | { do: 'restart_bridge'; reason: string }
  | { do: 'reconnect_bridge'; reason: string }
  | { do: 'restart_session'; reason: string; queued: number }
  | { do: 'roll'; reason: string; queued: number }
  | { do: 'notify'; reason: string; tell: boolean; since: number; component: Component; upToSeq: number | null }

const secs = (ms: number) => (ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`)

/** Does the session wait on him? (a delivered message unanswered, or an undelivered row) */
function delivered(q: QueueState | null, cursor: number | null): Unanswered[] {
  if (!q || cursor == null) return []
  return q.unanswered.filter(u => u.seq <= cursor)
}

export function decideWatch(inp: WatchInput, prev: WatchState): { action: WatchAction; state: WatchState } {
  const now = inp.now
  const s: WatchState = {
    healthFails: prev.healthFails,
    restarts: {
      bridge: prev.restarts.bridge.filter(t => now - t < 3600_000),
      session: prev.restarts.session.filter(t => now - t < 3600_000),
    },
    owed: prev.owed,
    channelBadSince: prev.channelBadSince,
    reconnects: (prev.reconnects ?? []).filter(t => now - t < 3600_000),
  }
  const done = (action: WatchAction) => ({ action, state: s })
  const none = (note: string) => done({ do: 'none', note })

  const restart = (c: Component, why: string, tell: boolean) => {
    const recent = s.restarts[c]
    const last = recent.length ? recent[recent.length - 1]! : null
    if (recent.length >= MAX_RESTARTS_PER_HOUR[c]) return none(`HELD BACK: ${c} restart needed (${why}) but ${recent.length} restarts in the last hour`)
    if (last != null && now - last < MIN_RESTART_GAP_MS) return none(`waiting: ${c} restarted ${secs(now - last)} ago (${why})`)
    if (c === 'session' && !inp.queue) return none(`session restart needed (${why}) but the queue position is unreadable`)
    recent.push(now)
    s.owed = {
      since: s.owed?.since ?? now,
      component: c === 'session' || s.owed?.component === 'session' ? 'session' : 'bridge',
      why, tell: tell || !!s.owed?.tell,
      // The session about to be replaced had everything up to the channel's position now: freeze it.
      upToSeq: c === 'session' ? inp.channelCursor : (s.owed?.upToSeq ?? null),
    }
    if (c === 'bridge') { s.healthFails = 0; return done({ do: 'restart_bridge', reason: why }) }
    s.channelBadSince = null
    return done({ do: 'restart_session', reason: why, queued: inp.queue!.queued })
  }

  // 1) The bridge: it holds the WhatsApp link and the queue. Nothing else works without it.
  const h = inp.health
  if (!h) {
    s.healthFails++
    if (s.healthFails >= HEALTH_FAILS_TO_RESTART) {
      return restart('bridge', `bridge not answering for ${s.healthFails} checks in a row (${inp.healthError ?? 'no answer'})`, true)
    }
    return none(`bridge not answering (${inp.healthError ?? 'no answer'}), check ${s.healthFails}`)
  }
  s.healthFails = 0
  if (h.status === 'logged_out') return none('WhatsApp is logged out: needs a QR re-link, a restart cannot fix it')
  const q0 = inp.queue
  const affected = !!(q0?.unanswered.length || q0?.oldestUndeliveredAt != null || (h.sendTimeoutsInARow ?? 0) > 0)
  if ((h.status === 'reconnecting' || h.status === 'connecting') && h.statusSinceMs != null && now - h.statusSinceMs > LINK_DOWN_MS) {
    const down = secs(now - h.statusSinceMs)
    // 440: another WhatsApp client took over this login; restarting would fight it. No network: nothing to fix here.
    if (h.lastDisconnectCode === 440) return none(`WhatsApp link down ${down}: another client took over this login (440); not restarting`)
    if (inp.network === false) return none(`WhatsApp link down ${down}: this Mac has no network; not restarting`)
    const why = `WhatsApp link ${h.status} for ${down}${h.lastDisconnectCode ? ` (last code ${h.lastDisconnectCode})` : ''}`
    // The bridge still tries by itself (offline, WhatsApp down, a login it refuses): a restart only adds a fresh login and
    // can cut the saved login's writes off. Left alone; the break report says DOWN_<code> after half an hour.
    if (h.lastAttemptAt != null && now - h.lastAttemptAt < ATTEMPT_FRESH_MS) {
      return none(`${why}: the bridge is reconnecting by itself (last try ${secs(now - h.lastAttemptAt)} ago); not restarting`)
    }
    // It stopped trying (a connection that hangs and never closes): reconnect it in place first. Only when that brought no
    // new try either (3 min on) is the bridge restarted.
    if (h.lastAttemptAt != null) {
      const lastRc = s.reconnects!.at(-1) ?? null
      if (lastRc == null || lastRc < h.lastAttemptAt) {
        s.reconnects!.push(now)
        return done({ do: 'reconnect_bridge', reason: `${why}, no new try for ${secs(now - h.lastAttemptAt)}` })
      }
      if (now - lastRc < MIN_RESTART_GAP_MS) return none(`${why}: reconnected in place ${secs(now - lastRc)} ago; waiting`)
    }
    return restart('bridge', why, affected)
  }
  const hung = (h.sendRunningForMs ?? 0) > SEND_STUCK_MS
  if ((h.sendTimeoutsInARow ?? 0) >= SEND_TIMEOUTS_TO_RESTART || hung) {
    const why = hung ? `a send has been hanging for ${secs(h.sendRunningForMs!)} (WhatsApp link stuck)`
      : `${h.sendTimeoutsInARow} sends in a row timed out (WhatsApp link stuck)`
    // A restart mid-draft would leave messages to other people half-sent.
    if (h.draftSending) return none(`${why}, but a draft is being sent; not restarting mid-draft`)
    return restart('bridge', why, true)
  }
  const connected = h.status === 'connected'

  // 2) The session: is it getting and picking up his messages?
  const ss = inp.session
  const hb = inp.heartbeat
  const channelBad = !hb ? 'no channel heartbeat'
    : now - hb.at > CHANNEL_STALE_MS ? `channel heartbeat ${secs(now - hb.at)} old`
      : inp.channelInSession === false ? 'the relaying channel is not part of the live session'
        : null
  const channelOk = ss.running && !channelBad
  if (ss.running && ss.startedAt != null && now - ss.startedAt >= SESSION_GRACE_MS) {
    const q = inp.queue
    const waiting = delivered(q, inp.channelCursor)
    // Its account is used up: start again, quietly (no "was stuck" message); ccd starts it on another account and
    // the waiting messages are handed over as after any restart.
    if (inp.limit && !ss.busy) return restart('session', `usage limit on the account ${inp.limit.account}: starting again on another`, false)
    // Claude itself refused (her plan's limit, a lapsed login): she was told; what waited goes to a fresh session now
    if (inp.retryBlocked && !ss.busy && !s.owed) return restart('session', inp.retryBlocked, false)
    // While a hand-over is owed, the backlog is expected: pay it first (step 3), don't restart over it.
    if (!s.owed) {
      if (q?.oldestUndeliveredAt != null && now - q.oldestUndeliveredAt > UNDELIVERED_MS) {
        return restart('session', `a queued message was not handed to Claude for ${secs(now - q.oldestUndeliveredAt)}`, true)
      }
      const unpicked = waiting.filter(u => !u.handedOver) // a handed-over one sits in the "recovered" note, tracked as a row
      if (unpicked.length && now - unpicked[0]!.at > UNPICKED_MS && inp.unansweredSeen === false && !ss.busy) {
        return restart('session', `Claude never picked up his message from ${secs(now - unpicked[0]!.at)} ago`, true)
      }
    }
    if (channelBad) {
      s.channelBadSince ??= now
      if (now - s.channelBadSince >= CHANNEL_BAD_MS) {
        if (ss.busy) return none(`channel problem (${channelBad}) but the session is busy (${ss.busy}); waiting`)
        return restart('session', `WhatsApp channel not running in the session: ${channelBad}`, waiting.length > 0)
      }
    } else {
      s.channelBadSince = null
    }
    // Claude moved it to another model mid-conversation (17 Dec 2026: on the fallback the answers stayed in the terminal).
    // A fresh session, quietly, between turns, once its chat file has been still a while (the bridge may first send an
    // answer the old session left in its terminal); his waiting messages are handed over as after any restart.
    if (inp.fallback) {
      const fb = inp.fallback
      const why = `Claude moved this session to ${fb.to ?? 'another model'}${fb.from ? ` from ${fb.from}` : ''} (${fb.why}): starting a fresh session`
      const still = inp.transcriptWriteAt == null || now - inp.transcriptWriteAt >= FALLBACK_QUIET_MS
      // and WhatsApp up for as long (the guard can't send while it is down; a degraded session can't either)
      const linkUp = connected && (h.statusSinceMs == null || now - h.statusSinceMs >= FALLBACK_QUIET_MS)
      if (!ss.busy && still && linkUp && q?.oldestUndeliveredAt == null) return restart('session', why, false)
      if (!s.owed) return none(`Claude moved this session to ${fb.to ?? 'another model'}; will restart once idle`)
    }
    if (inp.intended && ss.claudeArgs) {
      const m = sessionModel(ss.claudeArgs)
      const stale = !!(inp.intended.tag && m.tag && m.tag !== inp.intended.tag)
      if (m.model !== inp.intended.model || m.effort !== inp.intended.effort || stale) {
        const why = stale && m.model === inp.intended.model && m.effort === inp.intended.effort
          ? 'the switched-on parts changed since this session started'
          : `session runs ${m.model ?? 'default model'}/${m.effort ?? 'default effort'}, should be ${inp.intended.model}/${inp.intended.effort}`
        if (!s.owed && !ss.busy && !waiting.length && q?.oldestUndeliveredAt == null) return restart('session', why, false)
        if (!s.owed) return none(`${why}; will restart once idle`)
      }
    }
  }

  // 3) A restart happened: once healthy, tell him (if he may have waited) and hand Claude what he's owed.
  if (s.owed) {
    if (connected && (s.owed.component === 'bridge' || channelOk)) {
      const o = s.owed
      s.owed = null
      return done({ do: 'notify', reason: o.why, tell: o.tell, since: o.since, component: o.component, upToSeq: o.upToSeq })
    }
    if (now - s.owed.since > OWED_NOTICE_MAX_MS) {
      const o = s.owed
      s.owed = null
      return none(`NOT HEALTHY ${secs(now - o.since)} after restarting the ${o.component} (${o.why}); stopped waiting to tell him`)
    }
    return none(`restarted the ${s.owed.component} (${s.owed.why}); waiting for it to be healthy`)
  }

  // 4) Fresh chat after a quiet spell (rules in src/lib/idle.ts).
  if (inp.rollover?.roll && inp.queue) return done({ do: 'roll', reason: inp.rollover.reason, queued: inp.queue.queued })
  return none(inp.rollover ? `ok; rollover: ${inp.rollover.reason}` : 'ok')
}
