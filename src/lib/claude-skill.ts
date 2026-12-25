// The product's skill in the person's own Claude Code (0.4.1): <their Claude Code folder>/skills/<name>/SKILL.md, so
// every Claude Code chat on the Mac knows what the product is and how to use it. The first user's words, 28 Nov 2026:
// "And give Claude almost like a skill for it to learn and understand what Alfred is. And how to use it."
//
//  - Made from home/claude-skill.md at setup, again at every update and every switch (writeFiles), so it only offers
//    what is on, and says what is off.
//  - Ours = a folder holding only SKILL.md, and that file carries our marker line. A skill of theirs with the same
//    name is never touched: ours then goes under the second name (the npm package's), or nowhere if both are theirs.
//  - Removed on uninstall (and before going back to a version that knows nothing of it), leaving their Claude Code
//    folder as it was: the folders we had to make for it go too, only when empty.
//  - The assistant's own background session never loads it (its settings switch it off: kit-config sessionSettings).

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CLI, type Product, PRODUCT, RUN } from './product.ts'
import { CHAT_LABELS, type Feature, type KitSettings, isOn, renderRules } from './features.ts'
import { guard } from './claude-hooks.ts'

export const SKILL_FILE = 'SKILL.md'
/** What we remember about the skill in the state folder: the folders we made for it (to take away when empty). */
const RECORD = 'claude-skill.json'

