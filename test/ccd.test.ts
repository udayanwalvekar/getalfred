// ccd by default (src/lib/ccd.ts): his rule, 7 Dec 2026, "If the person has CCD, if not, then you can use whatever
// command they have." Every Claude call goes through ccd when the Mac has it; ccd starting nothing = the old way.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CCD_RECHECK_MS, CCD_REST_MS, CcdState, LIMITED_FOR_MS, SESSION_ACCOUNT_FILE, ccdAccount, ccdEnv, findCcd, limitedNow,
  noteLimited, sessionAccount, stoppedAtLimit,
} from '../src/lib/ccd.ts'
import { spawnClaude, type Spawner } from '../src/lib/reactpick.ts'
import { claudeAsk } from '../src/lib/people-run.ts'
import { WarmHaiku, type WarmChild } from '../src/lib/warm.ts'
import { decideWatch, emptyState, sessionModel, type WatchInput } from '../src/lib/watchdog.ts'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { tmp } from './helpers.ts'

const REPO = new URL('..', import.meta.url).pathname

/** A stand-in ccd: prints its version, and as a call behaves as `script` says. */
function fakeCcd(dir: string, version = '1.4.2', script = ''): string {
  const p = join(dir, 'ccd')
  writeFileSync(p, `#!/bin/zsh\nif [[ $1 == version ]]; then echo "ccd ${version}"; exit 0; fi\n${script}\n`)
  chmodSync(p, 0o755)
  return p
}
function ccdHomeWith(dir: string, accounts: number): string {
  const h = join(dir, 'ccdhome')
  mkdirSync(h, { recursive: true })
  writeFileSync(join(h, 'config.json'), JSON.stringify({ accounts: Array.from({ length: accounts }, (_, i) => ({ key: `a${i}`, plan: 200 })) }))
  return h
}

test('ccd found: new enough, with an added account; else the old way, and why', () => {
  const d = tmp()
  const env = (over: NodeJS.ProcessEnv) => ({ HOME: d, PATH: '/usr/bin:/bin', CCD_HOME: ccdHomeWith(d, 1), ...over })
  const p = fakeCcd(d)
  assert.deepEqual(findCcd(env({ CLAUDE_WA_CCD: p })).ccd, { path: p, version: '1.4.2' })
  assert.match(findCcd(env({ CLAUDE_WA_CCD: p, CCD_HOME: ccdHomeWith(join(d, 'none'), 0) })).why, /no account added/)
  assert.match(findCcd(env({ CLAUDE_WA_CCD: fakeCcd(join(d, 'old') + (mkdirSync(join(d, 'old')), ''), '1.1.9') })).why, /older than 1\.2\.0/)
  assert.match(findCcd(env({ CLAUDE_WA_CCD: 'off' })).why, /switched off/)
  assert.match(findCcd(env({ CLAUDE_WA_NO_CONFIG: '1' })).why, /not looked for/, 'tests and the update self-check never use the real ccd')
  assert.match(findCcd(env({})).why, /no ccd on this Mac/)
  // in ~/.local/bin, which launchd's PATH misses
  mkdirSync(join(d, '.local', 'bin'), { recursive: true })
  const local = fakeCcd(join(d, '.local', 'bin'), '1.5.0')
  assert.deepEqual(findCcd(env({})).ccd, { path: local, version: '1.5.0' })
})

test('ccd found: never sends it anything but `version` while looking', () => {
  const d = tmp()
  const log = join(d, 'asked')
  const p = fakeCcd(d, '1.4.2')
  writeFileSync(p, `#!/bin/zsh\necho "$*" >> ${log}\n[[ $1 == version ]] && echo "ccd 1.4.2"\n`)
  findCcd({ HOME: d, PATH: '/usr/bin:/bin', CCD_HOME: ccdHomeWith(d, 1), CLAUDE_WA_CCD: p })
  assert.equal(readFileSync(log, 'utf8'), 'version\n', 'an older ccd reads an unknown word as words for Claude and starts it')
})

