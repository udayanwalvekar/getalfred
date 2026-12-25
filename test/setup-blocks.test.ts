// Where a brand-new person gets stuck in setup and the always-on basics (fresh-user stories, 12 Dec 2026,
// ~/Handbooks/claude-whatsapp/alfred-sync/stories.md section 3). Each test fails without its fix.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { stableNode } from '../scripts/kit-config.ts'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { ON_IT_LINE } from '../src/bridge.ts'
import { type Spell, CCD_GRACE_MS, RETRY_LOGIN_MS, RETRY_REASON, blockedLine, readBlocked, resetAt, resetsText, retried, retryDue, sessionChat, stepBlocked, stillLine } from '../src/lib/claude-blocked.ts'
import { AT_MAC_IDLE_S, AWAKE_OFF, AWAKE_ON, AWAY_FOR_LOGINS, KEEP_AWAKE_FILE, KeepAwake, OPEN_WHATSAPP_FILE, awakeWords, loggedOutNote, openWhatsAppOnce, parseConsole, parseIdle, readSwitch, writeSwitch } from '../src/lib/mac.ts'
import { VOICE_NOT_READY, VOICE_READY } from '../src/lib/transcribe.ts'
import { type WatchInput, decideWatch, emptyState } from '../src/lib/watchdog.ts'
import { type BrowserControl } from '../src/lib/browser-control.ts'
import { readProduct } from '../src/lib/product.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const M = 60_000
const T0 = Date.UTC(2026, 11, 12, 10, 0, 0)
const iso = (ms: number) => new Date(ms).toISOString()
const line = (o: object) => JSON.stringify(o)
const limitLine = (ms: number, text = "You've hit your session limit · resets 3:45pm (Asia/Calcutta)") =>
  line({ type: 'assistant', timestamp: iso(ms), isApiErrorMessage: true, error: 'rate_limit', apiError: 'usage_limit_reached', message: { model: '<synthetic>', content: [{ type: 'text', text }] } })
const loginLine = (ms: number) =>
  line({ type: 'assistant', timestamp: iso(ms), isApiErrorMessage: true, error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Login expired · Please run /login' }] } })
const answer = (ms: number) => line({ type: 'assistant', timestamp: iso(ms), message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] } })
const his = (ms: number) => line({ type: 'user', timestamp: iso(ms), message: { content: 'hey' } })
const say = (sock: any, id: string, text: string) => sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, text)] })
const texts = (sock: any): string[] => sock.toSelf().map((m: any) => String(m.content.text).replace(/^⚛️ /, ''))

// ---------------------------------------------------------------------------------------------------- FB-4, FB-5

test('FB-4/FB-5: the session\'s own chat file says when Claude refuses (limit with its reset time, lapsed login), and a real answer ends it', () => {
  const since = T0
  assert.deepEqual(readBlocked([his(T0 + 1000), limitLine(T0 + 2000)].join('\n'), since), { state: 'blocked', kind: 'limit', resets: '3:45pm', at: T0 + 2000 })
  assert.deepEqual(readBlocked([his(T0 + 1000), loginLine(T0 + 2000)].join('\n'), since), { state: 'blocked', kind: 'login', resets: null, at: T0 + 2000, why: 'EXPIRED' })
  assert.deepEqual(readBlocked([limitLine(T0 + 1000), answer(T0 + 5000)].join('\n'), since), { state: 'answered', at: T0 + 5000 })
  // only since this session started: an old limit carried over is not today's
  assert.deepEqual(readBlocked(limitLine(T0 - 1000), since), { state: 'quiet' })
  // a helper's (sidechain) error is not the session's
  assert.deepEqual(readBlocked(line({ ...JSON.parse(loginLine(T0 + 1)), isSidechain: true }), since), { state: 'quiet' })
  // Claude Code's other limit wording
  assert.equal(resetsText("You've hit your weekly limit · resets Dec 7 at 9:30am (Asia/Calcutta)"), 'Dec 7 at 9:30am')
  assert.equal(resetsText("You've hit your limit"), null)
})

test('FB-4: the reset time is read in this Mac\'s time; a time that passed today is tomorrow\'s; a bare number is not a time', () => {
  const now = new Date(2026, 11, 12, 16, 0).getTime() // 4 pm local
  assert.equal(resetAt('3:45pm', now), new Date(2026, 11, 13, 15, 45).getTime())
  assert.equal(resetAt('9pm', now), new Date(2026, 11, 12, 21, 0).getTime())
  assert.equal(resetAt('Dec 14 at 12am', now), new Date(2026, 11, 14, 0, 0).getTime())
  assert.equal(resetAt('21:30', now), new Date(2026, 11, 12, 21, 30).getTime())
  assert.equal(resetAt('7', now), null)
  assert.equal(resetAt(null, now), null)
})

test('FB-4/FB-5: told once per spell; the waiting messages go to a fresh session after the reset (a login: at once, quietly, then every half hour); a real answer clears it', () => {
  const blocked = (kind: 'limit' | 'login', resets: string | null = null, at = T0) => ({ state: 'blocked' as const, kind, resets, at })
  // limit: told at once, with the reset time
  let r = stepBlocked({ now: T0, seen: blocked('limit', '11:00am'), prev: null, waiting: true, busy: false, viaCcd: false })
  assert.deepEqual(r.tell, { kind: 'limit', resets: '11:00am', waiting: true })
  assert.equal(r.retry, null, 'not before the reset')
  // the next tick: nothing new to say
  r = stepBlocked({ now: T0 + 20_000, seen: blocked('limit', '11:00am'), prev: r.spell, waiting: true, busy: false, viaCcd: false })
  assert.equal(r.tell, null)
  // a fresh session (after a retry) has said nothing yet: the spell stays, nothing is said
  const quietR = stepBlocked({ now: T0 + 30_000, seen: { state: 'quiet' }, prev: r.spell, waiting: true, busy: false, viaCcd: false })
  assert.equal(quietR.tell, null); assert.equal(quietR.clear, false); assert.ok(quietR.spell)
  // after the reset time (11:00 in this Mac's time, a minute's margin): what waited goes to a fresh session
  const after = resetAt('11:00am', T0)! + 61_000
  r = stepBlocked({ now: after, seen: blocked('limit', '11:00am'), prev: r.spell, waiting: true, busy: false, viaCcd: false })
  assert.match(r.retry ?? '', /limit should have reset/)
  assert.ok(r.retry!.startsWith(RETRY_REASON), 'the hand-over then includes what was handed over before')
  // the watchdog could not restart then (a restart a minute ago, a hand-over still owed): asked again next tick, not tomorrow
  const skipped = stepBlocked({ now: after + 20_000, seen: blocked('limit', '11:00am'), prev: r.spell, waiting: true, busy: false, viaCcd: false })
  assert.ok(skipped.retry, 'a skipped restart is tried again at once')
  // it did restart: the next one only after the next refusal says so, and never within 5 minutes
  const done = retried(r.spell!, after + 20_000)
  assert.equal(stepBlocked({ now: after + 60_000, seen: { state: 'quiet' }, prev: done, waiting: true, busy: false, viaCcd: false }).retry, null)
  // nothing waiting, or the session busy: no retry
  assert.equal(stepBlocked({ now: after, seen: blocked('limit', '11:00am'), prev: r.spell, waiting: false, busy: false, viaCcd: false }).retry, null)
  assert.equal(stepBlocked({ now: after, seen: blocked('limit', '11:00am'), prev: r.spell, waiting: true, busy: true, viaCcd: false }).retry, null)
  // a real answer: the spell ends
  const end = stepBlocked({ now: after + M, seen: { state: 'answered', at: after + M }, prev: r.spell, waiting: false, busy: false, viaCcd: false })
  assert.equal(end.clear, true); assert.equal(end.spell, null)
  // a lapsed login: a fresh session at once, nothing said (it may have been renewed on the Mac: claude-login.test.ts);
  // told when the fresh one is refused too; then retried every half hour
  let l = stepBlocked({ now: T0, seen: blocked('login'), prev: null, waiting: true, busy: false, viaCcd: false })
  assert.equal(l.tell, null)
  assert.ok(l.retry)
  l = stepBlocked({ now: T0 + M, seen: blocked('login', null, T0 + M), prev: retried(l.spell!, T0 + 30_000), waiting: true, busy: false, viaCcd: false })
  assert.deepEqual(l.tell, { kind: 'login', resets: null, waiting: true })
  const refusedAgain = T0 + M
  l = stepBlocked({ now: refusedAgain + RETRY_LOGIN_MS - 1000, seen: blocked('login', null, refusedAgain), prev: l.spell, waiting: true, busy: false, viaCcd: false })
  assert.equal(l.retry, null)
  l = stepBlocked({ now: refusedAgain + RETRY_LOGIN_MS, seen: blocked('login', null, refusedAgain), prev: l.spell, waiting: true, busy: false, viaCcd: false })
  assert.ok(l.retry)
  // ... or at once when "fix Alfred's sign-in" found Claude answering (claude-check)
  const toldSpell = { ...retried(stepBlocked({ now: T0, seen: blocked('login'), prev: null, waiting: true, busy: false, viaCcd: false }).spell!, T0), told: ['login|'] }
  assert.equal(stepBlocked({ now: T0 + 2 * M, seen: blocked('login'), prev: toldSpell, waiting: true, busy: false, viaCcd: false }).retry, null)
  assert.ok(stepBlocked({ now: T0 + 2 * M, seen: blocked('login'), prev: toldSpell, waiting: true, busy: false, viaCcd: false, retryNow: true }).retry)
  // a limit with no readable time: every 30 minutes
  const u = stepBlocked({ now: T0, seen: blocked('limit'), prev: null, waiting: true, busy: false, viaCcd: false })
  assert.equal(stepBlocked({ now: T0 + 29 * M, seen: blocked('limit'), prev: u.spell, waiting: true, busy: false, viaCcd: false }).retry, null)
  assert.ok(stepBlocked({ now: T0 + 30 * M, seen: blocked('limit'), prev: u.spell, waiting: true, busy: false, viaCcd: false }).retry)
  // a reset time already behind the refusal (a stale date): every 30 minutes, never a restart every tick
  const at = new Date(2026, 11, 12, 10, 0).getTime()
  const stale = stepBlocked({ now: at, seen: blocked('limit', 'Dec 12 at 9:30am', at), prev: null, waiting: true, busy: false, viaCcd: false }).spell!
  assert.equal(retryDue(stale), at + 30 * M)
  // the limit moves on (a session limit became a weekly one): she hears the new time once; a repeat is never told
  let w = stepBlocked({ now: T0, seen: blocked('limit', '3:45pm'), prev: null, waiting: true, busy: false, viaCcd: false })
  w = stepBlocked({ now: T0 + M, seen: blocked('limit', 'Dec 14 at 9am', T0 + M), prev: w.spell, waiting: true, busy: false, viaCcd: false })
  assert.deepEqual(w.tell, { kind: 'limit', resets: 'Dec 14 at 9am', waiting: true })
  assert.equal(stepBlocked({ now: T0 + 2 * M, seen: blocked('limit', 'Dec 14 at 9am', T0 + M), prev: w.spell, waiting: true, busy: false, viaCcd: false }).tell, null)
})

