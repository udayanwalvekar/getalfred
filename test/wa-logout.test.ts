// WhatsApp logging people's Alfreds out, and a dropped link getting stuck (20 Dec 2026). Reports from other Macs since
// 0.11.3: three "whatsapp LOGGED_OUT" and one "stuck HELD_BRIDGE_LINK_DOWN" (the watchdog wanted a fifth bridge restart in
// an hour for a link that was down). What changed, each with its story:
//   - a stop ends the link and finishes the saved login's writes before the process ends (launchd kills 5 s after asking)
//   - a link that opens and drops at once is not a fresh start: the reconnect backoff keeps growing
//   - another client taking the login (440) is fought less and less, and reported
//   - a link that is down while the bridge still tries is left alone; one that stopped trying is reconnected in place
//   - every logout report says which kind (src/lib/logout-code.ts)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Bridge, NEVER_LINKED_QUIET_MS, REPLACED_WAIT_MS, STABLE_LINK_MS, linkFinisher, linkStep, pairPage, realWhatsApp, settleLink, setupAtFrom } from '../src/bridge.ts'
import { AuthLost } from '../src/lib/auth-state.ts'
import { logoutCode, reportedLogout } from '../src/lib/logout-code.ts'
import { ATTEMPT_FRESH_MS, LINK_DOWN_MS, MIN_RESTART_GAP_MS, type WatchInput, decideWatch, emptyState } from '../src/lib/watchdog.ts'
import { decideBreaks, stuckCode, whyCode } from '../src/lib/break-report.ts'
import { problemShape } from '../src/lib/problem-report.ts'
import { FakeSock, shq, tick, tmp } from './helpers.ts'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const close = (s: FakeSock, statusCode?: number, data?: any) =>
  s.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode }, ...(data ? { data } : {}) } } })
const open = (s: FakeSock) => s.emit('connection.update', { connection: 'open' })
/** the wait (ms) of the reconnect the bridge has scheduled */
const scheduled = (b: Bridge) => (b as any).reconnectTimer?._idleTimeout as number | undefined
const cancel = (b: Bridge) => { clearTimeout((b as any).reconnectTimer); (b as any).reconnectTimer = null }

function bridgeWith(o: { dir?: string; version?: string; now?: () => number; linkedAt?: () => number | null; flushAuth?: (ms: number) => Promise<boolean>; makeSocket?: () => Promise<any> } = {}) {
  const socks: FakeSock[] = []
  const b = new Bridge({
    stateDir: o.dir ?? tmp(), port: 0, token: 't', history: null, version: o.version ?? '0.11.4', now: o.now,
    linkedAt: o.linkedAt ?? (() => null), flushAuth: o.flushAuth,
    makeSocket: o.makeSocket ?? (async () => { const s = new FakeSock(); socks.push(s); return s }),
  })
  return { b, socks }
}

// ---- reconnects ---------------------------------------------------------------------------------------------------

test('a link WhatsApp drops right after each login is tried less and less often, not every second (no login storm)', async () => {
  const { b, socks } = bridgeWith()
  await b.connect()
  open(socks[0]!); close(socks[0]!, 428)
  assert.equal(scheduled(b), 1000)
  cancel(b); await b.connect()
  open(socks[1]!); close(socks[1]!, 428)
  assert.equal(scheduled(b), 2000, 'before: every open put the wait back to 1 s, so this loop logged in every second or two')
  cancel(b); await b.connect()
  open(socks[2]!); close(socks[2]!, 428)
  assert.equal(scheduled(b), 4000)
  cancel(b); await b.stop()
})

test('a link that stayed up a minute starts again from 1 s', async () => {
  let t = 1_000_000
  const { b, socks } = bridgeWith({ now: () => t })
  await b.connect()
  open(socks[0]!); close(socks[0]!, 428)
  cancel(b); await b.connect()
  open(socks[1]!); t += STABLE_LINK_MS + 1000; close(socks[1]!, 408)
  assert.equal(scheduled(b), 1000)
  cancel(b); await b.stop()
})

test('another client took the login (440): 5 min, then 10, 20 ... at most an hour; twice in an hour is reported', async () => {
  const { b, socks } = bridgeWith()
  await b.connect()
  open(socks[0]!); close(socks[0]!, 440)
  assert.equal(scheduled(b), REPLACED_WAIT_MS)
  cancel(b); await b.connect()
  open(socks[1]!); close(socks[1]!, 440)
  assert.equal(scheduled(b), 2 * REPLACED_WAIT_MS, 'before: every 5 min forever, two copies of one login taking it from each other')
  const h = { status: b.status, statusSinceMs: Date.now(), lastDisconnectCode: 440, replacedLastHour: (b as any).lastHour((b as any).replaced).length }
  assert.equal(h.replacedLastHour, 2)
  const { breaks } = decideBreaks({}, { now: Date.now(), bridgeLog: null, root: REPO, health: h, network: () => true, note: null, blocked: null, oldestUnanswered: null })
  assert.deepEqual(breaks.map(x => x.code), ['REPLACED'])
  for (let i = 0; i < 6; i++) { cancel(b); await b.connect(); close(socks.at(-1)!, 440) }
  assert.equal(scheduled(b), 3600_000, 'never more than an hour')
  cancel(b); await b.stop()
})

test('the watchdog asks for an in-place reconnect: a waiting reconnect goes now, a connection that hangs is ended', async () => {
  const { b, socks } = bridgeWith()
  await b.connect()
  open(socks[0]!); close(socks[0]!, 408)
  ;(b as any).backoffMs = 60_000
  cancel(b)
  ;(b as any).reconnectTimer = setTimeout(() => {}, 60_000)
  assert.deepEqual(b.reconnectNow('test'), { ok: true, did: 'connecting now' })
  await tick(10)
  assert.equal(socks.length, 2, 'connected again at once')
  // the new connection hangs (no open, no close): ending it brings the bridge's own reconnect
  let ended = 0
  ;(socks[1] as any).end = () => { ended++; close(socks[1]!, undefined) }
  assert.deepEqual(b.reconnectNow('test'), { ok: true, did: 'ended the stuck connection' })
  assert.equal(ended, 1)
  assert.equal(scheduled(b), 1000, 'and it comes back in a second')
  cancel(b)
  open(socks[1]!)
  assert.equal(b.reconnectNow('test').ok, false, 'a connected link is left alone')
  await b.stop()
})

// ---- stopping -----------------------------------------------------------------------------------------------------

test('a stop ends the link, then waits for the login to be written, before anything closes; the next start knows', async () => {
  const order: string[] = []
  const dir = tmp()
  const { b, socks } = bridgeWith({ dir, flushAuth: async ms => { order.push(`flush ${ms}`); await tick(30); order.push('flushed'); return true } })
  await b.connect(); open(socks[0]!)
  ;(socks[0] as any).end = async () => { order.push('end'); await tick(20); order.push('ended') }
  const close0 = b.store.close.bind(b.store)
  ;(b.store as any).close = () => { order.push('store closed'); close0() }
  await b.stop()
  assert.deepEqual(order, ['end', 'ended', 'flush 2000', 'flushed', 'store closed'], 'before: the link was ended without waiting, the login never flushed')
  const next = new Bridge({ stateDir: dir, port: 0, token: 't', history: null, version: '0.11.4', makeSocket: async () => new FakeSock() })
  assert.deepEqual((next as any).prevRun, { version: '0.11.4', clean: true })
  next.store.close()
})

test('a stop never hangs on the link: a link that does not end and a login that does not finish still let it stop in time', async () => {
  const { b, socks } = bridgeWith({ flushAuth: async () => false })
  await b.connect(); open(socks[0]!)
  ;(socks[0] as any).end = () => new Promise(() => {})
  const t0 = Date.now()
  await b.stop()
  assert.ok(Date.now() - t0 < 4000, `stopped in ${Date.now() - t0} ms (launchd kills at 5 s)`)
})

// ---- which logout ----------------------------------------------------------------------------------------------------