test('ccd finding is kept for 12 hours, looked at again in the background; after ccd started nothing, the old way for 10 minutes', async () => {
  let now = 0
  let finds = 0
  let later = 0
  const s = new CcdState({
    now: () => now,
    find: () => { finds++; return { ccd: { path: '/x/ccd', version: '1.4.2' }, why: 'ccd 1.4.2' } },
    findAsync: async () => { later++; return { ccd: null, why: 'no ccd on this Mac' } },
  })
  assert.equal(s.current()?.path, '/x/ccd')
  now += CCD_RECHECK_MS - 1
  assert.equal(s.current()?.path, '/x/ccd')
  assert.equal(finds + later, 1)
  s.rest(75)
  assert.equal(s.current(), null)
  now += CCD_REST_MS
  assert.equal(s.current()?.path, '/x/ccd', 'the old finding serves while the new look runs: a message never waits on it')
  await new Promise(r => setImmediate(r))
  assert.equal(later, 1)
  assert.equal(s.current(), null, 'ccd gone: the old way')
})

test('ccd environment: CCD_SKIP always set; the Mac login passed over when Alfred has its own token', () => {
  assert.equal(ccdEnv({}, { ownToken: false }).CCD_SKIP, '')
  assert.equal(ccdEnv({}, { ownToken: true }).CCD_SKIP, 'main')
  assert.equal(ccdEnv({}, { ownToken: true, skip: ['k1', 'main'] }).CCD_SKIP, 'main,k1')
  assert.equal(ccdAccount('ccd: using X (40% used)\nccd-account=k9\n'), 'k9')
  assert.equal(ccdAccount('ccd: no account has room. Nothing started.\n'), null)
})

const found = (now = () => 0) => new CcdState({ now, find: () => ({ ccd: { path: '/x/ccd', version: '1.4.2' }, why: 'ccd' }) })

test('a short call goes through ccd; ccd starting nothing = the same call the old way; a call ccd started is never repeated', async () => {
  const calls: { cmd: string; skip?: string; token?: string }[] = []
  let ccdAnswer = { code: 0, stdout: 'ok', timedOut: false, stderr: 'ccd-account=k1\n' }
  const spawn: Spawner = async (cmd, _a, o) => {
    calls.push({ cmd, skip: o.env.CCD_SKIP, token: o.env.CLAUDE_CODE_OAUTH_TOKEN })
    return cmd === '/x/ccd' ? ccdAnswer : { code: 0, stdout: 'old', timedOut: false }
  }
  const state = found()
  let r = await spawnClaude(spawn, ['-p'], { token: 'sk-ant-oat-OWN', stdin: 'hi', timeoutMs: 9000, claudeBin: '/x/claude', ccd: state })
  assert.equal(r.stdout, 'ok')
  assert.deepEqual(calls.at(-1), { cmd: '/x/ccd', skip: 'main', token: 'sk-ant-oat-OWN' }, 'ccd puts the picked account\'s token in itself')
  ccdAnswer = { code: 1, stdout: '', timedOut: false, stderr: 'ccd-account=k1\nAPI Error\n' }
  r = await spawnClaude(spawn, ['-p'], { token: null, stdin: 'hi', timeoutMs: 9000, claudeBin: '/x/claude', ccd: state })
  assert.equal(r.code, 1, 'ccd started it and it failed: not run twice')
  assert.equal(calls.length, 2)
  ccdAnswer = { code: 75, stdout: '', timedOut: false, stderr: 'ccd: no account has room. Nothing started.\n' }
  r = await spawnClaude(spawn, ['-p'], { token: null, stdin: 'hi', timeoutMs: 9000, claudeBin: '/x/claude', ccd: state })
  assert.equal(r.stdout, 'old')
  assert.deepEqual(calls.slice(-2).map(c => c.cmd), ['/x/ccd', '/x/claude'])
  await spawnClaude(spawn, ['-p'], { token: null, stdin: 'hi', timeoutMs: 9000, claudeBin: '/x/claude', ccd: state })
  assert.equal(calls.at(-1)!.cmd, '/x/claude', 'ccd rests after starting nothing')
})

