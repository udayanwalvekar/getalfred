// Getting Alfred (from npm 0.4.0-0.12.0, from his site since 0.13.0), as stories. The first user's words, 28 Nov 2026: "I want to be available on NPM,
// NPX, whatever, but whatever is simplest, because I want to have a simple command. I don't want to give them anyone
// a GitHub repo." Then: "no no npx do na".
//
//  - the package holds only what runs (and its tests), nothing of his, no install scripts and no dependencies of its own
//  - one line from his site (installer/install.sh) downloads the package, checks it and sets it up; run again, it shows
//    how it is and offers repair, relink, remove. His words: "cant it work without them typing alfred": nothing ever
//    tells anyone to type the command
//  - updates come from the same place: the newest version, its file, checked against the integrity published with it
//  - since 0.13.0 none of it is on npm. His words, 25 Dec 2026: "I don't want it on NPM. Because bots come there"
//
// Everything runs in throwaway folders: a stand-in on 127.0.0.1 answers like his site and GitHub's releases, the
// sandbox guard of the command is on, and no service is loaded.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLI, RUN, SETUP_PROMPT, readProduct } from '../src/lib/product.ts'
import { FILES, pack, packageJson } from '../scripts/pack.ts'
import { ALLOWED_LINES, COPYRIGHT_SHA256, scan } from '../scripts/privacy-scan.ts'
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
  assert.deepEqual(pub.repository, { type: 'git', url: `git+${P.source}.git` }, 'the npm page links the public code')
  // SPDX (3.29.0) has no id for PolyForm Strict, so npm is pointed at the file
  assert.equal(pub.license, 'SEE LICENSE IN LICENSE', 'the PolyForm Strict License 1.0.0: the LICENSE says what anyone may do')
  assert.ok(r.files.includes('LICENSE'), 'the LICENSE is in the package')
  const license = execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, 'package/LICENSE'], { encoding: 'utf8' })
  // his words, 30 Nov 2026: "free to use, but cannot sell, cannot use commercially ... I don't want anyone to fork it and
  // use it", then "yes for polyform". The first line is the Required Notice (the one line naming him, pinned by its
  // sha256 in the privacy scan, so this file names nobody); then a blank line and the official text, unaltered: byte for
  // byte https://polyformproject.org/licenses/strict/1.0.0.txt (never edit it; a new version is a new pin)
  const [notice, blank, ...terms] = license.split('\n')
  assert.ok(notice!.startsWith('Required Notice: Copyright (c) 2026 ') && notice!.endsWith(` (${P.source})`), notice)
  assert.equal(createHash('sha256').update(notice!).digest('hex'), COPYRIGHT_SHA256, 'the Required Notice, exactly')
  assert.equal(blank, '')
  assert.equal(terms[0], '# PolyForm Strict License 1.0.0')
  assert.equal(createHash('sha256').update(terms.join('\n')).digest('hex'), 'e2361f52ad5be22b937a6e983c824a534c5cffa454b6c34af2f8ce0c2cdf7c1a', 'the official PolyForm Strict 1.0.0 text, unaltered')
  assert.doesNotMatch(license, /at home or at work|for your own personal use only/, 'the 28 and 29 Nov terms are gone')
  // and nothing anyone reads says otherwise
  // (DESIGN.md too, where it is: an update's self-test runs from the package, which doesn't carry it)
  for (const f of ['README.md', 'SETUP.md', 'DESIGN.md', 'WHATSNEW.md'].filter(f => existsSync(join(REPO, f)))) assert.doesNotMatch(readFileSync(join(REPO, f), 'utf8'), /open[ -]source|\bMIT\b/i, f)
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  assert.match(readme, /^Free for personal use under the PolyForm Strict License 1\.0\.0 \(see LICENSE\)\. Not for commercial use, cold messages or promotions \(see Use policy\)\.$/m, 'his words for it, on the npm page')
  // his rule that PolyForm Strict doesn't have (29 Nov 2026: "You cannot use it for like cold messaging people or sending
  // promotions"): the README's use policy, a request on top of the licence, never called a part of it (so the line above
  // sends cold messages to the policy, not to LICENSE)
  assert.match(readme, /^## Use policy\n\nAlfred is not for cold messages, promotions or marketing, or for sending the same message to many people who didn't ask for it\./m)
  assert.equal(P.source, 'https://github.com/udayanwalvekar/getalfred')
  for (const s of Object.keys(pub.scripts ?? {})) assert.ok(!/^(pre|post)?install$|^prepare$|^prepack$|^postpack$/.test(s), `no install-time script (${s})`)
  for (const f of r.files) assert.ok(FILES.some(w => (w.endsWith('/') ? f.startsWith(w) : f === w)) || ['package.json', 'README.md'].includes(f), `${f} is on the list`)
  for (const never of ['HANDOFF.md', 'DESIGN.md', 'docs/link.png', 'package-lock.json', 'npm-shrinkwrap.json', '.gitignore', 'config.env']) assert.ok(!r.files.includes(never), `${never} is not in the package`)
  assert.ok(r.files.includes('bin/alfred') && r.files.includes('bin/cli'), 'the launcher and the command')
  // one quick test: what an Alfred up to 0.11.1 runs before it switches (`node --test 'test/**/*.test.ts'`); all of the
  // tests stay out of people's Macs (18 Dec 2026)
  assert.deepEqual(r.files.filter(f => f.startsWith('test/')), ['test/starts-here.test.ts'])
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

/** The company with his written permission, read from the README's line (so this file names nobody). */
const PERMIT_LINE = /^(\S+) has written permission to use it for work until 31 May 2027 \(see PERMISSIONS\.md\)\.$/m
const permitted = (readme: string) => readme.match(PERMIT_LINE)?.[1] ?? ''
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

test('his written permission for his company\'s team: in the package, dated, on top of the licence, ending 31 May 2027, and in the README under the licence line', () => {
  // his words, 30 Nov 2026: a written okay for his company to use Alfred at work for the next six months. Under PolyForm
  // Strict, work at a company is commercial use; this is the extra permission he gives outside the licence text
  // (LICENSE stays unaltered)
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  const co = permitted(readme)
  assert.ok(co, 'the README line, word for word, with the end date')
  assert.match(readme, new RegExp(`\\(see Use policy\\)\\.\\n\\n${reEsc(co)} has written permission`), 'right under the licence line')
  const r = pack(tmp(), source('0.4.0'))
  assert.ok(r.files.includes('PERMISSIONS.md'), 'the permission travels with the licence it adds to')
  const perm = execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, 'package/PERMISSIONS.md'], { encoding: 'utf8' })
  assert.equal(perm, readFileSync(join(REPO, 'PERMISSIONS.md'), 'utf8'), 'the same words as the repo\'s')
  assert.match(perm, /^30 November 2026$/m, 'dated')
  assert.match(perm, /in addition to the PolyForm Strict License 1\.0\.0 \(see LICENSE\)/, 'on top of the licence, not instead of it')
  assert.doesNotMatch(perm, /refers to/, 'PolyForm Strict never mentions a written permission: nothing says it does')
  assert.match(perm, new RegExp(`^- \\*\\*Who gets it:\\*\\* ${reEsc(co)} and the people who work there\\.$`, 'm'))
  assert.match(perm, new RegExp(`^- \\*\\*What it covers:\\*\\* using Alfred for their work at ${reEsc(co)}\\.$`, 'm'))
  // six months, then it lapses by itself: a later date here is a new decision of his, never a quiet edit
  assert.match(perm, /^- \*\*How long:\*\* from 30 November 2026 until 31 May 2027\. It ends on its own after that, unless he renews it in writing\.$/m)
  assert.deepEqual([...perm.matchAll(/\b\d{1,2} \w+ 20\d\d\b/g)].map(m => m[0]).sort(), ['30 November 2026', '30 November 2026', '31 May 2027'], 'no other date in it')
  assert.match(perm, /^- \*\*What still applies:\*\* everything else in the licence .*and the README's use policy \(no cold messages or promotions\)\.$/m)
  assert.doesNotMatch(perm, /open[ -]source|\bMIT\b/i)
})

