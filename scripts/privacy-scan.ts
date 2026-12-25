// Nothing of the first user's may be in what goes out: the npm package (test/npm.test.ts) and the public copy of the
// code (scripts/public-sync.sh). One scan for both.
//
//   node scripts/privacy-scan.ts DIR      every text file under DIR; prints each problem; exit 1 on any
//
// What it refuses:
//  - a home folder (/Users/<name>, other than the made-up /Users/someone)
//  - a word from the private word list (ALFRED_PRIVATE_WORDS names the file, kept outside the repo: his names, his
//    company, its accounts, teammates' first names), as a word or, from six letters, inside a longer one
//  - an email address that is not a made-up or a library's one
//  - on the build Mac (with the word list set): the id of any Claude Code chat on that Mac (the names of the chat
//    records under its Claude Code folder), so a real session id never ends up in a story again
// His links that are public on purpose are taken out first: the install links (product.json "setup", "install" and "releases", his own site, his
// pick), and his GitHub repos for lfg (the keep-awake tool the setup offers), getalfred (the public code) and vault (the
// password vault the setup offers), as a link
// or as the bare owner/repo. So are the few exact lines that name him or his company on purpose (ALLOWED_LINES: the
// licence's Required Notice and his written permission for his company's team), each only in its own file.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { isMain } from '../src/lib/paths.ts'

const BINARY = /\.(png|jpe?g|gif|webp|ico|sqlite3?|tgz|gz|zip|wasm|node)$/i
const EMAIL_OK = /@(example\.(com|org)|s\.whatsapp\.net|g\.us|lid|anthropic\.com|users\.noreply\.github\.com)$|^[\w.+-]+@\d|@(?:whiskeysockets|modelcontextprotocol|playwright)/
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
/** His install link (product.json "setup") and his GitHub account: pinned by sha256, so a scanned folder can't widen them. */
export const SETUP_SHA256 = '2b7e3f44dbaa8e087f962049fca17fe5c3b993a61883611607aa81172021c102'
/** And the two links on his site that replaced npm (25 Dec 2026): product.json "install" and "releases". */
export const INSTALL_SHA256 = '061effdb237c8abae539872f9d95900edec6ec0108b0b953aed42bd89c31ee7a'
export const RELEASES_SHA256 = '169531b1792eb49e2bb3b42997476861da1b9b2dde14ba583ec740e07425febe'
export const OWNER_SHA256 = '4660141992d02cc47470cdf546706ef9baf3bb46523d653ffe65c35eeb322e06'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
/**
 * His name as the copyright holder: the "Required Notice:" first line of LICENSE (the PolyForm Strict License 1.0.0
 * since 30 Nov 2026: his decision). Kept as the line's sha256, so this file names nobody: only that exact line, in
 * that one file, is let through (one of ALLOWED_LINES below).
 */
export const COPYRIGHT_SHA256 = 'ae2facfb13f9bfd4dd674f8a4e0f97f21494601b2f3da2516fb78febcb95e821'
/**
 * Every line that names him or his company on purpose, by the line's sha256, each let through only in its own file:
 * the Required Notice in LICENSE, and his written permission for his company's team to use Alfred at work (30 Nov
 * 2026, his decision): the README's one line about it, and the lines of PERMISSIONS.md that name the licensor or the
 * company. A reworded line, or the same line in any other file, is refused like any other.
 */
export const ALLOWED_LINES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'LICENSE': Object.freeze([COPYRIGHT_SHA256]),
  'README.md': Object.freeze(['e49ea3cabbd57114353a6c73d4644346cc673edc6c67deb4c3b222483147b9ad']),
  'PERMISSIONS.md': Object.freeze([
    '86d7d7498accc26548e6fd61a45695a6d6ca97a0dced3fcf500aceffc01ee094',
    'daf0f1b855f707d314d9ca326b70d0f781fae16042da1fc12f5b3e1c59711c0b',
    '3ef0179170d91ff29cf9673854d01e120e2545d700937620342326a48fb874b0',
  ]),
})

/** The private word list (lower case), or an empty set without one. */
export function privateWords(file = process.env.ALFRED_PRIVATE_WORDS ?? ''): Set<string> {
  if (!file || !existsSync(file)) return new Set()
  return new Set(readFileSync(file, 'utf8').split('\n').map(l => l.trim().toLowerCase()).filter(l => l && !l.startsWith('#')))
}

