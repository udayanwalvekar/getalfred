import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  IDLE_ROLLOVER_MS, MAX_ROLLOVERS_PER_HOUR, cursorAfterRollover, decideRollover, lastActivity, paneBusy, parsePs, processBusy,
  type Signals,
} from '../src/lib/idle.ts'
import { parseIndex, staleTopics } from '../src/lib/topics.ts'
import { archiveTopics } from '../scripts/archive-topics.ts'
import { Store } from '../src/lib/store.ts'
import { Relay } from '../src/channel.ts'
import { selfMsg, startBridge, tick, tmp } from './helpers.ts'

const ROOT = new URL('..', import.meta.url).pathname
const H = 3600_000

// Real footer of the live session, captured 9 Nov 2026 while it was mid-turn with a background agent.
const BUSY_PANE = `  I also noted today's decisions in my memory.

✻ Waiting for 1 background agent to finish

✳ Billowing… (21s · ↓ 1.7k tokens)
  ⎿  Tip: Run /install-github-app to tag @claude right from your Github issues and PRs

────────────────────────────────────────────────────────────── WhatsApp ─
❯
──────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ↓ to manage

  ⏺ main
  ◯ general-purpose  Reading store.ts and test helpers        35s · ↓ 92.5k tokens
`
// Same screen once everything finished. Note the reply above the prompt mentions
// "background agent" and "running": only the footer counts.
const IDLE_PANE = `  Done. The background agent finished; nothing is running now.

────────────────────────────────────────────────────────────── WhatsApp ─
❯
──────────────────────────────────────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle)
`

const NOW = Date.UTC(2026, 10, 9, 18, 0, 0)
const CLAUDE_PID = 5920
const PROCS = [
  { pid: 5918, ppid: 5917, command: 'zsh -c env -i … run-session.sh …' },
  { pid: CLAUDE_PID, ppid: 5918, command: '/Users/someone/.local/bin/claude --dangerously-skip-permissions' },
  { pid: 5964, ppid: CLAUDE_PID, command: '/opt/homebrew/opt/node@24/bin/node /x/src/channel.ts' },
  { pid: 5963, ppid: CLAUDE_PID, command: '/Users/someone/.local/bin/browse mcp' },
  { pid: 777, ppid: 1, command: 'caffeinate -i -t 300' }, // someone else's, not under the pane
]

function idle(over: Partial<Signals> = {}): Signals {
  return {
    sessionStartedAt: NOW - 5 * H,
    lastInboundAt: NOW - 3 * H,
    lastOutboundAt: NOW - 2.5 * H,
    pane: IDLE_PANE,
    processes: PROCS,
    rootPid: 5918,
    newestTranscriptWriteAt: NOW - 2.4 * H,
    recentRollovers: [],
    channelCursor: 42,
    queued: 42,
    bridgeResponding: true,
    bridgeStatus: 'connected',
    bridgeStatusSince: NOW - 10 * H,
    lastHisMessageAt: NOW - 3 * H,
    lastReplyAt: NOW - 2.5 * H,
    ...over,
  }
}

test('idle: quiet for 2 h + nothing running → roll over', () => {
  const d = decideRollover(idle(), NOW)
  assert.equal(d.roll, true, d.reason)
  assert.match(d.reason, /quiet for 150 min/)
  assert.equal(IDLE_ROLLOVER_MS, 2 * H, 'the single setting is 2 hours')
})

test('idle: recent activity either way → no', () => {
  assert.equal(decideRollover(idle({ lastInboundAt: NOW - 30 * 60_000 }), NOW).roll, false, 'he wrote 30 min ago')
  const d = decideRollover(idle({ lastOutboundAt: NOW - 119 * 60_000 }), NOW)
  assert.equal(d.roll, false, 'we replied 119 min ago')
  assert.match(d.reason, /^active:/)
})