test('ccd still checking accounts when the time runs out: it started nothing, so it rests', async () => {
  const state = found()
  const spawn: Spawner = async () => ({ code: null, stdout: '', timedOut: true, stderr: '' })
  const r = await spawnClaude(spawn, ['-p'], { token: null, stdin: 'hi', timeoutMs: 8000, claudeBin: '/x/claude', ccd: state })
  assert.equal(r.timedOut, true)
  assert.equal(state.current(), null, 'the next calls go the old way, not into the same slow check')
  const s2 = found()
  await spawnClaude(async () => ({ code: null, stdout: '', timedOut: true, stderr: 'ccd-account=k1\n' }), ['-p'], { token: null, stdin: 'hi', timeoutMs: 8000, ccd: s2 })
  assert.equal(s2.current()?.path, '/x/ccd', 'Claude itself was slow: ccd is fine')
})

test('night jobs: ccd still checking when the time runs out = the same call the old way', async () => {
  const d = tmp()
  const claude = join(d, 'claude')
  writeFileSync(claude, '#!/bin/zsh\ncat >/dev/null\necho \'{"result":"from claude","usage":{}}\'\n')
  chmodSync(claude, 0o755)
  const slow = fakeCcd(d, '1.4.2', 'sleep 5')
  const state = new CcdState({ find: () => ({ ccd: { path: slow, version: '1.4.2' }, why: 'ccd' }) })
  assert.equal((await claudeAsk({ token: () => null, claudeBin: claude, ccd: state, timeoutMs: 1500 })('s', 'i'))?.text, 'from claude')
  assert.equal(state.current(), null)
})

test('night jobs: a real stand-in ccd that starts nothing, then the real stand-in claude answers', async () => {
  const d = tmp()
  const claude = join(d, 'claude')
  writeFileSync(claude, '#!/bin/zsh\ncat >/dev/null\necho \'{"result":"from claude","usage":{}}\'\n')
  chmodSync(claude, 0o755)
  const ccd = fakeCcd(d, '1.4.2', 'echo "ccd: no account has room. Nothing started." >&2\nexit 75')
  const state = new CcdState({ find: () => ({ ccd: { path: ccd, version: '1.4.2' }, why: 'ccd' }) })
  const ask = claudeAsk({ token: () => null, claudeBin: claude, ccd: state, timeoutMs: 10_000 })
  assert.equal((await ask('sys', 'in'))?.text, 'from claude')
  assert.equal(state.current(), null, 'resting')
  // and a ccd that starts the call: its answer, no second run
  const ok = fakeCcd(join(d, 'ok') + (mkdirSync(join(d, 'ok')), ''), '1.4.2', `echo "ccd-account=k2" >&2\nexec ${claude}`)
  const s2 = new CcdState({ find: () => ({ ccd: { path: ok, version: '1.4.2' }, why: 'ccd' }) })
  assert.equal((await claudeAsk({ token: () => null, claudeBin: '/nonexistent', ccd: s2, timeoutMs: 10_000 })('s', 'i'))?.text, 'from claude')
})

