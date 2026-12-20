// Alfred never stops because its Claude sign-in lapsed (19 Dec 2026: a LOGIN report from a friend's Mac, no logs).
// Most Alfreds run on the Mac's own claude.ai login, shared with the person's own Claude Code: renewed in the keychain by
// whichever process gets there first, and it ends by itself now and then (code.claude.com/docs/en/authentication, "Check
// when a stored login ends"). So a refusal now gets a quiet fresh session on the next sign-in this Mac has, she is told
// only when that one is refused too, a fix made anywhere on the Mac is picked up in minutes, and the report says which
// sign-in lapsed and how, as fixed words. Each story fails without its change. Stand-ins only: no real sign-in or token.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  LOGIN_TELL_MS, RETRY_LOGIN_MS, SIGNIN_CHECK_MS, SIGNIN_FILE, TOKEN_REFUSED_FILE, TOKEN_REFUSED_FOR_MS, blockedCode, blockedLine, loginWhy, markTokenRefused, readBlocked,
  refusedTokenPrint, retried, sessionSignin, signinSource, stepBlocked, tokenPrint, watchSignin,
} from '../src/lib/claude-blocked.ts'
import { decideBreaks } from '../src/lib/break-report.ts'
import { problemShape } from '../src/lib/problem-report.ts'
import { ClaudeAuth } from '../src/lib/reactpick.ts'
import { addedKeys, noteRefused, refusedNow } from '../src/lib/ccd.ts'
import { detect, renderConfig, sessionConf } from '../scripts/kit-config.ts'
import { DEFAULTS } from '../src/lib/features.ts'
import { readProduct } from '../src/lib/product.ts'
import { selfMsg, startBridge, tmp, until } from './helpers.ts'

const ROOT = join(import.meta.dirname, '..')
const M = 60_000
const T0 = Date.UTC(2026, 11, 19, 10, 0, 0)
const iso = (ms: number) => new Date(ms).toISOString()
/** Claude Code's refusal, as it writes it into the session's chat file (an API error line with a "<synthetic>" model) */
const refusal = (ms: number, text: string, error: string | undefined = 'authentication_failed') =>
  JSON.stringify({ type: 'assistant', timestamp: iso(ms), isApiErrorMessage: true, ...(error ? { error } : {}), version: '2.1.353', message: { model: '<synthetic>', content: [{ type: 'text', text }] } })
const answer = (ms: number) => JSON.stringify({ type: 'assistant', timestamp: iso(ms), message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] } })
const login = (at: number, why: 'EXPIRED' | 'NO_LOGIN' = 'EXPIRED') => ({ state: 'blocked' as const, kind: 'login' as const, resets: null, at, why })

// ------------------------------------------------------------------------------------------------- what Claude said

test('every way Claude Code says a sign-in was refused is read as a lapsed sign-in, with how as a fixed word', () => {
  const cases: [string, string | undefined, string][] = [
    ['Login expired · Please run /login', 'authentication_failed', 'EXPIRED'],
    ['Failed to authenticate: OAuth session expired and could not be refreshed', 'authentication_failed', 'EXPIRED'],
    ['Login reached its time limit · Please run /login', 'authentication_failed', 'TIME_LIMIT'],
    ['Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs', undefined, 'TIME_LIMIT'],
    ['Not logged in · Please run /login', undefined, 'NO_LOGIN'],
    ['Authentication required · Sign in again to continue', undefined, 'NO_LOGIN'],
    ['Failed to authenticate: OAuth token revoked', undefined, 'REVOKED'],
    ['API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired."}}', undefined, 'EXPIRED'],
    ['Your sign-in was not accepted. Run `claude auth login` (or /login in a local session), then try again.', undefined, 'REFUSED'],
    ['Invalid API key · Please run /login', undefined, 'REFUSED'],
    ['Claude Code could not read the macOS keychain. Please run /login', undefined, 'KEYCHAIN'],
  ]
  for (const [text, error, why] of cases) {
    assert.deepEqual(readBlocked(refusal(T0 + 1000, text, error), T0), { state: 'blocked', kind: 'login', resets: null, at: T0 + 1000, why }, text)
    assert.equal(loginWhy(text), why, text)
  }
  // never its words: an unknown wording is still a lapse, as OTHER
  assert.deepEqual(readBlocked(refusal(T0 + 1000, 'Something new about your sign-in'), T0), { state: 'blocked', kind: 'login', resets: null, at: T0 + 1000, why: 'OTHER' })
})

