// Which parts of the assistant are switched on. One settings file in the state folder
// (<state>/kit-settings.json, with a version field), read when the bridge and the channel start.
// An off feature is really off: its tools are not offered to the session, its bridge routes refuse,
// its rules are left out of what the session reads (home/CLAUDE.md is made from CLAUDE.template.md),
// and nothing about it is said to him. The watchdog is always on.
//
// Change them with: node scripts/features.ts list | on NAME | off NAME | prefix TEXT | model NAME [EFFORT]

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const SETTINGS_FILE = 'kit-settings.json'
/** the label of the seeded daily task (scripts/heads-up.ts sets it; the bridge leaves it alone while headsUp is off) */
export const HEADS_UP_LABEL = 'morning heads-up'
export const SETTINGS_VERSION = 1

export const FEATURES = {
  talker: 'quick talker: a fast model answers "hey", "done?" and "on it" while the session works; "stop" works at once',
  reactions: 'reactions: 👀 on every message at once, then a fitting emoji',
  sendChecks: 'send checks: messages, files, reactions and mark-read for other people, timed sends, each on his one yes',
  groupIntro: 'group intro: a new WhatsApp group with the people he names (him as its admin) and its first messages, made on his one yes, for introductions (needs send checks)',
  tidy: 'chat tidy-up: quote-replies and forwards (each on his one yes, like any message), and archiving, muting and pinning his own chats',
  reminders: 'reminders and timed tasks',
  headsUp: 'the 9:00 morning heads-up (needs reminders and chat history)',
  history: 'chat history, search and media (needs the WhatsApp Mac app and the history helper)',
  voice: 'voice notes turned into text on this Mac',
  freshChat: 'a fresh chat after 2 quiet hours, and the topic notebook',
  browser: 'a browser of its own on this Mac (its own profile, not his everyday browser), for looking things up and filling pages',
  agents: 'his other AI agents on this Mac: Claude Code, Codex and Antigravity (Gemini) sessions, Gemini CLI and Cursor CLI open in Terminal, and A2A agents he connects; what each is doing, and passing a message to one (Claude Code: its own messaging; Codex: codex queue; Antigravity, Gemini CLI, Cursor CLI: typed into their Terminal tab; A2A agents: over A2A)',
  agentPings: 'a ping on WhatsApp when one of his Claude Code, Codex or Antigravity sessions finishes a long job or waits for him (needs agents)',
  a2aGateway: 'agent-to-agent (A2A): Alfred speaks the agent-to-agent protocol on this Mac (127.0.0.1 only, a token needed). his agents can message Alfred (shown to him) and Alfred can message agents that speak A2A; one agent reaches another through Alfred only while agents talking to each other is on; each agent keeps to a talk budget (needs agents)',
  agentRelay: 'agents talking to each other: lets his agents reach each other (and his sessions) through Alfred\'s A2A address, each its own way; agents can over-communicate, so the talk budget always applies (needs agent-to-agent)',
  people: 'people notes: a private page about each person he really talks to and each group he takes part in, read once from his chat history and kept up to date every night (the first read, the first night, uses part of his Claude plan: the welcome says so; needs chat history)',
  talkForMe: 'talk for me: for the minutes he sets, the assistant replies by itself to one person he names, in his voice; it starts only on his own words in his own chat, and every line is shown to him (needs chat history)',
  fromClaude: 'message from your Claude: in any Claude chat on this Mac, Claude can put a WhatsApp message to someone up for his yes: typed in a Claude Code chat in Terminal (two small hooks in his Claude Code settings), or here on WhatsApp from the Claude app (needs send checks)',
  addons: 'build your own feature: "build me a feature that …" has a helper build an add-on (skills, rules, scheduled tasks, a connection his Claude Code already has), tested, switched on only after his yes',
} as const
export type Feature = keyof typeof FEATURES
export const FEATURE_NAMES = Object.keys(FEATURES) as Feature[]

/** What a feature cannot work without (directly; needsAll follows the chain). */
export const NEEDS: Partial<Record<Feature, Feature[]>> = { sendChecks: ['history'], fromClaude: ['sendChecks'], groupIntro: ['sendChecks'], headsUp: ['reminders', 'history'], agentPings: ['agents'], a2aGateway: ['agents'], agentRelay: ['a2aGateway'], tidy: ['history'], people: ['history'], talkForMe: ['history'] }

/**
 * How each part is named in the chat ("settings" lists these; every line fits on one line of a phone, about 35
 * characters with the bullet and the box), in the order he sees them: what people use most first.
 */
