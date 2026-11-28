// The self-healing watchdog (incident 10 Nov 2026: a macOS privacy prompt froze the bridge
// for 3 h; nothing noticed, and the idle rollover replaced the session in the middle of it).
import { test } from 'node:test'
import { sessionConf } from '../scripts/kit-config.ts'
import { DEFAULTS } from '../src/lib/features.ts'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import {
  CHANNEL_BAD_MS, MAX_RESTARTS_PER_HOUR, type WatchInput, type WatchState, decideWatch, emptyState, parseSessionConf, queueState, sessionModel,
} from '../src/lib/watchdog.ts'
import { History, HISTORY_BLOCKED } from '../src/lib/history.ts'
import { Store } from '../src/lib/store.ts'
import { BACK_NOW } from '../src/bridge.ts'
import { Relay } from '../src/channel.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const ROOT = new URL('..', import.meta.url).pathname
const H = 3600_000
const M = 60_000
const NOW = Date.UTC(2026, 10, 10, 16, 0, 0)
const args = (model: string, effort: string) =>
  `/Users/someone/.local/bin/claude --dangerously-skip-permissions --mcp-config x.json --settings s.json --model ${model} --effort ${effort} --dangerously-load-development-channels server:whatsapp -n WhatsApp`

function input(over: Partial<WatchInput> = {}): WatchInput {
  return {
    now: NOW,
    health: { status: 'connected', statusSinceMs: NOW - H, sendTimeoutsInARow: 0 },
    queue: { queued: 50, lastHisMessageAt: NOW - 10 * M, lastReplyAt: NOW - 9 * M, unanswered: [], oldestUndeliveredAt: null },
    channelCursor: 50,
    session: { running: true, startedAt: NOW - H, busy: null, claudeArgs: args('sonnet', 'medium') },
    heartbeat: { pid: 5964, at: NOW - 5000 },
    channelInSession: true,
    unansweredSeen: null,
    intended: { model: 'sonnet', effort: 'medium' },
    rollover: { roll: false, reason: 'active: last WhatsApp activity 9 min ago' },
    ...over,
  }
}
const his = (seq: number, agoMs: number) => ({ seq, at: NOW - agoMs, id: `ID${seq}`, text: `msg ${seq}` })

test('watchdog: all healthy → nothing to do', () => {
  const { action } = decideWatch(input(), emptyState())
  assert.deepEqual(action, { do: 'none', note: 'ok; rollover: active: last WhatsApp activity 9 min ago' })
})

test('watchdog: bridge frozen (10 Nov) → restarted on the 2nd failed check (~40 s), then he is told once it is healthy', () => {
  let r = decideWatch(input({ health: null, healthError: 'no answer in 4 s' }), emptyState())
  assert.equal(r.action.do, 'none', 'one missed check can be a blip')
  r = decideWatch(input({ now: NOW + 20_000, health: null, healthError: 'no answer in 4 s' }), r.state)
  assert.equal(r.action.do, 'restart_bridge')
  assert.match((r.action as any).reason, /bridge not answering for 2 checks in a row \(no answer in 4 s\)/)
  assert.equal(r.state.owed?.tell, true, 'he may have written while it was frozen')
  r = decideWatch(input({ now: NOW + 40_000, health: { status: 'connecting', statusSinceMs: NOW + 39_000 } }), r.state)
  assert.equal(r.action.do, 'none', 'not connected yet: wait')
  r = decideWatch(input({ now: NOW + 60_000 }), r.state)
  assert.equal(r.action.do, 'notify')
  assert.equal((r.action as any).tell, true)
  assert.equal(r.state.owed, null)
  assert.equal(decideWatch(input({ now: NOW + 80_000 }), r.state).action.do, 'none', 'told once')
})

