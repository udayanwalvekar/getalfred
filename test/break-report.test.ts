// Break reports (src/lib/break-report.ts): when something breaks on someone's Mac that the watchdog can't mend, the
// Alfred team hears where, in the problem report's fixed shape. The owner, 18 Dec 2026: "alfred is still not working on
// others btw. how do we actually debug this? how can other devices send us anon errors?"

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BROKEN_FOR_MS, type BreakSignals, crashText, decideBreaks, stuckCode } from '../src/lib/break-report.ts'
import { BREAKS_PER_DAY, holdBack, problemShape, remember } from '../src/lib/problem-report.ts'
import { tmp } from './helpers.ts'

const ROOT = join(import.meta.dirname, '..')
const MIN = 60_000
const T0 = Date.parse('2026-12-18T09:00:00Z')

const crash = (root: string) => [
  `file://${root}/src/lib/store.ts:120`,
  '  throw new TypeError(`no chat for Maya Rao, +1 555 0100 199`)',
  '        ^',
  '',
  'TypeError: no chat for Maya Rao, +1 555 0100 199',
  `    at file://${root}/src/lib/store.ts:120:9`,
  `    at file://${root}/src/bridge.ts:14:1`,
  '',
  'Node.js v24.15.0',
].join('\n')

/** A tick's signals: a bridge log in memory, healthy, nothing waiting. */
function sigs(o: Partial<BreakSignals> & { log?: string } = {}): BreakSignals {
  const log = o.log ?? ''
  return {
    now: T0, root: '/Users/someone/.alfred/versions/0.11.3',
    bridgeLog: { size: Buffer.byteLength(log), read: (a, b) => Buffer.from(log).subarray(a, b).toString('utf8') },
    health: { status: 'connected', statusSinceMs: T0 - 60 * MIN, lastDisconnectCode: null },
    network: () => true, note: null, blocked: null, oldestUnanswered: null,
    ...o,
  }
}

test('a crash: node\'s own report of an uncaught error, or a "fatal" line, since the last tick; the kind and place only', () => {
  const root = '/Users/someone/.alfred/versions/0.11.3'
  const before = '{"t":"x","event":"connected"}\n'
  // the first tick marks the end: what the log held before is old news
  let r = decideBreaks({}, sigs({ log: before + crash(root) }))
  assert.deepEqual(r.breaks, [])
  // then a crash after it is read, and only its kind and place in Alfred's code go
  const log = before + crash(root) + '\n' + crash(root)
  r = decideBreaks({ ...r.state, lastTickAt: T0 - 20_000 }, sigs({ log }))
  assert.deepEqual(r.breaks, [{ step: 'crash', error: 'TypeError', code: '', at: 'src/lib/store.ts:120' }])
  assert.doesNotMatch(JSON.stringify(r.breaks), /Maya|555|someone/)
  assert.equal(r.state.logPos, Buffer.byteLength(log))
  // read once: the next tick with nothing new says nothing
  assert.deepEqual(decideBreaks(r.state, sigs({ log, now: T0 + 20_000 })).breaks, [])
  // the bridge's own "fatal" line counts too; an ordinary error line in passing does not
  assert.ok(crashText('{"t":"x","event":"fatal","error":"Error: listen EADDRINUSE"}'))
  assert.equal(crashText('{"t":"x","event":"send_failed","error":"Error: Timed Out"}\nSession error:Error: Bad MAC Error: Bad MAC'), null)
  // the bridge's other JSON lines never reach the reading, even right before a crash (their values can hold words said
  // to her, like a code she was sent)
  const near = '{"t":"x","event":"talked","said":"Error: your code\\n  code: \'X7K2P9\'"}\n' + crash(root)
  assert.doesNotMatch(crashText(near)!, /talked|X7K2P9/)
  assert.deepEqual(decideBreaks({ logPos: 0, lastTickAt: T0 - 20_000 }, sigs({ log: near })).breaks, [{ step: 'crash', error: 'TypeError', code: '', at: 'src/lib/store.ts:120' }])
  // a log that started again is read from its start
  const fresh = crash(root)
  assert.equal(decideBreaks({ logPos: 10_000_000, lastTickAt: T0 - 20_000 }, sigs({ log: fresh })).breaks[0]?.step, 'crash')
})