export const CHAT_LABELS: [Feature, string][] = [
  ['headsUp', 'Morning brief at 9'],
  ['sendChecks', 'Message people for you'],
  ['groupIntro', 'Group intro'],
  ['fromClaude', 'Message from your Claude'],
  ['history', 'Read your old chats'],
  ['tidy', 'Tidy your chats'],
  ['people', 'People notes'],
  ['talkForMe', 'Talk for me'],
  ['addons', 'Build your own feature'],
  ['reminders', 'Reminders'],
  ['voice', 'Voice notes'],
  ['browser', 'Use your browser'],
  ['agents', 'Your AI agents'],
  ['agentPings', 'Ping me when an agent is done'],
  ['a2aGateway', 'Agent-to-agent (A2A)'],
  ['agentRelay', 'Agents talking to each other'],
  ['reactions', 'Emoji reactions'],
  ['talker', 'Quick replies while I work'],
  ['freshChat', 'Fresh chat after 2 quiet hours'],
]

/** What he may call a part when he says "turn off X" (lower case, without "the"/"my"). */
export const ALIASES: Record<Feature, string[]> = {
  headsUp: ['morning brief', 'brief', 'briefing', 'morning briefing', 'daily brief', 'heads up', 'heads-up', 'morning heads up', 'morning heads-up', '9am brief', '9 am brief', 'brief at 9', 'morning brief at 9'],
  sendChecks: ['message people', 'message people for you', 'messaging people', 'messages to people', 'sending messages', 'send checks'],
  fromClaude: ['message from your claude', 'message from claude', 'message from claude code', 'messages from your claude', 'messages from claude',
    'whatsapp from claude', 'whatsapp from your claude', 'claude to whatsapp', 'send from claude', 'terminal checks', 'terminal send checks'],
  groupIntro: ['group intro', 'group intros', 'group intro feature', 'make groups', 'new groups', 'intro groups'],
  history: ['old chats', 'read old chats', 'read your old chats', 'reading old chats', 'chat history', 'history'],
  tidy: ['tidy', 'tidy your chats', 'tidy chats', 'chat tidy-up', 'chat tidy up', 'tidy-up', 'tidy up', 'archive, mute and pin', 'archive mute and pin', 'archive mute pin', 'quote replies and forwards'],
  people: ['people notes', 'people note', 'notes on people', 'notes about people', 'people', 'personal crm', 'crm', 'contact notes'],
  reminders: ['reminders'],
  voice: ['voice notes', 'voice note', 'voice'],
  browser: ['browser', 'use your browser', 'browsing'],
  agents: ['agents', 'your agents', 'ai agents', 'your ai agents', 'other agents', 'claude and codex agents', 'your claude and codex agents', 'claude agents', 'codex agents', 'terminal agents',
    'gemini agents', 'antigravity agents', 'cursor agents', 'a2a agents'],
  agentRelay: ['agents talking to each other', 'agents talk to each other', 'agents talking', 'agent relay', 'relay', 'agents to each other', 'agent to agent relay', 'agents messaging each other'],
  a2aGateway: ['agent-to-agent', 'agent to agent', 'agent-to-agent (a2a)', 'agent to agent protocol', 'agent-to-agent protocol', 'a2a', 'a2a gateway', 'a2a address', 'a2a protocol', 'a2a server'],
  agentPings: ['agent pings', 'pings', 'ping me when an agent is done', 'agent done pings', 'agent notifications', 'pings when an agent is done'],
  reactions: ['reactions', 'emoji reactions', 'emoji', 'emojis'],
  talker: ['quick replies', 'quick replies while i work', 'quick talker', 'talker'],
  freshChat: ['fresh chat', 'fresh chats', 'fresh chat after 2 quiet hours', 'notebook', 'topic notebook'],
  talkForMe: ['talk for me', 'talk for me feature', 'reply for me', 'talking for me'],
  addons: ['build your own feature', 'build your own features', 'build my own feature', 'build your own', 'build any feature', 'build any feature you want', 'add-ons', 'addons', 'add ons', 'my own features', 'custom features'],
}