test('watchdog: restarts are rate-limited (no restart loop)', () => {
  const busy: WatchState = { ...emptyState(), healthFails: 5, restarts: { bridge: [NOW - 50 * M, NOW - 40 * M, NOW - 30 * M, NOW - 20 * M], session: [] } }
  assert.equal(MAX_RESTARTS_PER_HOUR.bridge, 4)
  assert.match((decideWatch(input({ health: null }), busy).action as any).note, /^HELD BACK: bridge restart needed/)
  const just: WatchState = { ...emptyState(), healthFails: 5, restarts: { bridge: [NOW - M], session: [] } }
  assert.match((decideWatch(input({ health: null }), just).action as any).note, /^waiting: bridge restarted 60 s ago/)
  const old: WatchState = { ...emptyState(), healthFails: 5, restarts: { bridge: [NOW - 2 * H, NOW - 61 * M], session: [] } }
  const r = decideWatch(input({ health: null }), old)
  assert.equal(r.action.do, 'restart_bridge', 'restarts older than an hour no longer count')
  assert.deepEqual(r.state.restarts.bridge, [NOW], 'old ones pruned')
})

test('watchdog: WhatsApp link stuck reconnecting > 3 min, or sends timing out → restart the bridge; logged out → never', () => {
  assert.equal(decideWatch(input({ health: { status: 'reconnecting', statusSinceMs: NOW - 4 * M } }), emptyState()).action.do, 'restart_bridge')
  assert.equal(decideWatch(input({ health: { status: 'reconnecting', statusSinceMs: NOW - M } }), emptyState()).action.do, 'none')
  const t = decideWatch(input({ health: { status: 'connected', statusSinceMs: NOW - H, sendTimeoutsInARow: 2 } }), emptyState()).action
  assert.equal(t.do, 'restart_bridge')
  assert.match((t as any).reason, /2 sends in a row timed out/)
  const lo = decideWatch(input({ health: { status: 'logged_out', statusSinceMs: NOW - H } }), emptyState()).action
  assert.equal(lo.do, 'none')
  assert.match((lo as any).note, /QR re-link/)
})

test('watchdog: a queued message not handed to Claude for 90 s → restart the session, position kept', () => {
  const stuck = input({ channelCursor: 48, queue: { ...input().queue!, queued: 50, oldestUndeliveredAt: NOW - 100_000 } })
  const r = decideWatch(stuck, emptyState())
  assert.deepEqual(r.action, { do: 'restart_session', reason: 'a queued message was not handed to Claude for 100 s', queued: 50 })
  assert.equal(r.state.owed?.tell, true)
  assert.equal(decideWatch(input({ queue: { ...input().queue!, oldestUndeliveredAt: NOW - 30_000 } }), emptyState()).action.do, 'none', 'normal delivery lag')
  const booting = { ...stuck, session: { ...stuck.session, startedAt: NOW - 30_000 } }
  assert.equal(decideWatch(booting, emptyState()).action.do, 'none', 'a session still starting up is left alone')
})

test('watchdog: Claude never picked his message up (idle, 2 min) → restart the session; picked up or busy → leave it', () => {
  const waiting = (over: Partial<WatchInput>) => input({ queue: { ...input().queue!, unanswered: [his(50, 3 * M)] }, ...over })
  const r = decideWatch(waiting({ unansweredSeen: false }), emptyState())
  assert.equal(r.action.do, 'restart_session')
  assert.match((r.action as any).reason, /Claude never picked up his message from 3 min ago/)
  assert.equal(decideWatch(waiting({ unansweredSeen: true }), emptyState()).action.do, 'none', 'it has it: silence is its call')
  assert.equal(decideWatch(waiting({ unansweredSeen: false, session: { ...input().session, busy: 'screen shows "esc to interrupt"' } }), emptyState()).action.do, 'none')
  const fresh = input({ queue: { ...input().queue!, unanswered: [his(50, M)] }, unansweredSeen: false })
  assert.equal(decideWatch(fresh, emptyState()).action.do, 'none', 'under 2 min')
})