test('FB-4: a session ccd started gets its chance to move to another account first; she is told only if the limit outlasts it', () => {
  let r = stepBlocked({ now: T0, seen: { state: 'blocked', kind: 'limit', resets: null, at: T0 }, prev: null, waiting: true, busy: false, viaCcd: true })
  assert.equal(r.tell, null)
  // ccd restarted it on another account, which is full too: still a spell, now old enough
  r = stepBlocked({ now: T0 + CCD_GRACE_MS, seen: { state: 'blocked', kind: 'limit', resets: null, at: T0 + CCD_GRACE_MS - 5000 }, prev: r.spell, waiting: true, busy: false, viaCcd: true })
  assert.deepEqual(r.tell, { kind: 'limit', resets: null, waiting: true })
  // nothing of hers waiting (the morning brief ran into it): the line doesn't promise an answer
  assert.equal(blockedLine('limit', '9:00am', false), 'Your Claude plan has hit its usage limit until 9:00am. Anything you send waits till then.')
  // a lapsed login gets no ccd minutes: a fresh session at once (ccd passes that account over), and she is told as soon
  // as that one is refused too
  const lc = stepBlocked({ now: T0, seen: { state: 'blocked', kind: 'login', resets: null, at: T0 }, prev: null, waiting: true, busy: false, viaCcd: true })
  assert.ok(lc.retry)
  assert.ok(stepBlocked({ now: T0 + M, seen: { state: 'blocked', kind: 'login', resets: null, at: T0 + M }, prev: retried(lc.spell!, T0 + 20_000), waiting: true, busy: false, viaCcd: true }).tell)
})

test('FB-4: the watchdog restarts the session for a retry (nothing said), and never while it works', () => {
  const inp = (over: Partial<WatchInput> = {}): WatchInput => ({
    now: T0, health: { status: 'connected', statusSinceMs: T0 - 3600_000, sendTimeoutsInARow: 0 },
    queue: { queued: 5, lastHisMessageAt: T0 - M, lastReplyAt: T0 - 10 * M, unanswered: [{ seq: 5, at: T0 - M, id: 'X5', text: 'hey' }], oldestUndeliveredAt: null },
    channelCursor: 5, session: { running: true, startedAt: T0 - 3600_000, busy: null, claudeArgs: null },
    heartbeat: { pid: 1, at: T0 - 1000 }, channelInSession: true, unansweredSeen: true, intended: null, rollover: null, ...over,
  })
  const r = decideWatch(inp({ retryBlocked: 'the Claude plan limit should have reset: handing over what waited' }), emptyState())
  assert.equal(r.action.do, 'restart_session')
  assert.equal(r.state.owed?.tell, false, 'no "was stuck" line: she was told about the limit already')
  assert.equal(decideWatch(inp({ retryBlocked: 'x', session: { running: true, startedAt: T0 - 3600_000, busy: 'turn running', claudeArgs: null } }), emptyState()).action.do, 'none')
})

test('FB-4/FB-5: every session notes its chat id (ccd or not), so the watchdog reads that session\'s own file', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'session-chat.json'), JSON.stringify({ sessionId: '0f8e2a3c-1111-4222-8333-9a4b5c6d7e8f', at: T0 + 2000 }))
  assert.equal(sessionChat(dir, T0), '0f8e2a3c-1111-4222-8333-9a4b5c6d7e8f')
  assert.equal(sessionChat(dir, T0 + 60_000), null, 'a note from an older session is not this one\'s')
  const run = readFileSync(new URL('../scripts/run-session.sh', import.meta.url), 'utf8')
  assert.match(run, /note_chat \$\{ccd_parts\[3\]\}\n  exec \$\{ccd_parts\[1\]\} \$args --session-id \$\{ccd_parts\[3\]\}/)
  assert.match(run, /note_chat \$chat_id\n  exec \$CLAUDE \$args --session-id \$chat_id/)
})

