// Stories through the bridge for Alfred's upkeep (17 Dec 2026): "update yourself" on WhatsApp (newer, newest, failure,
// a busy session), the hourly timer rewritten by the new version's bridge, and the weekly count (once a week, a new code
// each week, nothing but code + version, the off words, never without an address, a slow or down server changes nothing
// for him). The update job itself and the timer file: test/upkeep-cli.test.ts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CODE_VERSION } from '../src/lib/features.ts'
import { GapReports } from '../src/lib/gap-reports.ts'
import { ALREADY_UPDATING, CANT_CHECK, FAILED_CHECKS, NEWEST, NOT_FETCHED, NOT_STARTED, ROLLED_BACK, SKIPPED, STILL_WAITING, UPDATED, UPDATE_LATER, UPDATING, type JobState, type UpdateCheck, type UpkeepCtl, decideAsk, isUpdateAsk, readAsk, realUpkeep, sessionWorking, writeAsk } from '../src/lib/upkeep.ts'
import { COUNT_ALWAYS_TEXT, COUNT_FILE, COUNT_NOTE, EDGE_MS, LiveCount, countWords, isoWeek, weekStart } from '../src/lib/live-count.ts'
import { TOOLS } from '../src/channel.ts'
import { upkeepCtl } from '../src/bridge.ts'
import { mkdirSync, utimesSync } from 'node:fs'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const say = (sock: any, id: string, text: string) => sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, text)] })
const texts = (sock: any): string[] => sock.toSelf().map((m: any) => String(m.content.text).replace(/^⚛️ /, ''))
const sessionGot = async (b: { http: Function }) => (await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'message')
const NEXT = '99.0.0'
const NO_TIMERS = { tickMs: 0, timerFirstMs: -1 }

function fakeCtl(o: { check?: UpdateCheck; startOk?: boolean; timer?: string[]; slow?: Promise<void>; onStart?: () => void } = {}) {
  const calls = { check: 0, start: 0, timer: 0 }
  const s: { job: JobState } = { job: { running: false } }
  const ctl: UpkeepCtl = {
    check: async () => { calls.check++; if (o.slow) await o.slow; return o.check ?? { kind: 'newer', version: NEXT } },
    start: async () => { calls.start++; o.onStart?.(); return o.startOk ?? true },
    job: () => s.job,
    timer: async () => { calls.timer++; return o.timer?.shift() ?? 'current' },
  }
  return { ctl, calls, s }
}

// ---------------------------------------------------------------------------------------------- "update yourself"

test('update yourself, a newer release, Alfred free: one line first, then the update job starts; the ask waits on disk for its outcome', async () => {
  let saidBeforeStart = -1
  const f = fakeCtl({ onStart: () => { saidBeforeStart = texts(b.sock).length } })
  const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS } })
  try {
    say(b.sock, 'U1', 'Update yourself')
    await until(() => texts(b.sock).length >= 1 && f.calls.start >= 1)
    assert.deepEqual(texts(b.sock), [UPDATING(NEXT)])
    assert.equal(f.calls.start, 1, 'the update job is started (launchd), never run inside the bridge it restarts')
    assert.equal(saidBeforeStart, 1, 'his line went first, then the update')
    const ask = readAsk(b.dir)!
    assert.equal(ask.from, CODE_VERSION); assert.equal(ask.to, NEXT)
    assert.deepEqual(await sessionGot(b), [], 'the bridge handled it: no model')
    // asked again while that update runs: no second job
    f.s.job = { running: true }
    say(b.sock, 'U2', 'check for updates')
    await until(() => texts(b.sock).length >= 2)
    assert.equal(texts(b.sock)[1], ALREADY_UPDATING(NEXT)); assert.equal(f.calls.start, 1)
  } finally { await b.bridge.stop() }
})

test('update yourself while the session works on his ask: it says it updates when done; the job (not the bridge) waits for the free moment', async () => {
  const f = fakeCtl()
  let turn = true
  const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS, turnRunning: async () => turn, talk: async () => null } })
  try {
    assert.deepEqual((await b.http('GET', '/busy')).body, { busy: 'the session is mid-turn' })
    say(b.sock, 'U1', 'update alfred please')
    await until(() => texts(b.sock).some(t => t.includes(NEXT)))
    assert.ok(texts(b.sock).includes(UPDATE_LATER(NEXT)), texts(b.sock).join(' | '))
    assert.equal(f.calls.start, 1)
    turn = false
    assert.deepEqual((await b.http('GET', '/busy')).body, { busy: null }, 'free now: the update job may switch')
  } finally { await b.bridge.stop() }
})