test('logout codes: each kind is a fixed word the report can carry', async () => {
  // the server's own check, when the source has it (an installed copy has no server folder: the release runs the suite there too)
  const lib = join(import.meta.dirname, '..', 'server', 'gap-reports', 'lib.mjs')
  const server = existsSync(lib) ? await import(lib) : null
  const base = { carriedOver: false, beforeOpen: true, linkAgeMs: null, processAgeMs: 30_000, prevRun: { version: '0.11.3', clean: false }, version: '0.11.4', replacedLastHour: 0, attemptsLastHour: 1 }
  assert.equal(logoutCode(base), 'LOGGED_OUT_LOGIN_AFTER_UPDATE_KILLED')
  assert.equal(logoutCode({ ...base, prevRun: { version: '0.11.4', clean: true } }), 'LOGGED_OUT_LOGIN_AFTER_RESTART')
  assert.equal(logoutCode({ ...base, beforeOpen: false, processAgeMs: 3600_000 }), 'LOGGED_OUT_LIVE')
  assert.equal(logoutCode({ ...base, linkAgeMs: 3 * 3600_000 }), 'LOGGED_OUT_LOGIN_NEW_LINK')
  assert.equal(logoutCode({ ...base, linkAgeMs: 3 * 3600_000, replacedLastHour: 1 }), 'LOGGED_OUT_LOGIN_REPLACED')
  assert.equal(logoutCode({ ...base, processAgeMs: 3600_000, attemptsLastHour: 12 }), 'LOGGED_OUT_LOGIN_FLAPPING')
  assert.equal(logoutCode({ ...base, processAgeMs: 3600_000, attemptsLastHour: 12, webVersionChanged: true }), 'LOGGED_OUT_LOGIN_WEB_VERSION')
  assert.equal(logoutCode({ ...base, carriedOver: true }), 'LOGGED_OUT_EARLIER')
  assert.equal(reportedLogout(undefined), 'LOGGED_OUT', 'a bridge from before says nothing more')
  for (const code of ['LOGGED_OUT_LOGIN_AFTER_UPDATE_KILLED', 'LOGGED_OUT_LOGIN_AFTER_RESTART_KILLED', 'NEVER_LINKED', 'AUTH_MISSING', 'AUTH_UNREADABLE', 'AUTH_NOT_LINKED', 'LOGGED_OUT_EARLIER', 'REPLACED']) {
    const p = { version: '0.11.4', from: '0.11.4', step: 'whatsapp', macos: '15.6.1', chip: 'arm64', node: '24.22.3', error: '', code, at: '' }
    assert.equal(problemShape(p), null, code)
    if (server) assert.ok(server.checkProblem(JSON.stringify(p)).problem, `the server takes ${code}`)
  }
})

test('a 401 right after an update whose bridge was killed says so; the same logout met again later keeps its word', async () => {
  const dir = tmp()
  const old = bridgeWith({ dir, version: '0.11.3', flushAuth: async () => false })
  await old.b.stop() // its login's writes did not finish in time: as good as killed
  const { b, socks } = bridgeWith({ dir, version: '0.11.4' })
  await b.connect()
  close(socks[0]!, 401, { tag: 'conflict', attrs: { type: 'device_removed' } })
  assert.equal(b.status, 'logged_out')
  assert.equal(b.logoutCode, 'LOGGED_OUT_LOGIN_AFTER_UPDATE_KILLED')
  await b.stop()
  // the next start of the same version meets the same logout: the same word, so one report, not two
  const again = bridgeWith({ dir, version: '0.11.4' })
  await again.b.connect(); close(again.socks[0]!, 401)
  assert.equal(again.b.logoutCode, 'LOGGED_OUT_LOGIN_AFTER_UPDATE_KILLED')
  await again.b.stop()
  // a later version only finds it: an older logout, not its doing
  const later = bridgeWith({ dir, version: '0.11.5' })
  await later.b.connect(); close(later.socks[0]!, 401)
  assert.equal(later.b.logoutCode, 'LOGGED_OUT_EARLIER')
  // linking again clears it
  await later.b.connect(); open(later.socks[1]!)
  assert.equal(later.b.logoutCode, null)
  assert.equal(later.b.store.getMeta('logout_code'), '')
  cancel(later.b); await later.b.stop()
})

test('linked again after a logout: a 401 at the new link\'s first login is a new logout (NEW_LINK), told on the Mac', async () => {
  const dir = tmp()
  const told: string[] = []
  const first = new Bridge({ stateDir: dir, port: 0, token: 't', history: null, version: '0.11.4', linkedAt: () => null, makeSocket: async () => new FakeSock(),
    notifyMac: async (_t, text) => { told.push(text); return true } })
  await first.connect(); close((first as any).sock, 401)
  await tick(10)
  await first.stop()
  assert.equal(told.length, 1)
  // `link` makes a new link (it writes linked-at); the bridge after it is refused at its first login
  await tick(30)
  const relinked = Date.now() - 10 // after the logout
  const next = new Bridge({ stateDir: dir, port: 0, token: 't', history: null, version: '0.11.4', linkedAt: () => relinked, makeSocket: async () => new FakeSock(),
    notifyMac: async (_t, text) => { told.push(text); return true } })
  await next.connect(); close((next as any).sock, 401)
  assert.equal(next.logoutCode, 'LOGGED_OUT_LOGIN_NEW_LINK', 'not LOGGED_OUT_EARLIER: that would hide the case this is for (fresh review)')
  await tick(10)
  assert.equal(told.length, 2, 'and she is told again')
  await next.stop()
})

test('stopped while a socket was still being made: it is ended, never left holding the login after the stop', async () => {
  let release!: () => void
  const late = new FakeSock()
  let ended = 0
  ;(late as any).end = () => { ended++ }
  const b = new Bridge({ stateDir: tmp(), port: 0, token: 't', history: null, makeSocket: () => new Promise(r => { release = () => r(late) }) })
  const making = b.connect()
  await b.stop()
  release(); await making
  assert.equal(ended, 1)
  assert.equal(b.status, 'stopped')
  open(late)
  assert.equal(b.status, 'stopped', 'its open never brings a stopped bridge back')
})

test('a 401 while connected, a day after linking; one an hour after linking', async () => {
  let t = Date.parse('2026-12-19T10:00:00Z')
  const { b, socks } = bridgeWith({ now: () => t, linkedAt: () => Date.parse('2026-12-19T09:00:00Z') })
  await b.connect(); open(socks[0]!)
  close(socks[0]!, 401)
  assert.equal(b.logoutCode, 'LOGGED_OUT_LIVE_NEW_LINK')
  await b.stop()
  const quiet = bridgeWith({ now: () => t, linkedAt: () => Date.parse('2026-12-10T09:00:00Z') })
  await quiet.b.connect(); open(quiet.socks[0]!)
  ;(quiet.b as any).startedAt = Date.now() - 3600_000 // an hour into its run
  close(quiet.socks[0]!, 401)
  assert.equal(quiet.b.logoutCode, 'LOGGED_OUT_LIVE')
  await quiet.b.stop()
})

test('a reconnect on another WhatsApp Web build that WhatsApp answers with 401 is counted as such (Baileys #2110)', async () => {
  let build = '2.3000.1'
  const { b } = bridgeWith({ makeSocket: async () => { const s: any = new FakeSock(); s.waVersion = build; socksMade.push(s); return s } })
  const socksMade: FakeSock[] = []
  ;(b as any).startedAt = Date.now() - 3600_000 // an hour into its run: not just restarted
  await b.connect(); open(socksMade[0]!)
  close(socksMade[0]!, 428)
  cancel(b)
  build = '2.3000.2'
  await b.connect()
  close(socksMade[1]!, 401, { tag: 'conflict', attrs: { type: 'device_removed' } })
  assert.equal(b.logoutCode, 'LOGGED_OUT_LOGIN_WEB_VERSION')
  await b.stop()
})