test('idle: Claude mid-turn or background work → no', () => {
  assert.match(decideRollover(idle({ pane: BUSY_PANE }), NOW).reason, /^busy: screen shows "esc to interrupt"/)
  const bgOnly = BUSY_PANE.replace(' · esc to interrupt', '')
  assert.match(decideRollover(idle({ pane: bgOnly }), NOW).reason, /^busy:/, 'turn over but a background agent still listed')
  const cmd = [...PROCS, { pid: 9776, ppid: CLAUDE_PID, command: "/bin/zsh -c source /Users/someone/.claude/shell-snapshots/snapshot-zsh-1-x.sh && npm test" }]
  assert.equal(decideRollover(idle({ processes: cmd }), NOW).reason, 'busy: a command is running')
  const grandchild = [...PROCS, { pid: 1, ppid: 0, command: 'launchd' }, { pid: 9346, ppid: 5964, command: 'caffeinate -i -t 300' }]
  assert.match(decideRollover(idle({ processes: grandchild }), NOW).reason, /caffeinate/, 'any depth under the pane')
  assert.match(decideRollover(idle({ newestTranscriptWriteAt: NOW - 4 * 60_000 }), NOW).reason, /transcript written 4 min ago/)
  assert.equal(decideRollover(idle({ pane: 'Loading development channels…\n  1. I am using this for local development' }), NOW).reason,
    'busy: input prompt not visible')
})

test('idle: any missing signal → no', () => {
  for (const k of ['sessionStartedAt', 'pane', 'processes', 'rootPid', 'newestTranscriptWriteAt', 'bridgeResponding', 'bridgeStatusSince', 'channelCursor', 'queued'] as const) {
    const d = decideRollover(idle({ [k]: null }), NOW)
    assert.equal(d.roll, false, k)
    assert.match(d.reason, /^missing:/, k)
  }
  assert.match(decideRollover(idle({ lastInboundAt: null, lastOutboundAt: null }), NOW).reason, /^missing: WhatsApp activity/)
  assert.equal(decideRollover(idle({ lastInboundAt: null }), NOW).roll, true, 'one side is enough')
})

test('idle: a fresh session that nothing has happened in is never rolled again', () => {
  const d = decideRollover(idle({ sessionStartedAt: NOW - 2 * H }), NOW) // started after the last activity
  assert.equal(d.roll, false)
  assert.match(d.reason, /^fresh:/)
})

test('idle: crash-loop guard', () => {
  assert.equal(MAX_ROLLOVERS_PER_HOUR, 1)
  assert.match(decideRollover(idle({ recentRollovers: [NOW - 20 * 60_000] }), NOW).reason, /^guard:/)
  assert.equal(decideRollover(idle({ recentRollovers: [NOW - 2 * H] }), NOW).roll, true)
})

test('idle: a channel behind the queue blocks the rollover (a fresh session would replay old messages)', () => {
  assert.match(decideRollover(idle({ channelCursor: 40, queued: 42 }), NOW).reason, /^channel behind/)
  assert.equal(decideRollover(idle({ channelCursor: 42, queued: 42 }), NOW).roll, true)
})

// --- rollover guard (incident 10 Nov 2026) ---------------------------------------------------
// The signals that day, as they were: the last queued message at 13:54:19, the bridge's 👀 at
// 13:54:20, then the bridge froze on a macOS prompt; later messages (14:28, 14:29, 14:40) never reached
// the queue, so it looked 2 h quiet and the session was replaced. None of these may roll.
const INCIDENT_NOW = Date.UTC(2026, 10, 10, 15, 56, 0)
const incident = (over: Partial<Signals> = {}): Signals => ({
  sessionStartedAt: Date.UTC(2026, 10, 10, 7, 50, 0),
  lastInboundAt: Date.UTC(2026, 10, 10, 13, 54, 19),
  lastOutboundAt: Date.UTC(2026, 10, 10, 13, 54, 20), // the 👀 reaction: not a reply
  pane: IDLE_PANE, processes: PROCS, rootPid: 5918,
  newestTranscriptWriteAt: Date.UTC(2026, 10, 10, 14, 4, 14),
  recentRollovers: [],
  channelCursor: 812, queued: 812,
  bridgeResponding: false, bridgeStatus: null, bridgeStatusSince: null,
  lastHisMessageAt: Date.UTC(2026, 10, 10, 13, 54, 19),
  lastReplyAt: Date.UTC(2026, 10, 10, 13, 20, 0),
  ...over,
})