test('watchdog: channel not running in the session for 1 min → restart it (waits while Claude is busy)', () => {
  let r = decideWatch(input({ heartbeat: null }), emptyState())
  assert.equal(r.action.do, 'none')
  assert.equal(r.state.channelBadSince, NOW)
  r = decideWatch(input({ now: NOW + CHANNEL_BAD_MS, heartbeat: null }), r.state)
  assert.equal(r.action.do, 'restart_session')
  assert.match((r.action as any).reason, /no channel heartbeat/)
  assert.equal(r.state.owed?.tell, false, 'nothing of his was waiting: no message to him')
  const busy = decideWatch(input({ heartbeat: { pid: 1, at: NOW - 5 * M }, session: { ...input().session, busy: 'a command is running' } }),
    { ...emptyState(), channelBadSince: NOW - 2 * M }).action
  assert.match((busy as any).note, /channel problem \(channel heartbeat 5 min old\) but the session is busy/)
  const other = decideWatch(input({ channelInSession: false }), { ...emptyState(), channelBadSince: NOW - 2 * M }).action
  assert.match((other as any).reason, /not part of the live session/)
})

test('watchdog: session on the wrong model/effort → restarted when idle, never mid-reply', () => {
  const wrong = input({ session: { ...input().session, claudeArgs: args('opus', 'medium') } })
  const r = decideWatch(wrong, emptyState())
  assert.equal(r.action.do, 'restart_session')
  assert.equal((r.action as any).reason, 'session runs opus/medium, should be sonnet/medium')
  assert.equal(r.state.owed?.tell, false)
  const replying = { ...wrong, queue: { ...wrong.queue!, unanswered: [his(50, 20_000)] } }
  assert.match((decideWatch(replying, emptyState()).action as any).note, /will restart once idle/)
  assert.deepEqual(sessionModel(args('sonnet', 'high')), { model: 'sonnet', effort: 'high' })
  assert.deepEqual(sessionModel('/x/claude --dangerously-load-development-channels server:whatsapp'), { model: null, effort: null })
  assert.deepEqual(parseSessionConf(sessionConf(DEFAULTS)), { model: 'sonnet', effort: 'medium' }, 'the kit\'s session runs on Sonnet unless he changes it')
})

test('watchdog: rollover only when nothing else is wrong; a debt to him is paid first', () => {
  const roll = input({ rollover: { roll: true, reason: 'idle: WhatsApp quiet for 130 min' } })
  assert.deepEqual(decideWatch(roll, emptyState()).action, { do: 'roll', reason: 'idle: WhatsApp quiet for 130 min', queued: 50 })
  const owed: WatchState = { ...emptyState(), owed: { since: NOW - M, component: 'bridge', why: 'x', tell: true } }
  assert.equal(decideWatch(roll, owed).action.do, 'notify')
  const sessionOwed: WatchState = { ...emptyState(), owed: { since: NOW - M, component: 'session', why: 'x', tell: true } }
  assert.equal(decideWatch(input({ heartbeat: null, session: { ...input().session, startedAt: NOW - 20_000 } }), sessionOwed).action.do, 'none',
    'after a session restart, he is told only once the new channel is up')
  assert.equal(decideWatch(input({ session: { ...input().session, startedAt: NOW - 20_000 } }), sessionOwed).action.do, 'notify')
  const never: WatchState = { ...emptyState(), owed: { since: NOW - 31 * M, component: 'session', why: 'x', tell: true } }
  const r = decideWatch(input({ health: { status: 'reconnecting', statusSinceMs: NOW - M } }), never)
  assert.match((r.action as any).note, /^NOT HEALTHY 31 min after restarting the session/)
  assert.equal(r.state.owed, null)
})

