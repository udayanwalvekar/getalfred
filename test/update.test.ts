// Stories for updates and removal, run against the real command (bin/cli) in a throwaway folder that plays a
// person's Mac: releases come from a folder instead of GitHub, the services are never loaded, and the command's
// sandbox guard is on (it refuses to run unless everything points inside the throwaway folder).
//  - a newer release is checked before anything switches (a quick start check, not the full tests: owner, 17 Dec 2026,
//    "Each Mac runs these tests before they accept an update, don't you think that's a little too much?"), then becomes
//    the one in use; he hears once what's new
//  - a release that doesn't start here is never switched to, is skipped from then on, and the Alfred team hears once
//  - a release that breaks after switching goes back by itself, and the Alfred team hears once
//  - a problem report carries the error's kind and place in Alfred's code only, and is off with the weekly count
//  - rollback, and uninstall (services, the command, the folder)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readProduct } from '../src/lib/product.ts'
import { tmp } from './helpers.ts'

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const P = readProduct()
const UP = P.name.toUpperCase().replace(/-/g, '_')

/** A release tarball made from this checkout, at version v; `change` edits the copy first. */
function makeRelease(dir: string, v: string, change?: (root: string) => void) {
  const stage = join(tmp(), `${P.name}-${v}`)
  // what a release carries: not the packages, git, or this Mac's settings link (an installed version has one)
  cpSync(REPO, stage, { recursive: true, filter: s => !/\/(node_modules|\.git|dist|config\.env|runtime)(\/|$)/.test(s.slice(REPO.length)) })
  symlinkSync(join(REPO, 'node_modules'), join(stage, 'node_modules')) // no download in a test
  const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'))
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...pkg, version: v }, null, 2))
  // its own what's-new section only: the checkout's real one may already have a section for this version number
  writeFileSync(join(stage, 'WHATSNEW.md'), `# What's new\n\n## ${v}\n- Faster replies in ${v}\n- A fix for the morning brief\n`)
  change?.(stage)
  const tar = join(dir, `${P.name}-${v}.tar.gz`)
  execFileSync('/usr/bin/tar', ['-czf', tar, '-C', join(stage, '..'), `${P.name}-${v}`], { env: { COPYFILE_DISABLE: '1' } })
  writeFileSync(tar + '.sha256', execFileSync('/usr/bin/shasum', ['-a', '256', tar], { encoding: 'utf8' }).split(' ')[0] + `  ${P.name}-${v}.tar.gz\n`)
  return tar
}

