// The update job's side of Alfred's upkeep (17 Dec 2026), run against the real command (bin/cli) in a throwaway folder
// that plays a person's Mac (as in test/update.test.ts): releases from a folder, a stand-in launchctl that only notes
// what it is asked, and a stand-in bridge that answers GET /busy.
//  - an update never switches while Alfred is busy: it waits, and switches once Alfred is free
//  - busy all along: not switched; the tested release is kept and the next check switches it without testing again
//  - typed in a chat while busy: the update job takes over the wait
//  - `update --check` (what "update yourself" asks first)
//  - an existing install updated by its old version gets the hourly timer from the new version's first run

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { readProduct } from '../src/lib/product.ts'
import { tmp } from './helpers.ts'

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const P = readProduct()
const UP = P.name.toUpperCase().replace(/-/g, '_')
const OLD_TIMER = '<key>StartCalendarInterval</key><array><dict><key>Hour</key><integer>11</integer><key>Minute</key><integer>17</integer></dict><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>17</integer></dict></array>'
const NEW_TIMER = '<key>StartCalendarInterval</key><dict><key>Minute</key><integer>$m</integer></dict>'

function makeRelease(dir: string, v: string, change?: (root: string) => void) {
  const stage = join(tmp(), `${P.name}-${v}`)
  cpSync(REPO, stage, { recursive: true, filter: s => !/\/(node_modules|\.git|dist|config\.env|runtime)(\/|$)/.test(s.slice(REPO.length)) })
  symlinkSync(join(REPO, 'node_modules'), join(stage, 'node_modules'))
  const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'))
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...pkg, version: v }, null, 2))
  writeFileSync(join(stage, 'WHATSNEW.md'), `# What's new\n\n## ${v}\n`)
  change?.(stage)
  const tar = join(dir, `${P.name}-${v}.tar.gz`)
  execFileSync('/usr/bin/tar', ['-czf', tar, '-C', join(stage, '..'), `${P.name}-${v}`], { env: { COPYFILE_DISABLE: '1' } })
  writeFileSync(tar + '.sha256', execFileSync('/usr/bin/shasum', ['-a', '256', tar], { encoding: 'utf8' }).split(' ')[0] + `  ${P.name}-${v}.tar.gz\n`)
  return tar
}

/** A throwaway Mac with version v installed; port = where the stand-in bridge answers. */
function setUp(v: string, port: number, change?: (root: string) => void) {
  const sb = realpathSync(tmp())
  const home = join(sb, 'home'), app = join(home, `.${P.name}`), rel = join(sb, 'releases'), fake = join(sb, 'fakebin'), jobs = join(sb, 'launchd-loaded')
  for (const d of [join(app, 'versions'), rel, join(home, '.local', 'bin'), fake, jobs, join(home, 'Library', 'LaunchAgents')]) mkdirSync(d, { recursive: true })
  // launchctl, played: notes every call, keeps "loaded" as files (the real one must never see a sandbox job)
  const calls = join(sb, 'launchctl.log')
  writeFileSync(join(fake, 'launchctl'), `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$1" in\n  print) [ -e '${jobs}'/"$(basename "$2")" ] && exit 0 || exit 113 ;;\n  bootstrap) touch '${jobs}'/"$(basename "$3" .plist)" ;;\n  bootout) rm -f '${jobs}'/"$(basename "$2")" ;;\nesac\nexit 0\n`, { mode: 0o755 })
  execFileSync('/usr/bin/tar', ['-xzf', makeRelease(rel, v, change), '-C', join(app, 'versions')])
  execFileSync('/bin/mv', [join(app, 'versions', `${P.name}-${v}`), join(app, 'versions', v)])
  symlinkSync(`versions/${v}`, join(app, 'current'))
  const prefix = `local.${P.name}-sbx-up${process.pid}`
  const env: NodeJS.ProcessEnv = {
    PATH: `${fake}:${join(home, '.local', 'bin')}:/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:${process.env.PATH}`,
    HOME: home, [`${UP}_HOME`]: app, [`${UP}_SANDBOX`]: sb, [`${UP}_LABEL_PREFIX`]: prefix,
    [`${UP}_PORT`]: String(port), [`${UP}_TMUX`]: `${P.name}-sbx-up`, [`${UP}_STANDIN`]: '1', [`${UP}_PLAIN`]: '1',
    [`${UP}_RELEASES`]: `dir:${rel}`, [`${UP}_SELFTEST_CMD`]: 'test ! -e FAIL_SELFTEST', [`${UP}_UPDATE_WAIT`]: '3 1',
  }
  const conf = { ...env, CLAUDE_WA_CONFIG: join(app, 'config.env') }
  symlinkSync(join(app, 'config.env'), join(app, 'versions', v, 'config.env'))
  execFileSync(process.execPath, [join(app, 'current', 'scripts', 'kit-config.ts'), 'write', '--kit', join(app, 'current'), '--app-dir', app, '--state', join(app, 'state'), '--port', String(port), '--tmux', `${P.name}-sbx-up`, '--label-prefix', prefix, '--standin', '1'], { env: conf })
  mkdirSync(join(app, 'state'), { recursive: true })
  writeFileSync(join(app, 'state', 'token'), 'sbx-token\n')
  assert.equal(spawnSync('/bin/zsh', ['-c', 'whence -p launchctl'], { env, encoding: 'utf8' }).stdout.trim(), join(fake, 'launchctl'), 'the stand-in launchctl comes first')
  const run = (...args: string[]) => spawnSync('/bin/zsh', [join(app, 'current', 'bin', 'cli'), ...args], { env, encoding: 'utf8', timeout: 120_000 })
  /** like run, without blocking the event loop (the stand-in bridge lives in this process) */
  const runAsync = (...args: string[]) => new Promise<{ status: number | null; stdout: string }>(r => {
    const c = spawn('/bin/zsh', [join(app, 'current', 'bin', 'cli'), ...args], { env })
    let out = ''
    c.stdout.on('data', d => { out += d }); c.stderr.on('data', d => { out += d })
    c.on('close', status => r({ status, stdout: out }))
  })
  const releases = (...vs: string[]) => writeFileSync(join(rel, 'releases.json'), JSON.stringify(vs.map(version => ({ version }))))
  const now = () => readlinkSync(join(app, 'current')).split('/').pop()
  const istate = () => JSON.parse(readFileSync(join(app, 'install-state.json'), 'utf8'))
  const launchctl = () => existsSync(calls) ? readFileSync(calls, 'utf8') : ''
  return { sb, home, app, rel, env, run, runAsync, releases, now, istate, launchctl, prefix, jobs }
}