/** The names the skill may go under, in order: the product's own, then the package's (for a clash). */
export function skillNames(p: Product = PRODUCT): string[] {
  return [...new Set([p.name, p.npm.replace(/^@[^/]+\//, '')])]
}

/** The line every file we write carries (and nobody else's does). */
export const marker = (p: Product = PRODUCT) => `<!-- ${p.title} wrote this file. Every update of ${p.title} replaces it, and \`${CLI(p)} uninstall\` removes it. -->`
/** The same line as written up to 0.12.0, when it was on npm: those files are ours too, or an update would leave a second skill. */
const MARKER_NPM = (p: Product) => `<!-- ${p.title} wrote this file. Every update of ${p.title} replaces it, and \`npx ${p.npm} uninstall\` removes it. -->`

/**
 * A folder of ours: only SKILL.md in it (besides hidden files: Finder's .DS_Store, an editor's swap file, our own
 * half-written .SKILL.md.<pid>.tmp), with our marker line. Anything else in it, and it is theirs.
 */
export function isOurSkill(dir: string, p: Product = PRODUCT): boolean {
  try {
    const files = readdirSync(dir).filter(f => !f.startsWith('.'))
    if (files.length !== 1 || files[0] !== SKILL_FILE) return false
    const text = readFileSync(join(dir, SKILL_FILE), 'utf8')
    return text.includes(marker(p)) || text.includes(MARKER_NPM(p))
  } catch { return false }
}

/** What each part lets them do, said the way Claude would tell them (one line each; the chat's labels lead). */
export const SKILL_LINES: Record<Feature, string> = {
  headsUp: 'every morning at 9, a short WhatsApp note on what is waiting on them',
  sendChecks: 'in WhatsApp, "tell Sam I\'m running late": it shows the exact words and sends them only after their yes',
  groupIntro: '"make a group with Sam and Lena": a new WhatsApp group to introduce people, made (them as its admin) with its first message only after their yes',
  fromClaude: 'from any Claude chat on this Mac: in Terminal they say yes right in the chat, in the Claude app the words wait for their yes on WhatsApp (see "Message someone" below)',
  history: 'search and read their WhatsApp chats ("what did Sam say about Friday?"); needs WhatsApp for Mac and one Mac switch',
  tidy: 'archive, mute or pin a chat, quote-reply and forward, just by asking in WhatsApp',
  people: 'a private page about each person they talk to, read from their chats and kept up to date every night',
  talkForMe: '"talk for me with Sam for 1 hour about the trip": it chats with Sam by itself, in their voice (reactions and pictures too), and shows them what was said every 10 minutes',
  bets: '"track bets with Sam": then "Alfred, bet ..." in their chat with Sam is logged (nothing is ever sent there), settled when they say who won, with a running tally',
  addons: '"build me a feature that …": Claude builds it as an add-on, tests it, and switches it on only after their yes ("my features" lists them)',
  eaMode: '"EA mode for 3 hours": while they are busy, an hourly sweep of their WhatsApp moves what people asked of them to one step short of done and puts replies up for their yes; it never pays, and it ends by itself with a short digest',
  email: '"email Sam that I\'ll be late": it reads their Gmail through Claude\'s own Gmail connector and sends an email only after their yes to exactly the email shown (who it goes to, the subject, any files, the words)',
  vault: 'when a site stops it at a sign-in, it offers Vault, a free password vault on this Mac (installed only on their yes); then it signs in with their saved passwords and authenticator codes and never sees one; never banking or payment sites, every sign-in logged, "lock vault" stops it',
  memory: 'it learns from their feedback: corrections and what they like are kept on this Mac, dated, in their words, and used in every chat after (see "What they like" below)',
  reminders: '"remind me at 6 to call Sam", and tasks at a time',
  voice: 'they can talk instead of typing; it hears the voice note',
  browser: 'its own hidden Chrome on this Mac, signed in as them with the logins copied once from their Chrome on their yes (banking sites never; they stay on this Mac), to look things up and fill in pages; on WhatsApp "sign me in to <site>", "copy my logins again", "forget my logins"',
  agents: '"what are my agents doing?": their Claude Code, Codex and Antigravity (Gemini) chats on this Mac, Gemini CLI and Cursor CLI open in Terminal, and A2A agents they connected, one line each, and passing one a message',
  agentPings: 'a ping when one of their Claude Code, Codex or Antigravity chats finishes a long job or waits for them',
  a2aGateway: 'Alfred speaks the agent-to-agent (A2A) protocol on this Mac: their agents (you too) can talk to Alfred (see "Alfred over A2A" below)',
  agentRelay: 'their agents can reach each other through Alfred\'s A2A address too (agents can over-communicate, so each keeps to a small talk budget)',
  reactions: 'an emoji on every message, so they know it was heard',
  talker: 'a quick answer in a second, while the real work runs',
  freshChat: 'it starts clean after a quiet spell, and keeps a notebook of topics',
  phoneAlert: 'in WhatsApp, "tell me on my phone if WhatsApp drops": when its WhatsApp link is down, a push to the free ntfy app on their phone (a name only they know, nothing about them in it); off until they ask',
}

/** home/claude-skill.md with this Mac's values and what is on. */
export function renderSkill(template: string, s: KitSettings, o: { cli: string; version: string; appDir: string; name?: string; a2a?: { url: string; tokenFile: string }; home?: string }, p: Product = PRODUCT): string {
  const on = CHAT_LABELS.filter(([f]) => isOn(s, f))
  const off = CHAT_LABELS.filter(([f]) => !isOn(s, f))
  const line = ([f, label]: [Feature, string]) => `- **${label}**: ${SKILL_LINES[f]}.`
  const offLine = ([, label]: [Feature, string]) => `- ${label}: off. In WhatsApp: "turn on ${label.toLowerCase()}".`
  return renderRules(template, s)
    .replaceAll('{{SKILL_NAME}}', o.name ?? skillNames(p)[0]!)
    .replaceAll('{{MARKER}}', marker(p))
    .replaceAll('{{TITLE}}', p.title)
    .replaceAll('{{NAME}}', p.name)
    .replaceAll('{{RUN}}', RUN(p))
    .replaceAll('{{SETUP}}', p.setup ?? `${p.source}/blob/main/SETUP.md`)
    .replaceAll('{{CLI}}', o.cli)
    .replaceAll('{{APP}}', o.appDir)
    // the session's own folder (preferences.md and guides/ live there: "What they like")
    .replaceAll('{{HOME}}', o.home ?? `${o.appDir}/home`)
    // only while learning from feedback is on: the skill then also comes up for personal jobs and what they like
    .replaceAll('{{MEMORY_WHEN}}', isOn(s, 'memory') ? ` Also before a personal job ${p.title} does for them (a trip, shopping, a message or email) and when they say how they like such jobs done: ${p.title} keeps their preferences and job guides on this Mac, for every chat.` : '')
    .replaceAll('{{VERSION}}', o.version)
    .replaceAll('{{A2A_URL}}', o.a2a?.url ?? `http://127.0.0.1:${p.port + 2}`)
    .replaceAll('{{A2A_TOKEN}}', o.a2a?.tokenFile ?? `~/.${p.name}/state/a2a-token`)
    .replaceAll('{{ON}}', on.map(line).join('\n') || '- Nothing is on right now.')
    .replaceAll('{{OFF}}', off.map(offLine).join('\n') || '- Nothing is off.')
}

export type SkillResult = { path: string | null; changed: boolean; theirs: string[] }

function readRecord(stateDir: string): { made: string[] } {
  try { const j = JSON.parse(readFileSync(join(stateDir, RECORD), 'utf8')); return { made: Array.isArray(j.made) ? j.made.map(String) : [] } } catch { return { made: [] } }
}

/**
 * Put the skill in place under the first name that is free or ours, and take ours away from the other names (a skill
 * of theirs that has gone since frees the first name again). Folders we had to make are remembered, so removing the
 * skill can take them away again.
 */
export function installSkill(claudeDir: string, render: string | ((name: string) => string), stateDir: string, p: Product = PRODUCT): SkillResult {
  const skills = join(claudeDir, 'skills')
  const theirs: string[] = []
  let chosen: string | null = null
  for (const n of skillNames(p)) {
    const dir = join(skills, n)
    if (!existsSync(dir) || isOurSkill(dir, p)) { chosen ??= n; continue }
    theirs.push(n)
  }
  // ours under a name we no longer use: gone
  for (const n of skillNames(p)) if (n !== chosen && isOurSkill(join(skills, n), p)) { guard(join(skills, n)); rmSync(join(skills, n), { recursive: true, force: true }) }
  if (!chosen) return { path: null, changed: false, theirs }
  const dir = join(skills, chosen)
  const file = join(dir, SKILL_FILE)
  const text = typeof render === 'string' ? render : render(chosen)
  if (!text.includes(marker(p))) throw new Error('the skill text has no marker line: it could never be told apart from theirs')
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return { path: file, changed: false, theirs }
  guard(file)
  // the folders that are not there yet, from the top: remembered before they are made
  const missing: string[] = []
  for (let d = dir; !existsSync(d); d = dirname(d)) { missing.unshift(d); if (dirname(d) === d) break }
  if (missing.length) {
    const rec = readRecord(stateDir)
    for (const d of missing) if (d !== dir && !rec.made.includes(d)) rec.made.push(d)
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(stateDir, RECORD), JSON.stringify(rec, null, 1) + '\n', { mode: 0o600 })
  }
  mkdirSync(dir, { recursive: true })
  const tmp = join(dir, `.${SKILL_FILE}.${process.pid}.tmp`)
  try { writeFileSync(tmp, text, { mode: 0o644 }); renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch {} throw e }
  return { path: file, changed: true, theirs }
}

/** Take ours away (never theirs), then the folders we made for it while they are empty. Returns what went. */
export function removeSkill(claudeDir: string, stateDir: string, p: Product = PRODUCT): string[] {
  const gone: string[] = []
  const skills = join(claudeDir, 'skills')
  for (const n of skillNames(p)) {
    const dir = join(skills, n)
    if (!isOurSkill(dir, p)) continue
    guard(dir)
    rmSync(dir, { recursive: true, force: true })
    gone.push(dir)
  }
  const rec = readRecord(stateDir)
  for (const d of [...rec.made].sort((a, b) => b.length - a.length)) {
    try { if (existsSync(d) && !readdirSync(d).length) { guard(d); rmdirSync(d) } } catch {}
  }
  rmSync(join(stateDir, RECORD), { force: true })
  return gone
}

/** Where ours is now, if anywhere. */
export function skillPath(claudeDir: string, p: Product = PRODUCT): string | null {
  for (const n of skillNames(p)) if (isOurSkill(join(claudeDir, 'skills', n), p)) return join(claudeDir, 'skills', n, SKILL_FILE)
  return null
}