test('WhatsApp: logged out at once; down only after half an hour of trying while the Mac is online and awake', () => {
  const awake = { lastTickAt: T0 - 20_000, awakeSince: T0 - 120 * MIN, logPos: 0 }
  assert.deepEqual(decideBreaks(awake, sigs({ health: { status: 'logged_out' } })).breaks, [{ step: 'whatsapp', error: '', code: 'LOGGED_OUT', at: '' }])
  const down = (since: number, code: number | null, extra: Partial<BreakSignals> = {}, st = awake) =>
    decideBreaks(st, sigs({ health: { status: 'reconnecting', statusSinceMs: T0 - since, lastDisconnectCode: code }, ...extra })).breaks
  assert.deepEqual(down(20 * MIN, 428), [], 'twenty minutes: the watchdog is still at it')
  assert.deepEqual(down(BROKEN_FOR_MS + MIN, 428), [{ step: 'whatsapp', error: '', code: 'DOWN_428', at: '' }])
  assert.deepEqual(down(BROKEN_FOR_MS + MIN, null), [{ step: 'whatsapp', error: '', code: 'DOWN', at: '' }])
  assert.deepEqual(down(BROKEN_FOR_MS + MIN, 428, { network: () => false }), [], 'no internet here: nothing of ours')
  // the Mac just woke (a gap between ticks): its half hour starts now
  assert.deepEqual(down(BROKEN_FOR_MS + MIN, 428, {}, { ...awake, lastTickAt: T0 - 3 * 3600_000 }), [])
})

test('stuck: the watchdog\'s "not healthy half an hour after a restart" and "held back" notes, as fixed words with no numbers', () => {
  assert.equal(stuckCode('NOT HEALTHY 1800 s after restarting the session (Claude never picked up his message from 130 s ago); stopped waiting to tell him'), 'SESSION_NOT_PICKED_UP')
  // the link's last code goes with it (20 Dec 2026: HELD_BRIDGE_LINK_DOWN alone could not tell offline from refused)
  assert.equal(stuckCode('NOT HEALTHY 1801 s after restarting the bridge (WhatsApp link reconnecting for 200 s (last code 428)); stopped waiting to tell him'), 'BRIDGE_LINK_DOWN_428')
  assert.equal(stuckCode('HELD BACK: bridge restart needed (bridge not answering for 2 checks in a row (no answer in 4 s)) but 4 restarts in the last hour'), 'HELD_BRIDGE_NOT_ANSWERING')
  assert.equal(stuckCode('HELD BACK: session restart needed (WhatsApp channel not running in the session: no channel heartbeat) but 4 restarts in the last hour'), 'HELD_SESSION_CHANNEL_DOWN')
  assert.equal(stuckCode('NOT HEALTHY 1900 s after restarting the session (something new); stopped waiting to tell him'), 'SESSION_OTHER')
  for (const n of ['ok', 'waiting: bridge restarted 30 s ago (x)', 'bridge not answering (no answer in 4 s), check 1', null]) assert.equal(stuckCode(n), null, String(n))
  const held = 'HELD BACK: session restart needed (a queued message was not handed to Claude for 95 s) but 4 restarts in the last hour'
  const r = decideBreaks({ lastTickAt: T0 - 20_000, awakeSince: T0 - 120 * MIN, logPos: 0 }, sigs({ note: held }))
  assert.deepEqual(r.breaks, [{ step: 'stuck', error: '', code: 'HELD_SESSION_NOT_HANDED', at: '' }])
  // just woken: the watchdog's clock ran through the sleep, so it is not stuck yet (it mends itself in seconds)
  const woke = 'NOT HEALTHY 32400 s after restarting the session (session runs opus/high, should be sonnet/high); stopped waiting to tell him'
  assert.deepEqual(decideBreaks({ lastTickAt: T0 - 9 * 3600_000, logPos: 0 }, sigs({ note: woke })).breaks, [])
  assert.deepEqual(decideBreaks({ lastTickAt: T0 - 20_000, awakeSince: T0 - 10 * MIN, logPos: 0 }, sigs({ note: woke })).breaks, [])
})