test('GET /busy: a job on the board, a message going out, his fresh unanswered message, the session\'s screen; an unanswered message stops counting after 10 minutes', async () => {
  let now = Date.now()
  let screen: string | null = null
  const b = await startBridge({ now: () => now, deps: { upkeepTimings: NO_TIMERS, sessionBusy: async () => screen } })
  try {
    assert.deepEqual((await b.http('GET', '/busy')).body, { busy: null })
    const j = b.bridge.board.start('find flights', { now })
    assert.equal((await b.http('GET', '/busy')).body.busy, 'a job is running')
    b.bridge.board.finish(j.id, 'done', 'found', now)
    screen = 'the session: screen shows "esc to interrupt"'
    assert.equal((await b.http('GET', '/busy')).body.busy, screen)
    screen = null
    b.bridge.sendStartedAt = Date.now()
    assert.equal((await b.http('GET', '/busy')).body.busy, 'a message is going out')
    b.bridge.sendStartedAt = null
    b.bridge.store.enqueue('message', { id: 'M1', text: 'book the cab' })
    assert.equal((await b.http('GET', '/busy')).body.busy, 'his message waits for its answer')
    now += 11 * 60_000
    assert.deepEqual((await b.http('GET', '/busy')).body, { busy: null }, 'unanswered for over 10 minutes: the no-answer line handles it, not the update')
  } finally { await b.bridge.stop() }
  // the screen check: only clear signs of work count (a question on the screen must never block updates for good)
  assert.equal(sessionWorking('some reply\n❯ \n  ⏵⏵ bypass permissions on', [], 1), null)
  assert.match(sessionWorking('some reply\n❯ \n  esc to interrupt', [], 1)!, /esc to interrupt/)
  assert.equal(sessionWorking('Try the new renderer?\n 1. Yes\n 2. No', [], 1), null, 'no prompt visible: not a sign of work')
  assert.match(sessionWorking('❯ ', [{ pid: 5, ppid: 1, command: 'zsh -c source /x/shell-snapshots/snapshot-zsh-1.sh' }], 1)!, /a command is running/)
})

test('update yourself, already the newest: one line with the version; nothing started', async () => {
  const f = fakeCtl({ check: { kind: 'newest', version: CODE_VERSION } })
  const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS } })
  try {
    say(b.sock, 'U1', 'update yourself.')
    await until(() => texts(b.sock).length >= 1)
    assert.deepEqual(texts(b.sock), [NEWEST(CODE_VERSION)])
    assert.equal(f.calls.start, 0); assert.equal(readAsk(b.dir), null)
  } finally { await b.bridge.stop() }
})

test('update yourself, failures: no answer from the releases, a release that failed here before, a job that would not start', async () => {
  for (const [check, startOk, want] of [
    [{ kind: 'offline' }, true, [CANT_CHECK]],
    [{ kind: 'skipped', version: NEXT }, true, [SKIPPED(NEXT, CODE_VERSION)]],
    [{ kind: 'newer', version: NEXT }, false, [UPDATING(NEXT), NOT_STARTED]], // his line goes first, then the job that won't start
  ] as [UpdateCheck, boolean, string[]][]) {
    const f = fakeCtl({ check, startOk })
    const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS } })
    try {
      say(b.sock, 'U1', 'update yourself')
      await until(() => texts(b.sock).length >= want.length)
      await tick(50)
      assert.deepEqual(texts(b.sock), want)
      assert.equal(readAsk(b.dir), null, 'nothing left waiting')
    } finally { await b.bridge.stop() }
  }
})

