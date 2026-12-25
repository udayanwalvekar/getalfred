// What an older Alfred runs on this Mac before it switches to this version (18 Dec 2026). Every Alfred from 0.4.2 to
// 0.11.1 tests a new version with the same line, `node --test 'test/**/*.test.ts'` in the new version's folder (bin/cli
// selftest_version), and refuses it if any test fails. The owner, 17 Dec: "Each Mac runs these tests before they accept
// an update, don't you think that's a little too much?" 0.11.2 changed that for Macs on 0.11.2, but an older Alfred
// still ran all of 0.11.2's tests to get there, so one test failing on one Mac for its own reasons (a time zone, a slow
// moment) kept that Mac on its old version, with every fix since out of its reach. Then, 18 Dec: "alfred is still not
// working on others btw."
//
// So the npm package carries this one file from test/ (scripts/pack.ts), and an older Alfred runs only this: the same
// quick check 0.11.2 and later run before a switch (bin/cli start_check). All of the tests still run before a release is
// published (scripts/release.sh, twice, and GitHub's run on the tag). Self-contained: no other test file ships with it.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const V = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version as string
const UP = String(JSON.parse(readFileSync(join(ROOT, 'product.json'), 'utf8')).name).toUpperCase().replace(/-/g, '_')

test('this version starts on this Mac: its command reads, and all of its code loads with this node', () => {
  const cli = spawnSync('/bin/zsh', ['-n', join(ROOT, 'bin/cli')], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/start-check.ts')], {
    cwd: ROOT, encoding: 'utf8', timeout: 90_000, env: { ...process.env, CLAUDE_WA_NO_CONFIG: '1' },
  })
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
  assert.match(r.stdout, /^ok: \d+ files load$/m)
})

test('its own updater works on this Mac: it asks for the newest release and names its own version', () => {
  // its own folder for the check (the real install is never read or touched): <name>_HOME with a "current" link here
  const dir = mkdtempSync(join(tmpdir(), 'alfred-starts-'))
  try {
    mkdirSync(join(dir, 'app'))
    symlinkSync(ROOT, join(dir, 'app', 'current'))
    const r = spawnSync('/bin/zsh', [join(ROOT, 'bin/cli'), 'update', '--check'], {
      cwd: ROOT, encoding: 'utf8', timeout: 120_000,
      env: {
        ...process.env, [`${UP}_HOME`]: join(dir, 'app'), NODE_BIN: process.execPath, CLAUDE_WA_NO_CONFIG: '1',
      },
    })
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`)
    // its words are a contract with every updater (bin/cli start_check): offline | newest V | newer V | skipped V
    const said = r.stdout.trim().split('\n').at(-1) ?? ''
    assert.ok(said === 'offline' || said === `newest ${V}` || (/^(?:newer|skipped) \d+\.\d+\.\d+$/.test(said) && said.split(' ')[1] !== V), said)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
