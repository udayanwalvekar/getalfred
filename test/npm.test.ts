// Getting Alfred from npm (0.4.0), as stories. The first user's words, 28 Nov 2026: "I want to be available on NPM,
// NPX, whatever, but whatever is simplest, because I want to have a simple command. I don't want to give them anyone
// a GitHub repo." Then: "no no npx do na".
//
//  - the package holds only what runs (and its tests), nothing of his, no install scripts and no dependencies of its own
//  - `npx <package>` sets it up from the package itself; run again, it shows how it is and offers repair, relink,
//    remove; `npx <package> uninstall` removes it all. His words: "cant it work without them typing alfred": nothing
//    ever tells anyone to type the command
//  - updates come from the npm registry: the newest version, its tarball, checked against the integrity npm published
//
// Everything runs in throwaway folders: a fake registry on 127.0.0.1 answers `npm view` (the real npm command), the
// sandbox guard of the command is on, and no service is loaded.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SETUP_PROMPT, readProduct } from '../src/lib/product.ts'
import { FILES, pack, packageJson } from '../scripts/pack.ts'
import { tmp } from './helpers.ts'

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const P = readProduct()
const UP = P.name.toUpperCase().replace(/-/g, '_')
const NODE_DIR = process.execPath.replace(/\/node$/, '')

/** A copy of this checkout at version v (what a release of v carries), and `change` to edit it first. */
function source(v: string, change?: (root: string) => void): string {
  const stage = join(tmp(), `src-${v}`)
  cpSync(REPO, stage, { recursive: true, filter: s => !/\/(node_modules|\.git|dist|config\.env|runtime)(\/|$)/.test(s.slice(REPO.length)) })
  const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'))
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...pkg, version: v }, null, 2))
  writeFileSync(join(stage, 'WHATSNEW.md'), `# What's new\n\n## ${v}\n- Something new in ${v}\n`)
  change?.(stage)
  return stage
}

test('the package: only what runs and its tests, a command named after the product, the exact packages, no install scripts', () => {
  const out = tmp()
  const r = pack(out, source('0.4.0'))
  assert.match(r.tgz, new RegExp(`${P.npm.replace(/^@/, '').replace('/', '-')}-0\\.4\\.0\\.tgz$`))
  const pub = packageJson(REPO) as any
  assert.equal(pub.name, P.npm, 'the one place the npm name lives is product.json')
  assert.deepEqual(pub.bin, { [P.name]: 'bin/alfred' }, 'people type the product\'s name')
  assert.equal(pub.private, undefined)
  for (const s of Object.keys(pub.scripts ?? {})) assert.ok(!/^(pre|post)?install$|^prepare$|^prepack$|^postpack$/.test(s), `no install-time script (${s})`)
  for (const f of r.files) assert.ok(FILES.some(w => (w.endsWith('/') ? f.startsWith(w) : f === w)) || ['package.json', 'README.md'].includes(f), `${f} is on the list`)
  for (const never of ['HANDOFF.md', 'DESIGN.md', 'docs/link.png', 'package-lock.json', 'npm-shrinkwrap.json', '.gitignore', 'config.env']) assert.ok(!r.files.includes(never), `${never} is not in the package`)
  assert.ok(r.files.includes('bin/alfred') && r.files.includes('bin/cli') && r.files.some(f => f.startsWith('test/')), 'the launcher, the command, and the tests every update runs')
  const inside = (f: string) => JSON.parse(execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, `package/${f}`], { encoding: 'utf8' }))
  assert.equal(inside('package.json').dependencies, undefined, 'npx fetches one small file, on any Node version')
  assert.equal(inside('package.json').engines, undefined)
  assert.ok(inside('runtime/package.json').dependencies['@whiskeysockets/baileys'], 'what the program runs with')
  const lock = inside('runtime/package-lock.json')
  assert.equal(lock.name, P.npm)
  assert.ok(Object.keys(lock.packages).some(k => k.includes('@whiskeysockets/baileys')), 'the exact packages, for npm ci')
  assert.equal(inside('product.json').repo, undefined, 'no private repository named')
  const modes = execFileSync('/usr/bin/tar', ['-tvzf', r.tgz], { encoding: 'utf8' })
  assert.match(modes, /^-rwxr-xr-x .* package\/bin\/cli$/m)
  assert.match(modes, /^-rwxr-xr-x .* package\/bin\/alfred$/m)
})