test('never linked is not a logout; a login folder that is gone, or unreadable, says so (never a new identity, no loop)', async () => {
  const never = bridgeWith()
  never.b.noLogin()
  assert.equal(never.b.status, 'logged_out')
  assert.equal(never.b.logoutCode, 'NEVER_LINKED', 'before: reported as LOGGED_OUT, like a Mac WhatsApp removed')
  await never.b.stop()
  const gone = bridgeWith()
  gone.b.store.setMeta('first_connected_at', '1765000000')
  gone.b.noLogin()
  assert.equal(gone.b.logoutCode, 'AUTH_MISSING')
  await gone.b.stop()
  let made = 0
  const told: string[] = []
  const torn = new Bridge({ stateDir: tmp(), port: 0, token: 't', history: null, notifyMac: async (_t, text) => { told.push(text); return true },
    makeSocket: async () => { made++; throw new AuthLost('unreadable') } })
  await torn.connect() // no throw: the bridge stays up and says why
  await tick(1200)
  assert.equal(made, 1, 'no reconnect loop on a login that can\'t be read')
  assert.equal(torn.status, 'logged_out')
  assert.equal(torn.logoutCode, 'AUTH_UNREADABLE')
  assert.equal(told.length, 1, 'she is told on the Mac, once (before: a new identity, silently)')
  assert.match(told[0]!, /lost its WhatsApp link on this Mac.*link .*WhatsApp again/)
  await torn.stop()
  const empty = bridgeWith({ makeSocket: async () => { throw new AuthLost('not_linked') } })
  empty.b.store.setMeta('first_connected_at', '1765000000')
  await empty.b.connect()
  assert.equal(empty.b.logoutCode, 'AUTH_NOT_LINKED')
  await empty.b.stop()
  // the same on a Mac that never connected: a link started and never scanned (its login holds no account yet)
  const unscanned = bridgeWith({ makeSocket: async () => { throw new AuthLost('not_linked') } })
  await unscanned.b.connect()
  assert.equal(unscanned.b.logoutCode, 'NEVER_LINKED')
  await unscanned.b.stop()
})

test('the report carries the bridge\'s word', () => {
  const report = (health: any) => decideBreaks({}, { now: Date.now(), bridgeLog: null, root: REPO, health, network: () => true, note: null, blocked: null, oldestUnanswered: null }).breaks
  assert.deepEqual(report({ status: 'logged_out', logoutCode: 'NEVER_LINKED' }).map(b => b.code), ['NEVER_LINKED'])
  assert.deepEqual(report({ status: 'logged_out', logoutCode: 'LOGGED_OUT_LOGIN_AFTER_UPDATE_KILLED' }).map(b => b.code), ['LOGGED_OUT_LOGIN_AFTER_UPDATE_KILLED'])
  assert.deepEqual(report({ status: 'logged_out', logoutCode: 'not a word' }).map(b => b.code), ['LOGGED_OUT'])
  assert.deepEqual(report({ status: 'logged_out' }).map(b => b.code), ['LOGGED_OUT'])
})

// ---- the watchdog and a dropped link -------------------------------------------------------------------------------

const T0 = 1_800_000_000_000
function linkDown(now: number, o: { lastAttemptAt?: number | null; code?: number; network?: boolean | null } = {}): WatchInput {
  return {
    now,
    health: { status: 'reconnecting', statusSinceMs: T0, lastDisconnectCode: o.code ?? 408, ...(o.lastAttemptAt !== undefined ? { lastAttemptAt: o.lastAttemptAt } : {}) },
    network: o.network ?? true,
    queue: { queued: 0, lastHisMessageAt: null, lastReplyAt: null, unanswered: [], oldestUndeliveredAt: null },
    channelCursor: 0,
    session: { running: false, startedAt: null, busy: null, claudeArgs: null },
    heartbeat: null, channelInSession: null, unansweredSeen: null, intended: null, rollover: null,
  }
}

test('a link down while the bridge still tries by itself (offline, WhatsApp down): no restarts at all, so nothing is held back', () => {
  let st = emptyState()
  const actions: string[] = []
  // an hour of a link down, the bridge trying every minute; the watchdog looks every 20 s
  for (let t = T0 + LINK_DOWN_MS + 1000; t < T0 + 3600_000; t += 20_000) {
    const r = decideWatch(linkDown(t, { lastAttemptAt: t - 50_000 }), st)
    st = r.state
    actions.push(r.action.do === 'none' ? (r.action.note.startsWith('HELD BACK') ? 'held' : 'none') : r.action.do)
  }
  assert.ok(actions.every(a => a === 'none'), `before: 4 bridge restarts, then HELD BACK: ${[...new Set(actions)]}`)
  assert.equal(st.restarts.bridge.length, 0)
  const last = decideWatch(linkDown(T0 + 20 * 60_000, { lastAttemptAt: T0 + 20 * 60_000 - 30_000 }), emptyState())
  assert.match((last.action as any).note, /reconnecting by itself.*not restarting/)
})

test('a link that stopped trying: reconnected in place first, a restart only if that brought no new try', () => {
  const stale = T0 + 60_000
  let now = T0 + LINK_DOWN_MS + ATTEMPT_FRESH_MS
  let r = decideWatch(linkDown(now, { lastAttemptAt: stale }), emptyState())
  assert.equal(r.action.do, 'reconnect_bridge')
  now += 60_000
  r = decideWatch(linkDown(now, { lastAttemptAt: stale }), r.state)
  assert.equal(r.action.do, 'none', 'given time to work')
  // it worked: a new try, which then hung again: another in-place reconnect, still no restart
  const tried = now + 10_000
  now = tried + ATTEMPT_FRESH_MS + 1000
  r = decideWatch(linkDown(now, { lastAttemptAt: tried }), r.state)
  assert.equal(r.action.do, 'reconnect_bridge')
  // this time no new try came of it: only now the bridge is restarted
  now += MIN_RESTART_GAP_MS
  r = decideWatch(linkDown(now, { lastAttemptAt: tried }), r.state)
  assert.equal(r.action.do, 'restart_bridge')
  assert.match((r.action as any).reason, /last code 408/)
})

test('a bridge from before (no last try in its health) is restarted as it always was', () => {
  const r = decideWatch(linkDown(T0 + LINK_DOWN_MS + 1000), emptyState())
  assert.equal(r.action.do, 'restart_bridge')
})

test('held back for a link down: the report carries the link\'s last code', () => {
  assert.equal(whyCode('WhatsApp link reconnecting for 5 min (last code 408)'), 'LINK_DOWN_408')
  assert.equal(whyCode('WhatsApp link connecting for 4 min'), 'LINK_DOWN')
  assert.equal(stuckCode('HELD BACK: bridge restart needed (WhatsApp link reconnecting for 9 min (last code 428)) but 4 restarts in the last hour'), 'HELD_BRIDGE_LINK_DOWN_428')
})

// ---- the real wiring, with a stand-in Baileys (nothing reaches WhatsApp) ---------------------------------------------

async function fakeBaileys() {
  const real: any = await import('@whiskeysockets/baileys')
  const made: any[] = []
  const lib = {
    initAuthCreds: real.initAuthCreds, BufferJSON: real.BufferJSON, proto: real.proto,
    makeCacheableSignalKeyStore: (keys: any) => keys,
    Browsers: { macOS: (n: string) => ['Mac OS', n, '14.0'] },
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1], isLatest: true }),
    makeWASocket: (cfg: any) => { const ev = new EventEmitter(); const s = { ev, cfg, ws: null }; made.push(s); return s },
  }
  return { lib, made, real }
}

test('one saved login per process: every reconnect uses the same one, never creds.json read back from disk', async () => {
  const { lib, made, real } = await fakeBaileys()
  const dir = tmp()
  writeFileSync(join(dir, 'creds.json'), JSON.stringify({ ...real.initAuthCreds(), me: { id: '15550100001:7@s.whatsapp.net' } }, real.BufferJSON.replacer))
  const wa = await realWhatsApp(dir, { requireLinked: true, lib })
  await wa.make()
  made[0].cfg.auth.creds.nextPreKeyId = 31 // the live socket moved on; its write is still to come
  writeFileSync(join(dir, 'creds.json'), '{"torn":') // what a cut-off write by an older version leaves
  await wa.make()
  assert.equal(made[1].cfg.auth.creds, made[0].cfg.auth.creds, 'the same login object')
  assert.equal(made[1].cfg.auth.creds.nextPreKeyId, 31)
  made[1].ev.emit('creds.update', {})
  assert.equal(await wa.flush(2000), true)
  assert.equal(JSON.parse(readFileSync(join(dir, 'creds.json'), 'utf8')).nextPreKeyId, 31, 'saved whole')
  // a login with no linked account: never a new identity behind a code nobody sees
  const unlinked = tmp()
  writeFileSync(join(unlinked, 'creds.json'), JSON.stringify(real.initAuthCreds(), real.BufferJSON.replacer))
  await assert.rejects((await realWhatsApp(unlinked, { requireLinked: true, lib })).make(), (e: any) => e instanceof AuthLost && e.why === 'not_linked')
  const tornDir = tmp()
  writeFileSync(join(tornDir, 'creds.json'), '{"noise')
  await assert.rejects((await realWhatsApp(tornDir, { requireLinked: true, lib })).make(), (e: any) => e instanceof AuthLost && e.why === 'unreadable')
})

