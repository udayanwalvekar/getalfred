// "Fresh chat after a quiet spell": decides when the session keeper may replace
// the live Claude session with a new one. Pure functions so every rule has a
// test; scripts/idle-check.ts gathers the real signals and calls decideRollover.
//
// Rule: roll over only when ALL hold
//  - the current session has seen WhatsApp activity since it started (a fresh
//    session with nothing in it is already fresh: never roll it again)
//  - that activity is at least IDLE_ROLLOVER_MS old (his messages, timers, and
//    everything we sent, reactions included)
//  - Claude is not mid-turn and no background agent/command of the session is
//    running (screen footer, child processes, transcript writes)
//  - not more than MAX_ROLLOVERS_PER_HOUR already (crash-loop guard)
//  - nothing of his can be waiting: the bridge answers, WhatsApp has been connected for
//    LINK_SETTLE_MS, the channel has handed Claude every queued row, and his newest
//    message has a reply after it
//  (10 Nov 2026: the bridge was frozen, his messages never reached the queue, and the
//   session was replaced anyway because the queue looked 2 h quiet.)
// Any missing signal means "don't roll" (and the reason is logged).

import type { DatabaseSync } from 'node:sqlite'

/** The one setting: how long WhatsApp must be quiet before the next message gets a fresh chat. */
export const IDLE_ROLLOVER_MS = 2 * 60 * 60 * 1000
/** Crash-loop guard. A real rollover needs 2 h of quiet after new activity, so 1/hour never blocks a legit one. */
export const MAX_ROLLOVERS_PER_HOUR = 1
/** A transcript written this recently means something in the session is still working. */
export const RECENT_WRITE_MS = 10 * 60 * 1000

export type ProcRow = { pid: number; ppid: number; command: string }

export type Signals = {
  /** ms; when the tmux session was created */
  sessionStartedAt: number | null
  /** ms; last message/approval/timer queued for Claude */
  lastInboundAt: number | null
  /** ms; last thing the bridge sent (Claude's replies, reactions, notices, approved drafts) */
  lastOutboundAt: number | null
  /** visible tmux pane text */
  pane: string | null
  /** process table and the tmux pane's pid (Claude runs under it) */
  processes: ProcRow[] | null
  rootPid: number | null
  /** ms; newest write to any transcript of this folder's sessions (main + subagents) */
  newestTranscriptWriteAt: number | null
  /** ms timestamps of earlier rollovers */
  recentRollovers: number[]
  /** last queue row the channel has handed to Claude, and the newest queued row (null = unknown) */
  channelCursor?: number | null
  queued?: number | null
  /**
   * The bridge right now: did it answer its health check, is WhatsApp connected and since when (ms).
   * A frozen or disconnected bridge can't queue what he sends, so the queue alone can't prove
   * nothing is waiting (10 Nov 2026: his 3 messages sat unqueued while the session was replaced).
   */
  bridgeResponding?: boolean | null
  bridgeStatus?: string | null
  bridgeStatusSince?: number | null
  /** ms; his newest message in the queue, and Claude's newest reply or own reaction (the bridge's 👀/notices don't count) */
  lastHisMessageAt?: number | null
  lastReplyAt?: number | null
  /** is his newest unanswered message in the session's transcript? (it got it and chose not to reply, e.g. to "thanks") */
  unansweredSeen?: boolean | null
}

/** After a reconnect WhatsApp delivers what arrived while offline; give it time to land. */
export const LINK_SETTLE_MS = 5 * 60_000

export type Decision = { roll: boolean; reason: string }

const mins = (ms: number) => `${Math.round(ms / 60_000)} min`

export function decideRollover(s: Signals, now: number, idleMs = IDLE_ROLLOVER_MS): Decision {
  const keep = (reason: string): Decision => ({ roll: false, reason })
  const lastHour = s.recentRollovers.filter(t => now - t < 3600_000).length
  if (lastHour >= MAX_ROLLOVERS_PER_HOUR) return keep(`guard: ${lastHour} rollover(s) in the last hour`)

  if (s.sessionStartedAt == null) return keep('missing: session start time')
  const activity = Math.max(s.lastInboundAt ?? 0, s.lastOutboundAt ?? 0)
  if (!activity) return keep('missing: WhatsApp activity times')
  if (s.pane == null) return keep('missing: screen capture')
  if (s.processes == null || s.rootPid == null) return keep('missing: process list')
  if (s.newestTranscriptWriteAt == null) return keep('missing: transcript times')

  if (activity <= s.sessionStartedAt) return keep('fresh: no WhatsApp activity since this session started')
  const quiet = now - activity
  if (quiet < idleMs) return keep(`active: last WhatsApp activity ${mins(quiet)} ago`)

  // Never while anything of his may be waiting: unqueued (bridge frozen/offline), undelivered, or unanswered.
  if (s.bridgeResponding == null) return keep('missing: bridge health')
  if (!s.bridgeResponding) return keep('bridge not answering: his messages may not be queued')
  if (s.bridgeStatus !== 'connected') return keep(`WhatsApp is ${s.bridgeStatus ?? 'unknown'}: his messages may not have reached the queue`)
  if (s.bridgeStatusSince == null) return keep('missing: how long WhatsApp has been connected')
  if (now - s.bridgeStatusSince < LINK_SETTLE_MS) return keep(`WhatsApp reconnected ${mins(now - s.bridgeStatusSince)} ago: offline messages may still be arriving`)
  if (s.channelCursor == null || s.queued == null) return keep('missing: queue position')
  if (s.channelCursor < s.queued) return keep(`channel behind: position ${s.channelCursor}, queue ${s.queued}`)
  // Seen by the session that is now idle = handled (a "thanks" needs no reply and must not block forever).
  if (s.lastHisMessageAt != null && s.lastHisMessageAt > (s.lastReplyAt ?? 0) && s.unansweredSeen !== true) {
    return keep(`unanswered: his message from ${mins(now - s.lastHisMessageAt)} ago has no reply`)
  }

  const pane = paneBusy(s.pane)
  if (pane) return keep(`busy: ${pane}`)
  const proc = processBusy(s.processes, s.rootPid)
  if (proc) return keep(`busy: ${proc}`)
  const wrote = now - s.newestTranscriptWriteAt
  if (wrote < RECENT_WRITE_MS) return keep(`busy: transcript written ${mins(wrote)} ago`)

  return { roll: true, reason: `idle: WhatsApp quiet for ${mins(quiet)}, Claude idle, no background work` }
}