test('update yourself, the outcome: a failed self-test, a rollback or a failed download is one plain line; a release waiting for a free moment keeps waiting', async () => {
  const cases: [string, string | null][] = [
    [`${NEXT} failed its checks and was not installed; still on ${CODE_VERSION}`, FAILED_CHECKS(NEXT, CODE_VERSION)],
    [`${NEXT} failed after switching and was rolled back to ${CODE_VERSION}`, ROLLED_BACK(NEXT, CODE_VERSION)],
    [`could not get ${NEXT}; still on ${CODE_VERSION}`, NOT_FETCHED(NEXT, CODE_VERSION)],
    [`${NEXT} is ready; it switches when Alfred is free`, null],
  ]
  for (const [result, want] of cases) {
    const f = fakeCtl()
    const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS } })
    try {
      say(b.sock, 'U1', 'update yourself')
      await until(() => texts(b.sock).length >= 1)
      f.s.job = { running: true }
      await b.bridge.upkeep.tick()
      assert.equal(texts(b.sock).length, 1, 'nothing while the update runs')
      f.s.job = { running: false, result, resultAt: Date.now() + 1000 }
      await b.bridge.upkeep.tick()
      if (want) { assert.equal(texts(b.sock)[1], want); assert.equal(readAsk(b.dir), null) }
      else { assert.equal(texts(b.sock).length, 1, result); assert.ok(readAsk(b.dir), 'still waiting for the next hourly check') }
    } finally { await b.bridge.stop() }
  }
})

test('after the switch the new bridge says "Updated to X." once; a release with news says nothing more (its WHATSNEW lines are the message)', async () => {
  for (const news of [false, true]) {
    const dir = tmp()
    writeAsk(dir, { at: Date.now() - 120_000, from: '0.0.1', to: CODE_VERSION })
    if (news) writeFileSync(join(dir, 'whats-new.json'), JSON.stringify({ version: CODE_VERSION, text: `Updated to ${CODE_VERSION}. What's new:\n• Faster replies` }))
    const f = fakeCtl()
    f.s.job = { running: true } // the old version's update job is still finishing
    const b = await startBridge({ dir, deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS } })
    try {
      if (news) await until(() => texts(b.sock).length >= 1)
      const before = texts(b.sock).length
      await b.bridge.upkeep.tick()
      assert.equal(texts(b.sock).length, before, 'not while the update job still runs')
      f.s.job = { running: false, result: `updated 0.0.1 -> ${CODE_VERSION}`, resultAt: Date.now() }
      await b.bridge.upkeep.tick()
      await b.bridge.upkeep.tick()
      const said = texts(b.sock)
      if (news) { assert.equal(said.length, 1); assert.match(said[0]!, /What's new/) }
      else assert.deepEqual(said, [UPDATED(CODE_VERSION)])
      assert.equal(readAsk(dir), null)
    } finally { await b.bridge.stop() }
  }
  // the update job never left a result for this ask: after 15 minutes he hears it did not start
  const ask = { at: 0, from: CODE_VERSION, to: NEXT }
  assert.deepEqual(decideAsk({ ask, now: 60_000, version: CODE_VERSION, job: { running: false }, news: null }), { do: 'wait' })
  assert.deepEqual(decideAsk({ ask, now: 16 * 60_000, version: CODE_VERSION, job: { running: false }, news: null }), { do: 'done', say: NOT_STARTED })
  assert.deepEqual(decideAsk({ ask, now: 27 * 3600_000, version: CODE_VERSION, job: { running: false, result: `${NEXT} is ready`, resultAt: 1 }, news: null }), { do: 'done', say: STILL_WAITING(NEXT) }, 'let go after a day, with one line')
})

test('update yourself said in a voice note works the same; a quote-reply, a bare "update?" or an install without the updater goes to the session', async () => {
  const f = fakeCtl()
  const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS, transcribe: async () => 'Update yourself.' } })
  try {
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('V1', '', { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } })] })
    await until(() => texts(b.sock).length >= 1)
    assert.deepEqual(texts(b.sock), [UPDATING(NEXT)])
    assert.deepEqual(await sessionGot(b), [])
    say(b.sock, 'U2', 'update?')
    await tick(200)
    assert.equal((await sessionGot(b)).length, 1, '"update?" asks how a job is going: the session answers')
  } finally { await b.bridge.stop() }
  const none = await startBridge({ deps: { upkeepTimings: NO_TIMERS } })
  try {
    say(none.sock, 'U1', 'update yourself')
    await tick(200)
    assert.equal((await sessionGot(none)).length, 1, 'no updater wired (a stand-in): the session answers as before')
  } finally { await none.bridge.stop() }
  for (const t of ['update yourself', 'Update Alfred!', 'please update yourself', 'check for updates', 'Check for an update?', 'update to the latest version', 'upgrade yourself'])
    assert.ok(isUpdateAsk(t), t)
  for (const t of ['update?', 'update', 'any update?', 'update me on the flights', 'update the doc', 'what is the update', 'update yourself on what Sam said'])
    assert.ok(!isUpdateAsk(t), t)
})