test('queue state: reactions and bridge notices are not replies; undelivered rows are found; old databases still read', () => {
  const s = new Store(join(tmp(), 'b.sqlite3'))
  s.enqueue('message', { id: 'A', text: 'help me chat with lena' }, 'A', 1000)
  s.rememberSent('R1', 1500, 'react') // the bridge's 👀
  s.rememberSent('N1', 1600, 'notice')
  let q = queueState(s.db, 1)
  assert.equal(q.lastReplyAt, null)
  assert.deepEqual(q.unanswered, [{ seq: 1, at: 1000, id: 'A', text: 'help me chat with lena' }])
  s.rememberSent('OUT', 2000) // Claude's reply (default kind)
  assert.deepEqual(queueState(s.db, 1).unanswered, [])
  s.enqueue('message', { id: 'B', transcript: 'voice text', mediaType: 'ptt' }, 'B', 3000)
  q = queueState(s.db, 1)
  assert.deepEqual(q.unanswered.map(u => [u.id, u.text]), [['B', 'voice text']])
  assert.equal(q.oldestUndeliveredAt, 3000)
  assert.equal(queueState(s.db, 2).oldestUndeliveredAt, null)
  assert.equal(q.queued, 2)
  s.close()
  // A database from before the kind column (the bridge not yet restarted): every sent id counts.
  const old = new DatabaseSync(join(tmp(), 'old.sqlite3'))
  old.exec(`CREATE TABLE sent_ids (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, wa_id TEXT UNIQUE, kind TEXT NOT NULL, payload TEXT NOT NULL, at INTEGER NOT NULL);
    INSERT INTO sent_ids VALUES ('X', 5000); INSERT INTO inbox(wa_id,kind,payload,at) VALUES ('A','message','{"id":"A"}',4000);`)
  assert.equal(queueState(old, 1).lastReplyAt, 5000)
  old.close()
  const migrated = new Store(join(tmp(), 'm.sqlite3'))
  migrated.close()
})

// --- the bridge ------------------------------------------------------------------------------

test('freeze (10 Nov): WhatsApp data held by macOS → history fails fast with a clear reason, the bridge keeps answering', async () => {
  // A named pipe blocks open() the way the macOS prompt did; the old code froze the whole process here.
  const fifo = join(tmp(), 'ChatStorage.sqlite')
  execFileSync('mkfifo', [fifo])
  const history = new History({ source: fifo, workDir: join(tmp(), 'hc'), maxAgeMs: 0, copyTimeoutMs: 1000, blockedCooldownMs: 60_000 })
  const { bridge, http } = await startBridge({ history })
  try {
    const t0 = Date.now()
    const [chats, health, reply] = await Promise.all([
      http('GET', '/history/chats'),
      (async () => { await tick(150); const t = Date.now(); const h = await http('GET', '/health'); return { ...h, ms: Date.now() - t } })(),
      (async () => { await tick(200); return http('POST', '/self/send', { text: 'on it' }) })(),
    ])
    assert.equal(health.status, 200)
    assert.ok(health.ms < 500, `health answered in ${health.ms} ms while history was blocked`)
    assert.equal(reply.status, 200, 'replies still go out')
    assert.equal(chats.status, 503)
    assert.equal(chats.body.error, HISTORY_BLOCKED)
    assert.match(chats.body.error, /node would like to access data from other apps/)
    assert.ok(Date.now() - t0 < 5000)
    const t1 = Date.now()
    assert.equal((await http('GET', '/history/chats')).status, 503)
    assert.ok(Date.now() - t1 < 300, 'cooldown: no new attempt (no pile of prompts on his screen)')
  } finally { await bridge.stop() }
})