test('rollover guard: the 10 Nov frozen bridge never rolls (his messages may not be queued)', () => {
  const d = decideRollover(incident(), INCIDENT_NOW)
  assert.equal(d.roll, false, d.reason)
  assert.match(d.reason, /^bridge not answering/)
})

test('rollover guard: WhatsApp not connected, or reconnected minutes ago → no', () => {
  assert.match(decideRollover(idle({ bridgeStatus: 'reconnecting' }), NOW).reason, /^WhatsApp is reconnecting/)
  assert.match(decideRollover(idle({ bridgeStatusSince: NOW - 2 * 60_000 }), NOW).reason, /^WhatsApp reconnected 2 min ago/)
  assert.equal(decideRollover(idle({ bridgeStatusSince: NOW - 6 * 60_000 }), NOW).roll, true)
})

test('rollover guard: his newest message has no reply after it → no (a reaction is not a reply)', () => {
  // Bridge healthy this time, but the reply never went out: his message 13:54, only the 👀 after it.
  const d = decideRollover(incident({ bridgeResponding: true, bridgeStatus: 'connected', bridgeStatusSince: INCIDENT_NOW - 5 * H }), INCIDENT_NOW)
  assert.equal(d.roll, false, d.reason)
  assert.match(d.reason, /^unanswered: his message from 122 min ago/)
  assert.equal(decideRollover(idle({ lastHisMessageAt: NOW - 2.2 * H, lastReplyAt: NOW - 2.5 * H }), NOW).roll, false)
  assert.equal(decideRollover(idle({ lastHisMessageAt: NOW - 3 * H, lastReplyAt: NOW - 2.9 * H }), NOW).roll, true, 'answered')
})

test('rollover guard: queue position unknown or channel behind → no', () => {
  assert.match(decideRollover(idle({ channelCursor: null, queued: 42 }), NOW).reason, /^missing: queue position/)
  assert.match(decideRollover(idle({ channelCursor: 42, queued: null }), NOW).reason, /^missing: queue position/)
  assert.match(decideRollover(idle({ channelCursor: 40, queued: 42 }), NOW).reason, /^channel behind/)
})

test('idle: helpers read the screen footer, ps output and bridge tables', () => {
  assert.equal(paneBusy(IDLE_PANE), null)
  assert.ok(paneBusy(BUSY_PANE))
  assert.deepEqual(parsePs('  5920  5918 /x/claude --flag\n 9346 5920 caffeinate -i -t 300\n'), [
    { pid: 5920, ppid: 5918, command: '/x/claude --flag' }, { pid: 9346, ppid: 5920, command: 'caffeinate -i -t 300' },
  ])
  assert.equal(processBusy(PROCS, 5918), null)

  const s = new Store(join(tmp(), 'b.sqlite3'))
  assert.deepEqual(lastActivity(s.db), { lastInboundAt: null, lastOutboundAt: null })
  s.enqueue('message', { text: 'hi' }, 'A', 1000)
  s.enqueue('scheduled', { text: 'roundup' }, null, 2000)
  s.enqueue('stale_skipped', {}, 'B', 9000) // not activity: only marks an old message as handled
  s.enqueue('draft_result', {}, null, 9500) // the bridge's own note, follows his "go" (a draft_event)
  s.rememberSent('OUT1', 3000)
  assert.deepEqual(lastActivity(s.db), { lastInboundAt: 2000, lastOutboundAt: 3000 })
  s.close()

  assert.equal(cursorAfterRollover(12, 10), 10, 'moved back to the decision point')
  assert.equal(cursorAfterRollover(8, 10), 8, 'never forward: undelivered rows still go to the new session')
  assert.equal(cursorAfterRollover(null, 10), 10)
})