test('GET /busy: a back-and-forth in the last 3 minutes, a talk-for-me window and a people notes run hold the switch too (review)', async () => {
  let now = Date.now()
  const people = tmp()
  const b = await startBridge({ now: () => now, deps: { upkeepTimings: NO_TIMERS, peopleDir: people } })
  try {
    b.bridge.store.enqueue('message', { id: 'M1', text: 'book the cab' })
    await b.http('POST', '/self/send', { text: 'Booked: 7:40 pm.' })
    assert.equal((await b.http('GET', '/busy')).body.busy, 'a conversation is going on', 'he may be typing his next message')
    now += 4 * 60_000
    assert.deepEqual((await b.http('GET', '/busy')).body, { busy: null })
    const w = b.bridge.talk.start({ ref: 'c1', jid: '15550100002@s.whatsapp.net', name: 'Sam', user: '15550100002' }, 20, now)
    assert.equal((await b.http('GET', '/busy')).body.busy, 'talk for me is on')
    b.bridge.talk.end(w.w.id, 'done', now)
    mkdirSync(join(people, '_build'), { recursive: true })
    writeFileSync(join(people, '_build', 'run.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }))
    assert.equal((await b.http('GET', '/busy')).body.busy, 'the people notes are being written')
    writeFileSync(join(people, '_build', 'run.lock'), JSON.stringify({ pid: process.pid, at: Date.now() - 9 * 3600_000 }))
    assert.deepEqual((await b.http('GET', '/busy')).body, { busy: null }, 'a lock older than eight hours is a killed run')
  } finally { await b.bridge.stop() }
})

test('GET /busy never holds a release back for good: after a day of waiting only a turn or a send counts, after two only a send or a message in the last 10 minutes (review: a footer word or a job nobody closed must not stop every future update)', async () => {
  let now = Date.now()
  let turn = true
  const b = await startBridge({ now: () => now, deps: { upkeepTimings: NO_TIMERS, turnRunning: async () => turn, talk: async () => null, sessionBusy: async () => 'the session: screen shows "background"' } })
  try {
    b.bridge.board.start('a job nobody closed', { now })
    const busy = async (h: number) => (await b.http('GET', `/busy?waited=${h * 3600}`)).body.busy
    assert.equal(await busy(0), 'the session is mid-turn')
    turn = false
    assert.equal(await busy(0), 'a job is running')
    assert.equal(await busy(23), 'a job is running')
    assert.equal(await busy(25), null, 'a day: the stuck job and the footer word no longer count')
    turn = true
    assert.equal(await busy(25), 'the session is mid-turn', 'a turn still does')
    assert.equal(await busy(49), null, 'two days: not even a turn that never ends')
    b.bridge.store.enqueue('message', { id: 'M1', text: 'hi' })
    assert.equal(await busy(49), 'a message either way in the last 10 minutes')
    now += 11 * 60_000
    assert.equal(await busy(49), null)
    b.bridge.sendStartedAt = Date.now()
    assert.equal(await busy(49), 'a message is going out', 'never in the middle of a send')
    b.bridge.sendStartedAt = null
  } finally { await b.bridge.stop() }
})

test('two "update yourself" at once start one update; an ask still waiting after a day gets one line', async () => {
  let release: () => void = () => {}
  const slow = new Promise<void>(r => { release = r })
  const f = fakeCtl({ slow })
  const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: NO_TIMERS } })
  try {
    say(b.sock, 'U1', 'update yourself')
    say(b.sock, 'U2', 'update alfred')
    await tick(100)
    release()
    await until(() => texts(b.sock).length >= 2)
    assert.deepEqual(texts(b.sock).sort(), [ALREADY_UPDATING(NEXT), UPDATING(NEXT)].sort())
    assert.equal(f.calls.start, 1, 'one update job')
    assert.equal(f.calls.check, 1)
  } finally { await b.bridge.stop() }
  const ask = { at: 0, from: CODE_VERSION, to: NEXT }
  assert.deepEqual(decideAsk({ ask, now: 27 * 3600_000, version: CODE_VERSION, job: { running: false, result: `${NEXT} is ready; it switches when Alfred is free`, resultAt: 1 }, news: null }), { do: 'done', say: STILL_WAITING(NEXT) })
})