test('bridge: reactions are not replies; health shows what is unanswered, link status since when, send timeouts', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('IN1', 'are you there?')] })
    await until(() => sock.sent.some(s => s.content.react))
    let h = (await http('GET', '/health')).body
    assert.equal(h.unanswered, 1, 'the 👀 does not answer him')
    assert.equal(h.lastReplyAt, null)
    await http('POST', '/self/send', { text: 'yes' })
    h = (await http('GET', '/health')).body
    assert.equal(h.unanswered, 0)
    assert.equal((await http('GET', '/ping')).body.ok, true)

    bridge.sendTimeoutMs = 30
    sock.delayMs = 400 // a hung send
    assert.equal((await http('POST', '/self/send', { text: 'a' })).status, 500)
    let hh = (await http('GET', '/health')).body
    assert.equal(hh.sendTimeoutsInARow, 1)
    assert.ok(hh.sendRunningForMs >= 30, 'the hung send is visible, timed from its start')
    assert.equal((await http('POST', '/self/send', { text: 'b' })).status, 500, 'gives up waiting in the queue')
    assert.equal((await http('GET', '/health')).body.sendTimeoutsInARow, 1, 'a send that never started is not counted')
    sock.delayMs = 0
    await until(() => bridge.sendTimeoutsInARow === 0 && bridge.sendStartedAt == null, 3000)
    assert.equal(bridge.sendTimeoutsInARow, 0, 'reset once sends settle again')
    hh = (await http('GET', '/health')).body
    assert.equal(hh.sendRunningForMs, 0)

    const before = bridge.statusSince
    await tick(5)
    sock.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } })
    assert.equal(bridge.status, 'reconnecting')
    assert.ok(bridge.statusSince > before)
    assert.equal((await http('GET', '/health')).body.lastDisconnectCode, 440)
  } finally { await bridge.stop() }
})

test('bridge: after a restart he is told "Was stuck, back now" once; Claude gets only the delivered, unanswered messages', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M1', 'help me chat with lena')] })
    await tick(20)
    const delivered = (await http('GET', '/health')).body.queued
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M2', 'hello?')] }) // not handed to Claude yet
    await tick(20)
    const r = (await http('POST', '/recovered', { upToSeq: delivered, reason: 'bridge not answering for 2 checks', tell: true, key: 'K1' })).body
    assert.deepEqual(r, { told: true, handed: 1, nudged: false })
    assert.equal(sock.toSelf().at(-1)!.content.text, `⚛️ ${BACK_NOW}`)
    assert.equal(BACK_NOW, 'Was stuck, back now')
    const ev = (await http('GET', `/events?after=${delivered}&wait=0`)).body.events
    const rec = ev.find((e: any) => e.kind === 'recovered')
    assert.deepEqual(rec.payload.messages.map((m: any) => m.text), ['help me chat with lena'], 'M2 arrives the normal way, not twice')
    assert.equal((await http('GET', '/health')).body.unanswered, 2, 'the notice is not a reply')
    // The channel shows it to Claude as a task.
    const got: any[] = []
    const relay = new Relay(async n => { got.push(n) }, { delayMs: 1 })
    relay.ingest(rec)
    await tick(10)
    assert.match(got[0].params.content, /WhatsApp was stuck \(bridge not answering for 2 checks\).*He was told "Was stuck, back now"/)
    assert.match(got[0].params.content, /UTC \(message_id M1\): help me chat with lena/, 'carries the id, so the watchdog can see the new session got it')
    assert.equal(got[0].params.meta.kind, 'recovered')
    // The same restart retried (e.g. the watchdog's call timed out): nothing happens twice.
    const sentBefore = sock.toSelf().length
    const retry = (await http('POST', '/recovered', { upToSeq: delivered, reason: 'x', tell: true, key: 'K1' })).body
    assert.deepEqual(retry, { told: true, handed: 1, nudged: false })
    assert.equal(sock.toSelf().length, sentBefore, 'no second "Was stuck, back now"')
    assert.equal((await http('GET', `/events?after=${delivered}&wait=0`)).body.events.filter((e: any) => e.kind === 'recovered').length, 1)
    // A later restart: M1 was already handed over, so it is not listed again; no second message to him within 30 min.
    const later = (await http('POST', '/recovered', { upToSeq: delivered, reason: 'x', tell: true, key: 'K2' })).body
    assert.deepEqual(later, { told: false, handed: 0, nudged: false })
  } finally { await bridge.stop() }
})