test('bridge health shows last inbound/outbound times', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const before = (await http('GET', '/health')).body
    assert.equal(before.lastInboundAt, null)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('IN9', 'hi')] })
    await tick(20)
    await http('POST', '/self/send', { text: 'hello' })
    const h = (await http('GET', '/health')).body
    assert.ok(h.lastInboundAt > Date.now() - 5000, 'inbound recorded')
    assert.ok(h.lastOutboundAt >= h.lastInboundAt, 'reply recorded')
    assert.ok(h.lastReplyAt >= h.lastHisMessageAt, 'the reply counts as answering him')
    assert.equal(h.status, 'connected')
    assert.ok(h.statusSinceMs > Date.now() - 60_000, 'when it connected')
  } finally { await bridge.stop() }
})

test('rollover: a message that reaches the old session mid-rollover is delivered to the new one, once', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    // Old session: had everything up to the decision point.
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('OLD1', 'earlier chat')] })
    await tick(20)
    const queuedAtDecision = (await http('GET', '/health')).body.queued
    let cursor = queuedAtDecision
    // Between the decision and the kill, a new message arrives and the old channel hands it over (commits).
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('MID1', 'are you there?')] })
    await tick(20)
    const old = new Relay(async () => {}, { delayMs: 1, onCommit: s => { cursor = s } })
    old.startAt(cursor)
    for (const row of (await http('GET', `/events?after=${cursor}&wait=0`)).body.events) old.ingest(row)
    await tick(30)
    assert.equal(cursor, queuedAtDecision + 1, 'old session committed it (it dies before acting)')
    // Keeper: kill, then finish → position back to the decision point; new session's channel starts there.
    cursor = cursorAfterRollover(cursor, queuedAtDecision)
    const got: any[] = []
    const fresh = new Relay(async n => { got.push(n) }, { delayMs: 1, onCommit: s => { cursor = s } })
    fresh.startAt(cursor)
    for (const row of (await http('GET', `/events?after=${cursor}&wait=0`)).body.events) fresh.ingest(row)
    await tick(30)
    assert.equal(got.length, 1)
    assert.match(got[0].params.content, /are you there\?/)
    assert.doesNotMatch(got[0].params.content, /earlier chat/, 'nothing from before the decision is replayed')
  } finally { await bridge.stop() }
})

// --- the real scripts, against a temp state dir ------------------------------------------
const script = (args: string[], env: Record<string, string>) =>
  spawnSync(process.execPath, [join(ROOT, 'scripts/idle-check.ts'), ...args], { env: { ...process.env, ...env }, encoding: 'utf8' })

test('idle-check script: no session → keep (missing data), never roll', () => {
  const dir = tmp()
  const r = script(['check'], { CLAUDE_WA_STATE: dir, CLAUDE_WA_TMUX_NAME: 'cwa-test-no-such-session', CLAUDE_WA_TRANSCRIPTS: dir })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^keep missing:/)
})