test('the package can be made into a folder named relative to where it runs (the release workflow does "out")', () => {
  const here = tmp()
  const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'pack.ts'), 'out', '--from', source('0.4.1')], { cwd: here, encoding: 'utf8', env: { ...process.env, npm_config_loglevel: 'error' } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(existsSync(join(here, 'out', `${P.npm.replace(/^@/, '').replace('/', '-')}-0.4.1.tgz`)), 'in <where it ran>/out')
})

test('the release workflow: only the job that installs no packages can write the release or ask for the npm token', { skip: !existsSync(join(REPO, '.github', 'workflows', 'release.yml')) && 'not in the npm package' }, () => {
  const w = readFileSync(join(REPO, '.github', 'workflows', 'release.yml'), 'utf8')
  const top = w.slice(0, w.indexOf('\njobs:')), testJob = w.slice(w.indexOf('\n  test:'), w.indexOf('\n  publish:')), publish = w.slice(w.indexOf('\n  publish:'))
  assert.match(top, /permissions:\n  contents: read\n/, 'nothing by default')
  assert.doesNotMatch(top + testJob, /id-token|contents: write|write-all/, 'the job that runs npm ci (install scripts) gets no token')
  assert.match(testJob, /npm ci --ignore-scripts/, 'no dependency install script runs before the package is made'); assert.match(testJob, /npm test/); assert.match(testJob, /node scripts\/pack\.ts release/)
  assert.match(testJob, /\n {8}env:\n {10}TZ: UTC\n {8}run: npm test\n/, 'the tests run in UTC, not the release Mac\'s time zone')
  assert.match(publish, /needs: test/); assert.match(publish, /id-token: write/)
  assert.doesNotMatch(publish, /npm ci|npm install(?! -g npm@)|actions\/checkout|npm test|node scripts/, 'the publishing job installs nothing but npm, runs nothing of the repo')
  assert.match(publish, /npm publish "\.\/release\/getalfred-\$V\.tgz" --provenance --access public/, 'the tested package (a ./ path: "release/x.tgz" is a GitHub repo to npm), by trusted publishing')
  assert.match(publish, /gh release create "\$GITHUB_REF_NAME" "release\/getalfred-\$V\.tgz" release\/latest\.json /, 'installs and updates read both from this release')
  assert.ok(publish.indexOf('gh release create') < publish.indexOf('npm publish'), 'there before npm offers the version: a Mac that takes it asks here from then on')
  assert.ok(w.includes(`if: github.repository == '${new URL(P.source!).pathname.slice(1)}'`), 'only in the public repo (product.json "source")')
})

test('the release\'s own tests also run in UTC on the release Mac (12 Dec 2026: tests that read India\'s time passed there and failed on every Mac elsewhere, which then never updates)', () => {
  const sh = readFileSync(join(REPO, 'scripts', 'release.sh'), 'utf8')
  assert.match(sh, /\n  selftest \$CHECK\/package \$OUT\/selftest-npm\.log \|\|/, 'the npm package: this Mac\'s own time zone')
  assert.match(sh, /\n  selftest \$CHECK \$OUT\/selftest\.log UTC \|\|/, 'the GitHub tarball: UTC')
  assert.match(sh, /&& env \$\{3:\+TZ=\$3\} CLAUDE_WA_NO_CONFIG=1 /, 'the zone reaches the tests (and none is forced when none is given)')
})