test('the README names the package product.json names (the install line and every picture link)', () => {
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  const npx = [...readme.matchAll(/^npx (\S+)$/gm)].map(m => m[1])
  assert.ok(npx.length >= 1)
  for (const n of npx) assert.equal(n, P.npm)
  for (const m of readme.matchAll(/cdn\.jsdelivr\.net\/npm\/([^/]+(?:\/[^/]+)?)\/docs\/([\w.-]+)/g)) {
    assert.equal(m[1], P.npm)
    assert.ok(FILES.includes(`docs/${m[2]}`), `docs/${m[2]} is in the package`)
  }
  assert.doesNotMatch(readme, /gh release download|docs\/link\.png/)
})

/** The one line people paste into the Claude app (or Claude Code): it names the page Claude reads, in the package. */
const PROMPT = SETUP_PROMPT(P)

test('the install prompt comes first in the README, and the page it names is in the package (served at the newest version)', () => {
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  const at = readme.indexOf('```\n' + PROMPT + '\n```')
  assert.ok(at > 0, 'the prompt, alone on its line in a code block')
  assert.ok(at < readme.indexOf('\nnpx '), 'before the line for people who would rather type it')
  assert.match(readme.slice(0, at), /Paste this into the Claude app:\s*$/)
  assert.ok(FILES.includes('SETUP.md'))
  const r = pack(tmp(), source('0.4.1'))
  assert.ok(r.files.includes('SETUP.md'), 'unpkg.com/<package>/SETUP.md serves it from the newest version')
  assert.equal(PROMPT, 'Set up Alfred on this system: https://udayan.co/alfred/setup', 'his own link (a redirect to unpkg.com/<package>/SETUP.md)')
  assert.ok(readFileSync(join(REPO, 'SETUP.md'), 'utf8').split('\n').includes(`Reading it changes nothing: \`curl -fsSL ${P.setup}\``), 'the page tells Claude to read it whole from the same link')
  assert.equal(JSON.parse(execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, 'package/product.json'], { encoding: 'utf8' })).setup, P.setup, 'the link is in the package too')
  const page = execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, 'package/SETUP.md'], { encoding: 'utf8' })
  assert.equal(page, readFileSync(join(REPO, 'SETUP.md'), 'utf8'))
  for (const m of page.matchAll(/unpkg\.com\/([^/\s`]+)\//g)) assert.equal(m[1], P.npm)
  assert.match(page, new RegExp(`npx -y ${P.npm}@latest`))
})

test('the page for Claude: not a Mac = say so and stop, installing and changing nothing; the setup runs in the background after their yes', () => {
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const mac = page.slice(page.indexOf('## 1. Is this a Mac?'), page.indexOf('## 2.'))
  assert.match(mac, /Run `uname -s`\./)
  assert.match(mac, /If it is not `Darwin`, say: "Alfred works on Macs for now, so I can't set it up here\."\nThen stop\. Install nothing\. Change nothing\./)
  for (const step of ['Homebrew.pkg', 'claude.ai/install.sh', 'brew install', 'nohup npx']) assert.ok(page.indexOf('## 1. Is this a Mac?') < page.indexOf(step), `the Mac check comes before ${step}`)
  assert.match(page.split('\n## ')[0], /1\. Alfred runs on Macs only\. If `uname -s` does not say `Darwin`, say so and stop\./, 'and the page says so first, in case only a summary of it is read')
  // the three lines are the welcome's own, word for word, and their yes is asked before anything is added
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  for (const line of ['Claude Code runs with permission prompts off, so it works while you\'re away.', 'It links WhatsApp the way WhatsApp Web does (unofficial, a small risk).', 'What it reads goes to Claude. Nothing goes to anyone without your yes.']) {
    assert.ok(cli.includes(line), `the welcome says: ${line}`)
    assert.ok(page.includes(line.replace('so it works', 'so it can work')), `the page shows it: ${line}`)
  }
  assert.ok(page.indexOf('OK to go ahead?') < page.indexOf('## 5. Add what is missing'))
  assert.match(page, /\nALFRED_ACCEPT_PROMPTS_OFF=1 nohup npx -y \S+ > "\$\{TMPDIR:-\/tmp\}\/alfred-setup\.log" 2>&1 &\n/, 'in the background: the scan takes longer than a command may run')
  // their yes before prompts go off, also for a repair: the variable appears only in the setup line and after a yes
  for (const l of page.split('\n').filter(l => l.includes('ALFRED_ACCEPT_PROMPTS_OFF=1'))) assert.ok(/nohup npx|only\s*$|after a clear yes|`ALFRED_ACCEPT_PROMPTS_OFF=1` stands for/.test(l) || /cli start`/.test(l), l)
  assert.doesNotMatch(page, /ALFRED_ACCEPT_PROMPTS_OFF=1 nohup ~\/\.alfred\/current\/bin\/cli repair/, 'a repair never turns prompts off without the yes')
  // Cowork runs in a sandbox of its own: sent to the Code tab, never told it is not a Mac
  assert.match(page, /`local-agent`[\s\S]{0,120}open the Code tab, start a local session, and paste the line there/)
  // the installer opens only when its download is complete and signed
  assert.match(page, /curl -fsSL -o "\$f" https:\/\/github\.com\/Homebrew\/brew\/releases\/latest\/download\/Homebrew\.pkg &&\n\s+pkgutil --check-signature "\$f" >\/dev\/null && open "\$f"/)
  assert.doesNotMatch(page, /[ "']\/tmp\//, 'temporary files in their own temp folder, not the shared /tmp')
  assert.match(page, /Not with osascript/)
  // every command line stays short enough for a fetch tool that quotes at most 125 characters
  for (const l of page.split('\n').filter(l => /^(curl|open|nohup|export|ALFRED|\/opt)/.test(l))) assert.ok(l.length <= 125, l)
})

/**
 * Words that must never be in what is published: the first user's names, his company and its accounts. The list is
 * kept outside the repo (ALFRED_PRIVATE_WORDS names the file; scripts/release.sh will not publish without it), so
 * neither the repo nor a published copy of this test names anybody. Without it, this test checks the rest.
 */
const WORDS_FILE = process.env.ALFRED_PRIVATE_WORDS ?? ''
const PRIVATE = WORDS_FILE && existsSync(WORDS_FILE) ? new Set(readFileSync(WORDS_FILE, 'utf8').split('\n').map(l => l.trim().toLowerCase()).filter(l => l && !l.startsWith('#'))) : new Set<string>()

test('nothing of the first user\'s is in the package: no home folder, names, company, accounts or email addresses', () => {
  const out = tmp()
  const r = pack(out, source('0.4.0'))
  const dir = tmp()
  execFileSync('/usr/bin/tar', ['-xzf', r.tgz, '-C', dir])
  // his own site's install link, on purpose (his pick, 28 Nov 2026: "Cool, let's do that"): exactly that link, and
  // nothing else of his site, may carry his name
  const setup = String(JSON.parse(readFileSync(join(dir, 'package', 'product.json'), 'utf8')).setup ?? '')
  assert.ok(!setup || /^https:\/\/[\w.-]+\/alfred\/setup$/.test(setup), 'the setup link is the one install link')
  for (const f of r.files.filter(f => !/\.png$/.test(f))) {
    const raw = readFileSync(join(dir, 'package', f), 'utf8')
    // exactly the link: not when it is only the start of a longer one (another path, a query)
    const text = setup ? raw.replace(new RegExp(`${setup.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\w/?#.%-])`, 'g'), '') : raw
    assert.doesNotMatch(text, /\/Users\/(?!someone\b)[a-z][\w.-]*/, `${f}: a home folder`)
    for (const w of new Set(text.toLowerCase().split(/[^a-z0-9_]+/))) assert.ok(!PRIVATE.has(w), `${f}: a word that is his ("${w.slice(0, 2)}…")`)
    // the one public link of his on purpose: lfg, the keep-awake tool the setup offers
    const rest = text.toLowerCase().replace(/github(?:usercontent)?\.com\/[a-z]+\/lfg\b/g, '')
    for (const w of PRIVATE) if (w.length >= 6) assert.ok(!rest.includes(w), `${f}: "${w.slice(0, 2)}…" inside a longer word`)
    for (const m of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) assert.match(m[0], /@(example\.(com|org)|s\.whatsapp\.net|g\.us|lid|anthropic\.com|users\.noreply\.github\.com)$|^[\w.+-]+@\d|@(?:whiskeysockets|modelcontextprotocol|playwright)/, `${f}: an email address ${m[0]}`)
  }
})

/** A throwaway Mac with version v set up the way the setup leaves it (minus WhatsApp and services). */
function mac(v = '0.4.0') {
  const sb = realpathSync(tmp())
  const home = join(sb, 'home'), app = join(home, `.${P.name}`)
  mkdirSync(join(app, 'versions'), { recursive: true }); mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  cpSync(source(v), join(app, 'versions', v), { recursive: true })
  symlinkSync(join(REPO, 'node_modules'), join(app, 'versions', v, 'node_modules'))
  symlinkSync(`versions/${v}`, join(app, 'current'))
  writeFileSync(join(app, 'install-state.json'), JSON.stringify({ installed: v }))
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(home, '.local', 'bin')}:${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home, [`${UP}_HOME`]: app, [`${UP}_SANDBOX`]: sb, [`${UP}_LABEL_PREFIX`]: `local.${P.name}-sbx-npm${process.pid}`,
    [`${UP}_PORT`]: '4698', [`${UP}_TMUX`]: `${P.name}-sbx-npm`, [`${UP}_STANDIN`]: '1', [`${UP}_PLAIN`]: '1',
    [`${UP}_SELFTEST_CMD`]: 'test ! -e FAIL_SELFTEST', [`${UP}_PREPARE_CMD`]: `ln -sfn ${REPO}/node_modules node_modules`,
    npm_config_cache: join(sb, 'npm-cache'), npm_config_update_notifier: 'false', npm_config_loglevel: 'error',
  }
  const conf = { ...env, CLAUDE_WA_CONFIG: join(app, 'config.env') }
  symlinkSync(join(app, 'config.env'), join(app, 'versions', v, 'config.env'))
  execFileSync(process.execPath, [join(app, 'current', 'scripts', 'kit-config.ts'), 'write', '--kit', join(app, 'current'), '--app-dir', app, '--state', join(app, 'state'), '--port', '4698', '--tmux', `${P.name}-sbx-npm`, '--label-prefix', String(env[`${UP}_LABEL_PREFIX`]), '--standin', '1'], { env: conf })
  execFileSync(process.execPath, [join(app, 'current', 'scripts', 'kit-config.ts'), 'files'], { env: conf })
  const run = (more: NodeJS.ProcessEnv, ...args: string[]) => spawnSync('/bin/zsh', [join(app, 'current', 'bin', 'cli'), ...args], { env: { ...env, ...more }, encoding: 'utf8', timeout: 120_000 })
  /** the same, without blocking this process (the fake registry answers from it) */
  const runAsync = (more: NodeJS.ProcessEnv, ...args: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>(resolve => {
    const p = spawn('/bin/zsh', [join(app, 'current', 'bin', 'cli'), ...args], { env: { ...env, ...more } })
    let stdout = '', stderr = ''
    p.stdout.on('data', d => { stdout += d }); p.stderr.on('data', d => { stderr += d })
    const kill = setTimeout(() => p.kill(), 180_000)
    p.on('close', code => { clearTimeout(kill); resolve({ status: code ?? 1, stdout, stderr }) })
  })
  const now = () => readlinkSync(join(app, 'current')).split('/').pop()
  return { sb, home, app, env, run, runAsync, now }
}

/** A fake npm registry with the given versions of the package (tarballs from pack); `bad` = a tarball changed after publishing. */
async function registry(versions: Record<string, string>, o: { bad?: string } = {}) {
  const docs: Record<string, any> = {}
  const tgzs = new Map<string, Buffer>()
  let base = ''
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? '')
    if (url === `/${P.npm}`) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(docs)) }
    const t = tgzs.get(url)
    if (t) { res.setHeader('content-type', 'application/octet-stream'); return res.end(t) }
    res.statusCode = 404; res.end('{}')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as any).port}`
  docs.name = P.npm; docs.versions = {}; docs['dist-tags'] = {}
  for (const [v, tgz] of Object.entries(versions)) {
    const buf = readFileSync(tgz)
    const path = `/${P.npm}/-/${P.npm.split('/').pop()}-${v}.tgz`
    docs.versions[v] = { name: P.npm, version: v, dist: { tarball: base + path, integrity: 'sha512-' + createHash('sha512').update(buf).digest('base64'), shasum: createHash('sha1').update(buf).digest('hex') } }
    tgzs.set(path, v === o.bad ? Buffer.concat([buf, Buffer.from('x')]) : buf)
    docs['dist-tags'].latest = v
  }
  return { url: base + '/', close: () => new Promise<void>(r => server.close(() => r())) }
}

test('an update from npm: the newest version, checked against the integrity npm published, tested, then in use; he hears once what is new', async () => {
  const m = mac('0.4.0')
  const reg = await registry({ '0.4.0': pack(tmp(), source('0.4.0')).tgz, '0.4.1': pack(tmp(), source('0.4.1')).tgz })
  try {
    const r = await m.runAsync({ npm_config_registry: reg.url }, 'update')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /Updated to 0\.4\.1\./)
    assert.equal(m.now(), '0.4.1')
    assert.ok(existsSync(join(m.app, 'versions', '0.4.1', 'bin', 'alfred')), 'unpacked from the npm package')
    assert.deepEqual(JSON.parse(readFileSync(join(m.app, 'state', 'whats-new.json'), 'utf8')), { version: '0.4.1', text: "Updated to 0.4.1. What's new:\n• Something new in 0.4.1" })
    assert.match((await m.runAsync({ npm_config_registry: reg.url }, 'update')).stdout, /0\.4\.1 is the latest/)
  } finally { await reg.close() }
})

test('a tarball that does not match the integrity npm published is refused, and nothing changes', async () => {
  const m = mac('0.4.0')
  const reg = await registry({ '0.4.2': pack(tmp(), source('0.4.2')).tgz }, { bad: '0.4.2' })
  try {
    const r = await m.runAsync({ npm_config_registry: reg.url }, 'update')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /Could not get 0\.4\.2; still on 0\.4\.0/)
    assert.equal(m.now(), '0.4.0')
    assert.ok(!existsSync(join(m.app, 'versions', '0.4.2')))
    assert.match(readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8'), /integrity/i)
  } finally { await reg.close() }
})

test('no registry to reach: updates say so and nothing changes', () => {
  const m = mac('0.4.0')
  const r = m.run({ npm_config_registry: 'http://127.0.0.1:9/', npm_config_fetch_retries: '0', npm_config_fetch_timeout: '2000' }, 'update')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Could not reach the releases; nothing changed/)
  assert.equal(m.now(), '0.4.0')
})

/** The package the way npx leaves it in its cache: <cache>/_npx/<hash>/node_modules/<package>/ */
function npxCopy(home: string, src: string): string {
  const dir = join(home, '.npm', '_npx', 'a1b2c3', 'node_modules', P.npm)
  mkdirSync(join(dir, '..'), { recursive: true })
  const tgz = pack(tmp(), src).tgz
  const x = tmp()
  execFileSync('/usr/bin/tar', ['-xzf', tgz, '-C', x])
  cpSync(join(x, 'package'), dir, { recursive: true })
  writeFileSync(join(home, '.npm', '_npx', 'a1b2c3', 'package.json'), JSON.stringify({ dependencies: { [P.npm]: '*' } }))
  return join(dir, 'bin', 'alfred')
}

test('npx on a Mac without it: the package is copied in as that version and its own setup runs; nothing else is needed', () => {
  const sb = realpathSync(tmp()), home = join(sb, 'home')
  // the setup of the package is a stand-in that says what it was asked (the real one is the sandbox run in HANDOFF.md)
  const launcher = npxCopy(home, source('0.4.0', root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nprint "setup ran: $* from ${0:A:h:h:t}"\n', { mode: 0o755 })))
  const env = { PATH: '/usr/bin:/bin', HOME: home }
  const v = spawnSync('/bin/zsh', [launcher, 'version'], { env, encoding: 'utf8' })
  assert.match(v.stdout, /not set up on this Mac yet/)
  assert.equal(spawnSync('/bin/zsh', [launcher, 'uninstall'], { env, encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync('/bin/zsh', [launcher, 'status'], { env, encoding: 'utf8' }).status, 1, 'nothing to show yet')
  const r = spawnSync('/bin/zsh', [launcher], { env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Setting up alfred 0\.4\.0[\s\S]*setup ran: install from 0\.4\.0/)
  assert.ok(existsSync(join(home, `.${P.name}`, 'versions', '0.4.0', 'bin', 'alfred')))
  assert.ok(!existsSync(join(home, `.${P.name}`, 'versions', '0.4.0', 'node_modules')), 'npx\'s packages are not copied (setup gets its own)')
  // someone else's ~/.alfred: left alone
  const other = realpathSync(tmp())
  mkdirSync(join(other, 'home', `.${P.name}`, 'stuff'), { recursive: true })
  const theirs = spawnSync('/bin/zsh', [npxCopy(join(other, 'home'), source('0.4.0'))], { env: { PATH: '/usr/bin:/bin', HOME: join(other, 'home') }, encoding: 'utf8' })
  assert.equal(theirs.status, 1)
  assert.match(theirs.stderr, /already exists and is not from an earlier install/)
})

test('set up already: the command hands over to the version in use; npx sets up only a newer package, and otherwise checks the setup', () => {
  const m = mac('0.4.0')
  const launcher = npxCopy(m.home, source('0.4.0'))
  const st = spawnSync('/bin/zsh', [launcher, 'version'], { env: m.env, encoding: 'utf8' })
  assert.equal(st.stdout.trim(), `${P.title} 0.4.0`, 'handed to the version in use')
  // a newer package: copied in and its setup runs (a stand-in here)
  const newer = npxCopy(join(m.sb, 'other-home'), source('0.4.3', root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nprint "setup ran: $* from ${0:A:h:h:t}"\n', { mode: 0o755 })))
  const r = spawnSync('/bin/zsh', [newer], { env: m.env, encoding: 'utf8' })
  assert.match(r.stdout, /setup ran: install from 0\.4\.3/)
  assert.equal(m.now(), '0.4.0', 'the stand-in setup did not switch; the real one does')
})

test('the npx copy of the command never stops the setup ("a command of that name") and is never taken for the command; uninstall clears npx\'s copy', () => {
  const m = mac('0.4.0')
  const launcher = npxCopy(m.home, source('0.4.0'))
  const bin = join(m.home, '.npm', '_npx', 'a1b2c3', 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true }); symlinkSync(launcher, join(bin, P.name))
  const onPath = { PATH: `${bin}:${m.env.PATH}` }
  const c = m.run(onPath, 'check-name')
  assert.equal(c.status, 0, c.stdout + c.stderr)
  // a global npm install's command is left as the command (it hands over to the version in use)
  const g = join(m.sb, 'npm-global', 'bin'); mkdirSync(g, { recursive: true })
  const gpkg = join(m.sb, 'npm-global', 'lib', 'node_modules', P.npm); mkdirSync(join(gpkg, '..'), { recursive: true })
  cpSync(join(launcher, '..', '..'), gpkg, { recursive: true }); symlinkSync(join(gpkg, 'bin', 'alfred'), join(g, P.name))
  assert.equal(m.run({ PATH: `${g}:${m.env.PATH}` }, 'check-name').status, 0)
  const u = m.run(onPath, 'uninstall', '--yes')
  assert.equal(u.status, 0, u.stdout + u.stderr)
  assert.ok(!existsSync(join(m.home, '.npm', '_npx', 'a1b2c3')), 'npx\'s cached copy of the package is gone')
  assert.ok(!existsSync(m.app))
})

test('npx again on a set-up Mac: how it is, then repair, link WhatsApp again or remove; npx ... uninstall removes it all', () => {
  const m = mac('0.4.0')
  const launcher = npxCopy(m.home, source('0.4.0'))
  const r = spawnSync('/bin/zsh', [launcher], { env: m.env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`${P.title} 0\\.4\\.0`))
  assert.match(r.stdout, /What is on/)
  assert.match(r.stdout, new RegExp(`Repair: npx ${P.npm} repair · link WhatsApp again: npx ${P.npm} link · remove it: npx ${P.npm} uninstall`))
  assert.equal(m.now(), '0.4.0', 'nothing changed by looking')
  const asks = spawnSync('/bin/zsh', [launcher, 'uninstall'], { env: m.env, encoding: 'utf8' })
  assert.match(asks.stdout, new RegExp(`Run: npx ${P.npm} uninstall --yes`), 'with no terminal to ask in, it says the exact line')
  assert.ok(existsSync(m.app))
  const u = spawnSync('/bin/zsh', [launcher, 'uninstall', '--yes'], { env: m.env, encoding: 'utf8' })
  assert.equal(u.status, 0, u.stdout + u.stderr)
  assert.ok(!existsSync(m.app), 'everything it put on the Mac is gone')
  assert.ok(!existsSync(join(m.home, '.npm', '_npx', 'a1b2c3')), 'npx\'s copy too')
})

test('an unfinished first setup (stopped at the welcome) leaves nothing that npx ... uninstall can\'t take away', () => {
  const sb = realpathSync(tmp()), home = join(sb, 'home')
  const launcher = npxCopy(home, source('0.4.0', root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nexit 0\n', { mode: 0o755 })))
  spawnSync('/bin/zsh', [launcher], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8' })
  assert.ok(existsSync(join(home, `.${P.name}`, 'versions', '0.4.0')))
  const u = spawnSync('/bin/zsh', [launcher, 'uninstall'], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8' })
  assert.match(u.stdout, /Removed what an unfinished setup/)
  assert.ok(!existsSync(join(home, `.${P.name}`)))
})

/** Any line that tells someone to type the command itself ("alfred status", "type alfred"). */
const TYPE_COMMAND = new RegExp(`\\b${P.name} (status|update|uninstall|link|history|help|settings|on|off|start|stop|restart|logs|install|repair|rollback|version)\\b|type \`?${P.name}\\b|just type`, 'i')