test('idle-check finish: stops a lingering old channel, rewinds the position, records the rollover, never touches other processes', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'channel-cursor'), '42')
  // A stale lock pointing at a live process that is NOT our channel (this test runner): must be left alone.
  writeFileSync(join(dir, 'relay.lock'), String(process.pid))
  let r = script(['finish', '40'], { CLAUDE_WA_STATE: dir, CLAUDE_WA_EXIT_WAIT_MS: '200' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(readFileSync(join(dir, 'channel-cursor'), 'utf8'), '40')
  assert.equal(readFileSync(join(dir, 'rollovers'), 'utf8').trim().split('\n').length, 1)

  // A stuck old channel process (ignores SIGHUP) holding the lock.
  const stuck = spawn(process.execPath, ['-e', 'process.on("SIGHUP",()=>{}); setInterval(()=>{},1000)', join(dir, 'src/channel.ts')], { stdio: 'ignore' })
  await tick(300)
  writeFileSync(join(dir, 'relay.lock'), String(stuck.pid))
  r = script(['finish', '40'], { CLAUDE_WA_STATE: dir, CLAUDE_WA_EXIT_WAIT_MS: '200' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /stopped with SIGTERM/)
  await tick(100)
  assert.ok(stuck.exitCode !== null || stuck.signalCode !== null, 'old channel is gone')
})

// --- topic notebook archive -----------------------------------------------------------------
test('topics: untouched 30 days → moved to archive with its log, never deleted; recent ones stay', () => {
  const dir = tmp()
  const now = Date.UTC(2026, 11, 20)
  writeFileSync(join(dir, 'INDEX.md'), '# Topics\nOne line per topic.\n\n- old-trip | Lisbon trip plan | 2026-10-01\n- clevertap | Acme renewal | 2026-12-18\n- edited | INDEX date old but page edited | 2026-10-01\n')
  for (const s of ['old-trip', 'clevertap', 'edited']) writeFileSync(join(dir, `${s}.md`), `# ${s}\n`)
  writeFileSync(join(dir, 'old-trip.log.md'), 'older log\n')
  const old = new Date(Date.UTC(2026, 9, 1))
  utimesSync(join(dir, 'old-trip.md'), old, old)
  utimesSync(join(dir, 'clevertap.md'), old, old) // page old but INDEX touched 2 days ago: stays
  const yesterday = new Date(now - 86400_000)
  utimesSync(join(dir, 'edited.md'), yesterday, yesterday)
  assert.deepEqual(staleTopics(parseIndex(readFileSync(join(dir, 'INDEX.md'), 'utf8')),
    s => (s === 'edited' ? now - 86400_000 : old.getTime()), now), ['old-trip'])

  assert.deepEqual(archiveTopics(dir, now), ['old-trip'])
  assert.ok(!existsSync(join(dir, 'old-trip.md')))
  assert.equal(readFileSync(join(dir, 'archive/old-trip.md'), 'utf8'), '# old-trip\n')
  assert.equal(readFileSync(join(dir, 'archive/old-trip.log.md'), 'utf8'), 'older log\n')
  assert.match(readFileSync(join(dir, 'archive/INDEX.md'), 'utf8'), /- old-trip \| Lisbon trip plan \| 2026-10-01/)
  const idx = readFileSync(join(dir, 'INDEX.md'), 'utf8')
  assert.doesNotMatch(idx, /old-trip/)
  assert.match(idx, /^# Topics\nOne line per topic\./)
  assert.match(idx, /clevertap/)
  assert.match(idx, /edited/)
  assert.deepEqual(archiveTopics(dir, now), [], 'idempotent')
})

test('topics: the notebook ships empty, with an INDEX the archiver can read, and a first line in that format parses', () => {
  const text = readFileSync(join(ROOT, 'home/topics/INDEX.md'), 'utf8')
  assert.deepEqual(parseIndex(text), [], 'nobody else\'s topics come with the kit')
  assert.match(text, /`- slug \| one-line summary \| YYYY-MM-DD`/, 'it says the format the session must keep')
  assert.equal(parseIndex(text + '- first-topic | the first thing he asked about | 2026-11-27\n')[0]!.slug, 'first-topic')
  for (const t of parseIndex(text)) assert.ok(existsSync(join(ROOT, 'home/topics', `${t.slug}.md`)), `${t.slug} has a page`)
})

test('the idle screen of Claude Code 2.1.332 says "← for agents": that is a key hint, not a running agent, so a quiet session can still get its fresh chat', () => {
  const idle = 'reply\n────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents                    ◐ medium · /effort'
  assert.equal(paneBusy(idle), null)
  assert.match(paneBusy(idle + ' · esc to interrupt')!, /esc to interrupt/)
})