// --- the real scripts ------------------------------------------------------------------------
const exec = promisify(execFile)
const tickScript = async (env: Record<string, string>) =>
  (await exec(process.execPath, [join(ROOT, 'scripts/watchdog.ts'), 'tick'], { env: { ...process.env, ...env } })).stdout.trim()

test('watchdog script: frozen/dead bridge → restart on the 2nd tick, failure recorded; once back, he is told', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'token'), 'test-token\n')
  const first = await startBridge({ dir })
  const port = first.port
  first.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('W1', 'still there?')] })
  await tick(20)
  writeFileSync(join(dir, 'channel-cursor'), String((await first.http('GET', '/health')).body.queued))
  await first.bridge.stop()
  const env = {
    CLAUDE_WA_STATE: dir, CLAUDE_WA_PORT: String(port), CLAUDE_WA_TMUX_NAME: 'cwa-test-no-such-session',
    CLAUDE_WA_TRANSCRIPTS: dir, CLAUDE_WA_SESSION_CONF: join(ROOT, 'home/session.conf'),
  }
  assert.match(await tickScript(env), /^note bridge not answering \(.+\), check 1$/)
  assert.match(await tickScript(env), /^restart_bridge bridge not answering for 2 checks in a row/)
  const record = readFileSync(join(dir, 'watchdog.log'), 'utf8')
  assert.match(record, /"event":"restart_bridge"/)
  assert.doesNotMatch(record, /still there/, 'no message text in the failure record')

  // launchd brings the bridge back (here: a new one on the same port and state).
  const second = await startBridge({ dir, port })
  try {
    const out = await tickScript(env)
    assert.match(out, /^notified told him "Was stuck, back now"; nudged Claude to resend any failed reply/)
    const rows = (await second.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'recovered')
    assert.deepEqual(rows.map((e: any) => e.payload.messages), [[]], 'bridge-only restart: the live session already has his message, nothing listed again')
    assert.equal(second.sock.toSelf().at(-1)!.content.text, '⚛️ Was stuck, back now')
    assert.equal(await tickScript(env), 'note ok', 'healthy again (printed once)')
    assert.equal(await tickScript(env), '', 'then quiet: notes print only on change')
    const status = spawnSync(process.execPath, [join(ROOT, 'scripts/watchdog.ts'), 'status'], { env: { ...process.env, ...env }, encoding: 'utf8' })
    assert.match(status.stdout, /"restartsLastHour"/)
    assert.match(status.stdout, /"event":"recovered"/)
  } finally { await second.bridge.stop() }
})

test('watchdog repair does not count as a rollover; the keeper script parses', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'channel-cursor'), '42')
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/idle-check.ts'), 'finish', '40', '--restart'], {
    env: { ...process.env, CLAUDE_WA_STATE: dir, CLAUDE_WA_EXIT_WAIT_MS: '200' }, encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(readFileSync(join(dir, 'channel-cursor'), 'utf8'), '40')
  assert.ok(!existsSync(join(dir, 'rollovers')), 'rollover guard untouched')
  assert.equal(spawnSync('/bin/zsh', ['-n', join(ROOT, 'scripts/session-keeper.sh')]).status, 0)
})

// --- review round fixes (each fails on 0f98d44) -------------------------------------------------

test('fix 1: the hand-over position is frozen at the session-restart decision; a bridge-only restart lists nothing', () => {
  const stuck = input({ channelCursor: 48, queue: { ...input().queue!, queued: 50, oldestUndeliveredAt: NOW - 100_000 } })
  let r = decideWatch(stuck, emptyState())
  assert.equal(r.action.do, 'restart_session')
  assert.equal(r.state.owed?.upToSeq, 48)
  // The new session's channel moved on (it got rows 49-60): the hand-over still lists only up to 48.
  r = decideWatch(input({ now: NOW + 3 * M, channelCursor: 60, heartbeat: { pid: 5964, at: NOW + 3 * M - 5000 } }), r.state)
  assert.equal(r.action.do, 'notify')
  assert.equal((r.action as any).upToSeq, 48)
  const b = decideWatch(input({ health: null }), { ...emptyState(), healthFails: 1 })
  assert.equal(b.state.owed?.upToSeq, null, 'bridge-only: the live session has everything')
  assert.equal((decideWatch(input({ now: NOW + M }), b.state).action as any).upToSeq, null)
})