/** "turn off the morning brief" -> { feature: 'headsUp', on: false }; anything else -> null (it goes to the session). */
export function parseSwitch(text: string): { feature: Feature; on: boolean } | null {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/[.!?]+$/g, '').replace(/^(please|pls|plz|can you|could you)\s+/, '').replace(/\s+please$/, '').replace(/\s+/g, ' ').trim()
  let m = t.match(/^(?:turn|switch|set) (on|off) (.+)$/) ?? t.match(/^(?:turn|switch|set) (.+) (on|off)$/)
  let on: boolean, what: string
  if (m) {
    const a = m[1]!, b = m[2]!
    if (a === 'on' || a === 'off') { on = a === 'on'; what = b } else { on = b === 'on'; what = a }
  } else if ((m = t.match(/^(enable|disable) (.+)$/))) { on = m[1] === 'enable'; what = m[2]! }
  else return null
  what = what.replace(/^(the|my|your) /, '').replace(/^(the|my|your) /, '').trim()
  for (const f of FEATURE_NAMES) if (ALIASES[f].includes(what)) return { feature: f, on }
  return null
}

/** A part by what he calls it ("morning brief", "the People notes", "Morning brief at 9"); null = no such part. */
export function partNamed(what: string): Feature | null {
  const t = what.toLowerCase().replace(/[’']/g, "'").replace(/^(the|my|your) /, '').replace(/^(the|my|your) /, '').replace(/\s+/g, ' ').trim()
  for (const f of FEATURE_NAMES) if (f.toLowerCase() === t || ALIASES[f].includes(t)) return f
  for (const [f, label] of CHAT_LABELS) if (label.toLowerCase() === t) return f
  return null
}

/** He typed "settings" (or "my settings", "settings?"): the list of parts with a box each. */
export function isSettingsAsk(text: string): boolean {
  return /^(?:show (?:me )?)?(?:my |the )?(?:settings|setting|features)\s*[?.!]?$/i.test(text.trim())
}

export type KitSettings = {
  version: number
  features: Record<Feature, boolean>
  /** every reply to him starts with this; '' = no prefix */
  replyPrefix: string
  /** the session (thinker) */
  model: string
  effort: string
}

/**
 * Parts that start switched off for a new install: none since 0.6.0 (his words, 11 Dec 2026: "Alfred by default should
 * have all the features on"). A saved switch always wins: setup saves every switch (kit-config), so an install whose
 * file says a part is off keeps it off after an update. Only a part the file has no line for gets a default (see
 * readSettings for files made by versions before 0.6.0).
 */
export const OFF_BY_DEFAULT: Feature[] = []

/**
 * Parts that started off before 0.6.0: people notes (their first read uses a real part of his Claude plan), talk for
 * me (it answers someone by itself) and agents talking to each other (his words, 30 Nov 2026: "have this
 * agent-to-agent protocol limitation only for Alfred, unless the user wants to extend this permission later"). A
 * settings file made by an older version, before the part existed and never switched since, has no line for it; that
 * install had it off, so it stays off: an update changes nothing he had. New installs have no file yet: all on.
 */
export const OFF_BEFORE_0_6: Feature[] = ['people', 'talkForMe', 'agentRelay']

export const DEFAULTS: KitSettings = {
  version: SETTINGS_VERSION,
  // every part on (since 0.6.0, his "all the features on"). Each one that acts for him still waits for him: talk for
  // me starts only on his own words, a message to anyone only on his yes, an add-on only on his yes, and agents
  // talking to each other keep to the talk budget. The welcome tells a new install that people notes read their
  // chats the first night (src/lib/onboarding.ts).
  features: Object.fromEntries(FEATURE_NAMES.map(f => [f, !OFF_BY_DEFAULT.includes(f)])) as Record<Feature, boolean>,
  replyPrefix: '⚛️ ',
  model: 'sonnet',
  effort: 'medium',
}

const MODEL_RE = /^[A-Za-z0-9._-]+(\[[A-Za-z0-9]+\])?$/
const EFFORT_RE = /^[A-Za-z0-9_-]+$/

/** Anything unreadable or unknown falls back to the default for that one value; the rest is kept. */
export function normalize(raw: unknown): KitSettings {
  const j = (raw && typeof raw === 'object' ? raw : {}) as any
  const f = { ...DEFAULTS.features }
  for (const n of FEATURE_NAMES) if (typeof j.features?.[n] === 'boolean') f[n] = j.features[n]
  return {
    version: SETTINGS_VERSION,
    features: f,
    replyPrefix: typeof j.replyPrefix === 'string' && j.replyPrefix.length <= 16 && !/[\n\r]/.test(j.replyPrefix) ? j.replyPrefix : DEFAULTS.replyPrefix,
    model: typeof j.model === 'string' && MODEL_RE.test(j.model) ? j.model : DEFAULTS.model,
    effort: typeof j.effort === 'string' && EFFORT_RE.test(j.effort) ? j.effort : DEFAULTS.effort,
  }
}

export function readSettings(stateDir: string): KitSettings {
  const p = join(stateDir, SETTINGS_FILE)
  if (!existsSync(p)) return normalize({}) // a new install: the defaults (kit-config saves them at setup)
  let j: any = {}
  try { j = JSON.parse(readFileSync(p, 'utf8')) } catch { /* unreadable: the defaults, as for any install that has a file */ }
  return normalize(savedBefore06(j))
}

/** A file that exists keeps people notes, talk for me and agents talking to each other off when it has no line for them (OFF_BEFORE_0_6). */
function savedBefore06(raw: unknown): unknown {
  const j = (raw && typeof raw === 'object' ? raw : {}) as any
  const features = { ...(j.features && typeof j.features === 'object' ? j.features : {}) }
  for (const f of OFF_BEFORE_0_6) if (typeof features[f] !== 'boolean') features[f] = false
  return { ...j, features }
}

export function writeSettings(stateDir: string, s: KitSettings): void {
  const p = join(stateDir, SETTINGS_FILE)
  writeFileSync(p + '.tmp', JSON.stringify(normalize(s), null, 2) + '\n', { mode: 0o600 })
  renameSync(p + '.tmp', p)
}

/** Everything a feature needs, also through what it needs (message from your Claude -> send checks -> old chats). */
export function needsAll(f: Feature): Feature[] {
  const out: Feature[] = []
  const walk = (g: Feature) => { for (const n of NEEDS[g] ?? []) if (!out.includes(n)) { out.push(n); walk(n) } }
  walk(f)
  return out
}

/** A feature is on only if it is switched on AND everything it needs is on. */
export function isOn(s: KitSettings, f: Feature): boolean {
  return s.features[f] && (NEEDS[f] ?? []).every(n => isOn(s, n))
}

/** The version of the code that is running (an update changes it, and the session is replaced once idle). */
export const CODE_VERSION: string = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? '') } catch { return '' }
})()