test('Claude refusing, and a message that never reached Claude in half an hour (WhatsApp up, not refusing, awake)', () => {
  const awake = { lastTickAt: T0 - 20_000, awakeSince: T0 - 120 * MIN, logPos: 0 }
  assert.deepEqual(decideBreaks(awake, sigs({ blocked: 'login' })).breaks, [{ step: 'claude', error: '', code: 'LOGIN', at: '' }])
  const waited = (min: number, delivered: boolean, extra: Partial<BreakSignals> = {}, st = awake) =>
    decideBreaks(st, sigs({ oldestUnanswered: { at: T0 - min * MIN, delivered }, ...extra })).breaks
  assert.deepEqual(waited(20, false), [])
  assert.deepEqual(waited(31, false), [{ step: 'unanswered', error: '', code: 'NOT_DELIVERED', at: '' }])
  // one Claude had and didn't answer is often a "thanks" that wants none (fresh review): never a report
  assert.deepEqual(waited(300, true), [])
  assert.deepEqual(waited(31, false, { blocked: 'limit' }).map(b => b.step), ['claude'], 'she was told about the limit: not also unanswered')
  assert.deepEqual(waited(31, false, { health: { status: 'reconnecting', statusSinceMs: T0 - MIN } }), [], 'WhatsApp down: that is its own report')
  assert.deepEqual(waited(31, false, {}, { ...awake, awakeSince: T0 - 10 * MIN }), [], 'asleep until ten minutes ago')
})

test('every break fits the problem report\'s shape; each kind goes once per release, at most four a day in all', () => {
  const p = (step: any, code: string) => ({ version: '0.11.3', from: '0.11.3', step, macos: '15.3.1', chip: 'arm64', node: '24.15.0', error: '', code, at: '' })
  for (const [s, c] of [['crash', ''], ['whatsapp', 'DOWN_428'], ['stuck', 'HELD_SESSION_CLAUDE_REFUSED'], ['claude', 'ACCOUNT'], ['unanswered', 'NOT_DELIVERED'], ['setup', 'CLAUDE_BACKGROUND']]) {
    assert.equal(problemShape(p(s, c)), null, `${s} ${c}`)
  }
  const state = tmp()
  assert.equal(holdBack(state, p('whatsapp', 'LOGGED_OUT'), T0), null)
  remember(state, p('whatsapp', 'LOGGED_OUT'), T0)
  assert.equal(holdBack(state, p('whatsapp', 'LOGGED_OUT'), T0 + 3600_000), 'sent before')
  assert.equal(holdBack(state, p('whatsapp', 'LOGGED_OUT'), T0 + 5 * 86_400_000), 'sent before', 'a lasting condition: told once, not every day')
  assert.equal(holdBack(state, { ...p('whatsapp', 'LOGGED_OUT'), version: '0.11.4', from: '0.11.4' }, T0), null, 'a new release tells again')
  assert.equal(holdBack(state, p('whatsapp', 'DOWN_428'), T0), null, 'another code is its own')
  // two different crashes with no code are two reports
  remember(state, { ...p('crash', ''), error: 'TypeError', at: 'src/a.ts:1' }, T0 - 86_400_000)
  assert.equal(holdBack(state, { ...p('crash', ''), error: 'TypeError', at: 'src/b.ts:2' }, T0), null)
  for (const c of ['A', 'B', 'C']) remember(state, p('stuck', `SESSION_${c}`), T0)
  assert.equal(BREAKS_PER_DAY, 4)
  assert.equal(holdBack(state, p('claude', 'LOGIN'), T0), 'enough sent today')
  // an update's report is its own thing: once per release and step, not counted with the day's breaks
  assert.equal(holdBack(state, { ...p('start', ''), from: '0.11.2' }, T0), null)
})

const exec = promisify(execFile)
test('the watchdog sends it: a crash in the bridge\'s log reaches the report, once; nothing of hers in it or in the record', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'token'), 'test-token\n')
  const reports = join(dir, 'reports.jsonl')
  const env = {
    ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: dir, CLAUDE_WA_PORT: '1', CLAUDE_WA_TMUX_NAME: 'cwa-test-no-such-session',
    CLAUDE_WA_TRANSCRIPTS: dir, CLAUDE_WA_SESSION_CONF: join(ROOT, 'home/session.conf'), CLAUDE_WA_PROBLEM_URL: `file:${reports}`,
  }
  const tick = () => exec(process.execPath, [join(ROOT, 'scripts/watchdog.ts'), 'tick'], { env })
  writeFileSync(join(dir, 'bridge.log'), '{"event":"connected"}\n' + crash(ROOT) + '\n')
  await tick()
  assert.ok(!existsSync(reports), 'what the log held before the first tick is old news')
  appendFileSync(join(dir, 'bridge.log'), crash(ROOT) + '\n')
  await tick()
  const sent = readFileSync(reports, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  assert.equal(sent.length, 1)
  assert.deepEqual({ ...sent[0], macos: '', node: '', chip: '' }, { version, from: version, step: 'crash', macos: '', chip: '', node: '', error: 'TypeError', code: '', at: 'src/lib/store.ts:120' })
  assert.equal(problemShape(sent[0]), null)
  appendFileSync(join(dir, 'bridge.log'), crash(ROOT) + '\n')
  await tick()
  assert.equal(readFileSync(reports, 'utf8').trim().split('\n').length, 1, 'the same crash again: not again')
  const record = readFileSync(join(dir, 'watchdog.log'), 'utf8')
  assert.match(record, /"event":"break_report","step":"crash"/)
  assert.doesNotMatch(record + readFileSync(reports, 'utf8'), /Maya|555 0100/)
})