/** A throwaway Mac with version v installed the way the install line leaves it (minus WhatsApp and services). */
function setUp(v = '0.1.0', change?: (root: string) => void) {
  const sb = realpathSync(tmp())
  const home = join(sb, 'home'), app = join(home, `.${P.name}`), rel = join(sb, 'releases')
  mkdirSync(join(app, 'versions'), { recursive: true }); mkdirSync(rel, { recursive: true }); mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  execFileSync('/usr/bin/tar', ['-xzf', makeRelease(rel, v, change), '-C', join(app, 'versions')])
  execFileSync('/bin/mv', [join(app, 'versions', `${P.name}-${v}`), join(app, 'versions', v)])
  symlinkSync(`versions/${v}`, join(app, 'current'))
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(home, '.local', 'bin')}:/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:${process.env.PATH}`,
    HOME: home, [`${UP}_HOME`]: app, [`${UP}_SANDBOX`]: sb, [`${UP}_LABEL_PREFIX`]: `local.${P.name}-sbx-test${process.pid}`,
    [`${UP}_PORT`]: '4699', [`${UP}_TMUX`]: `${P.name}-sbx-test`, [`${UP}_STANDIN`]: '1', [`${UP}_PLAIN`]: '1',
    [`${UP}_RELEASES`]: `dir:${rel}`, [`${UP}_SELFTEST_CMD`]: 'test ! -e FAIL_SELFTEST',
  }
  const node = process.execPath
  const conf = { ...env, CLAUDE_WA_CONFIG: join(app, 'config.env') }
  symlinkSync(join(app, 'config.env'), join(app, 'versions', v, 'config.env'))
  execFileSync(node, [join(app, 'current', 'scripts', 'kit-config.ts'), 'write', '--kit', join(app, 'current'), '--app-dir', app, '--state', join(app, 'state'), '--port', '4699', '--tmux', `${P.name}-sbx-test`, '--label-prefix', String(env[`${UP}_LABEL_PREFIX`]), '--standin', '1'], { env: conf })
  execFileSync(node, [join(app, 'current', 'scripts', 'kit-config.ts'), 'files'], { env: conf })
  const run = (...args: string[]) => spawnSync('/bin/zsh', [join(app, 'current', 'bin', 'cli'), ...args], { env, encoding: 'utf8', timeout: 120_000 })
  const releases = (...vs: string[]) => writeFileSync(join(rel, 'releases.json'), JSON.stringify(vs.map(version => ({ version }))))
  const now = () => readlinkSync(join(app, 'current')).split('/').pop()
  const istate = () => JSON.parse(readFileSync(join(app, 'install-state.json'), 'utf8'))
  return { sb, home, app, rel, env, run, releases, now, istate }
}

test('a newer release: checked before it switches, then in use; the one before is kept for rollback, and he hears once what is new', () => {
  const m = setUp('0.1.0')
  makeRelease(m.rel, '0.1.1'); m.releases('0.1.0', '0.1.1')
  const r = m.run('update')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /Updated to 0\.1\.1\./)
  assert.equal(m.now(), '0.1.1')
  assert.equal(readlinkSync(join(m.app, 'previous')).split('/').pop(), '0.1.0')
  assert.equal(m.istate().installed, '0.1.1')
  const news = JSON.parse(readFileSync(join(m.app, 'state', 'whats-new.json'), 'utf8'))
  assert.deepEqual(news, { version: '0.1.1', text: "Updated to 0.1.1. What's new:\n• Faster replies in 0.1.1\n• A fix for the morning brief" })
  assert.ok(lstatSync(join(m.app, 'versions', '0.1.1', 'config.env')).isSymbolicLink(), 'every version reads the one settings file')
  assert.match(readFileSync(join(m.app, 'config.env'), 'utf8'), new RegExp(`KIT_DIR="${m.app}/current"`))
  // nothing newer: nothing changes
  assert.match(m.run('update').stdout, /0\.1\.1 is the latest/)
})

test('every part is on for a new install (0.6.0); an install from before 0.6.1 gets every part on with the update (0.6.1, once)', () => {
  const saved = (m: ReturnType<typeof setUp>) => readFileSync(join(m.app, 'state', 'kit-settings.json'), 'utf8')
  const fresh = setUp('0.1.0')
  const features = JSON.parse(saved(fresh)).features
  assert.deepEqual(Object.keys(features).filter(f => !features[f]), [], 'a new install: every part on')
  assert.equal(JSON.parse(saved(fresh)).version, 2, 'saved as version 2: the one-time switch-on never touches it')
  for (const h of ['## Build your own feature: add-ons', '## People notes: who is who in his chats', '## Talk for me: chatting with one person']) {
    assert.ok(readFileSync(join(fresh.app, 'home', 'CLAUDE.md'), 'utf8').includes(h), `the session reads: ${h}`)
  }
  // made by a version from before 0.6.1 (0.5.0 started these four off at one time or another): its setup saved every
  // switch, as version 1, and that version kept them
  const before = setUp('0.1.0', root => {
    const f = join(root, 'src', 'lib', 'features.ts')
    let text = readFileSync(f, 'utf8')
    for (const [a, b] of [
      ['OFF_BY_DEFAULT: Feature[] = []', "OFF_BY_DEFAULT: Feature[] = ['people', 'talkForMe', 'agentRelay', 'addons']"],
      ['export const SETTINGS_VERSION = 2', 'export const SETTINGS_VERSION = 1'],
      ['const KEEPS_SWITCHES_FROM = 2', 'const KEEPS_SWITCHES_FROM = 1'],
    ]) { assert.ok(text.includes(a!), a); text = text.replace(a!, b!) }
    writeFileSync(f, text)
  })
  const was = JSON.parse(saved(before))
  assert.equal(was.version, 1)
  for (const f of ['people', 'talkForMe', 'agentRelay', 'addons']) assert.equal(was.features[f], false, `the old version saved ${f} off`)
  assert.doesNotMatch(readFileSync(join(before.app, 'home', 'CLAUDE.md'), 'utf8'), /## People notes|## Talk for me/, 'and its session was not told about them')
  makeRelease(before.rel, '0.1.1'); before.releases('0.1.0', '0.1.1')
  const r = before.run('update')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(before.now(), '0.1.1')
  // the new version reads that file as every part on (his words, 11 Dec 2026: "They should get everything switched
  // on."), so the session's rules made during the update already have them; the bridge saves the file as version 2 at
  // its first start (test/features.test.ts plays that start), which never comes in this sandbox
  const rules = readFileSync(join(before.app, 'home', 'CLAUDE.md'), 'utf8')
  for (const h of ['## Build your own feature: add-ons', '## People notes: who is who in his chats', '## Talk for me: chatting with one person']) assert.ok(rules.includes(h), `the session now reads: ${h}`)
  const list = spawnSync(process.execPath, [join(before.app, 'current', 'scripts', 'features.ts'), 'list'], { env: { ...before.env, CLAUDE_WA_CONFIG: join(before.app, 'config.env') }, encoding: 'utf8' })
  assert.doesNotMatch(list.stdout, /^ {2}off/m, 'every part on: ' + list.stdout)
})

test('a release whose start check fails (stand-in) is never switched to, and updates skip it from then on', () => {
  const m = setUp('0.1.0')
  makeRelease(m.rel, '0.1.3', root => writeFileSync(join(root, 'FAIL_SELFTEST'), 'x')); m.releases('0.1.3')
  const r = m.run('update')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /0\.1\.3 failed its checks, so nothing changed: still on 0\.1\.0/)
  assert.equal(m.now(), '0.1.0')
  assert.ok(!existsSync(join(m.app, 'versions', '0.1.3')))
  assert.equal(m.istate().bad_versions, '0.1.3')
  assert.match(m.run('update').stdout, /0\.1\.3 failed its checks before; staying on 0\.1\.0/)
})

test('a release that breaks after switching goes back by itself, and the rollback command goes back one version', () => {
  const m = setUp('0.1.0')
  makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
  assert.equal(m.run('update').status, 0)
  // 0.1.2 starts, but can't read its own settings once it is the one in use
  makeRelease(m.rel, '0.1.2', root => writeFileSync(join(root, 'scripts', 'features.ts'), 'throw new Error("broken release")\n')); m.releases('0.1.1', '0.1.2')
  const reports = join(m.sb, 'problem-reports.jsonl')
  m.env[`${UP}_PROBLEM_URL`] = `file:${reports}`
  const r = m.run('update')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /0\.1\.2 did not run here, so it went back to 0\.1\.1 by itself/)
  assert.equal(m.now(), '0.1.1')
  assert.equal(readlinkSync(join(m.app, 'previous')).split('/').pop(), '0.1.0', 'the version before is still the good one')
  assert.equal(m.istate().bad_versions, '0.1.2')
  // the Alfred team hears which check failed and where in Alfred's code, once
  const sent = readFileSync(reports, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(sent.length, 1, readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8'))
  assert.deepEqual({ ...sent[0], macos: '', chip: '', node: '' }, { version: '0.1.2', from: '0.1.1', step: 'settings', macos: '', chip: '', node: '', error: 'Error', code: '', at: 'scripts/features.ts:1' })
  const back = m.run('rollback')
  assert.match(back.stdout, /Went back: 0\.1\.1 -> 0\.1\.0/)
  assert.equal(m.now(), '0.1.0')
})

test('the full tests no longer run on each Mac: a release whose tests would fail here still switches, after its start check', () => {
  const m = setUp('0.1.0')
  delete m.env[`${UP}_SELFTEST_CMD`] // the real start check
  makeRelease(m.rel, '0.1.1', root => writeFileSync(join(root, 'test', 'zz-fails-here.test.ts'),
    "import { test } from 'node:test'\ntest('fails on this Mac only', () => { throw new Error('a test failing for its own reasons') })\n"))
  m.releases('0.1.1')
  const r = m.run('update')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(m.now(), '0.1.1')
  const check = readFileSync(join(m.app, 'logs', 'start-check-0.1.1.log'), 'utf8')
  assert.match(check, /^ok: \d+ files load$/m, check)
  assert.match(check, /^update --check: newest 0\.1\.1$/m, 'its own updater ran here')
  assert.doesNotMatch(check, /fails on this Mac only|ℹ tests/, 'no test ran')
})

test('a release whose own updater does not work on this Mac is never switched to (it could never update again, nor tell us), and the Alfred team hears which step', () => {
  const m = setUp('0.1.0')
  delete m.env[`${UP}_SELFTEST_CMD`] // the real start check
  const reports = join(m.sb, 'problem-reports.jsonl')
  m.env[`${UP}_PROBLEM_URL`] = `file:${reports}`
  // the way the older macOS's plutil broke 0.10.0's updater: every setting it reads comes back empty here
  makeRelease(m.rel, '0.1.3', root => {
    const f = join(root, 'bin', 'cli')
    const text = readFileSync(f, 'utf8')
    const line = '  v=$($PLUTIL -extract $1 raw -o - $2 2>/dev/null) || return 1'
    assert.ok(text.includes(line))
    writeFileSync(f, text.replace(line, '  return 1   # stands in for a tool that misbehaves on this macOS'))
  })
  m.releases('0.1.3')
  const r = m.run('update')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /0\.1\.3 failed its checks, so nothing changed: still on 0\.1\.0/)
  assert.equal(m.now(), '0.1.0')
  assert.equal(m.istate().bad_versions, '0.1.3')
  const check = readFileSync(join(m.app, 'logs', 'start-check-0.1.3.log'), 'utf8')
  assert.match(check, /^ok: \d+ files load$/m, 'its code loads: only its updater is broken')
  assert.match(check, /^update --check: newer 0\.1\.3$/m, 'it does not know its own version')
  const sent = readFileSync(reports, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(sent.map(s => [s.version, s.from, s.step]), [['0.1.3', '0.1.0', 'updater']])
  // and this Mac's own updater still works: the next good release goes in
  makeRelease(m.rel, '0.1.4'); m.releases('0.1.3', '0.1.4')
  assert.equal(m.run('update').status, 0)
  assert.equal(m.now(), '0.1.4')
})

test('a release whose code does not load here is never switched to, is skipped from then on, and the Alfred team hears once: the kind of error and where, never its words', () => {
  const m = setUp('0.1.0')
  delete m.env[`${UP}_SELFTEST_CMD`] // the real start check
  const reports = join(m.sb, 'problem-reports.jsonl')
  m.env[`${UP}_PROBLEM_URL`] = `file:${reports}`
  // a part that throws as it loads, with words that must never leave the Mac
  let line = 0
  makeRelease(m.rel, '0.1.3', root => {
    const f = join(root, 'src', 'lib', 'jid.ts')
    const text = readFileSync(f, 'utf8').replace(/\n*$/, '\n')
    line = text.split('\n').length
    writeFileSync(f, text + 'throw new TypeError("Maya Rao +1 555 0100 199 wrote: meet at 6")\n')
  })
  m.releases('0.1.3')
  const r = m.run('update')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /0\.1\.3 failed its checks, so nothing changed: still on 0\.1\.0/)
  assert.equal(m.now(), '0.1.0')
  assert.ok(!existsSync(join(m.app, 'versions', '0.1.3')))
  assert.equal(m.istate().bad_versions, '0.1.3')
  const lines = readFileSync(reports, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  const sent = JSON.parse(lines[0])
  assert.deepEqual(Object.keys(sent), ['version', 'from', 'step', 'macos', 'chip', 'node', 'error', 'code', 'at'])
  assert.deepEqual({ ...sent, macos: '', chip: '', node: '' }, { version: '0.1.3', from: '0.1.0', step: 'start', macos: '', chip: '', node: '', error: 'TypeError', code: '', at: `src/lib/jid.ts:${line}` })
  assert.match(sent.macos, /^\d{1,2}(\.\d{1,2}){0,2}$/)
  assert.match(sent.chip, /^(arm64|x64)$/)
  assert.equal(sent.node, process.versions.node)
  assert.doesNotMatch(lines[0], /Maya|Rao|555 0100|0199|meet|wrote|home|Users|sbx|"\//, 'no words, numbers or paths of hers')
  // skipped from then on, and told once
  assert.match(m.run('update').stdout, /0\.1\.3 failed its checks before; staying on 0\.1\.0/)
  assert.equal(readFileSync(reports, 'utf8').trim().split('\n').length, 1)
  // what went is in the update's own log, for anyone looking at this Mac
  assert.match(readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8'), /problem report: sent \{"version":"0\.1\.3","from":"0\.1\.0","step":"start"/)
})

test('a release whose packages do not install is not switched to, and the Alfred team hears the installer\'s code only', () => {
  const m = setUp('0.1.0')
  const reports = join(m.sb, 'problem-reports.jsonl')
  m.env[`${UP}_PROBLEM_URL`] = `file:${reports}`
  m.env[`${UP}_PREPARE_CMD`] = "print 'npm error code ENOTFOUND'; print 'npm error request to https://registry.npmjs.org/x failed for maya@example.com'; false"
  makeRelease(m.rel, '0.1.3', root => rmSync(join(root, 'node_modules'))); m.releases('0.1.3')
  const r = m.run('update')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /0\.1\.3 failed its checks, so nothing changed: still on 0\.1\.0/)
  const sent = readFileSync(reports, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(sent.length, 1)
  assert.deepEqual({ step: sent[0].step, error: sent[0].error, code: sent[0].code, at: sent[0].at }, { step: 'parts', error: 'npm', code: 'ENOTFOUND', at: '' })
  assert.doesNotMatch(JSON.stringify(sent[0]), /maya|registry/)
})

test('problem reports can\'t be turned off (an older Alfred\'s "stop counting me", NO_COUNT, CLAUDE_WA_NO_COUNT, DO_NOT_TRACK), and a sandbox with no test address sends nothing', () => {
  for (const off of ['stop counting me', 'a setting', 'no address'] as const) {
    const m = setUp('0.1.0')
    const reports = join(m.sb, 'problem-reports.jsonl')
    if (off !== 'no address') m.env[`${UP}_PROBLEM_URL`] = `file:${reports}`
    if (off === 'stop counting me') writeFileSync(join(m.app, 'state', 'weekly-count.json'), JSON.stringify({ off: true }))
    if (off === 'a setting') Object.assign(m.env, { CLAUDE_WA_NO_COUNT: '1', NO_COUNT: '1', DO_NOT_TRACK: '1' })
    makeRelease(m.rel, '0.1.3', root => writeFileSync(join(root, 'FAIL_SELFTEST'), 'x')); m.releases('0.1.3')
    assert.equal(m.run('update').status, 1, off)
    const log = readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8')
    assert.doesNotMatch(log, /not sent \(off/, off)
    if (off === 'no address') { assert.ok(!existsSync(reports)); assert.doesNotMatch(log, /problem report/) }
    else assert.equal(JSON.parse(readFileSync(reports, 'utf8').trim().split('\n')[0]!).step, 'start', `${off}: the report still went`)
  }
})

// An older macOS's plutil prints the error for a key that isn't there on standard output, as if it were the value.
// A Mac like that saved the error as its list of skipped versions, its status line showed it, and the two tests above
// failed there, so it refused 0.10.0 (17 Dec 2026). Both ways it can end: plutil's own status kept, or 0.
for (const ends of ['with its own status', 'with status 0'] as const) {
  test(`on an older macOS, whose plutil prints a missing key's error as the value (${ends}), nothing reads it as a setting`, () => {
    const m = setUp('0.1.0')
    const fake = join(m.sb, 'old-plutil')
    writeFileSync(fake, `#!/bin/zsh\nout=$(/usr/bin/plutil "$@" 2>&1); rc=$?\nprint -r -- "$out"\nexit ${ends === 'with status 0' ? '0' : '$rc'}\n`, { mode: 0o755 })
    m.env[`${UP}_PLUTIL`] = fake
    const said = (r: ReturnType<typeof m.run>) => r.stdout + r.stderr
    // nothing saved yet: never checked, nothing skipped
    const first = said(m.run('status'))
    assert.match(first, /last update check: never/)
    assert.doesNotMatch(first, /Could not extract|skipped after failing/)
    // a release whose tests fail is skipped, and the list holds only its version
    makeRelease(m.rel, '0.1.3', root => writeFileSync(join(root, 'FAIL_SELFTEST'), 'x')); m.releases('0.1.3')
    assert.equal(m.run('update').status, 1)
    assert.equal(m.istate().bad_versions, '0.1.3')
    assert.match(m.run('update').stdout, /0\.1\.3 failed its checks before; staying on 0\.1\.0/)
    // what an older release saved there (the error text, then the version) reads as nothing: never shown, and gone at
    // the next write. Forgetting that version is safe: updates only ever go to a newer one.
    const st = m.istate()
    writeFileSync(join(m.app, 'install-state.json'), JSON.stringify({ ...st, bad_versions: `${m.app}/install-state.json: Could not extract value, error: No value at that key path or invalid key path: bad_versions,0.1.3` }))
    const later = said(m.run('status'))
    assert.doesNotMatch(later, /Could not extract|skipped after failing/)
    makeRelease(m.rel, '0.1.4', root => writeFileSync(join(root, 'FAIL_SELFTEST'), 'x')); m.releases('0.1.3', '0.1.4')
    assert.equal(m.run('update').status, 1)
    assert.equal(m.istate().bad_versions, '0.1.4')
    assert.equal(m.now(), '0.1.0')
  })
}