/** A short stamp of everything the session's start depends on: a session started with another stamp is out of date. */
export function sessionTag(s: KitSettings, version = CODE_VERSION, addons = ''): string {
  // `addons`: the stamp of the add-ons that are on (src/lib/addons.ts); empty = none, which keeps older stamps the same
  const text = JSON.stringify([FEATURE_NAMES.map(f => isOn(s, f) ? 1 : 0), s.replyPrefix, version, ...(addons ? [addons] : [])])
  let h = 0x811c9dc5
  for (const ch of text) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 16777619) >>> 0 }
  return h.toString(16).padStart(8, '0').slice(0, 6)
}

/**
 * home/CLAUDE.md from home/CLAUDE.template.md: the lines between `<!-- feature: NAME -->` and
 * `<!-- /feature -->` stay only when NAME is on (`!NAME` = only when it is off, `A+B` = both on).
 * Blocks may sit inside each other; each marker is a line of its own.
 */
export function renderRules(template: string, s: KitSettings): string {
  const keep = (expr: string) => expr.split('+').every(part => {
    const neg = part.startsWith('!')
    const name = part.replace(/^!/, '') as Feature
    if (!FEATURE_NAMES.includes(name)) throw new Error(`unknown feature in the rules template: ${name}`)
    return neg ? !isOn(s, name) : isOn(s, name)
  })
  const lines: string[] = []
  const stack: boolean[] = []
  for (const line of template.split('\n')) {
    const open = line.match(/^\s*<!-- feature: ([!A-Za-z0-9+]+) -->\s*$/)
    if (open) { stack.push(keep(open[1]!)); continue }
    if (/^\s*<!-- \/feature -->\s*$/.test(line)) {
      if (!stack.length) throw new Error('the rules template closes a feature block it never opened')
      stack.pop(); continue
    }
    if (/<!-- \/?feature/.test(line)) throw new Error(`a feature marker must be a line of its own: ${line}`)
    if (stack.every(Boolean)) lines.push(line)
  }
  if (stack.length) throw new Error('the rules template has a feature block that is not closed')
  const out = lines.join('\n')
  const prefix = s.replyPrefix.trim()
  return out
    .replace(/\(⚛️ by default\)/g, prefix ? `(${prefix})` : '')
    .replace(/^- Every reply to him starts with the reply prefix.*\n/m, m => (prefix ? m : ''))
    .replace(/\n{3,}/g, '\n\n')
}