test('the README has the install line product.json names, its pictures are in the repo, and nothing in it is on npm', () => {
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  assert.equal(RUN(P), 'curl -fsSL https://udayan.co/alfred/install | bash')
  assert.deepEqual([...readme.matchAll(/^curl .*$/gm)].map(m => m[0]), [RUN(P)])
  const pictures = [...readme.matchAll(/<img src="([^"]+)"/g)].map(m => m[1]!)
  assert.ok(pictures.length >= 3)
  for (const f of pictures) assert.ok(/^docs\/[\w.-]+$/.test(f) && FILES.includes(f), `${f} is in the package`)
  assert.doesNotMatch(readme, /gh release download|docs\/link\.png/)
  // his words, 25 Dec 2026: "I don't want it on NPM"
  for (const f of ['README.md', 'SETUP.md', 'home/claude-skill.md']) assert.doesNotMatch(readFileSync(join(REPO, f), 'utf8'), /\bnpx\b|\bnpm\b|unpkg|jsdelivr/i, f)
})

/** The one line people paste into the Claude app (or Claude Code): it names the page Claude reads, in the package. */
const PROMPT = SETUP_PROMPT(P)

test('the install prompt comes first in the README, and the page it names is in the package', () => {
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8')
  const at = readme.indexOf('```\n' + PROMPT + '\n```')
  assert.ok(at > 0, 'the prompt, alone on its line in a code block')
  assert.ok(at < readme.indexOf('\ncurl '), 'before the line for people who would rather type it')
  assert.match(readme.slice(0, at), /Paste this into the Claude app:\s*$/)
  assert.ok(FILES.includes('SETUP.md'))
  const r = pack(tmp(), source('0.4.1'))
  assert.ok(r.files.includes('SETUP.md'))
  assert.equal(PROMPT, 'Go to https://udayan.co/alfred/setup and follow the instructions.', 'his own link')
  assert.ok(readFileSync(join(REPO, 'SETUP.md'), 'utf8').split('\n').includes(`Reading it changes nothing: \`curl -fsSL ${P.setup}\``), 'the page tells Claude to read it whole from the same link')
  assert.equal(JSON.parse(execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, 'package/product.json'], { encoding: 'utf8' })).setup, P.setup, 'the link is in the package too')
  const page = execFileSync('/usr/bin/tar', ['-xzOf', r.tgz, 'package/SETUP.md'], { encoding: 'utf8' })
  assert.equal(page, readFileSync(join(REPO, 'SETUP.md'), 'utf8'))
  assert.ok(page.includes(`nohup bash -c '${RUN(P)}' >`), 'it runs the install line')
})