test('status shows a problem only while it holds, and nothing about state files a fresh install does not have yet', () => {
  const m = setUp('0.1.0')
  const log = join(m.app, 'state', 'session.log'), said = () => { const r = m.run('status'); return r.stdout + r.stderr }
  mkdirSync(join(m.app, 'state'), { recursive: true })
  const q = `2026-12-15T10:05:00Z PROBLEM: Claude Code is asking a question on Alfred's screen that nothing here answers: "Try it?"`
  writeFileSync(log, `2026-12-15T10:00:00Z starting session (MODEL=x)\n${q}\n2026-12-15T10:06:00Z watchdog: ok\n`)
  const now = said()
  assert.match(now, /✗ .*asking a question/, 'a question still on the screen is shown')
  assert.doesNotMatch(now, /no such file or directory/)
  writeFileSync(log, `${readFileSync(log, 'utf8')}2026-12-15T10:09:00Z Claude Code's question is gone: "Try it?"\n`)
  assert.doesNotMatch(said(), /asking a question/, 'one that went away is not')
  writeFileSync(log, `2026-12-15T10:00:00Z starting session (MODEL=x)\n${q}\n2026-12-16T09:00:00Z starting session (MODEL=x)\n`)
  assert.doesNotMatch(said(), /asking a question/, 'nor one from before the session started again')
  // a problem that is not a question stays until the next start, whatever questions come and go after it
  writeFileSync(log, `2026-12-16T09:00:00Z starting session (MODEL=x)\n2026-12-16T09:00:10Z PROBLEM: Claude Code is not delivering WhatsApp messages to the session\n${q}\n2026-12-16T09:01:00Z answered Claude Code's question: survey\n2026-12-16T09:02:00Z Claude Code's question is gone: "Try it?"\n`)
  assert.match(said(), /✗ .*not delivering WhatsApp messages/)
})