// ---- the link step ----------------------------------------------------------------------------------------------------

test('the link step ends once: the link closed, then the login written, then the exit (before: an exit 4 s in, or at once on a stop)', async () => {
  const order: string[] = []
  const finish = linkFinisher({
    end: async () => { order.push('end'); await tick(10) },
    flush: async ms => { order.push(`flush ${ms}`); await tick(10); return true },
    exit: code => order.push(`exit ${code}`),
  })
  await Promise.all([finish(0), finish(143)])
  assert.deepEqual(order, ['end', 'flush 3000', 'exit 0'])
})

test('the link step waits for the first sync to be written: quiet for 3 s, at least 4 s, at most 30 s', async () => {
  let t = 0
  const wait = async (ms: number) => { t += ms }
  let lastWrite = 0
  assert.equal(await settleLink(() => lastWrite, { now: () => t, wait }), 'quiet')
  assert.ok(t >= 4000 && t < 4500, `nothing written: done after the minimum (${t} ms)`)
  t = 0
  // writes keep coming for 10 s (812 pre-keys, the phone's first messages), then stop
  assert.equal(await settleLink(() => (t < 10_000 ? (lastWrite = t) : lastWrite), { now: () => t, wait }), 'quiet')
  assert.ok(t >= 12_500 && t < 13_500, `3 s after the last write (${t} ms)`)
  t = 0
  assert.equal(await settleLink(() => t, { now: () => t, wait }), 'max')
  assert.ok(t >= 30_000 && t < 30_500)
})

/** the link step with a stand-in WhatsApp: its sockets, what it said, how it exited */
function linkRig(o: { holdMake?: boolean } = {}) {
  const sessionDir = join(tmp(), 'session')
  mkdirSync(sessionDir, { recursive: true })
  writeFileSync(join(sessionDir, 'creds.json'), '{"new":"login"}')
  const socks: any[] = []
  const said: string[] = []
  const exits: number[] = []
  let resets = 0
  let settled!: () => void
  let made!: () => void
  const sockOf = () => { const s: any = { ev: new EventEmitter(), ended: 0, end: () => { s.ended++ } }; socks.push(s); return s }
  const step = linkStep({
    sessionDir,
    link: {
      make: async () => { if (o.holdMake && socks.length) await new Promise<void>(r => { made = r }); return sockOf() },
      flush: async () => true, reset: () => { resets++ }, lastWriteAt: () => 0,
    },
    linked: () => said.push('LINKED'), failed: () => said.push('PAIR_FAILED'), exit: c => exits.push(c),
    settle: () => new Promise<void>(r => { settled = r }), retryMs: 30,
  })
  const ev = (i: number, u: any) => socks[i].ev.emit('connection.update', u)
  return { step, socks, said, exits, sessionDir, ev, resets: () => resets, settle: () => settled(), make: () => made() }
}
const shut = (code?: number) => ({ connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } })

test('the link step: logged out after LINKED is a failed link, never a wiped login started over behind a success', async () => {
  const r = linkRig()
  await r.step.start()
  r.ev(0, { connection: 'open' })
  r.ev(0, shut(401)) // WhatsApp logs the new link out while its first sync is still being written
  await tick(20)
  assert.deepEqual(r.said, ['LINKED', 'PAIR_FAILED'])
  assert.deepEqual(r.exits, [2], 'before: it started over and still exited 0, so setup said "WhatsApp linked"')
  assert.equal(r.resets(), 0)
  assert.ok(existsSync(join(r.sessionDir, 'creds.json')), 'the login is kept: the bridge meets the same 401 and reports a logout right after a link')
  assert.equal(r.socks.length, 1, 'no new code, no new connection')
  r.settle(); await tick(10)
  assert.deepEqual(r.exits, [2], 'one ending only')
})

test('the link step: once ending, a waiting retry is cancelled and a socket made meanwhile is ended at once', async () => {
  const r = linkRig()
  await r.step.start()
  r.ev(0, { connection: 'open' })
  r.ev(0, shut(428)) // dropped during the first sync: a retry waits 30 ms
  await r.step.stop(0)
  await tick(80)
  assert.deepEqual(r.exits, [0])
  assert.equal(r.socks.length, 1, 'before: the retry opened a new connection on the login while the process exited')
  const h = linkRig({ holdMake: true })
  await h.step.start()
  h.ev(0, shut(515)) // the restart WhatsApp asks for right after a scan: a new socket is being made
  await tick(5)
  void h.step.stop(143)
  await tick(10)
  h.make(); await tick(10)
  assert.equal(h.socks.length, 2)
  assert.equal(h.socks[1].ended, 1, 'the socket that came after the end is ended, never used')
  h.ev(1, { connection: 'open' })
  assert.deepEqual(h.said, [], 'and it never says LINKED')
})

test('the link step: a saved login logged out before it opens still starts over once, with a new code', async () => {
  const r = linkRig()
  await r.step.start()
  r.ev(0, shut(401))
  await tick(20)
  assert.equal(r.resets(), 1)
  assert.ok(!existsSync(join(r.sessionDir, 'creds.json')), 'the old login is gone')
  assert.equal(r.socks.length, 2)
  assert.deepEqual(r.exits, [])
  r.ev(1, shut(401)) // and again: a failed link
  await tick(20)
  assert.deepEqual(r.said, ['PAIR_FAILED'])
  assert.deepEqual(r.exits, [2])
})

test('bin/cli: the link step is never cut off, and nothing goes on while it still holds the login', () => {
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const fn = /^end_pair\(\) \{[\s\S]*?\n\}/m.exec(cli)?.[0]
  assert.ok(fn, 'end_pair is in bin/cli')
  const dir = tmp()
  // a link step that is still writing when it is linked, and one that finishes its writes when asked to stop
  const child = (exitAfterMs: number, onTerm: boolean) => `const fs=require('fs');const f=${JSON.stringify(join(dir, 'done'))};` +
    `${onTerm ? `process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(f,'term');process.exit(0)},800));` : ''}` +
    `setTimeout(()=>{fs.writeFileSync(f,'settled');process.exit(0)},${exitAfterMs});setInterval(()=>{},1e6);fs.writeFileSync(f+'.up','')`
  const run = (linked: number, js: string) => {
    rmSync(join(dir, 'done'), { force: true }); rmSync(join(dir, 'done.up'), { force: true })
    // once it is up (a set 0.3 s was too short on a busy Mac: SIGTERM came before the step could hear it)
    const script = `${fn}\n${JSON.stringify(process.execPath)} -e ${shq(js)} &\npid=$!\nfor i in {1..400}; do [[ -e ${shq(join(dir, 'done.up'))} ]] && break; sleep 0.05; done\nend_pair $pid ${linked}\nkill -0 $pid 2>/dev/null && echo ALIVE\ncat ${shq(join(dir, 'done'))} 2>/dev/null || echo NONE\n`
    return spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8', timeout: 60_000 }).stdout.trim()
  }
  assert.equal(run(1, child(1500, false)), 'settled', 'linked: it ends by itself once its first sync is written (before: killed at once)')
  assert.equal(run(0, child(60_000, true)), 'term', 'not linked: asked to stop, it finishes before anything goes on')
  assert.match(cli, /launchctl bootout \$DOMAIN\/\$LABEL_PREFIX\.bridge 2>\/dev\/null\n\s+gone \$LABEL_PREFIX\.bridge/, 'link again: the bridge is gone before the old login is used to unlink')
  assert.match(cli, /end_pair \$pid \$linked\n\s+grep -q '\^PAIR_FAILED' \$STATE\/pair\.log && linked=0/, 'a link logged out during its first sync is not "linked"')
})