test('fix 2: Claude\'s own reaction (✅) handles his message; a sticker needs no answer; handed-over messages are not "never picked up"', async () => {
  const s = new Store(join(tmp(), 'b.sqlite3'))
  s.enqueue('message', { id: 'A', text: 'thanks' }, 'A', 1000)
  s.rememberSent('ACK', 1500, 'ack')
  assert.deepEqual(queueState(s.db, 1).unanswered, [], 'a ✅ from Claude counts')
  s.enqueue('message', { id: 'S', mediaType: 'sticker' }, 'S', 2000)
  const q = queueState(s.db, 2)
  assert.deepEqual(q.unanswered, [], 'a sticker wants no reply')
  assert.equal(q.lastHisMessageAt, 1000, 'nor does it count as his newest message to answer')
  s.enqueue('message', { id: 'B', text: 'help' }, 'B', 3000)
  s.setMeta('handed_over', JSON.stringify([3]))
  assert.equal(queueState(s.db, 3).unanswered[0]!.handedOver, true)
  s.close()
  const handed = input({ queue: { ...input().queue!, unanswered: [{ ...his(50, 3 * M), handedOver: true }] }, unansweredSeen: false })
  assert.equal(decideWatch(handed, emptyState()).action.do, 'none', 'no restart loop over a message already in a recovered note')

  const { bridge, sock, http } = await startBridge()
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('T1', 'thanks!')] })
    await tick(20)
    assert.equal((await http('GET', '/health')).body.unanswered, 1)
    await http('POST', '/self/react', { messageId: 'T1', emoji: '✅' })
    assert.equal((await http('GET', '/health')).body.unanswered, 0, 'the session\'s ✅ handled it')
  } finally { await bridge.stop() }
})

test('fix 3: while a hand-over is owed, a backlog does not trigger another session restart; it is paid first', () => {
  const owed: WatchState = { ...emptyState(), owed: { since: NOW - M, component: 'session', why: 'x', tell: true, upToSeq: 40 } }
  const backlog = input({ channelCursor: 48, queue: { ...input().queue!, oldestUndeliveredAt: NOW - 100_000, unanswered: [his(45, 3 * M)] }, unansweredSeen: false })
  const r = decideWatch(backlog, owed)
  assert.equal(r.action.do, 'notify')
})

test('fix 4: send timeouts only count once a send runs; no restart mid-draft; a draft cut off by a restart is closed and reported', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    bridge.sendTimeoutMs = 80
    sock.delayMs = 50 // each send is fine on its own; the second waits behind the first
    const [a, b] = await Promise.all([http('POST', '/self/send', { text: 'a' }), http('POST', '/self/send', { text: 'b' })])
    assert.equal(a.status, 200)
    assert.equal(b.status, 200, 'waiting in the queue is not a timeout')
    assert.equal(bridge.sendTimeoutsInARow, 0)
  } finally { await bridge.stop() }
  const mid = decideWatch(input({ health: { status: 'connected', statusSinceMs: NOW - H, sendTimeoutsInARow: 3, draftSending: true } }), emptyState())
  assert.match((mid.action as any).note, /a draft is being sent; not restarting mid-draft/)
  const hung = decideWatch(input({ health: { status: 'connected', statusSinceMs: NOW - H, sendRunningForMs: 100_000 } }), emptyState())
  assert.match((hung.action as any).reason, /a send has been hanging for 100 s/)

  const dir = tmp()
  const st = new Store(join(dir, 'bridge.sqlite3'))
  st.insertDraft({ code: 'CUT1', status: 'sending', createdAt: Date.now(), previewAt: Date.now(), previewMsgId: 'P', approvedByMsgId: 'G',
    items: [{ kind: 'text', to: 'X', chatRef: 'c1', jid: 'x@s.whatsapp.net', name: 'X', isGroup: false, messages: ['one', 'two'] }] })
  st.addReceipt('CUT1', 0, 0, 'sent', 'W1', null)
  st.close()
  const again = await startBridge({ dir })
  try {
    assert.equal(again.bridge.store.getDraft('CUT1')!.status, 'partial')
    await until(() => again.sock.toSelf().some(m => /was cut off/.test(m.content.text)))
    assert.match(again.sock.toSelf().map(m => m.content.text).join('\n'), /📤 A send to X was cut off by a restart: 1 of 2 went, the rest did not or I can't tell\. I won't retry on my own\./)
    const ev = (await again.http('GET', '/events?after=0&wait=0')).body.events
    assert.equal(ev.find((e: any) => e.kind === 'draft_result').payload.code, 'CUT1')
  } finally { await again.bridge.stop() }
})

