// The package people install and update from (product.json "npm" is its name; it was on npm until 0.13.0), made from a
// release's folder. `npm pack` only makes the file here: nothing goes to npm.
//
//   node scripts/pack.ts OUTDIR [--from DIR]
//     DIR: the release's files (scripts/release.sh passes the git archive of the tag; default: this checkout's
//     tracked files and new files git does not ignore). Writes OUTDIR/<package>-<version>.tgz and, beside it,
//     <package>-<version>.files.txt (every path in it) for the privacy scan before anything is published, and latest.json
//     (the version, the file's name and its sha512): what installer/install.sh and every update read first (bin/cli).
//
// What goes in is an allowlist (FILES below): the program, one quick test (test/starts-here.test.ts: what an Alfred
// up to 0.11.1 runs before it switches to a new version; all of the tests run before a release, never on people's Macs,
// 18 Dec 2026) and the README pictures. Never the notes for builders (HANDOFF.md, DESIGN.md), the private word
// list, or a picture of a WhatsApp code. The package has no install scripts.
//
// The package itself names no dependencies, so the installer fetches one small file and runs its command with no Node
// version (a dependency of ours refuses Node below 20 while installing). What the program needs to run is in runtime/:
// its package.json and package-lock.json (npm never publishes a package-lock.json). The setup and every update put those
// two in place in the version's folder (bin/alfred, bin/cli) before `npm ci`.

import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { readProduct } from '../src/lib/product.ts'
import { isMain } from '../src/lib/paths.ts'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

export const FILES = [
  'bin/', 'src/', 'scripts/', 'home/', 'assets/', 'test/starts-here.test.ts', 'installer/install.sh.in', 'product.json', 'WHATSNEW.md', 'runtime/',
  // the old-chats helper, built by the release (scripts/history-helper.sh prebuild): nothing compiles on her Mac
  'prebuilt/',
  // the page Claude reads when someone pastes the install prompt (product.json "setup" sends it to the newest release's)
  'SETUP.md',
  // the PolyForm Strict License 1.0.0, unaltered, under one "Required Notice:" line (his yes, 30 Nov 2026: "yes for
  // polyform"; "free to use, but cannot sell, cannot use commercially ... I don't want anyone to fork it and use it")
  'LICENSE',
  // his written permission on top of it (30 Nov 2026): his company's team may use Alfred for their work there for six
  // months; it travels with the licence it adds to
  'PERMISSIONS.md',
  'docs/addons.md', 'docs/setup-page.png', 'docs/alfred.png', 'docs/whatsapp.png', 'docs/settings.png', 'docs/agents.png', 'docs/done.png', 'docs/welcome-dark.png', 'docs/welcome-light.png',
]

/** The files of a folder: every file (a release's folder), or for a git checkout its tracked and new, not ignored, files. */
function filesOf(dir: string): string[] {
  if (existsSync(join(dir, '.git'))) {
    return execFileSync('git', ['-C', dir, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' }).split('\0').filter(f => f && existsSync(join(dir, f)))
  }
  const out: string[] = []
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.name === 'node_modules') continue; e.isDirectory() ? walk(p) : out.push(relative(dir, p)) } }
  walk(dir)
  return out
}
const wanted = (f: string) => FILES.some(w => (w.endsWith('/') ? f.startsWith(w) : f === w))

/** The program's own manifest (a checkout's package.json, or runtime/package.json of an installed package). */
function manifest(src: string): any {
  const runtime = join(src, 'runtime', 'package.json')
  const own = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  return own.dependencies || !existsSync(runtime) ? own : JSON.parse(readFileSync(runtime, 'utf8'))
}

/** What `npm pack` reads: the name, the command, the files; no dependencies (see the top of this file). */
export function packageJson(src: string): Record<string, unknown> {
  const p = readProduct(src)
  const pkg = manifest(src)
  return {
    name: p.npm,
    version: pkg.version,
    description: p.tagline,
    keywords: ['whatsapp', 'claude', 'claude-code', 'assistant', 'mac'],
    bin: { [p.name]: 'bin/alfred' },
    // the public copy of the code (product.json "source")
    ...(p.source ? { repository: { type: 'git', url: `git+${p.source}.git` }, homepage: `${p.source}#readme` } : {}),
    type: 'module',
    os: ['darwin'],
    license: 'SEE LICENSE IN LICENSE',
    files: FILES,
  }
}