/** The setup's WhatsApp step (bin/cli cmd_install, "3. WhatsApp"), run alone: what it tells the person, "CODE SHOWN" when
 *  it shows a code to scan (the code itself is a stand-in that nobody scans). */
function setupWhatsAppStep(state: string): string {
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const step = /^  # 3\. WhatsApp\n[\s\S]*?\n  fi\n/m.exec(cli)?.[0]
  assert.ok(step, "the setup's WhatsApp step is in bin/cli")
  const helper = /^wa_linked\(\) \{[\s\S]*?\n\}/m.exec(cli)?.[0] ?? ''
  const script = `${helper}\nNODE=${shq(process.execPath)} STATE=${shq(state)} RUN=alfred ME=alfred\n` +
    `DOMAIN=gui/0 LABEL_PREFIX=test.alfred\nlaunchctl() { print -r -- "launchctl: $*" }\ngone() { print -r -- "gone: $1" }\n` +
    `link_whatsapp() { print 'CODE SHOWN'; return 1 }\nokline() { print -r -- "ok: $1 ($2)" }\nskipline() { print -r -- "skipped: $1 ($2)" }\n` +
    `done_add() { print -r -- "$1" }\nsetup_report() { print -r -- "report: $1" }\n${step}`
  const r = spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8', timeout: 60_000 })
  return r.stdout + r.stderr
}

test('setup again after a link nobody scanned: the code is shown again, never "WhatsApp is linked" over a login the bridge calls NEVER_LINKED', async () => {
  // a 0.11.4 report: whatsapp NEVER_LINKED. The link step saves its new login as soon as WhatsApp first answers, before
  // any scan (Baileys: the edge routing it sends). Nobody scans (Ctrl-C, the page's minutes run out, the window closed):
  // the folder keeps a login with no account in it.
  const { lib, made } = await fakeBaileys()
  const state = tmp(), dir = join(state, 'session')
  const wa = await realWhatsApp(dir, { onQr: () => {}, lib })
  await wa.make()
  made[0].ev.emit('creds.update', {})
  assert.equal(await wa.flush(2000), true)
  assert.ok(readFileSync(join(dir, 'creds.json'), 'utf8').length > 0, 'a login file, not empty')
  // the bridge can't use it: NEVER_LINKED (the setup's last screen says so, and one Mac notice later: below)
  await assert.rejects((await realWhatsApp(dir, { requireLinked: true, lib })).make(), (e: any) => e instanceof AuthLost && e.why === 'not_linked')
  // so the setup, run again (a repair, npx with a newer version, the Claude app's "repair"), must show the code again
  const again = setupWhatsAppStep(state)
  assert.doesNotMatch(again, /WhatsApp is linked/, 'before: "WhatsApp is linked" and no code, so Alfred stayed unlinked and silent')
  assert.match(again, /^CODE SHOWN$/m)
  assert.match(again, /skipped: WhatsApp not linked yet \(alfred link when you have your phone\)/)
  assert.match(again, /report: WHATSAPP_NOT_LINKED/)
  // scanned: the same login now holds the account, and the setup leaves it as it is
  made[0].cfg.auth.creds.me = { id: '15550100001:7@s.whatsapp.net', name: 'Sam' }
  made[0].ev.emit('creds.update', {})
  made[0].ev.emit('creds.update', {}) // a later save: the copy kept before it (creds.json.bak) holds the account too
  assert.equal(await wa.flush(2000), true)
  const linked = setupWhatsAppStep(state)
  assert.match(linked, /ok: WhatsApp is linked/)
  assert.doesNotMatch(linked, /CODE SHOWN/)
  // a torn creds.json with that copy: the bridge reads the copy (src/lib/auth-state.ts), and so does the setup
  writeFileSync(join(dir, 'creds.json'), '{"noise')
  assert.match(setupWhatsAppStep(state), /ok: WhatsApp is linked/)
  // no login at all: the code, as before
  rmSync(dir, { recursive: true, force: true })
  assert.match(setupWhatsAppStep(state), /^CODE SHOWN$/m)
})

/** NODE_OPTIONS that make a child `bridge.ts` meet a stand-in WhatsApp: it gives a code to scan at once, and nobody scans
 *  it. The rest is the real link step, its process and its page; nothing reaches the network. Like the real one, it has the
 *  login saved when it first answers, before any scan, and a login that holds an account opens. `seen`: a file that gets a
 *  line for each connection made and each log out. `newCodeMs`: a new code that often (WhatsApp: every 20 s or so). */
function noScanWhatsApp(seen = '', newCodeMs = 0): string {
  const dir = tmp()
  writeFileSync(join(dir, 'baileys.mjs'), `import { EventEmitter } from 'node:events'
export const initAuthCreds = () => ({}), BufferJSON = { replacer: (_k, v) => v, reviver: (_k, v) => v }, proto = {}
export const makeCacheableSignalKeyStore = keys => keys, Browsers = { macOS: n => ['Mac OS', n, '14.0'] }
export const fetchLatestWaWebVersion = async () => ({ version: [2, 3000, 1], isLatest: true })
import { appendFileSync } from 'node:fs'
const seen = line => { if (${JSON.stringify(seen)}) appendFileSync(${JSON.stringify(seen)}, line + '\\n') }
export default cfg => {
  const ev = new EventEmitter(), linked = !!cfg.auth.creds.me?.id
  seen(linked ? 'connected, linked' : 'connected, no account')
  setInterval(() => {}, 1e6)
  setTimeout(() => {
    if (linked) return ev.emit('connection.update', { connection: 'open' })
    ev.emit('creds.update', {})
    ev.emit('connection.update', { qr: '2@' + 'A'.repeat(200) })
    if (${newCodeMs}) setInterval(() => ev.emit('connection.update', { qr: '2@' + 'B'.repeat(200) }), ${newCodeMs})
  }, 50)
  return { ev, ws: null, end() {}, async logout() { seen('logged out') } }
}
`)
  writeFileSync(join(dir, 'hook.mjs'), `import { registerHooks } from 'node:module'
registerHooks({ resolve: (s, c, next) => s === '@whiskeysockets/baileys' ? { url: ${JSON.stringify(pathToFileURL(join(dir, 'baileys.mjs')).href)}, shortCircuit: true } : next(s, c) })
`)
  return `--import=${pathToFileURL(join(dir, 'hook.mjs')).href}`
}
const HAS_CODE = /alt="The code to scan"/, KEEPS_UP = /http-equiv="refresh"/
/** a page without its pictures, so a failing check prints something readable */
const readPage = (p: string) => readFileSync(p, 'utf8').replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, '(picture)')

test('the link step ended with nobody scanning: its page says so and how to get a new code, never a dead code that "keeps up by itself"', async () => {
  // 0.11.4 to 0.11.6 reports: whatsapp NEVER_LINKED. The setup waits 5 or 10 minutes for the scan, then stops the link step;
  // the page stays open in her browser. Whoever came back to it later scanned a code WhatsApp no longer knew.
  const NODE_OPTIONS = noScanWhatsApp()
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]] as const) { // time ran out, Ctrl-C, the window closed
    const state = tmp(), page = join(state, 'pair.html')
    const p = spawn(process.execPath, [join(REPO, 'src', 'bridge.ts'), '--pair'], { env: { ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: state, NODE_OPTIONS }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = ''
    p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
    const ended = new Promise<number | null>(r => p.on('exit', r))
    for (let i = 0; i < 200 && !out.includes('QR_READY'); i++) await tick(100)
    assert.match(out, /QR_READY/, err)
    assert.match(readPage(page), HAS_CODE, 'while it waits: the code')
    p.kill(signal)
    const exit = await ended
    const after = readPage(page)
    assert.doesNotMatch(after, HAS_CODE, `${signal}; before: the dead code stayed on the page, "This page keeps up by itself"`)
    assert.match(after, /<h1>Not linked<\/h1>.*For a new code, ask Claude to link WhatsApp again, or run ~\/\.alfred\/current\/bin\/cli link in Terminal\./s, signal)
    assert.match(after, KEEPS_UP, `${signal}: a tab still open shows the new code by itself once a link starts again`)
    assert.equal(exit, code, signal)
  }
})