test('fix 6: a "thanks" the idle session saw (or ✅\'d) never blocks the fresh chat', async () => {
  const { decideRollover } = await import('../src/lib/idle.ts')
  const base = {
    sessionStartedAt: NOW - 5 * H, lastInboundAt: NOW - 3 * H, lastOutboundAt: NOW - 2.9 * H, pane: '❯ \n', processes: [], rootPid: 1,
    newestTranscriptWriteAt: NOW - 2.4 * H, recentRollovers: [], channelCursor: 42, queued: 42, bridgeResponding: true,
    bridgeStatus: 'connected', bridgeStatusSince: NOW - 10 * H, lastHisMessageAt: NOW - 2.8 * H, lastReplyAt: NOW - 2.9 * H,
  }
  assert.equal(decideRollover({ ...base, unansweredSeen: null }, NOW).roll, false, 'not known to have been seen')
  assert.equal(decideRollover({ ...base, unansweredSeen: true }, NOW).roll, true, 'seen and idle = handled')
})

test('fix 7: link down with code 440 or no network → no restart; he is told only if a message was affected', () => {
  const down = (code: number | null, over: Partial<WatchInput> = {}) =>
    decideWatch(input({ health: { status: 'reconnecting', statusSinceMs: NOW - 4 * M, lastDisconnectCode: code }, ...over }), emptyState())
  assert.match((down(440).action as any).note, /another client took over this login \(440\); not restarting/)
  assert.match((down(428, { network: false }).action as any).note, /no network; not restarting/)
  const r = down(428, { network: true })
  assert.equal(r.action.do, 'restart_bridge')
  assert.match((r.action as any).reason, /last code 428/)
  assert.equal(r.state.owed?.tell, false, 'nothing of his waited: no message to him')
  assert.equal(down(428, { queue: { ...input().queue!, unanswered: [his(50, M)] } }).state.owed?.tell, true)
})

test('fix 9: a model like opus[1m] parses, and the keeper quotes it', () => {
  assert.deepEqual(parseSessionConf('MODEL="opus[1m]"\nEFFORT=high\n'), { model: 'opus[1m]', effort: 'high' })
  assert.deepEqual(parseSessionConf('MODEL=opus[1m]\nEFFORT=high\n'), { model: 'opus[1m]', effort: 'high' })
  assert.deepEqual(sessionModel(args('opus[1m]', 'high')), { model: 'opus[1m]', effort: 'high' })
  const launcher = readFileSync(join(ROOT, 'scripts/run-session.sh'), 'utf8')
  assert.match(launcher, /--model \$MODEL --effort \$EFFORT/, 'passed as one word each (zsh never globs a parameter), so [1m] survives')
  assert.match(sessionConf({ ...DEFAULTS, model: 'opus[1m]' }), /^MODEL="opus\[1m\]"$/m, 'and written quoted')
})