// ---------------------------------------------------------------------------------------------- mended before told

test('a lapsed sign-in gets a quiet fresh session at once; she hears nothing when that one answers', () => {
  let r = stepBlocked({ now: T0, seen: login(T0), prev: null, waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  assert.equal(r.tell, null, 'not told yet: a fresh session often mends it')
  assert.match(r.retry ?? '', /sign-in problem/)
  // the watchdog really restarted it: the fresh session has said nothing yet, so nothing is said either
  const spell = retried(r.spell!, T0 + 20_000)
  r = stepBlocked({ now: T0 + 60_000, seen: { state: 'quiet' }, prev: spell, waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  assert.equal(r.tell, null); assert.equal(r.retry, null)
  // it answered what waited: the spell ends, never told
  r = stepBlocked({ now: T0 + 90_000, seen: { state: 'answered', at: T0 + 85_000 }, prev: r.spell, waiting: false, busy: false, viaCcd: false, source: 'MAC' })
  assert.equal(r.spell, null); assert.equal(r.clear, true); assert.equal(r.tell, null)
})

test('she is told when the fresh session is refused too, or after ten minutes when no fresh session could be tried', () => {
  const first = stepBlocked({ now: T0, seen: login(T0), prev: null, waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  const spell = retried(first.spell!, T0 + 20_000)
  // the old session's refusal again is not news; the fresh one's refusal (after the retry) is
  assert.equal(stepBlocked({ now: T0 + 40_000, seen: login(T0), prev: spell, waiting: true, busy: false, viaCcd: false, source: 'MAC' }).tell, null)
  const again = stepBlocked({ now: T0 + 2 * M, seen: login(T0 + 100_000, 'NO_LOGIN'), prev: spell, waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  assert.deepEqual(again.tell, { kind: 'login', resets: null, waiting: true })
  // nothing waiting (a timed task ran into it) or always busy: no fresh session can test it, so after ten minutes
  const quiet = stepBlocked({ now: T0, seen: login(T0), prev: null, waiting: false, busy: false, viaCcd: false, source: 'MAC' })
  assert.equal(quiet.tell, null); assert.equal(quiet.retry, null)
  assert.equal(stepBlocked({ now: T0 + LOGIN_TELL_MS - 1000, seen: login(T0), prev: quiet.spell, waiting: false, busy: true, viaCcd: false }).tell, null)
  assert.deepEqual(stepBlocked({ now: T0 + LOGIN_TELL_MS, seen: login(T0), prev: quiet.spell, waiting: false, busy: true, viaCcd: false }).tell, { kind: 'login', resets: null, waiting: false })
  // the fresh session says nothing at all (never got what waited, or refused in words not known here): told at ten
  // minutes all the same, never silence (fresh review, 20 Dec 2026)
  let silent = stepBlocked({ now: T0 + 5 * M, seen: { state: 'quiet' }, prev: spell, waiting: true, busy: false, viaCcd: false })
  assert.equal(silent.tell, null)
  silent = stepBlocked({ now: T0 + LOGIN_TELL_MS, seen: { state: 'quiet' }, prev: silent.spell, waiting: true, busy: false, viaCcd: false })
  assert.deepEqual(silent.tell, { kind: 'login', resets: null, waiting: true })
  assert.equal(stepBlocked({ now: T0 + LOGIN_TELL_MS + 20_000, seen: { state: 'quiet' }, prev: silent.spell, waiting: true, busy: false, viaCcd: false }).tell, null, 'once')
  // a limit spell that goes quiet is not told anything new
  assert.equal(stepBlocked({ now: T0 + LOGIN_TELL_MS, seen: { state: 'quiet' }, prev: { kind: 'limit', resets: null, since: T0, told: [], lastRetryAt: null }, waiting: true, busy: false, viaCcd: true }).tell, null)
  // her words: one step at the Mac, and that what waited gets its answer with nothing more from her
  assert.equal(blockedLine('login', null, true), `Claude needs you to sign in again on your Mac. At your Mac, open the Claude app and say: fix ${readProduct().title}'s sign-in. I'll answer what you sent once you have.`)
  assert.equal(blockedLine('login', null, false), `Claude needs you to sign in again on your Mac. At your Mac, open the Claude app and say: fix ${readProduct().title}'s sign-in. Anything you send waits till you have.`)
})

test('once told, a fix made anywhere on the Mac is handed what waited within minutes, not the next hour', () => {
  const first = stepBlocked({ now: T0, seen: login(T0), prev: null, waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  const told = stepBlocked({ now: T0 + 2 * M, seen: login(T0 + 100_000), prev: retried(first.spell!, T0 + 20_000), waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  assert.ok(told.tell)
  // nothing changed: the next try only after RETRY_LOGIN_MS
  assert.equal(stepBlocked({ now: T0 + 10 * M, seen: login(T0 + 100_000), prev: told.spell, waiting: true, busy: false, viaCcd: false, signinChangedAt: null }).retry, null)
  // she signed in again (in her own Claude Code, the Claude app): the sign-in changed after the last try
  const fixed = stepBlocked({ now: T0 + 10 * M, seen: login(T0 + 100_000), prev: told.spell, waiting: true, busy: false, viaCcd: false, signinChangedAt: T0 + 9 * M })
  assert.match(fixed.retry ?? '', /sign-in problem/)
  // a change from before the last try was already tried
  assert.equal(stepBlocked({ now: T0 + 10 * M, seen: login(T0 + 100_000), prev: told.spell, waiting: true, busy: false, viaCcd: false, signinChangedAt: T0 + 10_000 }).retry, null)
  assert.equal(RETRY_LOGIN_MS, 30 * M, 'and a blind try every half hour, within the watchdog\'s 4 restarts an hour')
})

test('the sign-in watch: read at most every two minutes, a change noted with its time, a new source starts afresh', () => {
  let stamp: string | null = 'login false none '
  let reads = 0
  const read = () => { reads++; return stamp }
  let w = watchSignin(null, { now: T0, active: true, source: 'MAC', read })
  assert.deepEqual(w, { source: 'MAC', base: 'login false none ', at: T0, changedAt: null })
  w = watchSignin(w, { now: T0 + 20_000, active: true, source: 'MAC', read })
  assert.equal(reads, 1, 'not every tick: `claude auth status` is a program start')
  stamp = 'login true claude.ai 2027-01-18T10:00:00.000Z'
  w = watchSignin(w, { now: T0 + SIGNIN_CHECK_MS, active: true, source: 'MAC', read })
  assert.equal(w!.changedAt, T0 + SIGNIN_CHECK_MS)
  assert.equal(w!.base, stamp)
  // can't tell (Claude Code didn't answer): no change
  stamp = null
  const same = watchSignin(w, { now: T0 + 2 * SIGNIN_CHECK_MS, active: true, source: 'MAC', read })
  assert.equal(same!.changedAt, T0 + SIGNIN_CHECK_MS)
  // the session moved to another sign-in: its own stamp is the new base, not a change
  stamp = 'token feedc0de5eedbeef'
  const moved = watchSignin(same, { now: T0 + 2 * SIGNIN_CHECK_MS + 1000, active: true, source: 'TOKEN', read })
  assert.deepEqual(moved, { source: 'TOKEN', base: stamp, at: T0 + 2 * SIGNIN_CHECK_MS + 1000, changedAt: null })
  // no lapse: nothing read, nothing kept
  assert.equal(watchSignin(moved, { now: T0, active: false, source: 'MAC', read: () => { throw new Error('read') } }), null)
})

// ----------------------------------------------------------------------------------------------- which sign-in lapsed

test('the report says which sign-in lapsed and how, in fixed words the report endpoint takes', () => {
  assert.equal(blockedCode({ kind: 'login', source: 'MAC', why: 'EXPIRED' }), 'LOGIN_MAC_EXPIRED')
  assert.equal(blockedCode({ kind: 'login', source: 'TOKEN', why: 'REVOKED' }), 'LOGIN_TOKEN_REVOKED')
  assert.equal(blockedCode({ kind: 'login', source: 'CCD', why: 'NO_LOGIN' }), 'LOGIN_CCD_NO_LOGIN')
  assert.equal(blockedCode({ kind: 'login', source: 'MAC', why: 'NO_LOGIN', fromToken: true }), 'LOGIN_MAC_AFTER_TOKEN_NO_LOGIN')
  assert.equal(blockedCode({ kind: 'login' }), 'LOGIN', 'a session started before it was noted')
  assert.equal(blockedCode({ kind: 'limit', source: 'MAC' }), 'LIMIT')
  assert.equal(blockedCode({ kind: 'account' }), 'ACCOUNT')
  const base = { version: '0.11.3', from: '0.11.3', step: 'claude', macos: '27.2.1', chip: 'arm64', node: '26.13.0', error: '', at: '' }
  for (const source of ['TOKEN', 'MAC', 'CCD', 'CCD_MAIN'] as const) {
    for (const why of ['TIME_LIMIT', 'EXPIRED', 'NO_LOGIN', 'REVOKED', 'REFUSED', 'KEYCHAIN', 'OTHER'] as const) {
      for (const fromToken of [false, true]) {
        const code = blockedCode({ kind: 'login', source, why, fromToken })
        assert.equal(problemShape({ ...base, code }), null, code)
      }
    }
  }
  // the spell keeps which sign-in was refused last, and that the saved token went first
  let r = stepBlocked({ now: T0, seen: login(T0), prev: null, waiting: true, busy: false, viaCcd: false, source: 'TOKEN' })
  assert.equal(blockedCode(r.spell!), 'LOGIN_TOKEN_EXPIRED')
  r = stepBlocked({ now: T0 + 2 * M, seen: login(T0 + 100_000, 'NO_LOGIN'), prev: retried(r.spell!, T0 + 20_000), waiting: true, busy: false, viaCcd: false, source: 'MAC' })
  assert.equal(blockedCode(r.spell!), 'LOGIN_MAC_AFTER_TOKEN_NO_LOGIN')
  // and the break report carries it
  const sig = { now: T0, root: '/Users/someone/.alfred/versions/0.11.3', bridgeLog: null, health: { status: 'connected' }, network: () => true, note: null, oldestUnanswered: null }
  assert.deepEqual(decideBreaks({}, { ...sig, blocked: 'login', blockedCode: 'LOGIN_MAC_EXPIRED' }).breaks, [{ step: 'claude', error: '', code: 'LOGIN_MAC_EXPIRED', at: '' }])
  assert.deepEqual(decideBreaks({}, { ...sig, blocked: 'login', blockedCode: 'words, not a code' }).breaks, [{ step: 'claude', error: '', code: 'LOGIN', at: '' }])
})

test('which sign-in the session started on: noted at its start, read only for that session; ccd\'s pick wins', () => {
  const d = tmp()
  writeFileSync(join(d, SIGNIN_FILE), JSON.stringify({ source: 'token', fp: 'feedc0de5eedbeef', at: T0 + 2000 }))
  assert.deepEqual(sessionSignin(d, T0), { source: 'token', fp: 'feedc0de5eedbeef' })
  assert.equal(sessionSignin(d, T0 + M), null, 'a note from an older session')
  assert.equal(signinSource(sessionSignin(d, T0), null), 'TOKEN')
  assert.equal(signinSource({ source: 'keychain' }, null), 'TOKEN')
  assert.equal(signinSource({ source: 'login' }, null), 'MAC')
  assert.equal(signinSource({ source: 'ccd' }, 'k2'), 'CCD')
  assert.equal(signinSource({ source: 'ccd' }, 'main'), 'CCD_MAIN', 'ccd started it on the Mac\'s own login')
  assert.equal(signinSource(null, null), null)
  writeFileSync(join(d, SIGNIN_FILE), JSON.stringify({ source: 'token', fp: 'sk-ant-not-a-print', at: T0 + 2000 }))
  assert.deepEqual(sessionSignin(d, T0), { source: 'token', fp: null }, 'only a print is ever read back')
})

// ------------------------------------------------------------------------------------------- the next sign-in it has

test('a saved token Claude refused is set aside for the quick calls too, until a new one is saved', () => {
  const d = tmp()
  const file = join(d, 'claude-token')
  const old = 'sk-ant-oat01-' + 'A'.repeat(60)
  writeFileSync(file, old + '\n', { mode: 0o600 })
  let now = T0
  const seen: string[] = []
  const auth = new ClaudeAuth({ path: file, keychain: null, now: () => now, log: (_e, x) => seen.push(String(x.source)) })
  assert.equal(auth.token(), old)
  markTokenRefused(d, tokenPrint(old), T0)
  assert.equal(refusedTokenPrint(d, T0), tokenPrint(old))
  assert.ok(!readFileSync(join(d, TOKEN_REFUSED_FILE), 'utf8').includes('sk-ant'), 'its print only, never the token')
  now += 61_000
  assert.equal(auth.token(), null, 'his normal Claude Code login instead')
  assert.equal(auth.source, 'Claude Code login')
  assert.match(seen.at(-1)!, /refused/)
  const fresh = 'sk-ant-oat01-' + 'B'.repeat(60)
  writeFileSync(file, fresh + '\n')
  now += 61_000
  assert.equal(auth.token(), fresh, 'a new token is used again')
  markTokenRefused(d, 'not a print', T0)
  assert.equal(refusedTokenPrint(d, T0), tokenPrint(old), 'nothing but a print is written')
  // set aside for some hours, not for good: a passing refusal must not keep a Mac off its token (fresh review)
  writeFileSync(file, old + '\r\n')
  assert.equal(tokenPrint(old + '\r\n'), tokenPrint(old), 'whitespace never changes the print')
  now = T0 + TOKEN_REFUSED_FOR_MS - 1000
  assert.equal(auth.token(), null)
  now = T0 + TOKEN_REFUSED_FOR_MS + 61_000   // (the token is read again at most once a minute)
  assert.equal(refusedTokenPrint(d, now), null)
  assert.equal(auth.token(), old, 'its turn again')
})

test('ccd: an account whose sign-in was refused is passed over at the next starts, apart from the usage-limit ones', () => {
  const d = tmp()
  noteRefused(d, 'k2', T0)
  assert.deepEqual(refusedNow(d, T0 + 60_000), ['k2'])
  assert.deepEqual(refusedNow(d, T0 + 7 * 3600_000), [], 'tried again after some hours')
  noteRefused(d, 'bad name; rm', T0)
  assert.deepEqual(refusedNow(d, T0 + 60_000), ['k2'])
  // the session start's dry pick passes it over (with the account it stopped at a limit on, if any)
  const home = join(d, 'ccdhome'); mkdirSync(home)
  writeFileSync(join(home, 'config.json'), JSON.stringify({ accounts: [{ key: 'k1' }, { key: 'k2' }] }))
  assert.deepEqual(addedKeys({ CCD_HOME: home }), ['k1', 'k2'])
  const ccd = join(d, 'ccd')
  // a stand-in ccd that picks k2 (the most room) unless it is passed over
  writeFileSync(ccd, '#!/bin/zsh\nif [[ $1 == version ]]; then echo "ccd 1.4.2"; exit 0; fi\nif [[ ,$CCD_SKIP, == *,k2,* ]]; then echo "ccd-account=k1" >&2; else echo "ccd-account=k2" >&2; fi\n')
  chmodSync(ccd, 0o755)
  const state = join(d, 'state'); mkdirSync(state)
  const pick = () => {
    const r = execFileSync(process.execPath, [join(ROOT, 'scripts', 'ccd.ts'), 'session'], { env: { ...process.env, CLAUDE_WA_CCD: ccd, CCD_HOME: home, CLAUDE_WA_STATE: state }, encoding: 'utf8' })
    assert.equal(r.trim().split('\t')[0], ccd, 'started through ccd, not the old way')
    return JSON.parse(readFileSync(join(state, 'session-account.json'), 'utf8')).account
  }
  assert.equal(pick(), 'k2')
  noteRefused(state, 'k2')
  assert.equal(pick(), 'k1', 'the refused account is passed over')
})

// ------------------------------------------------------------------------------------------------ the session start

/** A kit set up on someone's Mac with a stand-in claude that shows whether a token reached it (never the token). */
function kitWith(token: string | null) {
  const kit = join(realpathSync(tmp()), 'kit')
  const home = join(tmp(), 'someone')
  mkdirSync(join(kit, 'scripts'), { recursive: true }); mkdirSync(join(kit, 'home'), { recursive: true })
  cpSync(join(ROOT, 'scripts', 'run-session.sh'), join(kit, 'scripts', 'run-session.sh'))
  const fake = join(kit, 'fake-claude')
  writeFileSync(fake, '#!/bin/sh\n[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && echo "TOKEN-IN-ENV ${#CLAUDE_CODE_OAUTH_TOKEN}"\necho started\n')
  chmodSync(fake, 0o755)
  const c = detect({ kit, home, whichFn: n => (n === 'claude' ? fake : `/opt/homebrew/bin/${n}`) })
  writeFileSync(join(kit, 'config.env'), renderConfig(c))
  writeFileSync(join(kit, 'home', 'session.conf'), sessionConf(DEFAULTS))
  mkdirSync(c.CLAUDE_WA_STATE, { recursive: true })
  if (token) writeFileSync(join(c.CLAUDE_WA_STATE, 'claude-token'), token + '\n', { mode: 0o600 })
  const run = () => execFileSync('/usr/bin/env', ['-i', 'PATH=/usr/bin:/bin', '/bin/zsh', join(kit, 'scripts', 'run-session.sh')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const printed = () => execFileSync('/bin/zsh', [join(kit, 'scripts', 'run-session.sh'), '--print'], { encoding: 'utf8' })
  const note = () => JSON.parse(readFileSync(join(c.CLAUDE_WA_STATE, SIGNIN_FILE), 'utf8'))
  return { kit, state: c.CLAUDE_WA_STATE, run, printed, note }
}

test('the session start notes which sign-in it used (a print of the token, never the token)', () => {
  const token = 'sk-ant-oat01-' + 'Z'.repeat(60)
  const k = kitWith(token)
  const t0 = Date.now()
  assert.match(k.run(), new RegExp(`TOKEN-IN-ENV ${token.length}`))
  const n = k.note()
  assert.equal(n.source, 'token')
  assert.equal(n.fp, tokenPrint(token), 'the shell\'s print is the same as the watchdog\'s')
  assert.ok(n.at >= t0 - 1000)
  assert.ok(!JSON.stringify(n).includes('sk-ant'))
  const none = kitWith(null)
  none.run()
  assert.deepEqual({ ...none.note(), at: 0 }, { source: 'login', fp: '', at: 0 })
})

test('a saved token Claude refused is set aside at the next start: the session starts on the Mac\'s own login instead of stopping', () => {
  const token = 'sk-ant-oat01-' + 'Y'.repeat(60)
  const k = kitWith(token)
  markTokenRefused(k.state, tokenPrint(token), Date.now())
  const out = k.run()
  assert.doesNotMatch(out, /TOKEN-IN-ENV/, 'not the refused token')
  assert.match(out, /started/)
  assert.equal(k.note().source, 'login')
  assert.match(k.printed(), /account: Claude Code login \(the saved token was refused/)
  // a token file with a Windows line end: the same print as the watchdog's
  writeFileSync(join(k.state, 'claude-token'), token + '\r\n')
  assert.doesNotMatch(k.run(), /TOKEN-IN-ENV/, 'the same token, still set aside')
  // set aside over six hours ago: its turn again
  writeFileSync(join(k.state, TOKEN_REFUSED_FILE), JSON.stringify({ fp: tokenPrint(token), at: Date.now() - TOKEN_REFUSED_FOR_MS - 60_000 }))
  assert.match(k.run(), /TOKEN-IN-ENV/)
  markTokenRefused(k.state, tokenPrint(token), Date.now())
  // a new token saved ("fix Alfred's sign-in" makes one): used again
  const fresh = 'sk-ant-oat01-' + 'X'.repeat(60)
  writeFileSync(join(k.state, 'claude-token'), fresh + '\n')
  assert.match(k.run(), new RegExp(`TOKEN-IN-ENV ${fresh.length}`))
  assert.equal(k.note().source, 'token')
})

// --------------------------------------------------------------------- the real watchdog script, end to end

const exec = promisify(execFile)

async function rig() {
  const dir = tmp()
  const chats = tmp()
  writeFileSync(join(dir, 'token'), 'test-token\n')
  const reports = join(dir, 'reports.jsonl')
  const b = await startBridge({ dir })
  ;(b.bridge as any).statusSince = Date.now() - 10 * M
  const channel = spawn('/bin/sleep', ['120'], { stdio: 'ignore' })
  const startFile = join(tmp(), 'started')
  const tmux = join(tmp(), 'tmux')
  writeFileSync(tmux, `#!/bin/sh\ncase "$1" in\n  display) echo "$(cat "${startFile}") ${process.pid}";;\n  capture-pane) cat "$FAKE_PANE";;\nesac\n`)
  chmodSync(tmux, 0o755)
  const pane = join(tmp(), 'pane')
  writeFileSync(pane, 'Done.\n\n❯ \n  ? for shortcuts\n')
  // a stand-in claude for `claude auth status --json` (the watch on the Mac's own login)
  const status = join(tmp(), 'status.json')
  writeFileSync(status, JSON.stringify({ loggedIn: false, authMethod: 'none', loginExpiresAt: null }))
  const claude = join(tmp(), 'claude')
  writeFileSync(claude, `#!/bin/sh\n[ "$1 $2" = "auth status" ] && cat "${status}"\n`)
  chmodSync(claude, 0o755)
  const env = {
    ...process.env, CLAUDE_WA_STATE: dir, CLAUDE_WA_PORT: String(b.port), CLAUDE_WA_TMUX_NAME: 'cwa-login-test', TMUX_BIN: tmux, FAKE_PANE: pane,
    CLAUDE_WA_TRANSCRIPTS: chats, CLAUDE_WA_SESSION_CONF: join(ROOT, 'home/session.conf'), CLAUDE_WA_NO_CONFIG: '1',
    CLAUDE_WA_PROBLEM_URL: `file:${reports}`, CLAUDE_WA_CLAUDE_BIN: claude,
  }
  let file = ''
  /** a session started `agoS` seconds ago on this sign-in (as run-session.sh notes it) */
  const session = (agoS: number, signin: { source: string; fp: string }) => {
    const startedS = Math.floor(Date.now() / 1000) - agoS
    const id = randomUUID()
    writeFileSync(startFile, String(startedS))
    writeFileSync(join(dir, 'session-chat.json'), JSON.stringify({ sessionId: id, at: startedS * 1000 + 1000 }))
    writeFileSync(join(dir, SIGNIN_FILE), JSON.stringify({ ...signin, at: startedS * 1000 + 1000 }))
    file = join(chats, `${id}.jsonl`)
    writeFileSync(file, '')
  }
  const write = (line: string) => appendFileSync(file, line + '\n')
  const beat = () => writeFileSync(join(dir, 'channel-heartbeat'), JSON.stringify({ pid: channel.pid, at: Date.now() }))
  const tickNow = async () => { beat(); return (await exec(process.execPath, [join(ROOT, 'scripts/watchdog.ts'), 'tick'], { env })).stdout.trim() }
  const saved = () => JSON.parse(readFileSync(join(dir, 'watchdog.json'), 'utf8'))
  const edit = (f: (s: any) => void) => { const s = saved(); f(s); writeFileSync(join(dir, 'watchdog.json'), JSON.stringify(s)) }
  const texts = (): string[] => b.sock.toSelf().map((m: any) => String(m.content.text).replace(/^⚛️ /, ''))
  const message = async (id: string, text: string) => {
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, text)] })
    await until(() => (b.bridge.store.db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE kind='message'").get() as any).n >= 1)
    writeFileSync(join(dir, 'channel-cursor'), String(b.bridge.store.lastSeq()))
  }
  const stop = async () => { channel.kill(); await b.bridge.stop() }
  return { ...b, dir, reports, status, session, write, tickNow, saved, edit, texts, message, stop }
}

test('watchdog script: a refused saved token → a quiet fresh session on the Mac\'s login (token set aside); refused too → one line and a LOGIN_MAC_AFTER_TOKEN report; signed in again → handed over in minutes', async () => {
  const r = await rig()
  try {
    const fp = 'feedc0de5eedbeef'
    r.session(600, { source: 'token', fp })
    await r.message('L1', 'book the table for 8')
    r.write(refusal(Date.now(), 'Failed to authenticate: OAuth token revoked'))
    const out = await r.tickNow()
    assert.match(out, /^restart_session \d+ Claude refused before: trying again after the sign-in problem$/, out)
    const before = r.texts().length
    assert.ok(!r.texts().some(t => /sign in again/.test(t)), 'nothing said yet')
    assert.equal(refusedTokenPrint(r.dir), fp, 'the refused token is set aside for the next start')
    assert.match(readFileSync(join(r.dir, 'watchdog.log'), 'utf8'), /"event":"claude_login_retry","source":"TOKEN","why":"REVOKED","told":false/)
    // the keeper started the fresh session on the Mac's own login; it was refused too
    r.session(5, { source: 'login', fp: '' })
    r.write(refusal(Date.now() + 1000, 'Not logged in · Please run /login', undefined))
    await r.tickNow()
    await until(() => r.texts().length > before)
    assert.equal(r.texts().at(-1), blockedLine('login', null, true))
    const sent = readFileSync(r.reports, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(sent.map(p => [p.step, p.code]), [['claude', 'LOGIN_MAC_AFTER_TOKEN_NO_LOGIN']])
    assert.equal(problemShape(sent[0]), null)
    // the sign-in watch reads the Mac's own login; she signs in again in her own Claude Code two minutes later
    await r.tickNow()
    assert.equal(r.saved().signin?.source, 'MAC')
    assert.equal(r.saved().signin?.base, 'login false none  token -')
    // (time moves on: the session has run its two minutes, the last restart is old, the last read too)
    r.session(600, { source: 'login', fp: '' })
    r.write(refusal(Date.now() - 1000, 'Not logged in · Please run /login', undefined))
    const later = () => r.edit(s => { s.signin.at -= SIGNIN_CHECK_MS; s.blocked.lastRetryAt -= 10 * M; s.restarts.session = []; s.owed = null })
    later()
    assert.doesNotMatch(await r.tickNow(), /restart_session/, 'nothing changed on the Mac: no restart (the next blind one is half an hour out)')
    writeFileSync(r.status, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2027-01-18T10:00:00.000Z' }))
    later()
    const fixed = await r.tickNow()
    assert.match(fixed, /^restart_session \d+ Claude refused before: trying again after the sign-in problem$/, fixed)
    assert.match(readFileSync(join(r.dir, 'watchdog.log'), 'utf8'), /"event":"claude_signin_changed","source":"MAC"/)
    assert.equal(refusedTokenPrint(r.dir), null, 'the Mac\'s login was refused after the token: the token gets its turn again')
  } finally { await r.stop() }
})

test('watchdog script: the Mac\'s login refused once, then fine for a fresh session → answered, never told, nothing reported', async () => {
  const r = await rig()
  try {
    r.session(600, { source: 'login', fp: '' })
    await r.message('M1', 'what is on my calendar')
    r.write(refusal(Date.now(), 'Login expired · Please run /login'))
    assert.match(await r.tickNow(), /^restart_session /)
    assert.equal(refusedTokenPrint(r.dir), null, 'no token to set aside')
    // the fresh session read the renewed login (another program had renewed it in the keychain) and answered
    r.session(5, { source: 'login', fp: '' })
    r.write(answer(Date.now() + 1000))
    await r.tickNow()
    await r.tickNow()
    assert.ok(!r.texts().some(t => /sign in again/.test(t)), JSON.stringify(r.texts()))
    assert.equal(r.saved().blocked, null)
    assert.ok(!existsSync(r.reports), 'mended: nothing to report')
    assert.match(readFileSync(join(r.dir, 'watchdog.log'), 'utf8'), /"event":"claude_answers_again","kind":"login","mended":true,"code":"LOGIN_MAC_EXPIRED"/)
  } finally { await r.stop() }
})