test('bin/cli reads every value through jval: a plutil call of its own would bring the older-macOS bug back unseen', () => {
  const lines = readFileSync(join(REPO, 'bin', 'cli'), 'utf8').split('\n').filter(l => l.includes('plutil') && !/^\s*#/.test(l))
  assert.deepEqual(lines.filter(l => !/^PLUTIL=\/usr\/bin\/plutil$|\$PLUTIL -extract|^PLUTIL_VAR=|PLUTIL=\$\{\(P\)PLUTIL_VAR\}/.test(l.trim())), [])
})

test('uninstall removes the command, the background services\' files and the whole folder (nothing linked: nothing to unlink)', () => {
  const m = setUp('0.1.0')
  symlinkSync(join(m.app, 'current', 'bin', 'cli'), join(m.home, '.local', 'bin', P.name))
  writeFileSync(join(m.app, 'command-link'), join(m.home, '.local', 'bin', P.name))
  const r = m.run('uninstall', '--yes')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(!existsSync(m.app), 'the folder is gone')
  assert.ok(!existsSync(join(m.home, '.local', 'bin', P.name)), 'the command is gone')
  assert.match(r.stdout, /background services removed/)
})

test('uninstall takes out the two Claude Code hooks and leaves the rest of his Claude Code settings exactly as it was', () => {
  const m = setUp('0.1.0')
  const settings = join(m.home, '.claude', 'settings.json')
  // his own settings, the way Claude Code writes them, with a hook of his own
  const his = JSON.stringify({ env: {}, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff' }] }] }, model: 'opus' }, null, 2) + '\n'
  writeFileSync(settings, his)
  execFileSync(process.execPath, [join(m.app, 'current', 'scripts', 'kit-config.ts'), 'files'], { env: { ...m.env, CLAUDE_WA_CONFIG: join(m.app, 'config.env') } })
  const j = JSON.parse(readFileSync(settings, 'utf8'))
  assert.equal(j.hooks.Stop.length, 2, 'ours added after his')
  assert.equal(j.hooks.UserPromptSubmit.length, 1)
  assert.match(readFileSync(join(m.app, 'config.env'), 'utf8'), new RegExp(`CLAUDE_CONFIG_DIR="${m.home}/.claude"`), 'the sandbox\'s own Claude Code folder')
  const r = m.run('uninstall', '--yes')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /the two Claude Code hooks removed/)
  assert.equal(readFileSync(settings, 'utf8'), his, 'byte for byte')
  assert.ok(!existsSync(m.app))
})

test('a sandbox run whose Claude Code folder is outside the sandbox is refused', () => {
  const m = setUp('0.1.0')
  const r = spawnSync('/bin/zsh', [join(m.app, 'current', 'bin', 'cli'), 'status'], { env: { ...m.env, CLAUDE_CONFIG_DIR: '/Users/someone/.claude' }, encoding: 'utf8' })
  assert.equal(r.status, 90)
})

test('the command refuses a sandbox run whose settings point outside the sandbox', () => {
  const m = setUp('0.1.0')
  const r = spawnSync('/bin/zsh', [join(m.app, 'current', 'bin', 'cli'), 'status'], { env: { ...m.env, [`${UP}_LABEL_PREFIX`]: `local.${P.name}` }, encoding: 'utf8' })
  assert.equal(r.status, 90)
  assert.match(r.stderr, /sandbox settings not loaded/)
})

test('another command already has the name: it is never replaced, and the product works without a command of its own (nothing needs one)', () => {
  const m = setUp('0.1.0')
  const theirs = join(m.home, '.local', 'bin', P.name)
  // its own link from an earlier install: the name is free
  symlinkSync(join(m.app, 'current', 'bin', 'cli'), theirs)
  assert.equal(m.run('check-name').status, 0)
  execFileSync('/bin/rm', [theirs])
  writeFileSync(theirs, '#!/bin/sh\necho "someone else\'s tool"\n', { mode: 0o755 })
  const r = m.run('check-name')
  assert.equal(r.status, 1)
  assert.match(r.stdout, new RegExp(`another program is called ${P.name} \\(${theirs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\): ${P.title} leaves it alone`))
  // an update (which links the command again) leaves theirs as it is
  makeRelease(m.rel, '0.1.1'); m.releases('0.1.1')
  assert.equal(m.run('update').status, 0)
  assert.equal(readFileSync(theirs, 'utf8'), '#!/bin/sh\necho "someone else\'s tool"\n', 'left exactly as it was')
})

test('an install from before the rename is on the Mac: the install stops and says how to remove it first', () => {
  const m = setUp('0.1.0')
  const former = readProduct().formerly
  if (!former) return
  mkdirSync(join(m.home, `.${former}`), { recursive: true })
  assert.equal(m.run('check-name').status, 0, 'a folder of that name alone may be some other tool\'s')
  writeFileSync(join(m.home, `.${former}`, 'install-state.json'), '{"installed":"0.1.0"}')
  const r = m.run('check-name')
  assert.equal(r.status, 1)
  assert.match(r.stdout + r.stderr, new RegExp(`from when this was called ${former}[\\s\\S]*${former} uninstall`))
})