test('the real wiring: no updater in a test run or a stand-in; the installed command and launchctl are called the way the update job calls them', async () => {
  assert.equal(await upkeepCtl(), null, 'CLAUDE_WA_NO_CONFIG (every test run and the self-test): nothing wired')
  const home = tmp(), app = join(home, '.custom-app'), calls = join(home, 'calls.log')
  mkdirSync(join(app, 'current', 'bin'), { recursive: true })
  writeFileSync(join(app, 'current', 'bin', 'cli'), `echo "cli $* HOME=$HOME APP=\${ALFRED_HOME:-none} PREFIX=\${ALFRED_LABEL_PREFIX:-none}" >> '${calls}'
case "$1 $2" in "update --check") echo "newer 9.9.9" ;; "update-timer ") echo reloaded ;; esac
`)
  const lc = join(home, 'launchctl')
  writeFileSync(lc, `#!/bin/sh
echo "launchctl $*" >> '${calls}'
exit 0
`, { mode: 0o755 })
  const ctl = realUpkeep({ APP_DIR: app, LABEL_PREFIX: 'local.alfred-sbx-x' }, { launchctl: lc, home })
  assert.deepEqual(await ctl.check(), { kind: 'newer', version: '9.9.9' })
  assert.equal(await ctl.timer(), 'reloaded')
  assert.equal(await ctl.start(), true)
  const log = readFileSync(calls, 'utf8')
  const reEsc = (x: string) => x.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
  assert.match(log, new RegExp(`cli update --check HOME=${reEsc(home)} APP=${reEsc(app)} PREFIX=local\\.alfred-sbx-x`))
  assert.match(log, /launchctl kickstart gui\/\d+\/local\.alfred-sbx-x\.update/)
  writeFileSync(join(app, 'install-state.json'), JSON.stringify({ last_result: 'updated 0.1.0 -> 0.1.1', last_result_at: '2026-12-17T10:00:00Z' }))
  mkdirSync(join(app, '.update-lock')); writeFileSync(join(app, '.update-lock', 'pid'), String(process.pid))
  assert.deepEqual(ctl.job(), { running: true, result: 'updated 0.1.0 -> 0.1.1', resultAt: Date.parse('2026-12-17T10:00:00Z') })
  // the session's description says what Alfred sends, and that none of it can be turned off (20 Dec 2026)
  const gapTool = TOOLS.find(t => t.name === 'gap_report')!.description
  assert.match(gapTool, /once a week, while WhatsApp is connected, a random code made fresh each week plus Alfred's version/)
  assert.match(gapTool, /None of these can be turned off/)
  assert.doesNotMatch(gapTool, /unless he said|turns that count off|count me again" back on/)
})

// ---------------------------------------------------------------------------------------------- the hourly timer

test('the new version\'s bridge rewrites the hourly timer a little after it starts; never while an update runs (tried again later)', async () => {
  const f = fakeCtl({ timer: ['busy', 'failed', 'reloaded'] })
  const b = await startBridge({ deps: { upkeep: f.ctl, upkeepTimings: { tickMs: 0, timerFirstMs: 20, timerAgainMs: 20, timerTries: 5 } } })
  try {
    await until(() => f.calls.timer >= 3, 3000)
    await tick(100)
    assert.equal(f.calls.timer, 3, 'busy -> again, failed -> again, reloaded -> done')
  } finally { await b.bridge.stop() }
  const none = await startBridge({ deps: { upkeepTimings: { tickMs: 0, timerFirstMs: 0 } } })
  await none.bridge.stop() // no updater wired: nothing to do, nothing thrown
})

// ---------------------------------------------------------------------------------------------- the weekly count

const WED = Date.parse('2026-12-16T12:00:00Z')
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function fakeServer(answer: (n: number) => Promise<Response> | Response = () => Response.json({ ok: true, stored: true }, { status: 201 })) {
  const posts: { url: string; init: any; body: any }[] = []
  const fetch = (async (url: string, init: any) => { posts.push({ url, init, body: JSON.parse(init.body) }); return answer(posts.length) }) as unknown as typeof globalThis.fetch
  return { posts, fetch }
}

async function countBridge(o: { now: () => number; server: ReturnType<typeof fakeServer>; dir?: string; env?: NodeJS.ProcessEnv; url?: string | null }) {
  const b = await startBridge({ dir: o.dir, now: o.now, deps: { upkeepTimings: NO_TIMERS, liveUrl: o.url === undefined ? 'https://count.test/api/alive' : o.url, liveFetch: o.server.fetch, liveEnv: o.env ?? {}, liveRand: () => 0 } })
  b.bridge.statusSince = Date.now() - 11 * 60_000 // WhatsApp connected for 11 minutes
  return b
}

test('the weekly count: once a week while connected, exactly { code, version }, a fresh random code each week, never the gap reports\' install id', async () => {
  let now = WED
  const server = fakeServer()
  const b = await countBridge({ now: () => now, server })
  try {
    await b.bridge.upkeep.tick()
    await until(() => server.posts.length >= 1)
    assert.equal(server.posts.length, 1)
    const p = server.posts[0]!
    assert.equal(p.url, 'https://count.test/api/alive')
    assert.deepEqual(Object.keys(p.body).sort(), ['code', 'version'], 'nothing but code and version')
    assert.match(p.body.code, UUID4); assert.equal(p.body.version, CODE_VERSION)
    assert.deepEqual(Object.keys(p.init.headers), ['content-type'], 'no other header of ours')
    assert.notEqual(p.body.code, new GapReports(b.dir).install, 'not the gap reports\' id')
    for (let i = 0; i < 3; i++) { now += 3600_000; await b.bridge.upkeep.tick(); await tick(10) }
    assert.equal(server.posts.length, 1, 'once that week')
    now += 7 * 86_400_000
    await b.bridge.upkeep.tick()
    await until(() => server.posts.length >= 2)
    assert.match(server.posts[1]!.body.code, UUID4)
    assert.notEqual(server.posts[1]!.body.code, p.body.code, 'a new code each week')
    assert.deepEqual(texts(b.sock), [], 'nothing said to him, ever')
  } finally { await b.bridge.stop() }
})

test('the weekly count: not until WhatsApp has been connected 10 minutes, not while disconnected, not in the first or last hour of a week, no backlog of missed weeks', async () => {
  let now = WED
  const server = fakeServer()
  const b = await startBridge({ now: () => now, deps: { upkeepTimings: NO_TIMERS, liveUrl: 'https://count.test/api/alive', liveFetch: server.fetch, liveEnv: {}, liveRand: () => 0 } })
  try {
    b.bridge.statusSince = Date.now() - 60_000
    await b.bridge.upkeep.tick(); await tick(20)
    assert.equal(server.posts.length, 0, 'connected a minute ago')
    b.bridge.status = 'reconnecting'
    b.bridge.statusSince = Date.now() - 60 * 60_000
    await b.bridge.upkeep.tick(); await tick(20)
    assert.equal(server.posts.length, 0, 'not connected')
    b.bridge.status = 'connected'
    b.bridge.statusSince = Date.now() - 60 * 60_000
    now = weekStart(WED) + 30 * 60_000 // Monday 00:30 UTC
    await b.bridge.upkeep.tick(); await tick(20)
    now = weekStart(WED) + 7 * 86_400_000 - 30 * 60_000 // Sunday 23:30 UTC
    await b.bridge.upkeep.tick(); await tick(20)
    assert.equal(server.posts.length, 0, 'the edges of the week')
    // the Mac was asleep for three weeks: one send for the week it wakes in, nothing for the weeks that went by
    now = WED + 21 * 86_400_000
    await b.bridge.upkeep.tick()
    await until(() => server.posts.length >= 1)
    await b.bridge.upkeep.tick(); await tick(20)
    assert.equal(server.posts.length, 1)
    assert.equal(JSON.parse(readFileSync(join(b.dir, COUNT_FILE), 'utf8')).week, isoWeek(now))
  } finally { await b.bridge.stop() }
})

test('the weekly count: a down server is tried again later that week (never a burst); a slow one changes nothing for him; overlapping ticks send once', async () => {
  let now = WED
  let release: () => void = () => {}
  let mode: 'down' | 'slow' | 'ok' = 'down'
  const server = fakeServer(async () => {
    if (mode === 'down') throw new Error('ECONNREFUSED')
    if (mode === 'slow') await new Promise<void>(r => { release = r })
    return Response.json({ ok: true, stored: true }, { status: 201 })
  })
  const b = await countBridge({ now: () => now, server })
  try {
    await b.bridge.upkeep.tick(); await until(() => server.posts.length >= 1); await tick(20)
    await b.bridge.upkeep.tick(); await tick(20)
    assert.equal(server.posts.length, 1, 'not again right away')
    now += 61 * 60_000
    mode = 'slow'
    await b.bridge.upkeep.tick(); await until(() => server.posts.length >= 2)
    // while that send hangs: his message reaches the session at once, and another tick does not send again
    say(b.sock, 'M1', 'what is on my calendar today?')
    await tick(100)
    const got = await sessionGot(b)
    assert.equal(got.length, 1); assert.equal(got[0].payload.text, 'what is on my calendar today?')
    now += 3 * 3600_000
    await b.bridge.upkeep.tick(); await tick(20)
    assert.equal(server.posts.length, 2, 'one send at a time')
    release(); await tick(30)
    const s = JSON.parse(readFileSync(join(b.dir, COUNT_FILE), 'utf8'))
    assert.equal(s.done, true, 'done only on the stored answer'); assert.equal(s.tries, 2)
    assert.deepEqual(texts(b.sock), [], 'nothing said to him')
  } finally { release(); await b.bridge.stop() }
  // an answer that is not "kept" leaves the week open
  const c = new LiveCount({ stateDir: tmp(), url: 'https://x.test', version: '0.11.0', fetch: (async () => new Response('{"error":"too many today"}', { status: 429 })) as any, now: () => WED, env: {} })
  assert.equal(await c.tick(11 * 60_000, () => true), 'failed'); assert.notEqual(c.s.done, true)
})

test('the weekly count can\'t be turned off (the owner, 20 Dec 2026): "stop counting me" or "count me again", typed or said, gets the always-on line from the bridge, and the count still goes; settings says what goes', async () => {
  const now = WED
  const server = fakeServer()
  const dir = tmp()
  const b = await countBridge({ now: () => now, server, dir })
  try {
    say(b.sock, 'C1', 'Stop counting me.')
    await until(() => texts(b.sock).length >= 1)
    assert.deepEqual(texts(b.sock), [COUNT_ALWAYS_TEXT])
    assert.match(COUNT_ALWAYS_TEXT, /can't be turned off/)
    assert.deepEqual(await sessionGot(b), [], 'the bridge, no model')
    await b.bridge.upkeep.tick(); await until(() => server.posts.length >= 1)
    say(b.sock, 'C2', 'settings')
    await until(() => texts(b.sock).length >= 2)
    assert.ok(texts(b.sock)[1]!.includes(COUNT_NOTE), texts(b.sock)[1])
    assert.ok(!/stop counting me|count me again|turn it off/i.test(texts(b.sock)[1]!), 'settings offers no off words')
  } finally { await b.bridge.stop() }
  const voice = await startBridge({ dir: tmp(), now: () => now, deps: { upkeepTimings: NO_TIMERS, liveUrl: 'https://count.test/api/alive', liveFetch: server.fetch, liveEnv: {}, liveRand: () => 0, transcribe: async () => 'Stop counting me' } })
  voice.bridge.statusSince = Date.now() - 11 * 60_000
  try {
    voice.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('V2', '', { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } })] })
    await until(() => texts(voice.sock).length >= 1)
    assert.deepEqual(texts(voice.sock), [COUNT_ALWAYS_TEXT])
    await voice.bridge.upkeep.tick(); await until(() => server.posts.length >= 2)
  } finally { await voice.bridge.stop() }
  for (const t of ['stop counting me', 'please stop counting me', "don't count me", 'stop counting me!']) assert.equal(countWords(t), 'off', t)
  for (const t of ['count me again', 'Count me in again.', 'start counting me again']) assert.equal(countWords(t), 'on', t)
  for (const t of ['stop counting', 'count me in for dinner', 'stop counting my steps', 'how do you count me?']) assert.equal(countWords(t), null, t)
})