test('FB-4/FB-5: the bridge says the one line, then "still" (at most every 10 minutes) instead of "On it." and silence; a real answer ends it', async () => {
  const s = { turn: false as boolean | null }
  const b = await startBridge({ deps: {
    timings: { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 5000, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 30, verdictWaitMs: 300, talkGapMs: 0 },
    turnRunning: async () => s.turn, talk: async () => null, // the talker is down too (same plan)
  } })
  try {
    const r = await b.http('POST', '/claude-blocked', { kind: 'limit', resets: '3:45pm' })
    assert.equal(r.status, 200); assert.equal(r.body.told, true)
    assert.deepEqual(texts(b.sock), [blockedLine('limit', '3:45pm')])
    assert.match(texts(b.sock)[0]!, /^Your Claude plan has hit its usage limit until 3:45pm\. I'll answer what you sent once it resets\.$/)
    // a new message: no "On it.", and the still line only after 10 minutes have passed since the last line
    say(b.sock, 'L1', 'find me a flight to goa')
    s.turn = true
    await tick(400)
    assert.deepEqual(texts(b.sock), [blockedLine('limit', '3:45pm')], 'the spell line was just said: nothing more, never "On it."')
    assert.ok(!texts(b.sock).includes(ON_IT_LINE))
    // ten minutes later (the bridge's own clock for this line): one still line
    const spellFile = join(b.dir, 'claude-blocked.json')
    const sp = JSON.parse(readFileSync(spellFile, 'utf8')); sp.stillAt = Date.now() - 11 * M; writeFileSync(spellFile, JSON.stringify(sp))
    ;(b.bridge as any).spell.stillAt = sp.stillAt
    say(b.sock, 'L2', 'and hotels too')
    await until(() => texts(b.sock).length >= 2)
    await tick(300)
    assert.deepEqual(texts(b.sock).slice(1), [stillLine('limit', '3:45pm')])
    // it answers again: the spell ends, and nothing more is said for it
    assert.equal((await b.http('POST', '/claude-blocked', { kind: null })).body.told, false)
    assert.equal(existsSync(spellFile) && JSON.parse(readFileSync(spellFile, 'utf8')), null)
    assert.equal((b.bridge as any).spell, null)
    say(b.sock, 'L3', 'what about trains')
    await tick(400)
    assert.ok(!texts(b.sock).slice(2).some(t => t.startsWith('Still')), JSON.stringify(texts(b.sock)))
    // a lapsed login: her next step, in one line
    await b.http('POST', '/claude-blocked', { kind: 'login' })
    assert.equal(texts(b.sock).at(-1), `Claude needs you to sign in again on your Mac. At your Mac, open the Claude app and say: fix ${readProduct().title}'s sign-in. I'll answer what you sent once you have.`)
    assert.equal((await b.http('POST', '/claude-blocked', { kind: 'nonsense' })).status, 400)
    // the watchdog asked again (it gave up waiting on a slow send): never said twice
    const n = texts(b.sock).length
    assert.equal((await b.http('POST', '/claude-blocked', { kind: 'login' })).body.told, false)
    assert.equal(texts(b.sock).length, n)
  } finally { await b.bridge.stop() }
})

test('FB-4: the spell survives a bridge restart (no "On it." after one)', async () => {
  const dir = tmp()
  const a = await startBridge({ dir })
  await a.http('POST', '/claude-blocked', { kind: 'login' })
  await a.bridge.stop()
  const b = await startBridge({ dir })
  try { assert.equal((b.bridge as any).spell?.kind, 'login') } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- FB-19

const IOREG_ROOT = (o: { uid: number; console: boolean; locked?: boolean }) =>
  `+-o Root  <class IORegistryEntry>\n  {\n    "IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=${o.console ? 'Yes' : 'No'},"kSCSecuritySessionID"=100022,"kCGSSessionIDKey"=257,${o.locked ? '"CGSSessionScreenIsLocked"=Yes,' : ''}"kCGSSessionUserIDKey"=${o.uid}},{"kCGSSessionOnConsoleKey"=No,"kCGSSessionUserIDKey"=502})\n  }`

test('FB-19: "at the Mac" = her login on the screen, unlocked, used in the last five minutes (read from ioreg, nothing shown)', () => {
  assert.equal(parseIdle('  |   "HIDIdleTime" = 15435095775208'), 15435)
  assert.equal(parseIdle('nothing'), null)
  assert.deepEqual(parseConsole(IOREG_ROOT({ uid: 501, console: true }), 501), { onConsole: true, locked: false })
  assert.deepEqual(parseConsole(IOREG_ROOT({ uid: 501, console: true, locked: true }), 501), { onConsole: true, locked: true })
  assert.deepEqual(parseConsole(IOREG_ROOT({ uid: 501, console: false }), 501), { onConsole: false, locked: false })
  assert.equal(parseConsole(IOREG_ROOT({ uid: 501, console: true }), 503), null)
  assert.equal(AT_MAC_IDLE_S, 300)
})

function browserStandIn() {
  const calls: string[] = []
  const ctl: BrowserControl = {
    available: () => true, running: async () => true, ready: async () => true, hasChromeLogins: () => true, imported: () => false,
    importLogins: async () => { calls.push('import'); return { ok: true, sites: 3, copied: 12, bankingSkipped: 1 } },
    forget: async () => ({ ok: true, sites: 0 }),
    signIn: async url => { calls.push(`signIn ${url}`); return { ok: true } },
  }
  return { calls, ctl }
}

test('FB-19: "copy my logins" from the phone while she is away opens no keychain prompt; at the Mac it does', async () => {
  let here = false
  const br = browserStandIn()
  const b = await startBridge({ deps: { browser: br.ctl, atMac: async () => ({ at: here, why: here ? 'idle 3 s' : 'idle 40 min' }) } })
  try {
    say(b.sock, 'C1', 'copy my logins')
    await until(() => texts(b.sock).length >= 1)
    await tick(100)
    assert.deepEqual(br.calls, [], 'nothing opened on an empty screen')
    assert.deepEqual(texts(b.sock), [AWAY_FOR_LOGINS])
    here = true
    say(b.sock, 'C2', 'copy my logins')
    await until(() => br.calls.length > 0)
    assert.deepEqual(br.calls, ['import'])
  } finally { await b.bridge.stop() }
})

test('FB-19: the session\'s sign-in window waits for her to be at the Mac (409 with what to tell her)', async () => {
  const br = browserStandIn()
  const b = await startBridge({ deps: { browser: br.ctl, atMac: async () => ({ at: false, why: 'the screen is locked' }) } })
  try {
    const r = await b.http('POST', '/browser/signin', { url: 'https://www.linkedin.com/login' })
    assert.equal(r.status, 409)
    assert.match(r.body.error, /isn't at his Mac right now \(the screen is locked\)/)
    assert.match(r.body.error, /"Signing in needs you at your Mac\. When you're at it, unlocked, touch the keyboard, then say sign me in to www\.linkedin\.com\."/)
    assert.deepEqual(br.calls, [])
    assert.deepEqual(texts(b.sock), [])
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- FB-21

test('FB-21: WhatsApp logs this Mac out: one notification on the Mac with the next step, once per logout', async () => {
  const notes: string[] = []
  const b = await startBridge({ deps: { notifyMac: async (t, x) => { notes.push(`${t}: ${x}`); return true } } })
  try {
    const out = { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }
    b.sock.emit('connection.update', out)
    await until(() => notes.length > 0)
    const title = readProduct().title
    assert.deepEqual(notes, [`${title}: ${loggedOutNote(title)}`])
    assert.match(notes[0]!, /Open the Claude app on this Mac and say: link .+'s WhatsApp again\./)
    b.sock.emit('connection.update', out)
    await tick(100)
    assert.equal(notes.length, 1, 'never twice for the same logout')
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- FR-7

test('FR-7: a voice note before voice notes are ready: she is told to type it (once per half hour), and hears when they work', async () => {
  let ready = false
  const b = await startBridge({ deps: { voiceReady: () => (ready ? { ready: true } : { ready: false, why: 'downloading' }) } })
  try {
    const voice = (id: string) => b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, '', { message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: 3 } } })] })
    voice('V1')
    await until(() => texts(b.sock).length >= 1)
    assert.deepEqual(texts(b.sock), [VOICE_NOT_READY('downloading')])
    const ev = (await b.http('GET', '/events?after=0&wait=0')).body.events.at(-1)
    assert.match(String(ev?.payload?.mediaError ?? ''), /already told him/)
    voice('V2')
    await tick(300)
    assert.equal(texts(b.sock).length, 1, 'not again within half an hour')
    ready = true
    b.sock.emit('connection.update', { connection: 'open' }) // the voice setup restarts the bridge when it is done
    await until(() => texts(b.sock).length >= 2)
    assert.equal(texts(b.sock).at(-1), VOICE_READY)
    b.sock.emit('connection.update', { connection: 'open' })
    await tick(100)
    assert.equal(texts(b.sock).length, 2, 'said once')
  } finally { await b.bridge.stop() }
  assert.match(VOICE_NOT_READY('no-homebrew'), /need Homebrew/)
  // an install from before the voice setup noted anything: not "still getting ready" forever, but what to do
  const { voiceReady } = await import('../src/lib/transcribe.ts')
  const dir = tmp()
  const v0 = voiceReady(dir)
  if (!v0.ready) {
    assert.equal(v0.why, 'not-set-up')
    assert.match(VOICE_NOT_READY(v0.why), /aren't set up on this Mac yet\. Type it for now\. At your Mac, ask Claude: set up .+'s voice notes\./)
    writeFileSync(join(dir, 'voice-setup.json'), JSON.stringify({ ok: false, why: 'running', at: new Date().toISOString() }))
    assert.equal(voiceReady(dir).why, 'downloading')
    writeFileSync(join(dir, 'voice-setup.json'), JSON.stringify({ ok: false, why: 'running', at: new Date(Date.now() - 4 * 3600_000).toISOString() }))
    assert.equal(voiceReady(dir).why, 'download', 'a setup that stopped half-way')
  }
})

// ---------------------------------------------------------------------------------------------------- FB-3, FR-17

test('FB-3: "keep my Mac awake" holds it awake while plugged in (no password), "let my Mac sleep" lets go; settings says which', async () => {
  const syncs: boolean[] = []
  const b = await startBridge({ deps: { keepAwake: { sync: () => { const on = readSwitch(b.dir, KEEP_AWAKE_FILE).on; syncs.push(on); return on } } } })
  try {
    say(b.sock, 'K1', 'Keep my Mac awake')
    await until(() => texts(b.sock).length >= 1)
    assert.deepEqual(texts(b.sock), [AWAKE_ON]); assert.deepEqual(syncs, [true])
    say(b.sock, 'K2', 'settings')
    await until(() => texts(b.sock).length >= 2)
    assert.match(texts(b.sock)[1]!, /Your Mac stays awake while it is plugged in\. Say let my Mac sleep to stop that\./)
    say(b.sock, 'K3', 'let my laptop sleep')
    await until(() => texts(b.sock).length >= 3)
    assert.equal(texts(b.sock)[2], AWAKE_OFF); assert.deepEqual(syncs, [true, false])
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'message').length, 0, 'none of it reached the session')
  } finally { await b.bridge.stop() }
  assert.equal(awakeWords('keep it short'), null)
  assert.equal(awakeWords('keep the laptop awake please'), 'on')
  assert.equal(awakeWords('stop keeping my mac awake'), 'off')
})

test('FB-3: the holder is caffeinate -s tied to the bridge\'s life, started and stopped to match the switch', () => {
  const dir = tmp()
  const started: string[][] = []
  let killed = 0
  const fake = ((cmd: string, args: string[]) => { started.push([cmd, ...args]); const e: any = new EventEmitter(); e.exitCode = null; e.kill = () => { killed++; e.exitCode = 0 }; return e }) as any
  const k = new KeepAwake({ stateDir: dir, spawnFn: fake, pid: 4242 })
  assert.equal(k.sync(), false); assert.deepEqual(started, [])
  writeSwitch(dir, KEEP_AWAKE_FILE, { on: true })
  assert.equal(k.sync(), true); assert.equal(k.sync(), true)
  assert.deepEqual(started, [['/usr/bin/caffeinate', '-s', '-w', '4242']], 'once, -s = only on AC power, -w = ends with the bridge')
  writeSwitch(dir, KEEP_AWAKE_FILE, { on: false })
  assert.equal(k.sync(), false); assert.equal(killed, 1)
})

test('FR-17: WhatsApp for Mac opens hidden once after each Mac start, only on her yes, never over a running one', async () => {
  const dir = tmp()
  const app = join(tmp(), 'WhatsApp.app'); mkdirSync(app)
  const opened: string[] = []
  const o = (boot: number, running = false) => ({ app, boot: async () => boot, running: async () => running, open: async (a: string) => { opened.push(a); return true } })
  assert.equal(await openWhatsAppOnce(dir, o(100)), 'off')
  writeSwitch(dir, OPEN_WHATSAPP_FILE, { on: true })
  assert.equal(await openWhatsAppOnce(dir, { ...o(100), app: join(tmp(), 'none.app') }), 'no-app')
  assert.equal(await openWhatsAppOnce(dir, o(100)), 'opened')
  assert.equal(await openWhatsAppOnce(dir, o(100)), 'done-this-boot', 'a bridge restart the same day: she may have quit it on purpose')
  assert.equal(await openWhatsAppOnce(dir, o(200, true)), 'running')
  assert.deepEqual(opened, [app])
  assert.equal(readSwitch(dir, OPEN_WHATSAPP_FILE).boot, 200)
})

// ---------------------------------------------------------------------------------------------------- FB-23

test('FB-23: with no Apple command line tools, the session\'s git and python3 fail at once instead of opening Apple\'s window', () => {
  const run = readFileSync(new URL('../scripts/run-session.sh', import.meta.url), 'utf8')
  assert.ok(/if ! \$\{CLAUDE_WA_XCODE_SELECT:-\/usr\/bin\/xcode-select\} -p >\/dev\/null 2>&1; then[^\n]*\n  export DEVELOPER_DIR=\/nonexistent/.test(run), 'DEVELOPER_DIR guard')
})

export type { Spell }

// ---------------------------------------------------------------------------------------------------- setup (bin/cli, bin/alfred, SETUP.md)

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const P = readProduct()
const UP = P.name.toUpperCase().replace(/-/g, '_')
const NODE_DIR = process.execPath.replace(/\/node$/, '')

/** A throwaway Mac for the real bin/cli: everything inside the sandbox, a stand-in WhatsApp, no terminal. */
function sandbox(more: NodeJS.ProcessEnv = {}) {
  const sb = realpathSync(tmp())
  const home = join(sb, 'home'), app = join(home, `.${P.name}`), tools = join(sb, 'tools')
  mkdirSync(home, { recursive: true }); mkdirSync(tools)
  const env: NodeJS.ProcessEnv = {
    PATH: `${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, [`${UP}_HOME`]: app, [`${UP}_SANDBOX`]: sb,
    [`${UP}_LABEL_PREFIX`]: `local.${P.name}-sbx-d${process.pid}`, [`${UP}_PORT`]: '4697', [`${UP}_TMUX`]: `${P.name}-sbx-d`,
    [`${UP}_STANDIN`]: '1', [`${UP}_PLAIN`]: '1', [`${UP}_TOOL_DIRS`]: tools, ...more,
  }
  const cli = (...args: string[]) => spawnSync('/bin/zsh', [join(REPO, 'bin', 'cli'), ...args], { env, encoding: 'utf8', timeout: 60_000 })
  return { sb, home, app, tools, env, cli }
}

test('SB-4: a Mac older than macOS 13.5 hears it first, and nothing is installed', () => {
  const s = sandbox({ [`${UP}_MACOS`]: '13.4.1' })
  s.env[`${UP}_PROBLEM_URL`] = `file:${join(s.sb, 'reports.jsonl')}`
  const r = s.cli('install')
  assert.equal(r.status, 1)
  // before the welcome has said what Alfred sends, nothing goes (fresh review, 18 Dec 2026)
  assert.ok(!existsSync(join(s.sb, 'reports.jsonl')), 'no report before the welcome')
  assert.match(r.stdout, /error: This Mac has macOS 13\.4\.1\. .+ needs macOS 13\.5 or newer\./)
  assert.match(r.stdout, /Update macOS \(System Settings > General > Software Update\), then run the same line again\. Nothing was installed\./)
  assert.ok(!existsSync(s.app), 'nothing written')
  // the npm launcher says it before it copies anything
  const pkg = launcherPackage()
  const l = spawnSync('/bin/zsh', [join(pkg, 'bin', 'alfred')], { env: { PATH: '/usr/bin:/bin', HOME: s.home, [`${UP}_MACOS`]: '12.7' }, encoding: 'utf8' })
  assert.equal(l.status, 1)
  assert.match(l.stdout, /This Mac has macOS 12\.7\. .+ needs macOS 13\.5 or newer/)
  assert.ok(!existsSync(s.app))
})

test('SB-2: not an administrator and no tmux: said before anything installs, with the one thing an administrator does', () => {
  const s = sandbox({ [`${UP}_MACOS`]: '26.1', [`${UP}_ADMIN`]: '0' })
  s.env[`${UP}_PROBLEM_URL`] = `file:${join(s.sb, 'reports.jsonl')}`
  const r = s.cli('install')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(readFileSync(join(s.sb, 'reports.jsonl'), 'utf8'), /^\{"version":"[\d.]+","from":"[\d.]+","step":"setup","macos":"26\.1","chip":"(arm64|x64)","node":"","error":"","code":"ADMIN","at":""\}\n$/)
  // where the setup stopped reaches the Alfred team (18 Dec 2026: "how can other devices send us anon errors?"): the
  // fixed shape, nothing of the person's; run again, the same stop of the same version is not told twice
  s.cli('install')
  assert.equal(readFileSync(join(s.sb, 'reports.jsonl'), 'utf8').trim().split('\n').length, 1)
  assert.match(r.stdout, /error: This Mac account isn't an administrator, and .+ needs one tool \(tmux\) that only an administrator can add\./)
  assert.match(r.stdout, /Ask whoever manages this Mac to install Homebrew \(brew\.sh\) and then run: brew install tmux\. After that, run the same line again: nothing else needs a password\./)
  assert.ok(!existsSync(join(s.app, 'node')) && !existsSync(join(s.app, 'current')), 'nothing installed')
})

/** The setup in a real terminal on a Mac with no Homebrew, whose installer is `installer` (a script; null = it can't be
 *  fetched). `tools`: its Homebrew folder's bin. What she sees from the Homebrew line on, and what was reported. */
function homebrewStep(installer: string | null, o: { appleTools?: boolean; press?: string; after?: RegExp; s?: ReturnType<typeof sandbox> } = {}) {
  const s = o.s ?? sandbox({ [`${UP}_MACOS`]: '26.1', [`${UP}_ADMIN`]: '1', TERM: 'xterm-256color' })
  delete s.env[`${UP}_PLAIN`]
  const from = join(s.sb, 'install.sh'), bin = join(s.sb, 'bin'), sent = join(s.sb, 'reports.jsonl')
  rmSync(from, { force: true })
  if (installer != null) writeFileSync(from, installer.replaceAll('BREW_BIN', s.tools))
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'xcode-select'), `#!/bin/sh\nexit ${o.appleTools === false ? 2 : 0}\n`, { mode: 0o755 })
  const env = { ...s.env, PATH: `${bin}:${s.env.PATH}`, [`${UP}_BREW_INSTALLER`]: `file://${from}`, [`${UP}_PROBLEM_URL`]: `file:${sent}`, NO_COLOR: '1' }
  // Enter at the welcome, then the person's key once `after` shows
  const keys = `expect -re {Press Enter to set it up}\nsend "\\r"\n${o.after ? `expect -re {${o.after.source}}\nsend -- "${o.press}"\n` : ''}`
  const run = join(s.sb, 'run.exp')
  writeFileSync(run, `set timeout 50\nset stty_init "rows 50 columns 80"\nspawn -noecho /bin/zsh ${join(REPO, 'bin', 'cli')} install\n${keys}expect {\n  timeout { exec kill -9 [exp_pid]; exit 124 }\n  eof\n}\nexit [lindex [wait] 3]\n`)
  const r = spawnSync('/usr/bin/expect', ['-f', run], { env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' })
  const out = r.stdout.replace(/\r/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
  assert.deepEqual(out.split('\n').filter(l => l.length > 80), [], 'each line fits an 80-column window')
  const codes = existsSync(sent) ? readFileSync(sent, 'utf8').trim().split('\n').map(l => JSON.parse(l).code as string) : []
  return { s, code: r.status, said: out.slice(out.indexOf('Homebrew is missing')), codes, sent }
}
const FOLDERS = 'mkdir -p BREW_BIN/../Cellar\n' // the first thing Homebrew's installer puts on the Mac

test('Homebrew\'s installer did not download: said as that, with what to do; never taken for an install that went well', () => {
  // a report, 22 Dec 2026: setup HOMEBREW. `bash -c "$(curl ...)"` ran the empty download as a script that ends well
  const page = '<!doctype html><title>Sign in to this Wi-Fi</title>'
  for (const [what, installer] of [['no internet', null], ['an empty file', ''], ["a Wi-Fi's sign-in page", page]] as const) {
    const r = homebrewStep(installer)
    assert.equal(r.code, 1, what)
    assert.match(r.said, /✗  Homebrew's installer did not download\n     Check the internet connection, then run the same line again\.\n     Nothing was installed\.\n$/, `${what}; before: "Homebrew did not install" and nothing else`)
    assert.deepEqual(r.codes, ['HOMEBREW_DOWNLOAD'], what)
  }
})

test('each way Homebrew can stop has its own next step on the screen and its own word in the report', () => {
  const stops: [string, string, { appleTools?: boolean }, RegExp, string][] = [
    ['stopped at the password or at "press Return"', '#!/bin/bash\necho "==> Checking for sudo access"\nexit 1\n', { appleTools: false },
      /✗  Homebrew stopped before it installed anything\n     Its last lines above say why\. Nothing shows while you type a password\.\n     Run the same line to try again\.\n$/, 'HOMEBREW_NOT_STARTED'],
    ["Apple's tools did not go in", `#!/bin/bash\n${FOLDERS}echo "Command Line Tools installation failed"\nexit 1\n`, { appleTools: false },
      /✗  Homebrew stopped: Apple's command line tools aren't on this Mac\n     Run xcode-select --install and click Install in Apple's window\. It needs\n     about 19 GB free\. When it's done, run the same line again\.\n$/, 'HOMEBREW_APPLE_TOOLS'],
    ['stopped halfway', `#!/bin/bash\n${FOLDERS}echo "Failed during: git fetch"\nexit 1\n`, {},
      /Failed during: git fetch\n\n  ✗  Homebrew stopped partway\n     Its last lines above say why\.\n     Run the same line again: it goes on from there\.\n$/, 'HOMEBREW_UNFINISHED'],
    ['ended well with no brew', '#!/bin/bash\nexit 0\n', {},
      /✗  Homebrew's installer finished, but Homebrew isn't on this Mac\n     Install it from https:\/\/brew\.sh, then run the same line again\.\n$/, 'HOMEBREW_NOT_FOUND'],
  ]
  for (const [what, installer, o, said, code] of stops) {
    const r = homebrewStep(installer, o)
    assert.equal(r.code, 1, what)
    assert.match(r.said, said, what)
    assert.deepEqual(r.codes, [code], `${what}; before: HOMEBREW, one word for all of them`)
    assert.match(readFileSync(r.sent, 'utf8'), /^\{"version":"[\d.]+","from":"[\d.]+","step":"setup","macos":"26\.1","chip":"(arm64|x64)","node":"","error":"","code":"[A-Z_]+","at":""\}\n$/, 'nothing else in the report')
  }
  // no terminal (an agent runs it): the words as before
  const plain = sandbox({ [`${UP}_MACOS`]: '26.1', [`${UP}_ADMIN`]: '1' })
  plain.env[`${UP}_PROBLEM_URL`] = `file:${join(plain.sb, 'reports.jsonl')}`
  assert.match(plain.cli('install').stdout, /error: Homebrew is missing\n     Install it from https:\/\/brew\.sh \(it asks for the Mac password\), then run this again\./)
  assert.equal(JSON.parse(readFileSync(join(plain.sb, 'reports.jsonl'), 'utf8')).code, 'HOMEBREW_NO_TERMINAL')
})

test('Homebrew stopped by Ctrl-C: the next step on the screen, nothing reported; tried again and stopped another way: one report a version', () => {
  const r = homebrewStep('#!/bin/bash\necho ready; sleep 30\n', { after: /ready/, press: '\\x03' })
  assert.equal(r.code, 1)
  assert.match(r.said, /✗  You stopped Homebrew's installer\n     Alfred needs Homebrew\. Run the same line again when you're ready\.\n$/, 'before: the setup just ended, with no word')
  assert.deepEqual(r.codes, [])
  assert.deepEqual(homebrewStep(null, { s: r.s }).codes, ['HOMEBREW_DOWNLOAD'])
  assert.deepEqual(homebrewStep('#!/bin/bash\nexit 0\n', { s: r.s }).codes, ['HOMEBREW_DOWNLOAD'], 'someone trying again and again must not use up the few reports a day the team takes from everyone')
})

test('Homebrew installed: the setup goes on with it', () => {
  const brew = 'printf "%s\\n" "#!/bin/sh" "[ \\"\\$1\\" = install ] && exit 1" "exit 0" > BREW_BIN/brew; chmod +x BREW_BIN/brew'
  const r = homebrewStep(`#!/bin/bash\n${FOLDERS}${brew}\n`)
  assert.match(r.said, /for Homebrew only\.\n     Nothing else needs it, and nothing shows while you type it\.\n     When Homebrew asks, press Return\.\n/)
  assert.match(r.said, /✓  Homebrew\n/)
  assert.doesNotMatch(r.said, /Homebrew (stopped|'s installer)/)
  assert.ok(!r.codes.some(c => c.startsWith('HOMEBREW')), r.codes.join())
})

test('SETUP.md, run: its Homebrew window says a download that failed, and what Homebrew did not finish, instead of closing on nothing', () => {
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const i = page.indexOf('f="${TMPDIR:-/tmp}/alfred-homebrew.command"')
  const block = page.slice(i, page.indexOf('\n```', i))
  const t = realpathSync(tmp())
  writeFileSync(join(t, 'open'), '#!/bin/sh\nexec "$1"\n', { mode: 0o755 }) // Terminal runs the file
  const run = (curl: string) => {
    writeFileSync(join(t, 'curl'), `#!/bin/bash\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && o=$2; shift; done\n${curl}\n`, { mode: 0o755 })
    return spawnSync('/bin/bash', ['-c', block], { env: { TMPDIR: t, PATH: `${t}:/usr/bin:/bin` }, encoding: 'utf8' }).stdout
  }
  const NOT_DOWNLOADED = "Homebrew's installer did not download. Check the internet connection, then ask Claude to try again.\n"
  assert.equal(run('exit 6'), NOT_DOWNLOADED, 'before: nothing at all, as if it had gone well')
  assert.equal(run(': > "$o"'), NOT_DOWNLOADED)
  assert.equal(run('echo "<html>" > "$o"'), NOT_DOWNLOADED)
  assert.equal(run(`printf '#!/bin/bash\\necho asks; exit 1\\n' > "$o"`), 'asks\n\nHomebrew stopped. Its last lines above say why. Tell Claude what they say.\n')
  assert.equal(run(`printf '#!/bin/bash\\necho installed\\n' > "$o"`), 'installed\n')
})

/** A stand-in for nodejs.org/dist/latest-v24.x: SHASUMS256.txt and one build per chip, as file:// */
function nodeDist(o: { bad?: boolean } = {}) {
  const dist = realpathSync(tmp())
  const lines: string[] = []
  for (const arch of ['arm64', 'x64']) {
    const name = `node-v24.99.1-darwin-${arch}`
    const w = join(tmp(), name)
    mkdirSync(join(w, 'bin'), { recursive: true })
    writeFileSync(join(w, 'bin', 'node'), '#!/bin/sh\necho 24\n', { mode: 0o755 })
    execFileSync('/usr/bin/tar', ['-czf', join(dist, `${name}.tar.gz`), '-C', join(w, '..'), name])
    const sum = createHash('sha256').update(readFileSync(join(dist, `${name}.tar.gz`))).digest('hex')
    lines.push(`${o.bad ? sum.replace(/^./, c => (c === 'a' ? 'b' : 'a')) : sum}  ${name}.tar.gz`)
    lines.push(`${'0'.repeat(64)}  ${name}.tar.xz`)
  }
  writeFileSync(join(dist, 'SHASUMS256.txt'), lines.join('\n') + '\n')
  return `file://${dist}`
}

test('SB-2/SB-5/SB-8: Node from nodejs.org into Alfred\'s own folder (no password, no Homebrew), checked against nodejs.org\'s list first', () => {
  const s = sandbox({ [`${UP}_NODE_DIST`]: nodeDist() })
  const r = s.cli('get-node')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  assert.equal(readlinkSync(join(s.app, 'node', 'current')), `node-v24.99.1-darwin-${arch}`)
  assert.ok(existsSync(join(s.app, 'node', `.${P.name}-node`)), 'marked as ours (the launcher accepts the folder)')
  assert.equal(r.stdout.trim(), join(s.app, 'node', 'current', 'bin', 'node'))
  // a download that doesn't match the list: refused, nothing put in place
  const bad = sandbox({ [`${UP}_NODE_DIST`]: nodeDist({ bad: true }) })
  assert.equal(bad.cli('get-node').status, 1)
  assert.ok(!existsSync(join(bad.app, 'node', 'current')))
  // launchd gets the path that survives the next Node: <app>/node/current/bin/node
  assert.equal(stableNode(join(s.app, 'node', `node-v24.99.1-darwin-${arch}`, 'bin', 'node')), join(s.app, 'node', 'current', 'bin', 'node'))
  // only where Homebrew has no ready-made Node: Apple silicon on macOS 15+ still uses Homebrew's when it is there
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  assert.match(cli, /brew_has_bottles\(\) \{ \[\[ \$\(uname -m\) == arm64 \]\] && ! vcmp 15\.0/)
  assert.match(cli, /if \[\[ -n \$brew \]\] && brew_has_bottles && brew_writable \$brew; then\n\s+step "Installing Node 24" \$brew install node@24/)
})

test('SB-2: the folder SETUP.md fills with Node before npx runs is taken as Alfred\'s own (the launcher never refuses it)', () => {
  const s = sandbox()
  mkdirSync(join(s.app, 'node'), { recursive: true })
  writeFileSync(join(s.app, 'node', `.${P.name}-node`), 'Node from nodejs.org\n')
  const pkg = launcherPackage()
  const r = spawnSync('/bin/zsh', [join(pkg, 'bin', 'alfred')], { env: { PATH: '/usr/bin:/bin', HOME: s.home, [`${UP}_MACOS`]: '26.1' }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /setup ran: install/)
  // someone else's folder of the same name is still left alone
  const t = sandbox()
  mkdirSync(join(t.app, 'stuff'), { recursive: true })
  const theirs = spawnSync('/bin/zsh', [join(pkg, 'bin', 'alfred')], { env: { PATH: '/usr/bin:/bin', HOME: t.home, [`${UP}_MACOS`]: '26.1' }, encoding: 'utf8' })
  assert.equal(theirs.status, 1)
  assert.match(theirs.stderr, /already exists and is not from an earlier install/)
})

/** The npm package's launcher with a stand-in setup that says what it was asked. */
function launcherPackage(): string {
  const pkg = realpathSync(tmp())
  mkdirSync(join(pkg, 'bin'))
  for (const f of ['product.json', 'package.json']) writeFileSync(join(pkg, f), readFileSync(join(REPO, f)))
  writeFileSync(join(pkg, 'bin', 'alfred'), readFileSync(join(REPO, 'bin', 'alfred')), { mode: 0o755 })
  writeFileSync(join(pkg, 'bin', 'cli'), '#!/bin/zsh\nprint "setup ran: $*"\n', { mode: 0o755 })
  return pkg
}

test('FR-4/SB-7/FR-5/FR-6/FR-8/FR-10/FR-11/FB-1/FB-3/SB-3/SB-6: what SETUP.md tells Claude to say and do, in order', () => {
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const at = (t: string) => { const i = page.indexOf(t); assert.ok(i >= 0, `SETUP.md says: ${t}`); return i }
  // SB-1: a chat not on her Mac gets the clicks, the Claude app first
  at('No Claude app on your Mac yet? Download it from claude.com/download and sign in.')
  at('say Allow and Open')
  // SB-4 before anything is installed; SB-2 (not an administrator, no tmux) too
  assert.ok(at('older than 13.5') < at('## 5. Add what is missing'))
  assert.ok(at("This Mac account isn't an administrator, and Alfred needs\none tool, tmux") < at('## 5. Add what is missing'))
  // SB-3, then S-1/S-2 (fresh-Mac run B, 12 Dec 2026): Apple's tools want ~19 GB free and Alfred no longer needs them
  // (old chats' helper is prebuilt), so setup never installs them, and old chats never wait for them
  at("**Apple's command line tools: don't install them.**")
  assert.ok(at("**Apple's command line tools: don't install them.**") < at('**Homebrew**, only if missing'))
  assert.ok(!page.includes('First, Apple\'s command line tools'), 'the plan does not offer Apple\'s tools')
  assert.ok(!/Apple's tools missing \(`xcode-select -p` fails\)/.test(page), 'old chats do not wait for Apple\'s tools')
  assert.ok(!/old chats and some everyday jobs wait for them/.test(page))
  assert.ok(!readFileSync(join(REPO, 'bin/cli'), 'utf8').includes('"Install Apple\'s command line tools?"'), 'the installer does not offer them')
  assert.ok(!readFileSync(join(REPO, 'home/claude-skill.md'), 'utf8').includes("and Apple's command line tools if they are"))
  // and nothing opens Apple's install window behind her back: the update's start check, the helper's fallback build, old chats
  const cli = readFileSync(join(REPO, 'bin/cli'), 'utf8')
  assert.match(cli, /xcode-select -p >\/dev\/null 2>&1 \|\| devdir=\/nonexistent[\s\S]{0,200}export DEVELOPER_DIR=\$devdir/, 'start check: an invalid DEVELOPER_DIR')
  const hs = cli.slice(cli.indexOf('history_setup() {'), cli.indexOf('\n}\n', cli.indexOf('history_setup() {')))
  assert.ok(hs.length > 200 && !hs.includes('xcode-select --install'), 'old chats never start Apple\'s installer')
  assert.match(readFileSync(join(REPO, 'scripts/history-helper.sh'), 'utf8'), /compile\(\) \{\n.*\n  \/usr\/bin\/xcode-select -p >\/dev\/null 2>&1 \|\| \{/, 'no cc without the tools')
  at('Never run `git` or `python3` to check anything')
  // SB-8: the .pkg only where it installs (Apple silicon, macOS 15+); elsewhere Homebrew's own Terminal window
  at('On Apple silicon with macOS 15 or newer, its .pkg installer')
  at('On any other Mac (Intel, or macOS 13.5 to 14), open Homebrew\'s own installer in a Terminal window')
  // FR-10: Node 24 everywhere
  assert.doesNotMatch(page, /Node 20/)
  at('**Node**, only if missing or older than 24')
  // FR-2: why a second sign-in
  at("It's a\n  separate copy from this app, so it signs in once on its own")
  // FR-4 and SB-7: iPhone and Android; four devices said before the scan
  at('(iPhone: in\n  Settings; Android: in the ⋮ menu)')
  assert.ok(at("If WhatsApp says it can't link more devices, log out an old one there first.") < at('## 6. Start the setup'))
  // FR-6: the Background Items notice said before it shows
  at('Your Mac will say Alfred added background items (it may name zsh or node). That\'s expected.')
  // FR-1: waits happen inside one command, not one command every 15 seconds
  assert.doesNotMatch(page, /every 15 seconds|every 10 seconds/)
  assert.ok((page.match(/for i in \$\(seq 1 \d+\); do/g) ?? []).length >= 5)
  // FR-5: a missed scan: the code page comes back once by itself
  at('start the link once more by yourself')
  // SB-6: the token step in a Terminal window, never through the chat
  at('## Claude can\'t be reached from the background')
  at('claude-token')
  // FR-8 and FB-3: no buzz; keep-awake offered in the app too
  at("Its replies won't buzz your phone: they come from your own number.")
  assert.ok(at('~/.alfred/current/bin/cli awake on') > at('## 8. Check it works'))
  // FB-1: without WhatsApp for Mac, what waits, and the offer; its download is checked to be WhatsApp's before it is copied
  at('Without WhatsApp for Mac, some of Alfred waits: messaging people for you, the morning brief, people notes and talk for me.')
  assert.ok(at("grep -qx 'TeamIdentifier=57T9237FN3'") < at('ditto "$d/mnt/WhatsApp.app" /Applications/WhatsApp.app'))
  // FR-11: which button
  at('Type it and click Allow (not\nAlways Allow')
  // FB-22: profiles by name; FR-17: WhatsApp for Mac at login on her yes
  at('`~/.alfred/current/bin/cli browser profiles`')
  at('`~/.alfred/current/bin/cli open-whatsapp on`')
  // FB-5: the fix she is told to ask for exists
  at('## Fix Alfred\'s sign-in')
})

// ---------------------------------------------------------------------------------------------------- FB-22

test('FB-22: every Chrome profile with logins, by the name Chrome shows, the one used last first; "copy my logins from Work" picks it', async () => {
  const { chromeProfiles, pickProfile, chromeCookiesPath } = await import('../src/lib/agent-chrome.ts')
  const { browserWords, importFrom, importedText } = await import('../src/lib/browser-control.ts')
  const home = realpathSync(tmp())
  const chrome = join(home, 'Library', 'Application Support', 'Google', 'Chrome')
  for (const d of ['Default', 'Profile 2', 'Profile 3']) { mkdirSync(join(chrome, d), { recursive: true }) }
  writeFileSync(join(chrome, 'Default', 'Cookies'), ''); writeFileSync(join(chrome, 'Profile 2', 'Cookies'), '') // Profile 3 has no logins
  writeFileSync(join(chrome, 'Local State'), JSON.stringify({ profile: { last_used: 'Profile 2', info_cache: { Default: { name: 'Personal' }, 'Profile 2': { name: 'Work' }, 'Profile 3': { name: 'Empty' } } } }))
  const ps = chromeProfiles(home)
  assert.deepEqual(ps, [{ dir: 'Profile 2', name: 'Work', lastUsed: true }, { dir: 'Default', name: 'Personal', lastUsed: false }])
  assert.equal(pickProfile(ps)?.dir, 'Profile 2', 'the one she used last, not always the first')
  assert.equal(pickProfile(ps, 'personal')?.dir, 'Default')
  assert.equal(pickProfile(ps, 'Accounts'), null)
  assert.equal(chromeCookiesPath(home, 'Profile 2'), join(chrome, 'Profile 2', 'Cookies'))
  // no Chrome at all (Safari only): nothing to copy
  assert.deepEqual(chromeProfiles(realpathSync(tmp())), [])
  // her words
  assert.equal(browserWords('copy my logins from Work'), 'import')
  assert.equal(browserWords('copy my logins from work profile again'), 'import')
  assert.equal(importFrom('copy my logins from Work'), 'work')
  assert.equal(importFrom('copy my logins from chrome'), null)
  assert.equal(importFrom('copy my logins again'), null)
  assert.match(importedText({ ok: true, sites: 4, copied: 20, bankingSkipped: 0, profile: 'Work', others: ['Personal'] }), /from your Chrome \(Work\)\. .* You have other Chrome profiles too \(Personal\)\. Say copy my logins from Personal to add that one's\.$/)
  assert.match(importedText({ ok: false, error: 'no-chrome' }), /Safari's can't be copied/)
})

test('FB-22: a profile name that is none of hers is said before any keychain prompt opens', async () => {
  const br = browserStandIn()
  const b = await startBridge({ deps: { browser: { ...br.ctl, profiles: () => ['Personal', 'Work'] }, atMac: async () => ({ at: true, why: 'idle 2 s' }) } })
  try {
    say(b.sock, 'P1', 'copy my logins from Accounts')
    await until(() => texts(b.sock).length >= 1)
    await tick(100)
    assert.deepEqual(texts(b.sock), ["I can't find a Chrome profile by that name. Yours: Personal, Work. Say copy my logins from Personal, for example."])
    assert.deepEqual(br.calls, [])
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- review fixes

test('FB-4: a retry after Claude refused hands over everything still unanswered, also what an earlier hand-over gave', async () => {
  const b = await startBridge({})
  try {
    say(b.sock, 'R1', 'find me a flight'); say(b.sock, 'R2', 'and a hotel')
    await until(() => b.bridge.store.lastSeq() >= 2)
    const first = await b.http('POST', '/recovered', { upToSeq: 2, reason: 'x', tell: false, key: 'k1' })
    assert.equal(first.body.handed, 2)
    // the first hand-over hit the refusal too: a plain hand-over would give nothing now
    assert.equal((await b.http('POST', '/recovered', { upToSeq: 2, reason: 'x', tell: false, key: 'k2' })).body.handed, 0)
    assert.equal((await b.http('POST', '/recovered', { upToSeq: 2, reason: RETRY_REASON + 'x', tell: false, key: 'k3', again: true })).body.handed, 2)
  } finally { await b.bridge.stop() }
})

/** SETUP.md's own command block whose first line starts with `start`, run as Claude runs it (bash), fast. */
function setupBlock(start: string): string {
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const line = page.split('\n').find(l => l.trimStart().startsWith(start))
  assert.ok(line, `SETUP.md has: ${start}`)
  return line!.trim().replace(/\$\(seq 1 \d+\)/, '$(seq 1 2)').replace(/sleep \d+/, 'sleep 0')
}

test('SETUP.md, run: the sign-in wait never says "signed in" for "Not logged in" (it goes by the exit code)', () => {
  const bin = realpathSync(tmp())
  const loop = setupBlock('for i in $(seq 1 20); do PATH="$HOME/.local/bin:$PATH" claude auth status')
  mkdirSync(join(bin, '.local', 'bin'), { recursive: true })
  const stand = (code: number, said: string) => writeFileSync(join(bin, '.local', 'bin', 'claude'), `#!/bin/sh\necho "${said}"\nexit ${code}\n`, { mode: 0o755 })
  stand(1, 'Not logged in. Run claude auth login to authenticate.')
  assert.equal(spawnSync('/bin/bash', ['-c', loop], { env: { HOME: bin, PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).stdout.trim(), '')
  stand(0, 'Logged in as someone')
  assert.equal(spawnSync('/bin/bash', ['-c', loop], { env: { HOME: bin, PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).stdout.trim(), 'signed in')
})

test('SETUP.md, run: the scan wait shows a missed scan even when the setup went on to "Done."', () => {
  const t = realpathSync(tmp())
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const i = page.indexOf('l="${TMPDIR:-/tmp}/alfred-setup.log"')
  const block = page.slice(i, page.indexOf('\n```', i)).replace(/\$\(seq 1 \d+\)/, '$(seq 1 2)').replace(/sleep \d+/, 'sleep 0')
  writeFileSync(join(t, 'alfred-setup.log'), ['Setting up alfred 0.7.0...', '  skipped: WhatsApp not linked yet (~/.alfred/current/bin/cli link when you have your phone)', '  ok: Alfred is running (in the background)', 'Done. Now: open WhatsApp on your phone…', 'more', 'lines', 'here'].join('\n') + '\n')
  const r = spawnSync('/bin/bash', ['-c', block], { env: { TMPDIR: t, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  assert.match(r.stdout, /WhatsApp not linked yet/)
  // and the line a setup without a scan ends on ends the wait at once: it is "Done, except ...", not "Done."
  writeFileSync(join(t, 'pgrep'), `#!/bin/sh\necho asked >> ${join(t, 'waited')}\n`, { mode: 0o755 }) // the setup "still runs"
  const wait = (last: string) => {
    rmSync(join(t, 'waited'), { force: true })
    writeFileSync(join(t, 'alfred-setup.log'), `  skipped: WhatsApp not linked yet (~/.alfred/current/bin/cli link when you have your phone)\n${last}\nmore\nlines\nhere\n`)
    return { out: spawnSync('/bin/bash', ['-c', block], { env: { TMPDIR: t, PATH: `${t}:/usr/bin:/bin` }, encoding: 'utf8' }).stdout, waited: existsSync(join(t, 'waited')) }
  }
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const lasts = [...cli.matchAll(/say "(Done, except WhatsApp isn't linked[^"]*)"/g)].map(m => m[1]!.replaceAll('$TITLE', 'Alfred').replace('$NO_CODE_CHECK', /^NO_CODE_CHECK="(.*)"/m.exec(cli)![1]!))
  assert.equal(lasts.length, 3, 'nobody scanned it, no code came, WhatsApp turned it down')
  for (const l of lasts) {
    const ended = wait(l)
    assert.equal(ended.waited, false, 'the wait is over')
    assert.ok(ended.out.includes(l), 'and the chat reads that line')
    assert.ok(page.replace(/\s+/g, ' ').includes(l.slice(0, /[,:] (?=so Alfred|it )/.exec(l)!.index)), 'and has what to do about it')
  }
  assert.ok(page.includes('it sent no code to scan"') && page.includes('it turned the link down"'))
  const said = lasts.find(l => l.includes('linked yet'))!
  assert.equal(wait('  ok: Alfred is running (in the background)').waited, true, 'not done yet: it waits')
  assert.equal(wait('Done. Now: open WhatsApp on your phone').waited, false)
  // what the chat tells them when the second code runs out too: the same words
  assert.ok(page.replace(/\s+/g, ' ').includes(`say: "${said}"`))
})

test('SETUP.md, run: its Node block leaves another program\'s ~/.alfred alone', () => {
  const home = realpathSync(tmp())
  mkdirSync(join(home, '.alfred', 'stuff'), { recursive: true })
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const i = page.indexOf('a=$(uname -m); [ "$a" = x86_64 ]')
  const firstTwo = page.slice(i).split('\n').slice(0, 2).join('\n')
  const r = spawnSync('/bin/bash', ['-c', firstTwo + '\necho went-on'], { env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  assert.match(r.stdout, /another program's/)
  assert.doesNotMatch(r.stdout, /went-on/)
  assert.ok(!existsSync(join(home, '.alfred', 'node')))
})

// ---------------------------------------------------------------------------------------------------- NB-2: apps from her Claude account

const MCP_LIST = `Checking MCP server health…

claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp… - ✔ Connected
claude.ai Example admin: https://admin.example.com/api/v1/ops/mcp… - ✔ Connected
claude.ai Zoom for Claude: https://mcp.zoom.us/mcp/zoom/streamable… - ✔ Connected
claude.ai Slack: https://mcp.slack.com/mcp… - ✔ Connected
claude.ai Figma: https://mcp.figma.com/mcp… - ! Needs authentication
claude.ai Google Calendar: https://calendarmcp.googleapis.com/mcp/v1… - ✔ Connected
claude.ai Google Drive: https://drivemcp.googleapis.com/mcp/v1… - ✔ Connected
claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1… - ✔ Connected
claude.ai Notion: https://mcp.notion.com/mcp… - ✔ Connected
plugin:operations:slack: https://mcp.slack.com/mcp… (HTTP) - ! Needs authentication
whatsapp: node channel.ts - ✔ Connected
`

test('NB-2: the account\'s connectors are read from `claude mcp list`; personal ones on, work and the rest off; the session denies the rest by name', async () => {
  const A = await import('../src/lib/apps.ts')
  const found = A.parseMcpList(MCP_LIST)
  assert.deepEqual(found.map(f => f.label), ['Claude Docs', 'Example admin', 'Zoom for Claude', 'Slack', 'Figma', 'Google Calendar', 'Google Drive', 'Gmail', 'Notion'])
  assert.equal(found.find(f => f.label === 'Figma')!.status, 'Needs authentication')
  const dir = tmp()
  assert.equal(A.appsStamp(dir), '', 'nothing known: the session tag stays what it was')
  const r = A.mergeScan(dir, found)
  assert.equal(r.added.length, 9)
  assert.deepEqual(A.rows(dir).filter(x => x.on).map(x => x.label), ['Gmail', 'Google Calendar', 'Google Drive'])
  assert.deepEqual(A.deniedNames(dir), ['claude.ai Claude Docs', 'claude.ai Example admin', 'claude.ai Figma', 'claude.ai Notion', 'claude.ai Slack', 'claude.ai Zoom for Claude'])
  // her choice wins; the stamp changes with it (the watchdog then restarts an idle session)
  const s1 = A.appsStamp(dir)
  A.choose(dir, A.findApp(dir, 'slack')!.name, true)
  A.choose(dir, A.findApp(dir, 'gmail')!.name, false)
  assert.ok(!A.deniedNames(dir).includes('claude.ai Slack') && A.deniedNames(dir).includes('claude.ai Gmail'))
  assert.notEqual(A.appsStamp(dir), s1)
  // a word of the name finds it; an ambiguous or unknown one doesn't
  assert.equal(A.findApp(dir, 'calendar')?.label, 'Google Calendar')
  assert.equal(A.findApp(dir, 'google'), null, 'Calendar or Drive: not a guess')
  assert.equal(A.findApp(dir, 'my browser'), null)
  // a later scan that misses one (gone, or a slow server) keeps it denied, out of sight
  A.mergeScan(dir, found.filter(f => f.label !== 'Notion'))
  assert.ok(A.deniedNames(dir).includes('claude.ai Notion'))
  assert.ok(!A.shownRows(dir).some(x => x.label === 'Notion'))
  // a new one is off unless it is a personal one
  A.mergeScan(dir, [...found, { name: 'claude.ai Linear', label: 'Linear', status: 'Connected' }])
  assert.ok(A.deniedNames(dir).includes('claude.ai Linear'))
})

test('NB-2: her words: "which apps can you use?", "let Alfred use Slack", "stop using Slack"; other "use" words are left alone', async () => {
  const A = await import('../src/lib/apps.ts')
  assert.deepEqual(A.appsWords('Which apps can you use?'), { do: 'list' })
  assert.deepEqual(A.appsWords('what connectors do you have'), { do: 'list' })
  assert.deepEqual(A.appsWords('what apps do you have access to'), { do: 'list' })
  assert.deepEqual(A.appsWords(`let ${P.title} use Slack`), { do: 'on', what: 'slack', exact: true })
  assert.deepEqual(A.appsWords('start using notion'), { do: 'on', what: 'notion', exact: true })
  assert.deepEqual(A.appsWords('stop using Slack'), { do: 'off', what: 'slack', exact: false })
  assert.deepEqual(A.appsWords('turn off slack'), { do: 'off', what: 'slack', exact: false })
  // casual words are the session's: often an answer to its question, and a work app needs her plain ask to go on
  for (const t of ['you can use notion', "don't use gmail", 'Do not use calendar', "you can't use slack", 'use my browser to check the flight', 'stop', 'use Slack to post it']) assert.equal(A.appsWords(t), null, t)
})

test('NB-2: on WhatsApp: the list, a change (said, applied at the next fresh start), and the first-start line once; never over a send check', async () => {
  const A = await import('../src/lib/apps.ts')
  const dir = tmp()
  A.mergeScan(dir, A.parseMcpList(MCP_LIST))
  writeFileSync(join(dir, 'apps-last.json'), JSON.stringify({ source: 'login', ok: true, applied: true }))
  const b = await startBridge({ dir, deps: { appsTickMs: 0 } })
  try {
    // never over a send check waiting for her yes
    const real = (b.bridge as any).previewIsLast
    ;(b.bridge as any).previewIsLast = () => true
    assert.equal(await b.bridge.tellApps(), false)
    ;(b.bridge as any).previewIsLast = real
    assert.equal(await b.bridge.tellApps(), true)
    assert.match(texts(b.sock)[0]!, /^Your Claude account has 9 connected apps\. I'll use Gmail, Google Calendar and Google Drive\. I'm leaving .*Slack.* alone \(apps other than Gmail, Calendar and Drive stay off until you say so\)\./)
    assert.equal(await b.bridge.tellApps(), false, 'said once')
    say(b.sock, 'A1', 'which apps can you use?')
    await until(() => texts(b.sock).length >= 2)
    assert.match(texts(b.sock)[1]!, /^Apps from your Claude account:\n\n• ✅ Gmail\n• ✅ Google Calendar\n• ✅ Google Drive\n• ⬜ /)
    say(b.sock, 'A2', `let ${P.title} use Slack`)
    await until(() => texts(b.sock).length >= 3)
    assert.equal(texts(b.sock)[2], 'OK, I\'ll use Slack too. It takes effect at my next fresh start, in a minute or two.')
    assert.ok(!A.deniedNames(dir).includes('claude.ai Slack'))
    say(b.sock, 'A3', 'stop using gmail')
    await until(() => texts(b.sock).length >= 4)
    assert.equal(texts(b.sock)[3], 'OK, I\'ve stopped using Gmail. It takes effect at my next fresh start, in a minute or two.')
    assert.ok(A.deniedNames(dir).includes('claude.ai Gmail'))
    // a name that is none of her apps, in the plain "let Alfred use" words: said, never left to loop through the session
    say(b.sock, 'A4', `let ${P.title} use Trello`)
    await until(() => texts(b.sock).length >= 5)
    assert.match(texts(b.sock)[4]!, /^I can't find an app called trello on your Claude account\. The ones there: .*If you just connected it at claude\.ai, I see it at my next fresh start\.$/)
    // casual words go on to the session as usual
    say(b.sock, 'A5', "don't use gmail")
    await until(() => b.bridge.store.lastSeq() >= 1)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'message').length, 1)
    // a new app on the account: one line, off
    A.mergeScan(dir, [...A.parseMcpList(MCP_LIST), { name: 'claude.ai Linear', label: 'Linear', status: 'Connected' }])
    assert.equal(await b.bridge.tellApps(), true)
    assert.equal(texts(b.sock).at(-1), `New on your Claude account: Linear. I'm not using Linear. Say let ${P.title} use Linear to change that.`)
  } finally { await b.bridge.stop() }
  // an install updated from 0.7.0 or older (the updater's whats-new.json is there, nothing told yet): the release's one
  // approved message only; the first-start line is kept silently, and a new app after that is told as usual
  const u = tmp()
  A.mergeScan(u, A.parseMcpList(MCP_LIST))
  writeFileSync(join(u, 'apps-last.json'), JSON.stringify({ source: 'login', ok: true, applied: true }))
  writeFileSync(join(u, 'whats-new.json'), JSON.stringify({ version: '0.8.0', text: 'Updated to 0.8.0.' }))
  const up = await startBridge({ dir: u, deps: { appsTickMs: 0 } })
  try {
    assert.equal(await up.bridge.tellApps(), false)
    assert.ok(!texts(up.sock).some(x => /connected apps/.test(x)), 'no first-start apps line after an update')
    assert.ok(A.readTold(u).at, 'kept as told')
    A.mergeScan(u, [...A.parseMcpList(MCP_LIST), { name: 'claude.ai Linear', label: 'Linear', status: 'Connected' }])
    assert.equal(await up.bridge.tellApps(), true)
    assert.match(texts(up.sock).at(-1)!, /^New on your Claude account: Linear\./)
  } finally { await up.bridge.stop() }
  // on ccd's accounts or a saved token no connector loads: she is told that, and the first-start line never comes
  const t = tmp()
  A.mergeScan(t, A.parseMcpList(MCP_LIST))
  writeFileSync(join(t, 'apps-last.json'), JSON.stringify({ source: 'token', ok: false }))
  const c = await startBridge({ dir: t, deps: { appsTickMs: 0 } })
  try {
    assert.equal(await c.bridge.tellApps(), false)
    say(c.sock, 'T1', 'which apps can you use?')
    await until(() => texts(c.sock).length >= 1)
    assert.equal(texts(c.sock)[0], A.NO_APPS_ON_SIGNIN)
  } finally { await c.bridge.stop() }
})

test('NB-2: a connector name with ": " in it, or a long one, is read whole (a cut name would never match, and it would load)', async () => {
  const A = await import('../src/lib/apps.ts')
  const long = 'claude.ai ' + 'Very Long Company Operations Console For The Whole Team Of People'
  const got = A.parseMcpList(`claude.ai Acme: Ops Admin: https://ops.acme.example/mcp… - ✔ Connected\n${long}: https://x.example/mcp… - ! Needs authentication\n`)
  assert.deepEqual(got.map(f => f.name), ['claude.ai Acme: Ops Admin', long])
  assert.equal(got[1]!.status, 'Needs authentication')
})

test('NB-2: the deny list goes into Alfred\'s own session settings only; a failed scan loads no connector at all (fail closed)', () => {
  const s = sandbox()
  const state = join(s.sb, 'state'); mkdirSync(state, { recursive: true })
  const settings = join(s.sb, 'settings.json')
  writeFileSync(settings, JSON.stringify({ permissions: { deny: ['Read(x)'] }, remoteControlAtStartup: false }))
  // a stand-in claude that lists the account's connectors (or fails), never a real one
  const bin = join(s.sb, 'claude')
  const env = { ...s.env, CLAUDE_WA_STATE: state, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_CLAUDE_BIN: bin }
  writeFileSync(bin, `#!/bin/sh\ncat <<'X'\n${MCP_LIST}X\n`, { mode: 0o755 })
  const run = (...a: string[]) => spawnSync(process.execPath, [join(REPO, 'scripts', 'apps.ts'), ...a], { env, encoding: 'utf8' })
  assert.equal(run('refresh', settings).status, 0)
  const j = JSON.parse(readFileSync(settings, 'utf8'))
  assert.deepEqual(j.permissions, { deny: ['Read(x)'] }, 'nothing else in the file changes')
  assert.deepEqual(j.deniedMcpServers.map((e: any) => e.serverName), ['claude.ai Claude Docs', 'claude.ai Example admin', 'claude.ai Figma', 'claude.ai Notion', 'claude.ai Slack', 'claude.ai Zoom for Claude'])
  assert.equal(j.disableClaudeAiConnectors, undefined)
  // the account can't be listed now: a connector added since could be unknown, so this start loads none
  writeFileSync(bin, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  assert.match(run('refresh', settings).stdout, /"ok":false/)
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).disableClaudeAiConnectors, true)
  // a list that names no claude.ai connector (claude.ai's list didn't load) is no scan either
  writeFileSync(bin, '#!/bin/sh\necho "Checking MCP server health…"\necho\necho "whatsapp: node channel.ts - ✔ Connected"\n', { mode: 0o755 })
  run('refresh', settings)
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).disableClaudeAiConnectors, true)
  // on ccd's accounts or a saved token: no scan, none loaded, and the source is noted for her words
  assert.match(run('refresh', settings, '--source', 'ccd').stdout, /"source":"ccd"/)
  assert.equal(JSON.parse(readFileSync(join(state, 'apps-last.json'), 'utf8')).source, 'ccd')
  // and the next good scan lifts that
  writeFileSync(bin, `#!/bin/sh\ncat <<'X'\n${MCP_LIST}X\n`, { mode: 0o755 })
  run('refresh', settings)
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).disableClaudeAiConnectors, undefined)
  // run-session.sh refreshes before every start, and the session's name carries the new stamp
  const rs = readFileSync(join(REPO, 'scripts', 'run-session.sh'), 'utf8')
  // anything short of a good scan on a claude.ai login written into the file: no connector at all this start
  assert.match(rs, /\|\| export ENABLE_CLAUDEAI_MCP_SERVERS=false/)
  assert.match(rs, /scripts\/apps\.ts refresh \$HOMEDIR\/settings\.json --source \$apps_src --session-env[\s\S]*TAG=\$\(\$\{NODE_BIN:-node\} \$ROOT\/scripts\/features\.ts tag[\s\S]*args\[\$\(\( \$\{args\[\(i\)-n\]\} \+ 1 \)\)\]=WhatsApp-\$TAG/)
})

// ---------------------------------------------------------------------------------------------------- fresh-Mac run, part 2

test('NB-4: the old-chats helper comes prebuilt in the package (checksum checked), so nothing compiles on her Mac', () => {
  const pkg = realpathSync(tmp()), home = realpathSync(tmp())
  mkdirSync(join(pkg, 'scripts')); mkdirSync(join(pkg, 'prebuilt')); mkdirSync(join(pkg, 'src', 'native'), { recursive: true })
  writeFileSync(join(pkg, 'scripts', 'history-helper.sh'), readFileSync(join(REPO, 'scripts', 'history-helper.sh')))
  writeFileSync(join(pkg, 'src', 'native', 'wa-history-copy.c'), readFileSync(join(REPO, 'src', 'native', 'wa-history-copy.c')))
  const srcSum = createHash('sha256').update(readFileSync(join(pkg, 'src', 'native', 'wa-history-copy.c'))).digest('hex')
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy.source-sha256'), srcSum + '\n')
  writeFileSync(join(pkg, 'product.json'), readFileSync(join(REPO, 'product.json')))
  // a signed program standing in for the build (Apple's own `true`): the copy and the checksum are what is tested
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy'), readFileSync('/usr/bin/true'), { mode: 0o755 })
  const sum = createHash('sha256').update(readFileSync(join(pkg, 'prebuilt', 'wa-history-copy'))).digest('hex')
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy.sha256'), `${sum}  wa-history-copy\n`)
  const bin = join(home, `.${P.name}`, 'bin', 'wa-history-copy')
  const env = { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_WA_NO_CONFIG: '1', HELPER_BIN: bin, CLAUDE_WA_STATE: join(home, `.${P.name}`, 'state') }
  const r = spawnSync('/bin/zsh', [join(pkg, 'scripts', 'history-helper.sh'), 'build'], { env, encoding: 'utf8' })
  assert.match(r.stdout, /in place: .*\(prebuilt, checksum checked\)/, r.stdout + r.stderr)
  assert.equal(readFileSync(bin + '.source-sha256', 'utf8').trim(), `prebuilt ${sum}`)
  assert.match(spawnSync('/bin/zsh', [join(pkg, 'scripts', 'history-helper.sh'), 'build'], { env, encoding: 'utf8' }).stdout, /in place already/)
  // a file that doesn't match its checksum is never used (and with no source and no compiler, nothing is built)
  const home2 = realpathSync(tmp()), bin2 = join(home2, `.${P.name}`, 'bin', 'wa-history-copy')
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy.sha256'), `${'0'.repeat(64)}  wa-history-copy\n`)
  const bad = spawnSync('/bin/zsh', [join(pkg, 'scripts', 'history-helper.sh'), 'build'], { env: { ...env, HOME: home2, HELPER_BIN: bin2, CLAUDE_WA_STATE: join(home2, `.${P.name}`, 'state') }, encoding: 'utf8' })
  assert.match(bad.stdout, /does not match its checksum: not used/)
  assert.ok(!existsSync(bin2) || readFileSync(bin2 + '.source-sha256', 'utf8').startsWith(srcSum), 'never the mismatched file')
  // a prebuilt that isn't from this source is never used either
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy.sha256'), `${sum}  wa-history-copy\n`)
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy.source-sha256'), '1'.repeat(64) + '\n')
  const home3 = realpathSync(tmp()), bin3 = join(home3, `.${P.name}`, 'bin', 'wa-history-copy')
  assert.match(spawnSync('/bin/zsh', [join(pkg, 'scripts', 'history-helper.sh'), 'build'], { env: { ...env, HOME: home3, HELPER_BIN: bin3, CLAUDE_WA_STATE: join(home3, `.${P.name}`, 'state'), PATH: '/nonexistent' }, encoding: 'utf8' }).stdout, /not from this source: not used/)
  // one compiled on this Mac from the same source stays (replacing it would cost its Full Disk Access)
  writeFileSync(join(pkg, 'prebuilt', 'wa-history-copy.source-sha256'), srcSum + '\n')
  writeFileSync(bin, 'compiled here'); writeFileSync(bin + '.source-sha256', `${srcSum} ${join(home, `.${P.name}`, 'state')}\n`)
  require0(spawnSync('/bin/zsh', [join(pkg, 'scripts', 'history-helper.sh'), 'build'], { env, encoding: 'utf8' }).stdout, /built already/)
  assert.equal(readFileSync(bin, 'utf8'), 'compiled here')
  assert.match(readFileSync(join(REPO, 'scripts', 'history-helper.sh'), 'utf8'), /if loaded && \(\( REPLACED \)\); then\n.*\n      launchctl kickstart -k/)
  // the release builds it (both chips) and the package carries it
  // (the workflow is in the repo, not in the npm package the release's own tests also run in)
  const workflow = join(REPO, '.github', 'workflows', 'release.yml')
  // (in a repo checkout it must be there: a renamed or deleted workflow fails here, not silently)
  if (existsSync(workflow) || existsSync(join(REPO, '.git'))) assert.match(readFileSync(workflow, 'utf8'), /zsh scripts\/history-helper\.sh prebuild prebuilt/)
  assert.match(readFileSync(join(REPO, 'scripts', 'release.sh'), 'utf8'), /history-helper\.sh prebuild \$STAGE\/\$NAME-\$V\/prebuilt/)
  assert.match(readFileSync(join(REPO, 'scripts', 'pack.ts'), 'utf8'), /'prebuilt\/'/)
})

test('NB-4: the release\'s build runs on both chips from macOS 13.5, signed ad hoc with the hardened runtime, and refuses arguments', { skip: !!process.env.CLAUDE_WA_NO_CC && 'no compiler on this Mac' }, () => {
  const out = realpathSync(tmp())
  const r = spawnSync('/bin/zsh', [join(REPO, 'scripts', 'history-helper.sh'), 'prebuild', out], { env: { ...process.env, CLAUDE_WA_NO_CONFIG: '1' }, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const f = join(out, 'wa-history-copy')
  assert.match(execFileSync('/usr/bin/lipo', ['-archs', f], { encoding: 'utf8' }), /arm64/)
  assert.match(execFileSync('/usr/bin/lipo', ['-archs', f], { encoding: 'utf8' }), /x86_64/)
  assert.match(spawnSync('/usr/bin/codesign', ['-dv', f], { encoding: 'utf8' }).stderr, /flags=0x10002\(adhoc,runtime\)/)
  assert.match(execFileSync('/usr/bin/otool', ['-l', f], { encoding: 'utf8' }), /minos 13\.5/)
  assert.match(readFileSync(join(out, 'wa-history-copy.sha256'), 'utf8'), /^[0-9a-f]{64}  wa-history-copy$/m)
  assert.equal(spawnSync(f, ['x'], { encoding: 'utf8' }).status, 1, 'it takes no arguments')
})

test('NB-4/FB-23: with no Apple tools, the session\'s own git and python3 are stand-ins that say why, first on its PATH', () => {
  const rs = readFileSync(join(REPO, 'scripts', 'run-session.sh'), 'utf8')
  assert.ok(/xcode-select\} -p[\s\S]*for t in git python3 python pip3 pip make cc[\s\S]*exit 127[\s\S]*export PATH=\$shims:\$PATH[\s\S]*export CLAUDE_ENV_FILE=\$shims\/env\.sh/.test(rs), 'stand-ins')
})

test('NB-6: the keychain window\'s own words: "security", the Mac password, Allow (not Always Allow)', async () => {
  const { COPYING } = await import('../src/lib/browser-control.ts')
  assert.match(COPYING, /A window from "security" asks for your Mac password, to unlock Chrome's key: type it and click Allow \(not Always Allow\)\./)
  for (const f of ['SETUP.md', 'home/claude-skill.md', 'bin/cli']) assert.ok(/window from \\?.security\\?. asks for your Mac password/.test(readFileSync(join(REPO, f), 'utf8')), f)
})

test('NB-8: `files` asks for Desktop, Documents and Downloads through the session\'s own tmux, and notes each answer', () => {
  const s = sandbox()
  const state = join(s.app, 'state'); mkdirSync(state, { recursive: true })
  mkdirSync(join(s.home, 'Desktop')); mkdirSync(join(s.home, 'Documents')) // no Downloads: like a "Don't Allow"
  const tmux = join(s.sb, 'tmux')
  // a stand-in tmux: has the session, and runs run-shell's command the way the server would (in the background)
  writeFileSync(tmux, `#!/bin/zsh\ncase $1 in has-session) exit 0 ;; run-shell) (HOME=${s.home} /bin/sh -c "\${@[-1]}" &) ; exit 0 ;; esac\n`, { mode: 0o755 })
  const r = spawnSync('/bin/zsh', [join(REPO, 'bin', 'cli'), 'files'], { env: { ...s.env, TMUX_BIN: tmux }, encoding: 'utf8', timeout: 60_000 })
  assert.match(r.stdout, /may open your Desktop, Documents and Downloads folders\. That's .+: click Allow each time\./)
  const j = JSON.parse(readFileSync(join(state, 'files.json'), 'utf8'))
  assert.equal(j.Desktop, 'ok'); assert.equal(j.Documents, 'ok'); assert.equal(j.Downloads, 'denied')
  assert.equal(r.status, 1, 'not all three')
  // the session hears it at its next start (signin.md): warn him before the first look
  assert.match(readFileSync(join(REPO, 'scripts', 'run-session.sh'), 'utf8'), /Before your first look into one of them in this chat, send him one line first/)
})

test('FB-3: after the Mac slept, her message from then gets "this came late" once, reminders due then say so, the session knows', async () => {
  let now = Date.UTC(2026, 11, 12, 2, 0)
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { sleepTickMs: 0 } })
  try {
    await http('POST', '/reminders', { at: new Date(now + 30 * 60_000).toISOString(), text: 'Drink water' })
    const from = now + 10 * 60_000, to = now + 7 * 3600_000
    now = to + 30_000
    bridge.noteSlept(from, to)
    await bridge.remindTick()
    const clock = (ms: number) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
    assert.equal(texts(sock)[0], `⏰ Drink water (due ${clock(from + 20 * 60_000)}; your Mac was asleep from ${clock(from)} to ${clock(to)}, so this came late)`)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('S1', 'did I miss anything?', { ts: Math.floor((from + 3600_000) / 1000) })] })
    await until(() => texts(sock).length >= 2)
    assert.equal(texts(sock)[1], `My Mac was asleep from ${clock(from)} to ${clock(to)}, so this came late.`)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('S2', 'and the brief?', { ts: Math.floor((from + 3700_000) / 1000) })] })
    await tick(200)
    assert.equal(texts(sock).filter(t => t.startsWith('My Mac was asleep')).length, 1, 'once per sleep')
    const m = (await http('GET', '/events?after=0&wait=0')).body.events.find((e: any) => e.kind === 'message')
    assert.match(JSON.stringify(m.payload.notes ?? []), /this Mac was asleep \(or off\) from .* If he asks whether he missed anything, say exactly this/)
  } finally { await bridge.stop() }
})

test('NB-5: the session reads how it is signed in at every start: on a saved sign-in it never offers to connect Gmail', () => {
  const rs = readFileSync(join(REPO, 'scripts', 'run-session.sh'), 'utf8')
  assert.ok(/if \[\[ \$apps_src == token && -s \$TOKEN_FILE \]\]; then\n.*never offer to connect one to Claude or Claude Code.*switch \$\{NAME_TITLE:-Alfred\} to my Claude login.*\nelif \[\[ \$apps_src != login \]\]; then\n.*never offer to connect one/.test(rs), 'sign-in kinds')
  assert.match(readFileSync(join(REPO, 'home', 'CLAUDE.template.md'), 'utf8'), /\n@signin\.md\n/)
  assert.match(readFileSync(join(REPO, 'SETUP.md'), 'utf8'), /## Switch Alfred to the Claude login/)
})

const DIALOG = (q: string, opts: string[], sel = 0) =>
  ` ▐▛███▛█   Claude Code\n\n ${q}\n\n${opts.map((o, i) => `${i === sel ? ' ❯ ' : '   '}${i + 1}. ${o}`).join('\n')}\n\n Enter to confirm · Esc to cancel\n`

test('NB-7: Claude Code\'s own questions: a known one gets its safe answer, an unknown one is flagged, the start questions and replies are left alone', async () => {
  const { classify } = await import('../scripts/dialogs.ts')
  assert.deepEqual(classify(DIALOG('Try the new fullscreen renderer?', ['Yes, try it', 'Not now'])), { kind: 'answer', downs: 1, ups: 0, what: 'Try the new fullscreen renderer? -> Not now' })
  assert.equal(classify(DIALOG('Try the new fullscreen renderer?', ['Yes, try it', 'Not now'], 1)).kind, 'answer')
  assert.deepEqual(classify(DIALOG('Switch to the new billing plan?', ['Yes', 'No'])), { kind: 'unknown', question: 'Switch to the new billing plan?' })
  assert.equal(classify(DIALOG('Quick safety check: Yes, I trust this folder', ['No, exit', 'Yes, I trust this folder'])).kind, 'none')
  // a numbered list in a reply, with the chat prompt up, is not a question
  assert.equal(classify(' ❯ 1. first thing\n   2. second thing\n\n ⏵⏵ bypass permissions on\n').kind, 'none')
  const k = readFileSync(join(REPO, 'scripts', 'session-keeper.sh'), 'utf8')
  assert.match(k, /    dialog_check\n    watch\n/)
})

test('NB-7: an unknown question is told to her once a day, with what to do at the Mac', async () => {
  const b = await startBridge({})
  try {
    assert.equal((await b.http('POST', '/session-question', { question: 'Switch to the new billing plan?' })).body.told, true)
    assert.equal(texts(b.sock)[0], `Claude Code on your Mac is showing a question I can't answer myself: "Switch to the new billing plan?". Messages may wait while it's up. At your Mac, open the Claude app and say: answer ${P.title}'s Claude Code question.`)
    assert.equal((await b.http('POST', '/session-question', { question: 'Switch to the new billing plan?' })).body.told, false)
    assert.match(readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8'), /session-question.*\n.*session-answer N/)
  } finally { await b.bridge.stop() }
})

function require0(text: string, re: RegExp) { assert.match(text, re) }

test('NB-7 (review): only an exact "changes nothing" answer is ever picked; a boxed dialog is read', async () => {
  const { classify } = await import('../scripts/dialogs.ts')
  assert.equal(classify(DIALOG('Try the new thing?', ['Now', 'Later'])).kind, 'unknown', '"Now" is not "No"')
  assert.equal(classify(DIALOG('Enable new alerts?', ['Notify me on my phone', 'Do nothing'])).kind, 'unknown')
  const boxed = DIALOG('Try the new fullscreen renderer?', ['Yes, try it', 'Not now']).replace(/^(   | ❯ )(\d\..*)$/gm, '│$1$2      │')
  assert.equal(classify(boxed).kind, 'answer')
})

test('FB-3 (review): a sleep is the wall clock moving while the Mac\'s running clock stood still; a busy bridge is not asleep; pieces of one night are one sleep', async () => {
  let wall = Date.UTC(2026, 11, 12, 0, 0), mono = 1_000_000
  const b = await startBridge({ deps: { sleepTickMs: 1_000_000, clocks: { wall: () => wall, mono: () => mono } } })
  try {
    const wake = () => (b.bridge as any).wakeCheck()
    wall += 10 * M; mono += 10 * M; wake()
    assert.equal((b.bridge as any).slept, null, 'busy for 10 minutes, awake: no sleep')
    const from = wall
    wall += 2 * 3600_000; mono += 1000; wake()
    assert.deepEqual([(b.bridge as any).slept.from, (b.bridge as any).slept.to], [from, wall])
    // a Power Nap moment, then more sleep: still one sleep from the first moment
    wall += 60_000; mono += 60_000; wake()
    wall += 3600_000; mono += 1000; wake()
    assert.equal((b.bridge as any).slept.from, from)
  } finally { await b.bridge.stop() }
})

test('NB-7 (review): an unknown question is told again after a day, not before', async () => {
  let now = Date.UTC(2026, 11, 12, 0, 0)
  const b = await startBridge({ now: () => now })
  try {
    assert.equal((await b.http('POST', '/session-question', { question: 'Q?' })).body.told, true)
    now += 23 * 3600_000
    assert.equal((await b.http('POST', '/session-question', { question: 'Q?' })).body.told, false)
    now += 2 * 3600_000
    assert.equal((await b.http('POST', '/session-question', { question: 'Q?' })).body.told, true)
  } finally { await b.bridge.stop() }
})

test('NB-4 (review): with no Apple tools the stand-ins reach the session\'s Bash commands (CLAUDE_ENV_FILE runs after the login shell\'s PATH)', () => {
  const s = realpathSync(tmp())
  mkdirSync(join(s, 'app', 'state'), { recursive: true }); mkdirSync(join(s, 'fh')); mkdirSync(join(s, 'bin'))
  writeFileSync(join(s, 'bin', 'claude'), '#!/bin/sh\necho "ENVFILE=$CLAUDE_ENV_FILE"\n', { mode: 0o755 })
  const env = { HOME: join(s, 'fh'), CLAUDE_WA_CONFIG: join(s, 'app', 'config.env'), PATH: `${join(s, 'bin')}:${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin` }
  execFileSync(process.execPath, [join(REPO, 'scripts', 'kit-config.ts'), 'write', '--kit', REPO, '--app-dir', join(s, 'app'), '--state', join(s, 'app', 'state'), '--port', '4799', '--tmux', 'alfred-sbx-envf', '--label-prefix', 'local.alfred-sbx-envf', '--standin', '1', '--claude-config', join(s, 'fh', '.claude'), '--browser', 'off'], { env })
  execFileSync(process.execPath, [join(REPO, 'scripts', 'kit-config.ts'), 'files'], { env })
  const out = execFileSync('/bin/zsh', [join(REPO, 'scripts', 'run-session.sh')], { env: { ...env, CLAUDE_WA_XCODE_SELECT: '/usr/bin/false', CLAUDE_WA_APPS_SCAN_MS: '2000' }, encoding: 'utf8' })
  const envFile = out.match(/ENVFILE=(\S+)/)?.[1]
  assert.ok(envFile && existsSync(envFile), out)
  // a login shell (path_helper puts /usr/bin first), then the env file, as Claude Code runs it before each Bash command
  const r = spawnSync('/bin/zsh', ['-l', '-c', `source ${envFile}; command -v python3; python3 -c 1; echo rc=$?`], { env: { HOME: join(s, 'fh'), ZDOTDIR: join(s, 'fh'), PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
  assert.match(r.stdout, new RegExp(`${join(s, 'app', 'no-apple-tools', 'python3').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\n`))
  assert.match(r.stderr, /python3: Apple's command line tools aren't on this Mac/)
  assert.match(r.stdout, /rc=127/)
})