/**
 * Reads Claude Code's footer (the lines under the input prompt). While a turn
 * runs it says "esc to interrupt"; background agents/commands are listed there
 * too ("◯ general-purpose …", "↓ to manage"). No visible prompt = not idle.
 * Only the footer is read, so words inside Claude's last reply can't block.
 */
export function paneBusy(pane: string): string | null {
  const lines = pane.split('\n')
  let prompt = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*[❯>]\s/.test(lines[i]!) || /^\s*[❯>]\s*$/.test(lines[i]!)) { prompt = i; break }
  }
  if (prompt < 0) return 'input prompt not visible'
  // Claude Code 2.1.332's idle footer offers "← for agents" (a key hint, not a running agent).
  const footer = lines.slice(prompt + 1).join('\n').replace(/←\s*for agents/gi, '')
  const m = footer.match(/esc to interrupt|to manage|background|running|◯|\bshells?\b|\bagents?\b/i)
  return m ? `screen shows "${m[0]}"` : null
}

/**
 * Claude Code runs every Bash command (main session and subagents, foreground or
 * background) as `zsh -c source …/shell-snapshots/snapshot-…`, and keeps the
 * Mac awake with `caffeinate` while it works. Either under the pane = busy.
 */
export function processBusy(rows: ProcRow[], rootPid: number): string | null {
  const kids = new Map<number, ProcRow[]>()
  for (const r of rows) (kids.get(r.ppid) ?? kids.set(r.ppid, []).get(r.ppid)!).push(r)
  const stack = [...(kids.get(rootPid) ?? [])]
  const seen = new Set<number>()
  while (stack.length) {
    const r = stack.pop()!
    if (seen.has(r.pid)) continue
    seen.add(r.pid)
    if (/shell-snapshots\/snapshot-/.test(r.command)) return 'a command is running'
    if (/(^|\/)caffeinate(\s|$)/.test(r.command)) return 'Claude is working (caffeinate)'
    stack.push(...(kids.get(r.pid) ?? []))
  }
  return null
}

/** `ps -axo pid=,ppid=,command=` output → rows */
export function parsePs(out: string): ProcRow[] {
  const rows: ProcRow[] = []
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! })
  }
  return rows
}

/**
 * Last WhatsApp activity, from the bridge's own durable tables (works on any
 * bridge version, survives bridge restarts). Inbound = what reached Claude's
 * queue from him or a timer; outbound = every id the bridge sent.
 */
export function lastActivity(db: DatabaseSync): { lastInboundAt: number | null; lastOutboundAt: number | null } {
  // An hourly watcher ("tell me when X replies") is marked quiet: it must not keep the chat "active" for as long as it lives.
  const i = db.prepare(`SELECT MAX(at) AS t FROM inbox WHERE kind IN ('message','draft_event') OR (kind='scheduled' AND payload NOT LIKE '%"quiet":true%')`).get() as any
  // The talker's and the board's own lines ('talk') and reminders the bridge sends by the clock ('reminder') don't count: a forgotten job's progress lines
  // must not keep the chat "active" forever and block the fresh chat.
  const hasKind = (db.prepare('PRAGMA table_info(sent_ids)').all() as any[]).some(c => c.name === 'kind')
  const o = db.prepare(hasKind ? "SELECT MAX(at) AS t FROM sent_ids WHERE kind IS NULL OR kind NOT IN ('talk','reminder')" : 'SELECT MAX(at) AS t FROM sent_ids').get() as any
  return { lastInboundAt: i?.t == null ? null : Number(i.t), lastOutboundAt: o?.t == null ? null : Number(o.t) }
}

/**
 * After the old session is gone: a message that reached the queue after the
 * decision may have been handed to the dying session. Move the channel's saved
 * position back to the decision point so the new session gets it.
 */
export function cursorAfterRollover(current: number | null, queuedAtDecision: number): number {
  if (current == null || Number.isNaN(current)) return queuedAtDecision
  return Math.min(current, queuedAtDecision)
}