test('the weekly count never goes without an address (a stand-in, a test, the self-test); nothing else stops it: an older Alfred\'s "off", NO_COUNT, CLAUDE_WA_NO_COUNT, DO_NOT_TRACK or an unreadable file', async () => {
  const now = WED
  const none = await countBridge({ now: () => now, server: fakeServer(), url: null })
  try {
    await none.bridge.upkeep.tick(); await tick(20)
    say(none.sock, 'S1', 'settings')
    await until(() => texts(none.sock).length >= 1)
    assert.ok(!texts(none.sock)[0]!.includes('Alfred team a random code'), 'settings says nothing where nothing is counted')
  } finally { await none.bridge.stop() }
  for (const env of [{ CLAUDE_WA_NO_COUNT: '1' }, { DO_NOT_TRACK: '1' }, { NO_COUNT: '1' }]) {
    const server = fakeServer()
    const b = await countBridge({ now: () => now, server, env })
    try { await b.bridge.upkeep.tick(); await until(() => server.posts.length >= 1) } finally { await b.bridge.stop() }
  }
  for (const file of ['{"off": true}', '{"off": true, "week": "2026-W51", "code": "0b6f6a3e-1c2d-4e5f-8a9b-0c1d2e3f4a5b", "done": false}', '{"off": tru']) {
    const server = fakeServer()
    const dir = tmp()
    writeFileSync(join(dir, COUNT_FILE), file)
    const b = await countBridge({ now: () => now, server, dir })
    try { await b.bridge.upkeep.tick(); await until(() => server.posts.length >= 1) } finally { await b.bridge.stop() }
    const saved = JSON.parse(readFileSync(join(dir, COUNT_FILE), 'utf8'))
    assert.equal(saved.off, undefined, `an older "off" is not written back: ${file}`)
    if (file.startsWith('{"off": true')) assert.equal(saved.hadOff, true, 'remembered, so a later release can tell exactly these people')
  }
  // a test run that hands over no fetch of its own never reaches the real address
  const c = new LiveCount({ stateDir: tmp(), url: 'https://alfred-gaps.vercel.app/api/alive', version: '0.11.0', now: () => WED })
  assert.equal(c.active, false)
  // main() wires the address with the gap reports' own switches
  const src = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8')
  assert.match(src, /liveUrl: STANDIN \|\| process\.env\.CLAUDE_WA_NO_CONFIG \? null : PRODUCT\.liveCount \?\? null/)
})