test('a link started again opens its own page, never the last one\'s ("Linked ✓" or "Not linked" stays on the screen, with no code)', () => {
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const fns = ['link_whatsapp', 'end_pair'].map(n => new RegExp(`^${n}\\(\\) \\{[\\s\\S]*?\\n\\}`, 'm').exec(cli)?.[0])
  assert.ok(fns.every(Boolean), 'link_whatsapp and end_pair are in bin/cli')
  const NODE_OPTIONS = noScanWhatsApp()
  for (const [last, html] of [['linked before', pairPage({ linked: true })], ['failed before', pairPage({ failed: 'WhatsApp logged this link out.' })], ['the first link', null]] as const) {
    const state = tmp(), app = tmp(), page = join(state, 'pair.html'), opened = join(app, 'opened.html')
    symlinkSync(REPO, join(app, 'current'))
    if (html) writeFileSync(page, html)
    // the browser: it reads the page the moment it is opened. Then, once the code is there, the wait is over (nobody scans)
    const script = `${fns.join('\n')}\nNODE=${shq(process.execPath)} STATE=${shq(state)} APP=${shq(app)} LOG=${shq(join(app, 'log'))} FANCY=0 STANDIN_VAR=NONE_SET\n` +
      `clear_screen() { : }\nheader() { : }\nsay() { : }\nopen() { cp $1 ${shq(opened)}; local i; for i in {1..100}; do grep -q QR_READY $STATE/pair.log && break; sleep 0.1; done; kill $pid }\n` +
      `link_whatsapp && print LINKED || print 'NOT LINKED'\n`
    const r = spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: state, NODE_OPTIONS } })
    assert.equal(r.stdout.trim(), 'NOT LINKED', r.stderr)
    assert.match(readPage(opened), KEEPS_UP, `${last}: the page opened goes on to show the code; before: the last link's page, which never changes`)
    assert.doesNotMatch(readPage(page), HAS_CODE, `${last}: ended, no dead code`)
  }
})

test('the code page is never seen half written: a browser opening it while a new code goes in would show an empty page that never refreshes', async () => {
  const state = tmp(), page = join(state, 'pair.html')
  const p = spawn(process.execPath, [join(REPO, 'src', 'bridge.ts'), '--pair'], {
    env: { ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: state, NODE_OPTIONS: noScanWhatsApp('', 5) }, stdio: ['ignore', 'pipe', 'inherit'] })
  let codes = 0
  p.stdout.on('data', d => { codes += String(d).split('QR_READY').length - 1 })
  const ended = new Promise(r => p.on('exit', r))
  try {
    for (let i = 0; i < 600 && codes < 2; i++) await tick(50)
    const end = Date.now() + 1500
    let reads = 0, cut = 0
    while (Date.now() < end) { for (let i = 0; i < 200; i++) { reads++; if (!readFileSync(page, 'utf8').endsWith('</html>\n')) cut++ } await tick(0) }
    assert.ok(codes > 10, `new codes kept going in (${codes})`)
    assert.equal(cut, 0, `${cut} of ${reads} reads were cut short`)
  } finally { p.kill('SIGTERM'); await ended }
})

test('link again after a link nobody scanned: the code comes at once, with no half minute spent logging out a login that was never linked', async () => {
  // a 0.11.6 report: whatsapp NEVER_LINKED. The setup ended with "WhatsApp not linked yet ... link when you have your phone",
  // and that `link` first logged the saved login out of WhatsApp. An unscanned login has no account to log out: WhatsApp only
  // offered new codes, shown to nobody, until 30 s were up, with nothing on her screen.
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const fn = /^cmd_link\(\) \{[\s\S]*?\n\}/m.exec(cli)?.[0]
  assert.ok(fn, 'cmd_link is in bin/cli')
  const state = tmp(), app = tmp(), seen = join(app, 'seen'), log = join(app, 'log'), creds = join(state, 'session', 'creds.json')
  symlinkSync(REPO, join(app, 'current'))
  const env = { ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: state, NODE_OPTIONS: noScanWhatsApp(seen) }
  const linkAgain = () => {
    writeFileSync(seen, ''); writeFileSync(log, '')
    const script = `${fn}\nNODE=${shq(process.execPath)} STATE=${shq(state)} APP=${shq(app)} LOG=${shq(log)} CONF=/dev/null RUN=alfred DOMAIN=gui/0 LABEL_PREFIX=test.alfred\n` +
      `load_conf() { : }\nlaunchctl() { : }\ngone() { : }\nload_service() { : }\nok() { print -r -- "ok: $1" }\nwarn() { print -r -- "warn: $1" }\n` +
      `link_whatsapp() { print 'CODE SHOWN'; [[ -e $STATE/session/creds.json ]] && print 'OLD LOGIN STILL THERE'; return 1 }\ncmd_link\n`
    const r = spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8', timeout: 60_000, env })
    return { said: r.stdout.trim().split('\n'), log: readFileSync(log, 'utf8'), seen: readFileSync(seen, 'utf8').trim() }
  }
  // the real link step, its wait for the scan run out
  const p = spawn(process.execPath, [join(REPO, 'src', 'bridge.ts'), '--pair'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  p.stdout.on('data', d => { out += d })
  const ended = new Promise(r => p.on('exit', r))
  for (let i = 0; i < 200 && !(out.includes('QR_READY') && existsSync(creds)); i++) await tick(100)
  p.kill('SIGTERM')
  await ended
  assert.ok(existsSync(creds), 'the unscanned login is on the Mac')
  const again = linkAgain()
  assert.equal(again.seen, '', 'before: a connection to WhatsApp on a login with no account, and 30 s of waiting (UNLINK_TIMEOUT)')
  assert.match(again.log, /^NOT_LINKED$/m)
  assert.deepEqual(again.said, ['CODE SHOWN', 'warn: WhatsApp is not linked'], 'and the code, on a login started afresh')
  // the other one who logs out first, uninstall (its own WhatsApp step): nothing to do on the phone when it was never linked
  const step = /^  # 1\. WhatsApp: this laptop leaves[^\n]*\n([\s\S]*?)^  # 2\. /m.exec(cli)?.[1]
  assert.ok(step, "uninstall's WhatsApp step is in bin/cli")
  const uninstall = (login: object) => {
    mkdirSync(join(state, 'session'), { recursive: true }); writeFileSync(creds, JSON.stringify(login))
    return spawnSync('/bin/zsh', ['-c', `un() {\n${step}\n}\nNODE=${shq(process.execPath)} STATE=${shq(state)} APP=${shq(app)} LOG=${shq(log)} CONF=/dev/null TITLE=Alfred DOMAIN=gui/0 LABEL_PREFIX=test.alfred\n` +
      `launchctl() { : }\ngone() { : }\nok() { print -r -- "ok: $1" }\nwarn() { print -r -- "warn: $1" }\nun\n`], { encoding: 'utf8', timeout: 60_000, env }).stdout.trim()
  }
  assert.equal(uninstall({ noiseKey: 1 }), '', 'before: "WhatsApp did not confirm the unlink (on the phone: Settings > Linked devices > Alfred > Log out)"')
  assert.equal(uninstall({ me: { id: '15550100001:7@s.whatsapp.net', name: 'Sam' } }), 'ok: WhatsApp unlinked')
  rmSync(join(state, 'session'), { recursive: true, force: true })
  // a linked login is still logged out first, so the phone keeps no stale entry; also one read from its copy
  for (const torn of [false, true]) {
    mkdirSync(join(state, 'session'), { recursive: true })
    const login = JSON.stringify({ me: { id: '15550100001:7@s.whatsapp.net', name: 'Sam' } })
    writeFileSync(creds, torn ? '{"noise' : login)
    if (torn) writeFileSync(creds + '.bak', login)
    const linked = linkAgain()
    assert.equal(linked.seen, 'connected, linked\nlogged out', torn ? 'read from its copy' : 'linked')
    assert.match(linked.log, /^UNLINKED$/m)
    assert.deepEqual(linked.said, ['CODE SHOWN', 'warn: WhatsApp is not linked'])
  }
})

test('setup again on a Mac WhatsApp logged out: the code is shown, never "WhatsApp is linked" over a login WhatsApp refuses', async () => {
  // a 0.11.5 report: whatsapp LOGGED_OUT_EARLIER, a Mac still logged out after an update. The login WhatsApp refused stays
  // on the Mac with its account in it, so a repair (what a person tries first when Alfred stops answering) called it linked.
  const state = tmp(), dir = join(state, 'session')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'creds.json'), JSON.stringify({ me: { id: '15550100001:7@s.whatsapp.net', name: 'Sam' } }))
  assert.match(setupWhatsAppStep(state), /ok: WhatsApp is linked/, 'no bridge has run yet: the login is all there is to go by')
  const first = bridgeWith({ dir: state, version: '0.11.4' })
  await first.b.connect(); open(first.socks[0]!)
  assert.match(setupWhatsAppStep(state), /ok: WhatsApp is linked/, 'connected: left as it is')
  close(first.socks[0]!, 401)
  // asked while the bridge runs, and after an update has carried the logout over
  for (const when of ['the bridge running', 'carried over by an update']) {
    const out = setupWhatsAppStep(state)
    assert.doesNotMatch(out, /WhatsApp is linked/, `${when}; before: "WhatsApp is linked" and no code, so a repair left it logged out`)
    assert.match(out, /^gone: test\.alfred\.bridge\nCODE SHOWN$/m, `${when}: the old bridge is gone before the code shows`)
    assert.match(out, /report: WHATSAPP_NOT_LINKED/, when)
    if (when === 'the bridge running') {
      await first.b.stop()
      const next = bridgeWith({ dir: state, version: '0.11.5' })
      await next.b.connect(); close(next.socks[0]!, 401)
      assert.equal(next.b.logoutCode, 'LOGGED_OUT_EARLIER')
      await next.b.stop()
    }
  }
  // scanned: linked-at is newer than the logout, also before the bridge has opened the new link: no second code
  writeFileSync(join(state, 'linked-at'), new Date(Date.now() + 1000).toISOString() + '\n')
  assert.match(setupWhatsAppStep(state), /ok: WhatsApp is linked/)
  // a link from before the logout changes nothing
  writeFileSync(join(state, 'linked-at'), '2026-12-01T10:00:00.000Z\n')
  assert.match(setupWhatsAppStep(state), /^CODE SHOWN$/m)
})