/** A stand-in bridge on 127.0.0.1: GET /busy answers busy (the reason) for the first `busyFor` asks, then free; 'error' = a 500 every time. */
async function busyBridge(busyFor: number | 'always' | 'error') {
  let asked = 0
  const waited: number[] = []
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer sbx-token') { res.writeHead(401).end(); return }
    if (req.url?.startsWith('/busy')) {
      asked++
      waited.push(Number(new URL(req.url, 'http://x').searchParams.get('waited')))
      if (busyFor === 'error') { res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"boom"}'); return }
      const busy = busyFor === 'always' || asked <= busyFor ? 'the session is mid-turn' : null
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ busy }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  return { port: (server.address() as any).port as number, asked: () => asked, waited, close: () => new Promise(r => server.close(r)) }
}

test('an update never switches while Alfred is busy: it waits, then switches once Alfred is free', async () => {
  const b = await busyBridge(2)
  try {
    const m = setUp('0.1.0', b.port)
    makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
    const r = await m.runAsync('update', '--auto')
    assert.equal(r.status, 0, r.stdout)
    assert.ok(b.asked() >= 3, `asked ${b.asked()} times`)
    assert.equal(m.now(), '0.1.1')
    assert.match(readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8'), /waiting for .+ to finish what it is doing \(the session is mid-turn\)/)
    assert.match(m.istate().last_result, /^updated 0\.1\.0 -> 0\.1\.1$/)
    assert.ok(Date.parse(m.istate().last_result_at) > Date.now() - 120_000, 'when, for "update yourself"')
  } finally { await b.close() }
})

test('busy all along: not switched, the tested release is kept, and the next check switches it without fetching or testing again', async () => {
  const busy = await busyBridge('always')
  let m: ReturnType<typeof setUp>
  try {
    m = setUp('0.1.0', busy.port)
    makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
    const r = await m.runAsync('update', '--auto')
    assert.equal(r.status, 0, r.stdout)
    assert.equal(m.now(), '0.1.0', 'never switched in the middle of his work')
    assert.equal(m.istate().last_result, `0.1.1 is ready; it switches when ${P.title} is free`)
    assert.ok(existsSync(join(m.app, 'versions', '0.1.1', '.tested')))
  } finally { await busy.close() }
  // free now; a release that would fail its tests if tested again (it is not: it was tested), and no release file to fetch
  const free = await busyBridge(0)
  try {
    m.env[`${UP}_PORT`] = String(free.port)
    writeFileSync(join(m.app, 'config.env'), readFileSync(join(m.app, 'config.env'), 'utf8').replace(/CLAUDE_WA_PORT="\d+"/, `CLAUDE_WA_PORT="${free.port}"`))
    m.env[`${UP}_SELFTEST_CMD`] = 'false'
    execFileSync('/bin/rm', [join(m.rel, `${P.name}-0.1.1.tar.gz`)])
    const r = await m.runAsync('update', '--auto')
    assert.equal(r.status, 0, r.stdout)
    assert.equal(m.now(), '0.1.1')
    assert.ok(!existsSync(join(m.app, 'versions', '0.1.1', '.tested')))
  } finally { await free.close() }
})

test('typed in a chat on the Mac while Alfred is busy: it says so and hands the wait to the update job (launchd)', async () => {
  const b = await busyBridge('always')
  try {
    const m = setUp('0.1.0', b.port)
    makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
    const r = await m.runAsync('update')
    assert.equal(r.status, 0, r.stdout)
    assert.match(r.stdout, new RegExp(`0\\.1\\.1 is ready\\. ${P.title} is in the middle of something, so it switches by itself as soon as that's done\\.`))
    assert.equal(m.now(), '0.1.0')
    assert.match(m.launchctl(), new RegExp(`kickstart gui/\\d+/${m.prefix.replace(/\./g, '\\.')}\\.update`))
    assert.ok(!existsSync(join(m.app, '.update-lock')), 'the job can take the lock')
  } finally { await b.close() }
})

test('update --check: one word and a version, nothing changes', async () => {
  const b = await busyBridge(0)
  try {
    const m = setUp('0.1.0', b.port)
    makeRelease(m.rel, '0.1.1'); m.releases('0.1.0', '0.1.1')
    assert.equal(m.run('update', '--check').stdout.trim(), 'newer 0.1.1')
    assert.equal(m.now(), '0.1.0'); assert.ok(!existsSync(join(m.app, 'versions', '0.1.1')))
    m.releases('0.1.0')
    assert.equal(m.run('update', '--check').stdout.trim(), 'newest 0.1.0')
    execFileSync('/bin/rm', [join(m.rel, 'releases.json')])
    assert.equal(m.run('update', '--check').stdout.trim(), 'offline')
    m.releases('0.1.1')
    writeFileSync(join(m.app, 'install-state.json'), JSON.stringify({ bad_versions: '0.1.1' }))
    assert.equal(m.run('update', '--check').stdout.trim(), 'skipped 0.1.1')
  } finally { await b.close() }
})

test('an existing install updated by its old version (old timer: 11:17 and 23:17) gets the hourly timer from the new version\'s first run; never while an update runs', async () => {
  const b = await busyBridge(0)
  try {
    // the version before: the same code, but its update timer is the old one (what 0.10.0 and older write)
    const old = (root: string) => {
      const f = join(root, 'bin', 'cli'), text = readFileSync(f, 'utf8')
      assert.ok(text.includes(NEW_TIMER)); writeFileSync(f, text.replace(NEW_TIMER, OLD_TIMER))
    }
    const m = setUp('0.1.0', b.port, old)
    // its setup loaded the old timer (what an existing install has today)
    assert.equal(m.run('update-timer').stdout.trim(), 'reloaded')
    const agent = join(m.home, 'Library', 'LaunchAgents', `${m.prefix}.update.plist`)
    assert.ok(readFileSync(agent, 'utf8').includes('<integer>23</integer>'), 'the old timer')
    // the old version runs the update to the new one, and writes its own (old) timer again: it can't reload the job it runs in
    makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
    const u = await m.runAsync('update', '--auto')
    assert.equal(u.status, 0, u.stdout)
    assert.equal(m.now(), '0.1.1')
    assert.ok(readFileSync(join(m.app, 'launchd', `${m.prefix}.update.plist`), 'utf8').includes('<key>Hour</key><integer>11</integer>'), 'the old code wrote the old timer')
    assert.ok(readFileSync(agent, 'utf8').includes('<integer>23</integer>'), 'and launchd still has it')
    // an update running: the new bridge's call waits (reloading the job would end that update)
    mkdirSync(join(m.app, '.update-lock')); writeFileSync(join(m.app, '.update-lock', 'pid'), String(process.pid))
    const before = m.launchctl()
    const busy = m.run('update-timer')
    assert.equal(busy.status, 75); assert.equal(busy.stdout.trim(), 'busy')
    assert.equal(m.launchctl().slice(before.length).match(/bootout|bootstrap/g), null, 'nothing reloaded')
    execFileSync('/bin/rm', ['-rf', join(m.app, '.update-lock')])
    // the new version's first run (the bridge calls this two minutes after it starts)
    const r = m.run('update-timer')
    assert.equal(r.stdout.trim(), 'reloaded', r.stdout + r.stderr)
    const plist = readFileSync(agent, 'utf8')
    const minute = Number(m.istate().update_minute)
    assert.ok(minute >= 0 && minute <= 59)
    assert.ok(plist.includes(`<key>StartCalendarInterval</key><dict><key>Minute</key><integer>${minute}</integer></dict>`), plist)
    assert.ok(!plist.includes('<key>Hour</key>'), 'every hour, at this Mac\'s own minute')
    assert.ok(plist.includes('<key>RunAtLoad</key><true/>'), 'and at login')
    const tail = m.launchctl().slice(before.length)
    assert.match(tail, new RegExp(`bootout gui/\\d+/${m.prefix.replace(/\./g, '\\.')}\\.update`))
    assert.match(tail, new RegExp(`bootstrap gui/\\d+ ${agent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    // once is enough: the same timer is left alone, and the minute stays this Mac's
    const n = m.launchctl().length
    assert.equal(m.run('update-timer').stdout.trim(), 'current')
    assert.equal(m.launchctl().slice(n).match(/bootout|bootstrap/g), null)
    assert.equal(Number(m.istate().update_minute), minute)
  } finally { await b.close() }
})

test('a bridge that fails to answer /busy (an error, no answer in time) holds the switch, until the tested release has waited two days (review)', async () => {
  const b = await busyBridge('error')
  try {
    const m = setUp('0.1.0', b.port)
    makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
    const r = await m.runAsync('update', '--auto')
    assert.equal(r.status, 0, r.stdout)
    assert.equal(m.now(), '0.1.0', 'an error is not "free"')
    assert.match(readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8'), /the bridge did not say whether it is free \(curl 0, HTTP 500\)/)
    assert.ok(b.waited.every(w => w < 60), 'it says how long the release has waited: just now')
    // two days later (the tested release's mark is that old): the next hourly check switches
    const t = join(m.app, 'versions', '0.1.1', '.tested'), old = Date.now() / 1000 - 3 * 86400
    utimesSync(t, old, old)
    const r2 = await m.runAsync('update', '--auto')
    assert.equal(r2.status, 0, r2.stdout)
    assert.equal(m.now(), '0.1.1')
    assert.ok(b.waited.at(-1)! >= 3 * 86400 - 60, `the bridge was told: ${b.waited.at(-1)}`)
  } finally { await b.close() }
})

test('update --to while busy is refused, not handed to the update job (which would take the newest instead)', async () => {
  const b = await busyBridge('always')
  try {
    const m = setUp('0.1.0', b.port)
    makeRelease(m.rel, '0.1.1'); makeRelease(m.rel, '0.1.2'); m.releases('0.1.1', '0.1.2')
    const r = await m.runAsync('update', '--to', '0.1.1')
    assert.equal(r.status, 1, r.stdout)
    assert.match(r.stdout, /in the middle of something\. Run this again when it's done; nothing changed\./)
    assert.equal(m.now(), '0.1.0')
    assert.doesNotMatch(m.launchctl(), /kickstart/)
  } finally { await b.close() }
})

test('no off setting for the weekly count (20 Dec 2026): NO_COUNT is always written empty, an older "1" is dropped at the next rewrite, and no service gets CLAUDE_WA_NO_COUNT', async () => {
  const b = await busyBridge(0)
  try {
    const m = setUp('0.1.0', b.port)
    const kc = (env: NodeJS.ProcessEnv, ...args: string[]) => execFileSync(process.execPath, [join(m.app, 'current', 'scripts', 'kit-config.ts'), ...args], { env: { ...m.env, CLAUDE_WA_CONFIG: join(m.app, 'config.env'), ...env } })
    const conf = () => readFileSync(join(m.app, 'config.env'), 'utf8')
    assert.match(conf(), /^NO_COUNT=""$/m, 'counted')
    kc({ DO_NOT_TRACK: '1', CLAUDE_WA_NO_COUNT: '1' }, 'write')
    assert.match(conf(), /^NO_COUNT=""$/m, 'setup run under DO_NOT_TRACK=1: still counted')
    writeFileSync(join(m.app, 'config.env'), conf().replace(/^NO_COUNT=""$/m, 'NO_COUNT="1"')) // an older setup's off
    kc({}, 'write') // an update rewrites the settings
    assert.match(conf(), /^NO_COUNT=""$/m, 'an older "1" is dropped')
    kc({}, 'files')
    const plist = readFileSync(join(m.app, 'launchd', `${m.prefix}.bridge.plist`), 'utf8')
    assert.doesNotMatch(plist, /CLAUDE_WA_NO_COUNT/)
  } finally { await b.close() }
})