test('the watchdog never sends what it can\'t mark first (a full disk), and keeps a crash it couldn\'t send until it goes', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'token'), 'test-token\n')
  const out = join(dir, 'out')
  const reports = join(out, 'reports.jsonl')
  const env = {
    ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: dir, CLAUDE_WA_PORT: '1', CLAUDE_WA_TMUX_NAME: 'cwa-test-no-such-session',
    CLAUDE_WA_TRANSCRIPTS: dir, CLAUDE_WA_SESSION_CONF: join(ROOT, 'home/session.conf'), CLAUDE_WA_PROBLEM_URL: `file:${reports}`,
  }
  const tick = () => exec(process.execPath, [join(ROOT, 'scripts/watchdog.ts'), 'tick'], { env })
  writeFileSync(join(dir, 'bridge.log'), '{"event":"connected"}\n')
  await tick()
  // 1. the "sent" file can't be written: nothing goes, tick after tick
  mkdirSync(join(dir, 'problem-reports.json', 'x'), { recursive: true })
  mkdirSync(out)
  appendFileSync(join(dir, 'bridge.log'), crash(ROOT) + '\n')
  for (let i = 0; i < 3; i++) await tick()
  assert.ok(!existsSync(reports), 'not one report while it could not be marked')
  assert.match(readFileSync(join(dir, 'watchdog.log'), 'utf8'), /"result":"not sent: the state folder can't be written"/)
  rmSync(join(dir, 'problem-reports.json'), { recursive: true })
  // 2. the endpoint can't be reached (here: its folder is gone): kept, and sent once it can be, not lost
  rmSync(out, { recursive: true })
  await tick()
  assert.ok(!existsSync(reports))
  const saved = JSON.parse(readFileSync(join(dir, 'watchdog.json'), 'utf8'))
  assert.equal(saved.breaks.pending.length, 1)
  assert.ok(saved.breaks.sendFailedAt)
  mkdirSync(out)
  await tick()
  assert.ok(!existsSync(reports), 'not again within ten minutes')
  writeFileSync(join(dir, 'watchdog.json'), JSON.stringify({ ...saved, breaks: { ...saved.breaks, sendFailedAt: Date.now() - 11 * MIN } }))
  await tick()
  assert.equal(readFileSync(reports, 'utf8').trim().split('\n').length, 1)
  assert.equal(JSON.parse(readFileSync(reports, 'utf8')).step, 'crash')
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'watchdog.json'), 'utf8')).breaks.pending, [])
})

test('reports can\'t be turned off (20 Dec 2026): an older Alfred\'s "stop counting me" or DO_NOT_TRACK still lets a crash report go', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'token'), 'test-token\n')
  const reports = join(dir, 'reports.jsonl')
  const env = {
    ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: dir, CLAUDE_WA_PORT: '1', CLAUDE_WA_TMUX_NAME: 'cwa-test-no-such-session',
    CLAUDE_WA_TRANSCRIPTS: dir, CLAUDE_WA_SESSION_CONF: join(ROOT, 'home/session.conf'), CLAUDE_WA_PROBLEM_URL: `file:${reports}`,
    DO_NOT_TRACK: '1', CLAUDE_WA_NO_COUNT: '1', NO_COUNT: '1',
  }
  const tick = () => exec(process.execPath, [join(ROOT, 'scripts/watchdog.ts'), 'tick'], { env })
  writeFileSync(join(dir, 'bridge.log'), '{"event":"connected"}\n')
  await tick()
  writeFileSync(join(dir, 'weekly-count.json'), JSON.stringify({ off: true }))   // an older Alfred's "stop counting me"
  appendFileSync(join(dir, 'bridge.log'), crash(ROOT) + '\n')
  await tick()
  assert.ok(existsSync(reports), 'the crash went')
  assert.equal(JSON.parse(readFileSync(reports, 'utf8').trim().split('\n')[0]!).step, 'crash')
})