test('a logout nobody was at the Mac to see is told once more when she is back at it, also after an update; then never again', async () => {
  const dir = tmp()
  const told: string[] = []
  let here = false
  const start = (version: string) => {
    const socks: FakeSock[] = []
    const b = new Bridge({ stateDir: dir, port: 0, token: 't', history: null, version, linkedAt: () => null, logoutTellMs: 20,
      atMac: async () => ({ at: here, why: here ? 'idle 3 s' : 'the screen is locked' }),
      notifyMac: async (_t, text) => { told.push(text); return true },
      makeSocket: async () => { const s = new FakeSock(); socks.push(s); return s } })
    return { b, socks }
  }
  const first = start('0.11.4')
  await first.b.connect(); close(first.socks[0]!, 401)
  await tick(150)
  assert.equal(told.length, 1, 'at once, as before (it waits in Notification Center), and not again while nobody is there')
  await first.b.stop()
  const next = start('0.11.5')
  await next.b.connect(); close(next.socks[0]!, 401)
  assert.equal(next.b.logoutCode, 'LOGGED_OUT_EARLIER')
  await tick(150)
  assert.equal(told.length, 1, 'still nobody there: no pile of notices')
  here = true
  await tick(150)
  assert.equal(told.length, 2, 'before: noted as told the first time, on a locked screen, and never said again')
  assert.equal(told[1], told[0], 'the same words, the same next step')
  await tick(150)
  await next.b.stop()
  const later = start('0.11.6')
  await later.b.connect(); close(later.socks[0]!, 401)
  await tick(150)
  assert.equal(told.length, 2, 'told while she was at it: that is all, whatever restarts or updates come')
  // linked again, then logged out again: a new logout, told again
  await later.b.connect(); open(later.socks[1]!)
  close(later.socks[1]!, 401)
  await tick(150)
  assert.equal(told.length, 3)
  await later.b.stop()
})

// ---- never linked: told on the Mac, once ------------------------------------------------------------------------------

/** One Mac over its restarts and updates: the same state folder, a clock, whether she is at it, and every notice shown. */
function neverLinkedMac() {
  const dir = tmp(), T = Date.parse('2026-12-23T10:00:00Z')
  const mac = { dir, now: T, setupAt: T as number | null, here: true, shows: true, takes: 0, told: [] as string[], looked: 0 }
  const start = (version: string, login: 'none' | 'not scanned' | 'linked' = 'none') => {
    const socks: FakeSock[] = []
    const b = new Bridge({ stateDir: dir, port: 0, token: 't', history: null, version, linkedAt: () => null, logoutTellMs: 10,
      now: () => mac.now, setupAt: () => mac.setupAt,
      atMac: async () => { mac.looked++; return { at: mac.here, why: '' } },
      notifyMac: async (title, text) => { mac.told.push(`${title}: ${text}`); if (mac.takes) await tick(mac.takes); return mac.shows },
      makeSocket: async () => { if (login === 'not scanned') throw new AuthLost('not_linked'); const s = new FakeSock(); socks.push(s); return s } })
    return { b, socks, up: async () => { if (login === 'none') b.noLogin(); else await b.connect(); await tick(60) } } // as main() does
  }
  return { mac, start }
}
const NEVER_LINKED_NOTICE = "Alfred: Alfred isn't linked to WhatsApp yet, so it can't answer you there. Open the Claude app on this Mac and say: link Alfred's WhatsApp."

test('never linked: she is told on the Mac, once, when she is at it and not in the first hour after the setup; never again, whatever updates come', async () => {
  // one Mac's report from 0.11.3 to 0.11.7: whatsapp NEVER_LINKED, and nothing on that Mac ever said so
  for (const login of ['none', 'not scanned'] as const) { // the link skipped before any code came, or a code nobody scanned
    const { mac, start } = neverLinkedMac()
    const first = start('0.11.8', login)
    await first.up()
    assert.equal(first.b.logoutCode, 'NEVER_LINKED')
    mac.now += NEVER_LINKED_QUIET_MS - 1000
    await tick(60)
    assert.deepEqual(mac.told, [], `${login}: the first hour, the setup's last screen has just said it`)
    assert.equal(mac.looked, 0, 'and the Mac is not even looked at')
    mac.here = false
    mac.now += 2000
    await tick(60)
    assert.deepEqual(mac.told, [], `${login}: nobody at the Mac: it waits for her (a logout is told at once and again)`)
    await first.b.stop()
    const next = start('0.11.9', login) // an update while it waits
    await next.up()
    assert.deepEqual(mac.told, [])
    mac.here = true
    await tick(60)
    assert.deepEqual(mac.told, [NEVER_LINKED_NOTICE], `${login}; before: nothing, ever`)
    await tick(60)
    await next.b.stop()
    for (const version of ['0.11.9', '0.11.10', '0.12.0']) { // a restart, two updates, days later
      mac.now += 86_400_000
      const later = start(version, login)
      await later.up()
      assert.equal(later.b.logoutCode, 'NEVER_LINKED', 'our report still goes, once per release')
      await later.b.stop()
    }
    assert.equal(mac.told.length, 1, `${login}: once`)
  }
})