test('the page for Claude: not a Mac = say so and stop, installing and changing nothing; the setup runs in the background after their yes', () => {
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  // SB-1 (fresh-user stories, 12 Dec 2026): a cloud session or a chat that is not on their Mac is told the clicks that
  // put it on their Mac, never "Alfred works on Macs for now" when they are on one
  const mac = page.slice(page.indexOf('## 1. Is this chat on their Mac?'), page.indexOf('## 2.'))
  assert.match(mac, /echo "os=\$\(uname -s\) cloud=\$\{CLAUDE_CODE_REMOTE:-no\}/)
  assert.match(mac, /`cloud=true`, or `os` is not `Darwin`: this chat runs in the\s+cloud, not on their Mac\. Say: "This chat runs in the\s+cloud, not on your Mac\. Start a new session in the Code tab, pick Local under the message box \(not Cloud\), choose any\s+folder, and paste the line again\."/)
  assert.match(mac, /Then stop\./)
  for (const step of ['Homebrew.pkg', 'claude.ai/install.sh', 'brew install', 'nohup bash']) assert.ok(page.indexOf('## 1. Is this chat on their Mac?') < page.indexOf(step), `the Mac check comes before ${step}`)
  assert.match(page.split('\n## ')[0], /1\. Alfred runs on their Mac, from a chat that runs on that Mac\. Check that first \(step 1\)\./, 'and the page says so first, in case only a summary of it is read')
  // the six lines are the welcome's own, word for word, and their yes is asked before anything is added
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  for (const line of ['Claude Code runs with permission prompts off, so it works while you\'re away.', 'It links WhatsApp the way WhatsApp Web does (unofficial, a small risk).', 'What it reads goes to Claude. Nothing goes to anyone without your yes.', 'Exceptions: a short line to the Alfred team when it can\'t do something.', 'And a weekly count: a random code, new each week, and Alfred\'s version.', 'And if something breaks: where it broke, never anything of yours.']) {
    assert.ok(cli.includes(line), `the welcome says: ${line}`)
    assert.ok(page.includes(line.replace('so it works', 'so it can work')), `the page shows it: ${line}`)
  }
  assert.ok(page.indexOf('OK to go ahead?') < page.indexOf('## 5. Add what is missing'))
  assert.match(page, /\no="\$\{TMPDIR:-\/tmp\}\/alfred-setup\.log"\nALFRED_ACCEPT_PROMPTS_OFF=1 nohup bash -c '[^']+' > "\$o" 2>&1 &\n/, 'in the background: the scan takes longer than a command may run')
  // their yes before prompts go off, also for a repair: the variable appears only in the setup line and after a yes
  for (const l of page.split('\n').filter(l => l.includes('ALFRED_ACCEPT_PROMPTS_OFF=1'))) assert.ok(/nohup bash -c|only\s*$|after a clear yes|`ALFRED_ACCEPT_PROMPTS_OFF=1` stands for/.test(l) || /cli start`/.test(l), l)
  assert.doesNotMatch(page, /ALFRED_ACCEPT_PROMPTS_OFF=1 nohup ~\/\.alfred\/current\/bin\/cli repair/, 'a repair never turns prompts off without the yes')
  // Cowork runs in a sandbox of its own: sent to the Code tab, never told it is not a Mac
  assert.match(page, /`local-agent`[\s\S]{0,500}In the app, open the Code tab, pick Local \(not Cloud\) and any folder, then paste the line there\./)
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
 * neither the repo nor a published copy of this test names anybody. Without it, this test checks the rest. One scan
 * for the package and the public copy of the code: scripts/privacy-scan.ts.
 */
test('nothing of the first user\'s is in the package: no home folder, names, company, accounts, email addresses or real chat ids', () => {
  const out = tmp()
  const r = pack(out, source('0.4.0'))
  const dir = tmp()
  execFileSync('/usr/bin/tar', ['-xzf', r.tgz, '-C', dir])
  const setup = String(JSON.parse(readFileSync(join(dir, 'package', 'product.json'), 'utf8')).setup ?? '')
  assert.ok(!setup || /^https:\/\/[\w.-]+\/alfred\/setup$/.test(setup), 'the setup link is the one install link')
  assert.deepEqual(scan(join(dir, 'package'), { files: r.files.filter(f => !/\.png$/.test(f)) }), [])
})

test('the scan itself: a home folder, a private word, an address, a real chat id are each refused; his public links are not', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'product.json'), JSON.stringify({ setup: 'https://example.org/alfred/setup' }))
  const words = new Set(['zorblat', 'quuxcorp'])
  const sessions = new Set(['0a1b2c3d-1111-4222-8333-4444aaaabbbb'])
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  const pins = { setup: sha('https://example.org/alfred/setup'), owner: sha('someone') }
  const clean = 'see https://example.org/alfred/setup and github.com/someone/lfg and sam@example.com and /Users/someone/x\nid 7a6b5c4d-3e2f-4180-9a1b-2c3d4e5f6a7b\n'
  writeFileSync(join(dir, 'ok.md'), clean)
  assert.deepEqual(scan(dir, { words, sessions, pins }), [])
  // the exemptions are real: with a private word in the pinned link and account, the same text is clean
  const w2 = new Set(['zorblat']), p2 = { setup: sha('https://zorblat.example/alfred/setup'), owner: sha('zorblatcorp') }
  writeFileSync(join(dir, 'product.json'), JSON.stringify({ setup: 'https://zorblat.example/alfred/setup' }))
  writeFileSync(join(dir, 'ok.md'), "see https://zorblat.example/alfred/setup and github.com/zorblatcorp/getalfred\nif: github.repository == 'zorblatcorp/getalfred'\n")
  assert.deepEqual(scan(dir, { words: w2, sessions, pins: p2 }), [])
  writeFileSync(join(dir, 'product.json'), JSON.stringify({ setup: 'https://example.org/alfred/setup' }))
  writeFileSync(join(dir, 'ok.md'), clean)
  // (built from parts, so this file itself passes the scan of the package)
  for (const [bad, why] of [[['/Us', 'ers/zed/notes'].join(''), 'a home folder'], ['hi Zorblat', 'a word that is his'], ['bigquuxcorpinc', 'inside a longer word'],
    [['mail zed', 'gmail.com'].join('@'), 'an email address'], ['Copyright (c) 2026 Zorblat. All rights reserved.', 'a word that is his'],
    ['session 0a1b2c3d-1111-4222-8333-4444aaaabbbb', 'the id of a real Claude Code chat'],
    ['https://example.org/alfred/setup/zorblat', 'a word that is his'],
    ['github.com/xxzorblatxx/lfg', 'inside a longer word'], // a GitHub account that is not his own (pinned) one
    ["if: github.repository == 'xxzorblatxx/getalfred'", 'inside a longer word'], // nor as a bare owner/repo
    ['github.com/someone/zorblatnotes', 'inside a longer word'], // his account, but not one of the two public repos
  ] as const) {
    writeFileSync(join(dir, 'bad.md'), bad)
    assert.ok(scan(dir, { words, sessions, pins }).some(p => p.startsWith('bad.md: ') && p.includes(why)), `${bad} -> ${why}`)
  }
  // a setup link in the scanned folder that is not the pinned one is no exemption
  writeFileSync(join(dir, 'product.json'), JSON.stringify({ setup: 'https://zorblat.example/alfred/setup' }))
  writeFileSync(join(dir, 'bad.md'), 'go to https://zorblat.example/alfred/setup')
  assert.ok(scan(dir, { words, sessions, pins }).some(p => p.startsWith('bad.md: ')), 'an unpinned setup link hides nothing')
  writeFileSync(join(dir, 'product.json'), JSON.stringify({ setup: 'https://example.org/alfred/setup' }))
  rmSync(join(dir, 'bad.md'))
  // the Required Notice (the first line of LICENSE) names him; the words of his name, taken from it
  const real = readFileSync(join(REPO, 'LICENSE'), 'utf8'), line = real.split('\n')[0]!
  const name = line.match(/^Required Notice: Copyright \(c\) 2026 (.+?) \(/)![1]!
  const his = new Set(name.toLowerCase().split(/[^a-z0-9_]+/).filter(w => w.length > 3))
  assert.ok(his.size >= 2, 'his name, from the notice')
  writeFileSync(join(dir, 'LICENSE'), real)
  assert.deepEqual(scan(dir, { words: his, sessions }), [], 'the notice line, in LICENSE (the real one)')
  writeFileSync(join(dir, 'LICENSE'), `${real}\nby ${name}\n`)
  assert.ok(scan(dir, { words: his, sessions }).length > 0, 'the same name anywhere else in LICENSE')
  writeFileSync(join(dir, 'LICENSE'), `${line.replace('2026', '2027')}\n`)
  assert.ok(scan(dir, { words: his, sessions }).length > 0, 'a changed notice line is no exemption')
  writeFileSync(join(dir, 'other.md'), `${line}\n`); rmSync(join(dir, 'LICENSE'))
  assert.ok(scan(dir, { words: his, sessions }).length > 0, 'the copyright line in another file')
  rmSync(join(dir, 'other.md'))
  // his written permission for his company's team (30 Nov 2026): the README's one line about it and the lines of
  // PERMISSIONS.md that name him or the company are let through, each exactly and only in its own file
  const readme = readFileSync(join(REPO, 'README.md'), 'utf8'), perm = readFileSync(join(REPO, 'PERMISSIONS.md'), 'utf8')
  const co = permitted(readme), coLine = readme.match(PERMIT_LINE)?.[0] ?? ''
  assert.ok(co && !his.has(co.toLowerCase()), 'the company, from the README line')
  const named = new Set([...his, co.toLowerCase()])
  const permLines = perm.split('\n').filter(l => [...named].some(w => l.toLowerCase().includes(w)))
  assert.equal(permLines.length, 3, 'the lines of PERMISSIONS.md that name him or the company')
  const flagged = (f: string) => scan(dir, { words: named, sessions }).filter(p => p.startsWith(`${f}: `))
  const put = (f: string, text: string) => { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), text) }
  put('README.md', `# Alfred\n\n${coLine}\n`); put('PERMISSIONS.md', perm)
  assert.deepEqual(scan(dir, { words: named, sessions }), [], 'the README line, and the real PERMISSIONS.md')
  // a reworded line is no exemption
  put('README.md', `# Alfred\n\n${coLine.replace('31 May 2027', '31 May 2028')}\n`)
  assert.ok(flagged('README.md').length > 0, 'the README line with a later end date')
  put('README.md', `# Alfred\n\n${coLine}\n`)
  for (const [i, l] of permLines.entries()) {
    put('PERMISSIONS.md', perm.replace(l, `${l} Also its partners.`))
    assert.ok(flagged('PERMISSIONS.md').length > 0, `PERMISSIONS.md, named line ${i + 1}, reworded`)
  }
  put('PERMISSIONS.md', perm)
  assert.deepEqual(scan(dir, { words: named, sessions }), [], 'back to the real lines: clean again')
  // the same line in another file is no exemption: a new file, the same name in a subfolder, the other permitted file,
  // or LICENSE
  for (const [i, l] of [coLine, ...permLines].entries()) {
    for (const f of ['other.md', 'docs/README.md', 'docs/PERMISSIONS.md', 'LICENSE']) {
      put(f, `${l}\n`)
      assert.ok(flagged(f).length > 0, `line ${i + 1} in ${f}`)
      rmSync(join(dir, f))
    }
  }
  put('README.md', `# Alfred\n\n${coLine}\n${permLines[0]}\n`)
  assert.ok(flagged('README.md').length > 0, 'a PERMISSIONS.md line in the README')
  put('README.md', `# Alfred\n\n${coLine}\n`); put('PERMISSIONS.md', `${perm}\n${coLine}\n`)
  assert.ok(flagged('PERMISSIONS.md').length > 0, 'the README line in PERMISSIONS.md')
  put('PERMISSIONS.md', `${perm}\n${line}\n`)
  assert.ok(flagged('PERMISSIONS.md').length > 0, 'the copyright line in PERMISSIONS.md')
  // and nothing that imports the scan can add a line or a file to what it lets through
  assert.ok(Object.isFrozen(ALLOWED_LINES) && Object.values(ALLOWED_LINES).every(l => Object.isFrozen(l)), 'the allowed lines are fixed')
  assert.deepEqual(Object.keys(ALLOWED_LINES).sort(), ['LICENSE', 'PERMISSIONS.md', 'README.md'])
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

/**
 * A stand-in for his site and GitHub's releases: latest/download/latest.json and download/v<v>/, the way pack.ts writes
 * them. `bad` = a file changed after publishing; `down` = it answers nothing but 503s; `asked` = what was asked for.
 */
async function releases(versions: Record<string, string>, o: { bad?: string; down?: boolean } = {}) {
  const files = new Map<string, Buffer>()
  const asked: string[] = []
  for (const [v, tgz] of Object.entries(versions)) {
    const buf = readFileSync(tgz), says = readFileSync(join(tgz, '..', 'latest.json'))
    files.set(`/download/v${v}/${tgz.split('/').pop()}`, v === o.bad ? Buffer.concat([buf, Buffer.from('x')]) : buf)
    files.set(`/download/v${v}/latest.json`, says)
    files.set('/latest/download/latest.json', says)
  }
  const server = createServer((req, res) => {
    asked.push(req.url ?? '')
    const f = o.down ? undefined : files.get(req.url ?? '')
    if (f) return res.end(f)
    res.statusCode = o.down ? 503 : 404; res.end('no')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(server.address() as any).port}`
  return { url, asked, from: { [`${UP}_RELEASES`]: `web:${url}` }, close: () => new Promise<void>(r => server.close(() => r())) }
}

test('latest.json, made with the package: its version, its file, and the sha512 of exactly that file', () => {
  const r = pack(tmp(), source('0.4.1'))
  const j = JSON.parse(readFileSync(join(r.tgz, '..', 'latest.json'), 'utf8'))
  assert.deepEqual(j, { version: '0.4.1', file: r.tgz.split('/').pop(), integrity: 'sha512-' + createHash('sha512').update(readFileSync(r.tgz)).digest('base64') })
})

test('an update: the newest version, checked against the integrity published with it, tested, then in use; he hears once what is new', async () => {
  const m = mac('0.4.0')
  const reg = await releases({ '0.4.0': pack(tmp(), source('0.4.0')).tgz, '0.4.1': pack(tmp(), source('0.4.1')).tgz })
  try {
    const r = await m.runAsync(reg.from, 'update')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /Updated to 0\.4\.1\./)
    assert.equal(m.now(), '0.4.1')
    assert.ok(existsSync(join(m.app, 'versions', '0.4.1', 'bin', 'alfred')), 'unpacked from the package')
    assert.deepEqual(JSON.parse(readFileSync(join(m.app, 'state', 'whats-new.json'), 'utf8')), { version: '0.4.1', text: "Updated to 0.4.1. What's new:\n• Something new in 0.4.1" })
    assert.match((await m.runAsync(reg.from, 'update')).stdout, /0\.4\.1 is the latest/)
  } finally { await reg.close() }
})

test('a file that does not match the integrity published with it is refused, and nothing changes', async () => {
  const m = mac('0.4.0')
  const reg = await releases({ '0.4.2': pack(tmp(), source('0.4.2')).tgz }, { bad: '0.4.2' })
  try {
    const r = await m.runAsync(reg.from, 'update')
    assert.equal(r.status, 1)
    assert.match(r.stdout, /Could not get 0\.4\.2; still on 0\.4\.0/)
    assert.equal(m.now(), '0.4.0')
    assert.ok(!existsSync(join(m.app, 'versions', '0.4.2')))
    assert.match(readFileSync(join(m.app, 'logs', `${P.name}.log`), 'utf8'), /integrity/i)
  } finally { await reg.close() }
})

test('nothing to reach: updates say so and nothing changes', () => {
  const m = mac('0.4.0')
  const r = m.run({ [`${UP}_RELEASES`]: 'web:http://127.0.0.1:9' }, 'update')
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Could not reach the releases; nothing changed/)
  assert.equal(m.now(), '0.4.0')
  assert.equal(m.run({ [`${UP}_RELEASES`]: 'web:http://127.0.0.1:9' }, 'update', '--check').stdout.trim(), 'offline')
})

test('his site down, or answering with something else: the update comes from the second place; a version asked for by name is that one', async () => {
  const m = mac('0.4.0')
  const tgzs = { '0.4.1': pack(tmp(), source('0.4.1')).tgz, '0.4.2': pack(tmp(), source('0.4.2')).tgz }
  const down = await releases(tgzs, { down: true }), up = await releases(tgzs)
  const both = { [`${UP}_RELEASES`]: `web:${down.url} ${up.url}` }
  try {
    assert.equal((await m.runAsync(both, 'update', '--check')).stdout.trim(), 'newer 0.4.2')
    const r = await m.runAsync(both, 'update', '--to', '0.4.1')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.equal(m.now(), '0.4.1')
    assert.ok(down.asked.length > 0, 'his site was asked first')
    assert.match((await m.runAsync(both, 'update')).stdout, /Updated to 0\.4\.2\./)
  } finally { await down.close(); await up.close() }
})

test('where updates come from: his site, then the public code\'s own releases, never npm', () => {
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  assert.equal(P.releases, 'https://udayan.co/alfred/releases')
  assert.match(cli, /releases_source\(\) \{ print -r -- \$\{RELEASES:-web:\$\(jval releases \$ROOT\/product\.json\) \$\(jval source \$ROOT\/product\.json\)\/releases\} \}/)
  assert.doesNotMatch(cli, /npm_cmd (view|pack)|npx \$/)
})

// his site serves it from the public code, so the package doesn't carry it: these stories run in the checkout and the tarball
const INSTALLER = join(REPO, 'installer', 'install.sh'), noInstaller = { skip: !existsSync(INSTALLER) && 'not in the npm package' }

/** installer/install.sh the way `curl ... | bash` runs it: the script on standard input, words after -s. */
const installer = (env: NodeJS.ProcessEnv, ...args: string[]) => new Promise<{ status: number; stdout: string; stderr: string }>(resolve => {
  const sh = readFileSync(INSTALLER) // before bash starts: a bash left waiting for its script keeps the whole run open
  const p = spawn('/bin/bash', ['-s', ...args], { env })
  let stdout = '', stderr = ''
  p.stdout.on('data', d => { stdout += d }); p.stderr.on('data', d => { stderr += d })
  p.on('close', code => resolve({ status: code ?? 1, stdout, stderr }))
  p.stdin.end(sh)
})

test('the install line on a Mac without it: downloaded, checked, set up, with no Node on the Mac and nothing left behind', noInstaller, async () => {
  const sb = realpathSync(tmp()), home = join(sb, 'home'), temp = join(sb, 'temp')
  mkdirSync(home); mkdirSync(temp)
  const standIn = (v: string) => pack(tmp(), source(v, root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nprint "setup ran: $* from ${0:A:h:h:t}"\n', { mode: 0o755 }))).tgz
  const site = await releases({ '0.4.0': standIn('0.4.0') }), bad = await releases({ '0.4.0': standIn('0.4.0') }, { bad: '0.4.0' })
  const env = (url: string) => ({ PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, TMPDIR: temp, ALFRED_RELEASES: `web:${url}` })
  try {
    const no = await installer(env(bad.url))
    assert.equal(no.status, 1); assert.match(no.stderr, /^error: the download does not match its published checksum\. Nothing was installed\.$/m)
    const off = await installer(env('http://127.0.0.1:9'))
    assert.equal(off.status, 1); assert.match(off.stderr, /^error: could not download it\. Check the internet connection, then run this again\. Nothing was installed\.$/m)
    assert.ok(!existsSync(join(home, `.${P.name}`)), 'nothing written')
    const r = await installer(env(site.url))
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /Setting up alfred 0\.4\.0[\s\S]*setup ran: install from 0\.4\.0/)
    assert.deepEqual(readdirSync(temp), [], 'its own temp folder is gone')
    // a word goes on to Alfred
    assert.match((await installer(env(site.url), 'uninstall')).stdout, /Removed what an unfinished setup/)
  } finally { await site.close(); await bad.close() }
})

test('the installer asks the same two places as an update, and a line cut off partway runs nothing', noInstaller, () => {
  const sh = readFileSync(INSTALLER, 'utf8')
  assert.ok(sh.includes(`local bases="${P.releases} ${P.source}/releases"`), 'the same two')
  assert.ok(sh.includes(`#   ${RUN(P)} `))
  assert.ok(sh.endsWith('\n}\nmain "$@"\n'), 'the last line is what starts it')
  const r = spawnSync('/bin/bash', [], { input: sh.slice(0, sh.lastIndexOf('main "$@"')), encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
  assert.equal(r.stdout, '')
})

/** The package the way the installer unpacks it: <temp>/getalfred.XXXXXX/package/ */
function unpacked(home: string, src: string): string {
  const dir = join(home, 'temp', `${P.npm}.a1b2c3`)
  mkdirSync(dir, { recursive: true })
  execFileSync('/usr/bin/tar', ['-xzf', pack(tmp(), src).tgz, '-C', dir])
  return join(dir, 'package', 'bin', 'alfred')
}

/** The package the way npx left it in its cache, on a Mac set up while it was on npm: <cache>/_npx/<hash>/node_modules/<package>/ */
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

test('the launcher on a Mac without it: the package is copied in as that version and its own setup runs; nothing else is needed', () => {
  const sb = realpathSync(tmp()), home = join(sb, 'home')
  // the setup of the package is a stand-in that says what it was asked (the real one is the sandbox run in HANDOFF.md)
  const launcher = unpacked(home, source('0.4.0', root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nprint "setup ran: $* from ${0:A:h:h:t}"\n', { mode: 0o755 })))
  const env = { PATH: '/usr/bin:/bin', HOME: home }
  const v = spawnSync('/bin/zsh', [launcher, 'version'], { env, encoding: 'utf8' })
  assert.match(v.stdout, /not set up on this Mac yet/)
  assert.equal(spawnSync('/bin/zsh', [launcher, 'uninstall'], { env, encoding: 'utf8' }).status, 0)
  assert.equal(spawnSync('/bin/zsh', [launcher, 'status'], { env, encoding: 'utf8' }).status, 1, 'nothing to show yet')
  const r = spawnSync('/bin/zsh', [launcher], { env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Setting up alfred 0\.4\.0[\s\S]*setup ran: install from 0\.4\.0/)
  assert.ok(existsSync(join(home, `.${P.name}`, 'versions', '0.4.0', 'bin', 'alfred')))
  assert.ok(!existsSync(join(home, `.${P.name}`, 'versions', '0.4.0', 'node_modules')), 'setup gets its own packages')
  // someone else's ~/.alfred: left alone
  const other = realpathSync(tmp())
  mkdirSync(join(other, 'home', `.${P.name}`, 'stuff'), { recursive: true })
  const theirs = spawnSync('/bin/zsh', [unpacked(join(other, 'home'), source('0.4.0'))], { env: { PATH: '/usr/bin:/bin', HOME: join(other, 'home') }, encoding: 'utf8' })
  assert.equal(theirs.status, 1)
  assert.match(theirs.stderr, /already exists and is not from an earlier install/)
})

test('set up already: the command hands over to the version in use; the install line sets up only a newer package, and otherwise checks the setup', () => {
  const m = mac('0.4.0')
  const launcher = unpacked(m.home, source('0.4.0'))
  const st = spawnSync('/bin/zsh', [launcher, 'version'], { env: m.env, encoding: 'utf8' })
  assert.equal(st.stdout.trim(), `${P.title} 0.4.0`, 'handed to the version in use')
  // a newer package: copied in and its setup runs (a stand-in here)
  const newer = unpacked(join(m.sb, 'other-home'), source('0.4.3', root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nprint "setup ran: $* from ${0:A:h:h:t}"\n', { mode: 0o755 })))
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

test('the install line again on a set-up Mac: how it is, then repair, link WhatsApp again or remove; uninstall removes it all', () => {
  const m = mac('0.4.0')
  const launcher = unpacked(m.home, source('0.4.0'))
  const r = spawnSync('/bin/zsh', [launcher], { env: m.env, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, new RegExp(`${P.title} 0\\.4\\.0`))
  assert.match(r.stdout, /What is on/)
  assert.match(r.stdout, /Repair: (~?\S+\/current\/bin\/cli) repair · link WhatsApp again: \1 link · remove it: \1 uninstall/)
  assert.equal(m.now(), '0.4.0', 'nothing changed by looking')
  const asks = spawnSync('/bin/zsh', [launcher, 'uninstall'], { env: m.env, encoding: 'utf8' })
  assert.match(asks.stdout, /Run: \S+\/current\/bin\/cli uninstall --yes/, 'with no terminal to ask in, it says the exact line')
  assert.ok(existsSync(m.app))
  const u = spawnSync('/bin/zsh', [launcher, 'uninstall', '--yes'], { env: m.env, encoding: 'utf8' })
  assert.equal(u.status, 0, u.stdout + u.stderr)
  assert.ok(!existsSync(m.app), 'everything it put on the Mac is gone')
})

test('an unfinished first setup (stopped at the welcome) leaves nothing that uninstall can\'t take away', () => {
  const sb = realpathSync(tmp()), home = join(sb, 'home')
  const launcher = unpacked(home, source('0.4.0', root => writeFileSync(join(root, 'bin', 'cli'), '#!/bin/zsh\nexit 0\n', { mode: 0o755 })))
  spawnSync('/bin/zsh', [launcher], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8' })
  assert.ok(existsSync(join(home, `.${P.name}`, 'versions', '0.4.0')))
  const u = spawnSync('/bin/zsh', [launcher, 'uninstall'], { env: { PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8' })
  assert.match(u.stdout, /Removed what an unfinished setup/)
  assert.ok(!existsSync(join(home, `.${P.name}`)))
})

/** Any line that tells someone to type the command itself ("alfred status", "type alfred"). */
const TYPE_COMMAND = new RegExp(`\\b${P.name} (status|update|uninstall|link|history|help|settings|on|off|start|stop|restart|logs|install|repair|rollback|version)\\b|type \`?${P.name}\\b|just type`, 'i')

test('nothing anyone reads tells them to type the command: the setup, the install line again, help, WhatsApp, the README', async () => {
  const m = mac('0.4.0')
  const launcher = unpacked(m.home, source('0.4.0'))
  const seen: [string, string][] = []
  for (const args of [[], ['help'], ['uninstall'], ['status'], ['version'], ['nonsense']]) {
    const r = spawnSync('/bin/zsh', [launcher, ...args], { env: m.env, encoding: 'utf8' })
    seen.push([`launcher ${args.join(' ')}`, r.stdout + r.stderr])
  }
  // every line the setup and the command can print (they are written once, in bin/cli and bin/alfred)
  for (const f of ['bin/cli', 'bin/alfred']) {
    const lines = readFileSync(join(REPO, f), 'utf8').split('\n').filter(l => /\b(say|ok|warn|skip|fail|okline|skipline|done_add|print -r --|print -u2 -r --)\b/.test(l) && !/^\s*#/.test(l) && !/\blog\b/.test(l))
    seen.push([f, lines.join('\n').replace(/\$NAME/g, P.name)])
  }
  const { welcomeMessages, settingsText, switchedText } = await import('../src/lib/onboarding.ts')
  const { DEFAULTS } = await import('../src/lib/features.ts')
  const noHistory = { ...DEFAULTS, features: { ...DEFAULTS.features, history: false } }
  seen.push(['WhatsApp', [...welcomeMessages('Sam', DEFAULTS), settingsText(DEFAULTS, undefined, { historyReady: false, product: CLI() }), settingsText(noHistory),
    switchedText('history', true, noHistory, DEFAULTS, { product: CLI(), historyReady: false })].join('\n')])
  // the install prompt ("Go to … and follow the instructions.") is checked on its own, above
  seen.push(['README.md', readFileSync(join(REPO, 'README.md'), 'utf8').replaceAll(PROMPT, '')])
  seen.push(['SETUP.md', readFileSync(join(REPO, 'SETUP.md'), 'utf8')])
  const { renderSkill } = await import('../src/lib/claude-skill.ts')
  const tpl = readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8')
  for (const f of [DEFAULTS, noHistory]) seen.push(['the Claude Code skill', renderSkill(tpl, f, { cli: '~/.alfred/current/bin/cli', version: '0.4.1', appDir: '~/.alfred' })])
  for (const sec of readFileSync(join(REPO, 'WHATSNEW.md'), 'utf8').split('\n## ').slice(1, 3)) seen.push([`WHATSNEW.md ${sec.split('\n')[0]}`, sec])
  for (const [where, text] of seen) assert.doesNotMatch(text, TYPE_COMMAND, `${where} tells them to type the command`)
  // and no text built in code from the product's name with a command after it (the QR screen once said "later: alfred link")
  const BUILT = /\$\{(PRODUCT\.name|N|NAME)\} (status|update|uninstall|link|history|start|restart|install|repair|settings)\b|(PRODUCT\.name|\bN) \+ ' (link|history|status|start|update|uninstall)\b/
  for (const dir of ['src', 'src/lib', 'scripts']) {
    for (const f of readdirSync(join(REPO, dir)).filter(f => f.endsWith('.ts'))) {
      assert.doesNotMatch(readFileSync(join(REPO, dir, f), 'utf8'), BUILT, `${dir}/${f} builds a line that says to type the command`)
    }
  }
  // FR-9 (fresh-user stories, 12 Dec 2026): the one step old chats wait for is asked of a Claude chat on the Mac, never typed
  assert.match(settingsText(DEFAULTS, undefined, { historyReady: false, product: CLI() }), new RegExp(`At your Mac, ask Claude: turn on ${P.title}'s old chats\\.`))
  assert.doesNotMatch(settingsText(DEFAULTS, undefined, { historyReady: false, product: CLI() }), /Terminal/)
})