test('quick-reply process starts through ccd; one that ccd never started makes ccd rest', async () => {
  const started: { cmd: string; skip?: string }[] = []
  const children: { close: (code: number) => void; err: (s: string) => void }[] = []
  const spawn = (cmd: string, _a: string[], o: { env: NodeJS.ProcessEnv }): WarmChild => {
    started.push({ cmd, skip: o.env.CCD_SKIP })
    const on: Record<string, (...a: any[]) => void> = {}
    const errOn: Record<string, (...a: any[]) => void> = {}
    children.push({ close: c => on.close?.(c), err: s => errOn.data?.(s) })
    return {
      stdin: { write: () => true, end: () => {}, on: () => {} } as any,
      stdout: { on: () => {} } as any,
      stderr: { on: (e: string, f: any) => { errOn[e] = f } } as any,
      kill: () => true,
      on: ((e: string, f: any) => { on[e] = f }) as any,
    }
  }
  const state = found()
  const warm = new WarmHaiku({ token: () => null, systemPrompt: 's', spawn, claudeBin: '/x/claude', ccd: state })
  warm.prewarm()
  assert.deepEqual(started[0], { cmd: '/x/ccd', skip: '' })
  children[0]!.err('ccd: no account has room. Nothing started.\n')
  children[0]!.close(75)
  assert.equal(state.current(), null)
  warm.prewarm()
  assert.equal(started[1]!.cmd, '/x/claude', 'the old way while ccd rests')
  warm.stop()
  // a process still at ccd's account check when its first question times out: ccd rests
  const s2 = found()
  const w2 = new WarmHaiku({ token: () => null, systemPrompt: 's', spawn, claudeBin: '/x/claude', ccd: s2, timeoutMs: 20 })
  assert.equal(await w2.ask('hi'), null)
  assert.equal(s2.current(), null)
  w2.stop()
})

const line = (o: Record<string, unknown>) => JSON.stringify(o)
const at = (ms: number) => new Date(ms).toISOString()