test('never linked, set up again or a code shown again without a scan: another hour of quiet from there; a notice that did not show is tried again at the next start', async () => {
  const { mac, start } = neverLinkedMac()
  mac.now += 5 * 3600_000
  mac.setupAt = mac.now - 60_000 // `link` a minute ago: "WhatsApp is not linked", then the bridge starts
  mac.shows = false
  const first = start('0.11.8', 'not scanned')
  await first.up()
  assert.deepEqual(mac.told, [], 'she has just been told on that screen')
  mac.now += NEVER_LINKED_QUIET_MS
  await tick(60)
  assert.equal(mac.told.length, 1, 'tried once in this run')
  await first.b.stop()
  mac.shows = true
  const next = start('0.11.8', 'not scanned')
  await next.up(); await next.b.stop()
  const later = start('0.11.8', 'not scanned')
  await later.up(); await later.b.stop()
  assert.deepEqual(mac.told, [NEVER_LINKED_NOTICE, NEVER_LINKED_NOTICE], 'shown the second time, then never again')
  // the bridge restarted (an update) in the very second it is on its way to her screen
  const slow = neverLinkedMac()
  slow.mac.now += 2 * NEVER_LINKED_QUIET_MS
  slow.mac.takes = 80
  const cut = slow.start('0.11.8')
  cut.b.noLogin()
  for (let i = 0; i < 200 && !slow.mac.told.length; i++) await tick(1)
  await cut.b.stop()
  await tick(120)
  const after = slow.start('0.11.9')
  await after.up(); await tick(120); await after.b.stop()
  assert.deepEqual(slow.mac.told, [NEVER_LINKED_NOTICE], 'once')
})

test('a linked Mac never hears "isn\'t linked yet"; linked after that notice and then logged out, it hears the logout as before', async () => {
  const { mac, start } = neverLinkedMac()
  mac.now += 2 * NEVER_LINKED_QUIET_MS
  const unlinked = start('0.11.8')
  await unlinked.up(); await unlinked.b.stop()
  assert.deepEqual(mac.told, [NEVER_LINKED_NOTICE])
  const linked = start('0.11.8', 'linked')
  await linked.up()
  // refused at its first login, before it ever opened: that is a logout, and the notice she had says nothing about it
  close(linked.socks[0]!, 401)
  await tick(60)
  assert.equal(mac.told.length, 2)
  assert.match(mac.told[1]!, /^Alfred: WhatsApp logged Alfred out, .*link Alfred's WhatsApp again\.$/)
  await linked.b.stop()
  const fine = neverLinkedMac()
  fine.mac.now += 2 * NEVER_LINKED_QUIET_MS
  const b = fine.start('0.11.8', 'linked')
  await b.up(); open(b.socks[0]!); await tick(60)
  close(b.socks[0]!, 428); cancel(b.b); await tick(60) // the internet drops
  assert.deepEqual(fine.mac.told, [])
  await b.b.stop()
  // its login folder gone (a link started again and not finished): not "never linked"
  const gone = fine.start('0.11.8')
  await gone.up()
  assert.equal(gone.b.logoutCode, 'AUTH_MISSING')
  assert.deepEqual(fine.mac.told, [])
  await gone.b.stop()
})

test('the hour starts at the end of the last setup or at the last code shown, whichever is later; an update does not start it again', async () => {
  const state = tmp(), app = tmp()
  assert.equal(setupAtFrom(state, app), null)
  assert.equal(setupAtFrom(state, ''), null, 'no install folder known (a checkout): nothing is read from wherever it runs')
  writeFileSync(join(app, 'install-state.json'), JSON.stringify({ installed: '0.11.8', installed_at: '2026-12-01T09:00:00Z', last_result: 'updated 0.11.7 -> 0.11.8', last_result_at: '2026-12-23T09:00:00Z' }))
  assert.equal(setupAtFrom(state, app), Date.parse('2026-12-01T09:00:00Z'))
  writeFileSync(join(state, 'pair.html'), '')
  utimesSync(join(state, 'pair.html'), new Date('2026-12-05T18:30:00Z'), new Date('2026-12-05T18:30:00Z'))
  assert.equal(setupAtFrom(state, app), Date.parse('2026-12-05T18:30:00Z'), 'a link tried later, not scanned')
  assert.equal(setupAtFrom(state, app, Date.parse('2026-12-04T00:00:00Z')), Date.parse('2026-12-01T09:00:00Z'), 'a time still to come (a wrong clock) is left out')
  writeFileSync(join(app, 'install-state.json'), '{"torn')
  assert.equal(setupAtFrom(state, app), Date.parse('2026-12-05T18:30:00Z'))
  // the bridge reads it itself (no setupAt given): a code shown just now holds the notice back, one from yesterday does not
  const told: string[] = []
  const run = async () => {
    const b = new Bridge({ stateDir: state, port: 0, token: 't', history: null, logoutTellMs: 10, atMac: async () => ({ at: true, why: '' }),
      notifyMac: async (_t, text) => { told.push(text); return true }, makeSocket: async () => new FakeSock() })
    b.noLogin(); await tick(60); await b.stop()
  }
  utimesSync(join(state, 'pair.html'), new Date(), new Date())
  await run()
  assert.deepEqual(told, [])
  utimesSync(join(state, 'pair.html'), new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000))
  await run()
  assert.equal(told.length, 1)
})

// ---- the setup's last screen ------------------------------------------------------------------------------------------

/** bin/cli finish_screen, run as it is, after the setup's own WhatsApp step: `linked` = the code was scanned. */
function setupEnds(linked: boolean, fancy: boolean): string {
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const step = /^  # 3\. WhatsApp\n[\s\S]*?\n  fi\n/m.exec(cli)?.[0]
  const last = /^  # 7\. What to do now\n(  finish_screen.*\n)/m.exec(cli)?.[1]
  const fin = /^finish_screen\(\) \{[\s\S]*?\n\}/m.exec(cli)?.[0]
  assert.ok(step && last && fin)
  const script = `RUN='curl -fsSL https://udayan.co/alfred/install | bash' ME='~/.alfred/current/bin/cli' TITLE=Alfred FANCY=${fancy ? 1 : 0} DOMAIN=gui/0 LABEL_PREFIX=test.alfred\n` +
    `wa_linked() { return 1 }\nlaunchctl() { : }\ngone() { : }\nlink_whatsapp() { return ${linked ? 0 : 1} }\nokline() { : }\nskipline() { : }\ndone_add() { : }\nsetup_report() { : }\n` +
    `clear_screen() { : }\nheader() { : }\nrule() { : }\nsay() { print -r -- "$*" }\nhooked() { return 0 }\nskilled() { return 0 }\nsetup_asks() { print 'Next, for the chat' }\n` +
    `${fin}\nsetup() {\n${step}${last}}\nsetup\n`
  const r = spawnSync('/bin/zsh', ['-c', script], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.stderr, '')
  return r.stdout
}

test('the setup ends without WhatsApp linked: its last screen says so and what to do, never "You\'re set up" or "Say hi"', () => {
  const screen = setupEnds(false, true)
  assert.match(screen.replace(/\s+/g, ' '), /Almost there\. WhatsApp isn't linked yet, so Alfred can't answer you\. When you have your phone, run this and scan the code: ~\/\.alfred\/current\/bin\/cli link/)
  assert.doesNotMatch(screen, /You're set up|Say hi|can now WhatsApp/, 'before: "You\'re set up. Now, on your phone: ... Say hi."')
  assert.match(screen, /Once it's linked, any Claude Code chat here can WhatsApp someone/)
  assert.deepEqual(screen.split('\n').filter(l => l.length > 80), [], 'each line fits an 80-column window')
  const log = setupEnds(false, false)
  assert.match(log, /^Done, except WhatsApp isn't linked yet, so Alfred can't answer\. When you have your phone, ask Claude to link Alfred's WhatsApp\.$/m)
  assert.doesNotMatch(log, /^Done\.|Say hi|can now WhatsApp/m)
  assert.match(log, /Next, for the chat\n$/, 'last, so the chat\'s tail of the log shows it')
  // linked: as before
  assert.match(setupEnds(true, true), /You're set up\.[\s\S]*3\. Say hi\./)
  assert.match(setupEnds(true, false), /^Done\. Now: open WhatsApp on your phone/m)
  for (const fancy of [true, false]) assert.doesNotMatch(setupEnds(true, fancy), /isn't linked|Almost there|once it's linked/i)
})