test('nothing anyone reads tells them to type the command: the setup, npx again, help, WhatsApp, the README', async () => {
  const m = mac('0.4.0')
  const launcher = npxCopy(m.home, source('0.4.0'))
  const seen: [string, string][] = []
  for (const args of [[], ['help'], ['uninstall'], ['status'], ['version'], ['nonsense']]) {
    const r = spawnSync('/bin/zsh', [launcher, ...args], { env: m.env, encoding: 'utf8' })
    seen.push([`npx ${args.join(' ')}`, r.stdout + r.stderr])
  }
  // every line the setup and the command can print (they are written once, in bin/cli and bin/alfred)
  for (const f of ['bin/cli', 'bin/alfred']) {
    const lines = readFileSync(join(REPO, f), 'utf8').split('\n').filter(l => /\b(say|ok|warn|skip|fail|okline|skipline|done_add|print -r --|print -u2 -r --)\b/.test(l) && !/^\s*#/.test(l) && !/\blog\b/.test(l))
    seen.push([f, lines.join('\n').replace(/\$NAME/g, P.name)])
  }
  const { welcomeMessages, settingsText, switchedText } = await import('../src/lib/onboarding.ts')
  const { DEFAULTS } = await import('../src/lib/features.ts')
  const { RUN } = await import('../src/lib/product.ts')
  const noHistory = { ...DEFAULTS, features: { ...DEFAULTS.features, history: false } }
  seen.push(['WhatsApp', [...welcomeMessages('Sam', DEFAULTS), settingsText(DEFAULTS, undefined, { historyReady: false, product: RUN() }), settingsText(noHistory),
    switchedText('history', true, noHistory, DEFAULTS, { product: RUN(), historyReady: false })].join('\n')])
  // the install prompt ("Set up Alfred on this system: …") is checked on its own, above
  seen.push(['README.md', readFileSync(join(REPO, 'README.md'), 'utf8').replaceAll(PROMPT, '')])
  seen.push(['SETUP.md', readFileSync(join(REPO, 'SETUP.md'), 'utf8')])
  const { renderSkill } = await import('../src/lib/claude-skill.ts')
  const tpl = readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8')
  for (const f of [DEFAULTS, noHistory]) seen.push(['the Claude Code skill', renderSkill(tpl, f, { cli: '~/.alfred/current/bin/cli', version: '0.4.1', appDir: '~/.alfred' })])
  for (const sec of readFileSync(join(REPO, 'WHATSNEW.md'), 'utf8').split('\n## ').slice(1, 3)) seen.push([`WHATSNEW.md ${sec.split('\n')[0]}`, sec])
  for (const [where, text] of seen) assert.doesNotMatch(text, TYPE_COMMAND, `${where} tells them to type the command`)
  // and no text built in code from the product's name with a command after it (the QR screen once said "later: alfred link")
  const { readdirSync } = await import('node:fs')
  const BUILT = /\$\{(PRODUCT\.name|N|NAME)\} (status|update|uninstall|link|history|start|restart|install|repair|settings)\b|(PRODUCT\.name|\bN) \+ ' (link|history|status|start|update|uninstall)\b/
  for (const dir of ['src', 'src/lib', 'scripts']) {
    for (const f of readdirSync(join(REPO, dir)).filter(f => f.endsWith('.ts'))) {
      assert.doesNotMatch(readFileSync(join(REPO, dir, f), 'utf8'), BUILT, `${dir}/${f} builds a line that says to type the command`)
    }
  }
  assert.match(settingsText(DEFAULTS, undefined, { historyReady: false, product: RUN() }), new RegExp(`type npx ${P.npm} history`))
})