test('the main chat stopped at a usage limit: read from the chat file, only since this session started', () => {
  const T = Date.parse('2026-12-07T10:00:00Z')
  const limit = (ms: number) => line({ type: 'assistant', timestamp: at(ms), isApiErrorMessage: true, error: 'rate_limit', apiError: 'usage_limit_reached', message: { model: '<synthetic>', content: [{ type: 'text', text: "You've hit your weekly limit · resets Dec 7 at 9:30am" }] } })
  const off = (ms: number) => line({ type: 'assistant', timestamp: at(ms), isApiErrorMessage: true, error: 'oauth_org_not_allowed', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Your organization has disabled Claude subscription access for Claude Code' }] } })
  const answer = (ms: number) => line({ type: 'assistant', timestamp: at(ms), message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Done' }] } })
  const his = (ms: number) => line({ type: 'user', timestamp: at(ms), message: { content: 'hi' } })
  assert.equal(stoppedAtLimit([his(T + 1000), limit(T + 2000)].join('\n'), T), true)
  assert.equal(stoppedAtLimit([his(T + 1000), off(T + 2000)].join('\n'), T), true)
  assert.equal(stoppedAtLimit([limit(T - 5000), his(T + 1000)].join('\n'), T), false, 'an old limit in a carried-over chat does not count')
  assert.equal(stoppedAtLimit([limit(T + 1000), answer(T + 9000)].join('\n'), T), false, 'it answered after: carried on')
  assert.equal(stoppedAtLimit([line({ type: 'assistant', timestamp: at(T + 1), isApiErrorMessage: true, error: 'server_error', apiError: 'connection_failed', message: { model: '<synthetic>', content: [] } })].join('\n'), T), false)
  assert.equal(stoppedAtLimit('not json\n' + limit(T + 1), T), true)
})

test('an account the session stopped on is passed over for an hour; the session account is this session\'s only', () => {
  const d = tmp()
  noteLimited(d, 'k1', 1000)
  assert.deepEqual(limitedNow(d, 1000 + LIMITED_FOR_MS - 1), ['k1'])
  assert.deepEqual(limitedNow(d, 1000 + LIMITED_FOR_MS), [])
  const sid = 'aaaabbbb-cccc-4ddd-8eee-ffffaaaabbbb'
  writeFileSync(join(d, SESSION_ACCOUNT_FILE), JSON.stringify({ account: 'k2', at: 50_000, sessionId: sid }))
  assert.deepEqual(sessionAccount(d, 49_000), { account: 'k2', sessionId: sid })
  assert.equal(sessionAccount(d, 60_000), null, 'noted for an earlier session')
  assert.equal(sessionAccount(d, null), null)
})

test('session start: ccd\'s pick is the account it really starts on, the chat gets an id; two limits in the hour = the old way', () => {
  const d = tmp()
  const home = ccdHomeWith(d, 3) // a0, a1, a2
  const ccd = fakeCcd(d, '1.4.2', '[[ -n $CCD_DRY_RUN ]] || exit 9\necho "ccd-account=a1" >&2\necho "skip=$CCD_SKIP" >&2')
  const state = join(d, 'state')
  mkdirSync(state)
  const run = () => spawnSync(process.execPath, [join(REPO, 'scripts', 'ccd.ts'), 'session', '--own-token'],
    { env: { ...process.env, CLAUDE_WA_CCD: ccd, CCD_HOME: home, CLAUDE_WA_STATE: state }, encoding: 'utf8' })
  const r = run()
  const [path, skip, sid] = r.stdout.trim().split('\t')
  assert.equal(path, ccd)
  assert.equal(skip, 'main,a0,a2', 'every other account passed over: the real start lands on a1 or starts nothing')
  assert.match(sid!, /^[0-9a-f-]{36}$/)
  assert.deepEqual({ ...JSON.parse(readFileSync(join(state, SESSION_ACCOUNT_FILE), 'utf8')), at: 0 }, { account: 'a1', at: 0, sessionId: sid })
  noteLimited(state, 'a0')
  noteLimited(state, 'a1')
  const again = run()
  assert.equal(again.stdout.trim(), '', 'a limit on one model that ccd\'s check cannot see: no circles, the old way')
  assert.equal(existsSync(join(state, SESSION_ACCOUNT_FILE)), false)
})

test('the session\'s model is read from the last --model: ccd can put the person\'s own words first', () => {
  assert.deepEqual(sessionModel('claude --model opus --dangerously-skip-permissions --model sonnet --effort low --effort medium -n WhatsApp-a1b2c3'),
    { model: 'sonnet', effort: 'medium', tag: 'a1b2c3' })
})

const NOW = Date.parse('2026-12-07T12:00:00Z')
const H = 3600_000
function input(over: Partial<WatchInput> = {}): WatchInput {
  return {
    now: NOW,
    health: { status: 'connected', statusSinceMs: NOW - H, sendTimeoutsInARow: 0 },
    queue: { queued: 50, lastHisMessageAt: NOW - 600_000, lastReplyAt: NOW - 540_000, unanswered: [], oldestUndeliveredAt: null },
    channelCursor: 50,
    session: { running: true, startedAt: NOW - H, busy: null, claudeArgs: null },
    heartbeat: { pid: 5964, at: NOW - 5000 },
    channelInSession: true,
    unansweredSeen: null,
    intended: null,
    rollover: null,
    ...over,
  }
}

test('watchdog: the session ccd started hit its usage limit → started again quietly (ccd picks another account)', () => {
  const r = decideWatch(input({ limit: { account: 'k1' } }), emptyState())
  assert.equal(r.action.do, 'restart_session')
  assert.match((r.action as any).reason, /^usage limit on the account k1/)
  assert.equal(r.state.owed?.tell, false, 'no "was stuck" message for this')
  assert.equal(decideWatch(input({ limit: { account: 'k1' }, session: { running: true, startedAt: NOW - 60_000, busy: null, claudeArgs: null } }), emptyState()).action.do, 'none', 'a session just started is left to start')
  assert.equal(decideWatch(input({ limit: { account: 'k1' }, session: { running: true, startedAt: NOW - H, busy: 'turn running', claudeArgs: null } }), emptyState()).action.do, 'none')
  assert.equal(decideWatch(input({ limit: null }), emptyState()).action.do, 'none')
  // rate-limited like every session restart: never a loop
  const many = { ...emptyState(), restarts: { bridge: [], session: [NOW - 50 * 60_000, NOW - 40 * 60_000, NOW - 30 * 60_000, NOW - 20 * 60_000] } }
  assert.equal(decideWatch(input({ limit: { account: 'k1' } }), many).action.do, 'none')
})