/** What the program runs with: its dependencies, exact versions in the lock beside it. */
export function runtimeJson(src: string): Record<string, unknown> {
  const p = readProduct(src)
  const pkg = manifest(src)
  return {
    name: p.npm, version: pkg.version, private: true, type: 'module', engines: pkg.engines,
    scripts: { test: pkg.scripts?.test }, dependencies: pkg.dependencies, ...(pkg.overrides ? { overrides: pkg.overrides } : {}),
  }
}

export function pack(out: string, src = ROOT): { tgz: string; files: string[]; integrity: string } {
  out = resolve(out) // npm pack runs in the stage: a relative folder would land there (the release workflow passes "out")
  const stage = mkdtempSync(join(tmpdir(), 'pack-'))
  try {
    for (const f of filesOf(src).filter(wanted)) {
      mkdirSync(dirname(join(stage, f)), { recursive: true })
      cpSync(join(src, f), join(stage, f))
    }
    const pub = packageJson(src)
    writeFileSync(join(stage, 'package.json'), JSON.stringify(pub, null, 2) + '\n')
    // what the program runs with: its manifest and the exact packages (a checkout's package-lock.json, or the one an
    // installed version put in place, or its runtime/ copy: an update's self-test packs from an installed version)
    const run = runtimeJson(src)
    const lockFile = [join(src, 'package-lock.json'), join(src, 'runtime', 'package-lock.json')].find(f => existsSync(f))
    if (!lockFile) throw new Error('no package-lock.json to pack')
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'))
    lock.name = run.name; lock.version = run.version
    if (lock.packages?.['']) Object.assign(lock.packages[''], { name: run.name, version: run.version })
    mkdirSync(join(stage, 'runtime'), { recursive: true })
    writeFileSync(join(stage, 'runtime', 'package.json'), JSON.stringify(run, null, 2) + '\n')
    writeFileSync(join(stage, 'runtime', 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n')
    // the package's product.json names no private repository
    const product = JSON.parse(readFileSync(join(src, 'product.json'), 'utf8'))
    delete product.repo
    writeFileSync(join(stage, 'product.json'), JSON.stringify(product, null, 2) + '\n')
    writeFileSync(join(stage, 'README.md'), readFileSync(join(src, 'README.md'), 'utf8'))
    for (const x of ['bin/cli', 'bin/alfred']) chmodSync(join(stage, x), 0o755)
    mkdirSync(out, { recursive: true })
    const res = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', out], { cwd: stage, encoding: 'utf8', env: { ...process.env, npm_config_loglevel: 'error' } }))[0]
    const files = (res.files as { path: string }[]).map(f => f.path).sort()
    const tgz = join(out, res.filename)
    writeFileSync(tgz.replace(/\.tgz$/, '.files.txt'), files.join('\n') + '\n')
    for (const f of files) if (!wanted(f) && !['package.json', 'README.md'].includes(f)) throw new Error(`${f} is in the package but not on the list`)
    if (!files.includes('bin/alfred') || !files.includes('runtime/package-lock.json')) throw new Error('the package misses bin/alfred or runtime/package-lock.json')
    if (statSync(tgz).size > 20 * 1024 * 1024) throw new Error('the package is over 20 MB')
    writeFileSync(join(out, 'latest.json'), JSON.stringify({ version: pub.version, file: res.filename, integrity: res.integrity }, null, 2) + '\n')
    return { tgz, files, integrity: res.integrity }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2)
  const out = args[0]
  const from = args.includes('--from') ? args[args.indexOf('--from') + 1] : ROOT
  if (!out) { console.error('usage: pack.ts OUTDIR [--from DIR]'); process.exit(2) }
  try {
    const r = pack(out, from)
    console.log(`made ${r.tgz} (${r.files.length} files, ${(statSync(r.tgz).size / 1024 / 1024).toFixed(1)} MB, ${r.integrity})`)
  } catch (e) { console.error(`pack: ${(e as Error).message}`); process.exit(1) }
}