/** The ids of the Claude Code chats on this Mac (names of the chat records), read only on the build Mac. */
export function sessionIds(claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')): Set<string> {
  const out = new Set<string>()
  const root = join(claudeDir, 'projects')
  try {
    for (const p of readdirSync(root)) {
      try { for (const f of readdirSync(join(root, p))) { const m = f.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i); if (m) out.add(m[1]!.toLowerCase()) } } catch {}
    }
  } catch {}
  return out
}

function filesUnder(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && !BINARY.test(e.name)) out.push(relative(dir, p))
    }
  }
  walk(dir)
  return out.sort()
}

/** Every problem in the text files under `dir` (empty = clean). */
export function scan(dir: string, o: { words?: Set<string>; sessions?: Set<string>; files?: string[]; pins?: { setup?: string; owner?: string } } = {}): string[] {
  const pinSetup = o.pins?.setup ?? SETUP_SHA256, pinOwner = o.pins?.owner ?? OWNER_SHA256
  const words = o.words ?? privateWords()
  // the chats on this Mac are looked at only where the word list is (the build Mac), never on a person's Mac
  const sessions = o.sessions ?? (words.size ? sessionIds() : new Set<string>())
  let links: string[] = []
  try {
    const j = JSON.parse(readFileSync(join(dir, 'product.json'), 'utf8'))
    links = ([['setup', pinSetup], ['install', INSTALL_SHA256], ['releases', RELEASES_SHA256]] as const).filter(([k, pin]) => typeof j[k] === 'string' && sha(j[k]) === pin).map(([k]) => j[k])
  } catch {}
  const problems: string[] = []
  for (const f of o.files ?? filesUnder(dir)) {
    const p = join(dir, f)
    if (!existsSync(p) || statSync(p).size > 20 * 1024 * 1024) continue
    let text = readFileSync(p, 'utf8')
    // his install links, exactly (not a longer link that starts with one), are public on purpose: only the pinned ones
    for (const l of links) text = text.replace(new RegExp(`${esc(l)}(?![\\w/?#.%-])`, 'g'), '')
    // and the lines that name him or his company on purpose: each exact line, only in its own file
    const allowed = Object.hasOwn(ALLOWED_LINES, f) ? ALLOWED_LINES[f]! : []
    if (allowed.length) text = text.split('\n').filter(l => !allowed.includes(sha(l))).join('\n')
    if (/\/Users\/(?!someone\b)[a-z][\w.-]*/.test(text)) problems.push(`${f}: a home folder`)
    const low = text.toLowerCase()
    for (const w of new Set(low.split(/[^a-z0-9_]+/))) if (words.has(w)) problems.push(`${f}: a word that is his ("${w.slice(0, 2)}…")`)
    // his GitHub repos for lfg, getalfred and vault (the saved-passwords part installs it on the person's yes), under
    // his own (pinned) account only: as a link, or as the bare owner/repo a workflow names (`github.repository == '<owner>/getalfred'`)
    const rest = low.replace(/(?:github(?:usercontent)?\.com\/)?(?<![a-z0-9-])([a-z0-9-]+)\/(lfg|getalfred|vault)\b/g, (m, owner: string) => (sha(owner) === pinOwner ? '' : m))
    for (const w of words) if (w.length >= 6 && rest.includes(w)) problems.push(`${f}: "${w.slice(0, 2)}…" inside a longer word`)
    for (const m of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) if (!EMAIL_OK.test(m[0])) problems.push(`${f}: an email address ${m[0]}`)
    if (sessions.size) for (const m of low.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g)) if (sessions.has(m[0])) problems.push(`${f}: the id of a real Claude Code chat on this Mac (${m[0].slice(0, 4)}…)`)
  }
  return [...new Set(problems)]
}

if (isMain(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir) { console.error('usage: privacy-scan.ts DIR'); process.exit(2) }
  const words = privateWords()
  if (!words.size) { console.error('privacy-scan: set ALFRED_PRIVATE_WORDS to the private word list (kept outside the repo)'); process.exit(2) }
  const found = scan(dir, { words })
  for (const p of found) console.log(p)
  console.log(found.length ? `privacy-scan: ${found.length} problem(s); nothing may go out` : 'privacy-scan: clean')
  process.exit(found.length ? 1 : 0)
}
