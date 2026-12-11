// Stories for updates and removal, run against the real command (bin/cli) in a throwaway folder that plays a
// person's Mac: releases come from a folder instead of GitHub, the services are never loaded, and the command's
// sandbox guard is on (it refuses to run unless everything points inside the throwaway folder).
//  - a newer release is tested before anything switches, then becomes the one in use; he hears once what's new
//  - a release that fails its own tests is never switched to, and is skipped from then on
//  - a release that breaks after switching goes back by itself
//  - rollback, and uninstall (services, the command, the folder)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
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

test('a newer release: tested before it switches, then in use; the one before is kept for rollback, and he hears once what is new', () => {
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
  for (const h of ['## Build your own feature: add-ons', '## People notes: who is who in his chats', '## Talk for me: replying to one person']) {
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
  for (const h of ['## Build your own feature: add-ons', '## People notes: who is who in his chats', '## Talk for me: replying to one person']) assert.ok(rules.includes(h), `the session now reads: ${h}`)
  const list = spawnSync(process.execPath, [join(before.app, 'current', 'scripts', 'features.ts'), 'list'], { env: { ...before.env, CLAUDE_WA_CONFIG: join(before.app, 'config.env') }, encoding: 'utf8' })
  assert.doesNotMatch(list.stdout, /^ {2}off/m, 'every part on: ' + list.stdout)
})

test('a release whose own tests fail is never switched to, and updates skip it from then on', () => {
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
  // 0.1.2 passes its tests but can't read its own settings once it is the one in use
  makeRelease(m.rel, '0.1.2', root => writeFileSync(join(root, 'scripts', 'features.ts'), 'throw new Error("broken release")\n')); m.releases('0.1.1', '0.1.2')
  const r = m.run('update')
  assert.equal(r.status, 1)
  assert.match(r.stdout, /0\.1\.2 did not run here, so it went back to 0\.1\.1 by itself/)
  assert.equal(m.now(), '0.1.1')
  assert.equal(readlinkSync(join(m.app, 'previous')).split('/').pop(), '0.1.0', 'the version before is still the good one')
  assert.equal(m.istate().bad_versions, '0.1.2')
  const back = m.run('rollback')
  assert.match(back.stdout, /Went back: 0\.1\.1 -> 0\.1\.0/)
  assert.equal(m.now(), '0.1.0')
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