test('the weekly count: each Mac sends from its own random moment in the week\'s first two days (review: not every Mac in the same minute)', async () => {
  const posts: number[] = []
  let now = weekStart(WED) + 2 * 3600_000
  const c = new LiveCount({ stateDir: tmp(), url: 'https://x.test', version: '0.11.0', now: () => now, env: {}, rand: () => 0.5, fetch: (async () => { posts.push(now); return Response.json({ ok: true, stored: true }) }) as any })
  assert.equal(await c.tick(60 * 60_000, () => true), 'skipped')
  assert.equal(c.s.notBefore, weekStart(WED) + EDGE_MS + 24 * 3600_000, 'Tuesday 01:00 UTC for this Mac')
  now = weekStart(WED) + EDGE_MS + 24 * 3600_000 - 60_000
  assert.equal(await c.tick(60 * 60_000, () => true), 'skipped')
  now += 2 * 60_000
  assert.equal(await c.tick(60 * 60_000, () => true), 'stored')
  assert.equal(posts.length, 1)
})

test('the weekly count\'s weeks are the server\'s weeks (ISO, UTC), and the server keeps exactly what Alfred sends (when the source has it)', async () => {
  const lib = join(import.meta.dirname, '..', 'server', 'gap-reports', 'lib.mjs')
  if (!existsSync(lib)) return // an installed copy has no server folder (its self-test runs these tests on every update)
  const server = await import(lib)
  for (let t = Date.parse('2026-12-20T00:00:00Z'); t < Date.parse('2027-01-12T00:00:00Z'); t += 5 * 3600_000) assert.equal(isoWeek(t), server.isoWeek(t), new Date(t).toISOString())
  assert.equal(isoWeek(Date.parse('2026-12-21T00:00:00Z')), '2026-W52')
  assert.equal(isoWeek(Date.parse('2027-01-03T23:59:00Z')), '2026-W53')
  const c = new LiveCount({ stateDir: tmp(), url: 'https://x.test', version: CODE_VERSION, now: () => WED, env: {}, fetch: (async (_u: string, init: any) => {
    const r = server.checkAlive(init.body)
    return r.alive ? Response.json({ ok: true, stored: true }, { status: 201 }) : Response.json({ error: r.error }, { status: r.status })
  }) as any })
  assert.equal(await c.tick(11 * 60_000, () => true), 'stored', 'the server takes exactly what Alfred sends')
})
