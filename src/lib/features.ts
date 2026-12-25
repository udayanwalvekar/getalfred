// Which parts of the assistant are switched on. One settings file in the state folder
// (<state>/kit-settings.json, with a version field), read when the bridge and the channel start.
// An off feature is really off: its tools are not offered to the session, its bridge routes refuse,
// its rules are left out of what the session reads (home/CLAUDE.md is made from CLAUDE.template.md),
// and nothing about it is said to him. The watchdog is always on.
//
// Change them with: node scripts/features.ts list | on NAME | off NAME | prefix TEXT | model NAME [EFFORT]

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RULE_DEFAULTS, RULE_NAMES, type Rule } from './rules.ts'

export const SETTINGS_FILE = 'kit-settings.json'
/** the label of the seeded daily task (scripts/heads-up.ts sets it; the bridge leaves it alone while headsUp is off) */
export const HEADS_UP_LABEL = 'morning heads-up'
/**
 * The label of EA mode's hourly sweep task (the session sets it from home/CLAUDE.template.md "EA mode"). The bridge
 * keeps one at a time, refuses a new one while the part is off, and cancels them when the part goes off.
 */
export const EA_LABEL = 'EA mode'
/** An EA mode sweep task: its label is "EA mode", or starts with it ("EA mode sweep"). */
export const isEaTask = (label: string): boolean => /^ea mode\b/i.test(label.trim())
/**
 * The settings file's version: 2 since 0.6.1. Existing installs get every part switched on, once (his words, 11 Dec
 * 2026: "They should get everything switched on."): a file saved before 0.6.1 (version 1, no version, or unreadable)
 * is read as every part on until the switch-on is noted (ALL_ON_FILE). The first save by 0.6.1 or later (the bridge
 * at its first start, or any switch) writes version 2 and the note. From then on his switches win, so a later
 * "turn off X" sticks, also one saved by 0.6.0 after a rollback (version 1, but the note is there).
 */
export const SETTINGS_VERSION = 2
/** A file saved at this version or later keeps its switches. Fixed at 2: a later SETTINGS_VERSION must never switch everything on again. */
const KEEPS_SWITCHES_FROM = 2
/**
 * The note of 0.6.1's one-time switch-on, in the state folder: when, by which version, what went on, whether he is
 * told (`tell`) and when he was (`toldAt`). Its being there is the "done" mark (a rollback to 0.6.0 never removes it).
 */
export const ALL_ON_FILE = 'all-on.json'
/**
 * The release whose WHATSNEW lines tell him (WHATSNEW.md: the first line of its section is the switch-on's, the second
 * asks about his Chrome logins, src/lib/browser-control.ts). 0.6.1 was never released on its own (the owner, 11 Dec
 * 2026: "wait and send the combined one"): it goes out inside 0.7.0, with one message.
 */
export const ALL_ON_RELEASE = '0.7.0'

export const FEATURES = {
  talker: 'quick talker: a fast model answers "hey", "done?" and "on it" while the session works; "stop" works at once',
  reactions: 'reactions: 👀 on every message at once, then a fitting emoji',
  sendChecks: 'send checks: messages, files of every kind, forwards, reactions and mark-read for other people, timed sends, group admin (admins, members, name, description, leaving, the invite link) and every other WhatsApp action (polls, events, locations, contact cards, his status, profile and privacy, communities, channels), each on his one yes',
  groupIntro: 'group intro: a new WhatsApp group with the people he names (him as its admin) and its first messages, made on his one yes, for introductions (needs send checks)',
  tidy: 'chat tidy-up: quote-replies and forwards (each on his one yes, like any message), and archiving, muting and pinning his own chats',
  reminders: 'reminders and timed tasks',
  headsUp: 'the 9:00 morning heads-up (needs reminders and chat history)',
  history: 'chat history, search and media (needs the WhatsApp Mac app and the history helper)',
  voice: 'voice notes turned into text on this Mac',
  freshChat: 'a fresh chat after 2 quiet hours, and the topic notebook',
  browser: 'its own hidden Chrome on this Mac, signed in as him with the logins copied from his Chrome on his yes (banking sites never), every page logged; for looking things up, reading his pages and filling forms (submits, buys, books or posts only on his yes)',
  agents: 'his other AI agents on this Mac: Claude Code, Codex and Antigravity (Gemini) sessions, Gemini CLI and Cursor CLI open in Terminal, and A2A agents he connects; what each is doing right now, the last answer of one ("show <name>"), and passing a message to one (Claude Code: its own messaging; Codex: codex queue; Antigravity, Gemini CLI, Cursor CLI: typed into their Terminal tab; A2A agents: over A2A)',
  agentPings: 'while he is on his phone ("I\'m on my phone"): the whole final answer of a Claude Code or Codex chat when it finishes a long job, and a line when one stops on an error or waits for him; at his Mac these stay there (needs agents)',
  a2aGateway: 'agent-to-agent (A2A): Alfred speaks the agent-to-agent protocol on this Mac (127.0.0.1 only, a token needed). his agents can message Alfred (shown to him) and Alfred can message agents that speak A2A; one agent reaches another through Alfred only while agents talking to each other is on; each agent keeps to a talk budget (needs agents)',
  agentRelay: 'agents talking to each other: lets his agents reach each other (and his sessions) through Alfred\'s A2A address, each its own way; agents can over-communicate, so the talk budget always applies (needs agent-to-agent)',
  people: 'people notes: a private page about each person he really talks to and each group he takes part in, read once from his chat history and kept up to date every night (the first read, the first night, uses part of his Claude plan: the welcome says so; needs chat history)',
  talkForMe: 'talk for me: for the time he sets (up to 3 hours), the assistant chats by itself with one person he names, in his voice, on the topic he gives (reactions, pictures it finds, their photos and voice notes); it starts only on his own words in his own chat, and what was said is shown to him every 10 minutes (needs chat history)',
  fromClaude: 'message from your Claude: in any Claude chat on this Mac, Claude can put a WhatsApp message to someone up for his yes: typed in a Claude Code chat in Terminal (two small hooks in his Claude Code settings), or here on WhatsApp from the Claude app (needs send checks)',
  addons: 'build your own feature: "build me a feature that …" has a helper build an add-on (skills, rules, scheduled tasks, a connection his Claude Code already has), tested, switched on only after his yes',
  // EA mode and the learning loop (12 Dec 2026, ported from the first user's own assistant: his "1 3 4 5 6 7 yes")
  eaMode: 'EA mode: "EA mode for 3 hours" and an hourly sweep works his WhatsApp like an executive assistant while he is busy: what people asked of him is moved to one step short of done (research, options, pages filled in, replies put up as send checks), family and close friends are listed, not drafted; it never pays, and nothing goes out or is submitted without his yes; it ends by itself with a final digest (needs reminders and chat history)',
  memory: 'learns from his feedback: every correction or "I like this" is saved in the same turn, in his words with the date, and used in every chat after: lasting preferences in one file, one guide per kind of work (trips, messages, shopping, email, builds …), read before that kind of job and given to the helpers that do it',
  email: 'email: reads his Gmail through Claude\'s own Gmail connector (once he connected Gmail in Claude), and sends an email only on his one yes to exactly the email he was shown (to, cc, bcc, subject, words, files)',
  // Bets (17 Dec 2026, ported from the owner's own assistant): "<Alfred>, bet ..." in his chat with someone he named
  bets: 'bets: a running tally of bets with the people he names; "Alfred, bet ..." written in his one-to-one chat with one of them reaches the assistant read only (nothing is ever sent, reacted or marked read there), and the assistant logs, settles and shows the bets (needs chat history)',
  vault: 'saved passwords (Vault): when a site wants a sign-in, the assistant signs in with his saved logins and authenticator codes through Vault (his password vault on this Mac, installed only on his yes, with his Mac password once), in Vault\'s own browser, never seeing a password; never banking or payment sites; every use logged',
  // ported from the owner's own assistant, 17 Dec 2026 (his "it should always have it"): src/lib/linkalert.ts, src/lib/phonealert.ts
  phoneAlert: 'a phone alert if WhatsApp drops: when its WhatsApp link is down (so it can\'t say so on WhatsApp), a push to the free ntfy app on his phone, to a name only he knows, with nothing about him in it; nothing goes until he asks for it in WhatsApp ("tell me on my phone if WhatsApp drops") and subscribes',
} as const
export type Feature = keyof typeof FEATURES
export const FEATURE_NAMES = Object.keys(FEATURES) as Feature[]

/** What a feature cannot work without (directly; needsAll follows the chain). */
export const NEEDS: Partial<Record<Feature, Feature[]>> = { sendChecks: ['history'], fromClaude: ['sendChecks'], groupIntro: ['sendChecks'], headsUp: ['reminders', 'history'], agentPings: ['agents'], a2aGateway: ['agents'], agentRelay: ['a2aGateway'], tidy: ['history'], people: ['history'], talkForMe: ['history'], bets: ['history'], eaMode: ['reminders', 'history'] }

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
  ['bets', 'Bets'],
  ['addons', 'Build your own feature'],
  ['reminders', 'Reminders'],
  ['voice', 'Voice notes'],
  ['eaMode', 'EA mode'],
  ['memory', 'Learning from feedback'],
  ['email', 'Read and send email'],
  ['browser', 'Use your browser'],
  ['vault', 'Saved passwords (Vault)'],
  ['agents', 'Your AI agents'],
  ['agentPings', 'Ping me when an agent is done'],
  ['a2aGateway', 'Agent-to-agent (A2A)'],
  ['agentRelay', 'Agents talking to each other'],
  ['reactions', 'Emoji reactions'],
  ['talker', 'Quick replies while I work'],
  ['freshChat', 'Fresh chat after 2 quiet hours'],
  ['phoneAlert', 'Phone alert if WhatsApp drops'],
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
  bets: ['bets', 'bet', 'bet tracking', 'bets tracking', 'bet tracker', 'bets tracker', 'tracking bets', 'my bets'],
  // "turn off EA mode" switches the part off (which also ends a running EA mode); "EA mode off" without "turn" goes to the session
  eaMode: ['ea mode', 'ea', 'executive assistant', 'executive assistant mode', 'ea sweeps', 'ea mode sweeps'],
  memory: ['learning from feedback', 'learning from your feedback', 'learns from your feedback', 'learn from my feedback', 'learning', 'learning loop', 'memory', 'preferences', 'my preferences',
    'job guides', 'guides', 'remember what i like'],
  email: ['email', 'emails', 'gmail', 'mail', 'read and send email', 'reading and sending email', 'send email', 'sending email', 'email sending'],
  vault: ['vault', 'saved passwords', 'saved passwords (vault)', 'my saved passwords', 'passwords', 'password vault', 'sign in with vault', 'vault sign-ins', 'vault sign ins'],
  addons: ['build your own feature', 'build your own features', 'build my own feature', 'build your own', 'build any feature', 'build any feature you want', 'add-ons', 'addons', 'add ons', 'my own features', 'custom features'],
  phoneAlert: ['phone alert', 'phone alerts', 'phone alert if whatsapp drops', 'phone alerts if whatsapp drops', 'alerts on my phone', 'phone notification', 'phone notifications',
    'link alert', 'link alerts', 'whatsapp drop alert', 'whatsapp drop alerts', 'ntfy', 'ntfy alerts', 'phone push', 'phone pushes'],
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
  /**
   * His rules (src/lib/rules.ts): true = Alfred asks first / stays out, as it always did. Kept in this file since 0.10.0;
   * an older version drops the field when it saves, which reads as every rule on (Alfred asks again: the safe side),
   * and src/lib/your-changes.ts puts his own choice back at the next start of a version that knows them.
   */
  rules: Record<Rule, boolean>
}

/**
 * Parts that start switched off for a new install: none since 0.6.0 (his words, 11 Dec 2026: "Alfred by default should
 * have all the features on"). A saved switch wins: setup saves every switch (kit-config), so an install whose file says
 * a part is off keeps it off after an update. The one exception is 0.6.1, which switched every part on once for
 * installs from before (SETTINGS_VERSION). Only a part the file has no line for gets a default.
 */
export const OFF_BY_DEFAULT: Feature[] = []

/**
 * Parts that started off before 0.6.0: people notes (their first read uses a real part of his Claude plan), talk for
 * me (it answers someone by itself) and agents talking to each other (his words, 30 Nov 2026: "have this
 * agent-to-agent protocol limitation only for Alfred, unless the user wants to extend this permission later"). A
 * settings file made by an older version, before the part existed and never switched since, has no line for it; that
 * install had it off. Since 0.6.1 this only says what such an install had before every part went on (allOnDue), so
 * the bridge knows what it switched on.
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
  rules: { ...RULE_DEFAULTS },
}

const MODEL_RE = /^[A-Za-z0-9._-]+(\[[A-Za-z0-9]+\])?$/
const EFFORT_RE = /^[A-Za-z0-9_-]+$/

/** Anything unreadable or unknown falls back to the default for that one value; the rest is kept. */
export function normalize(raw: unknown): KitSettings {
  const j = (raw && typeof raw === 'object' ? raw : {}) as any
  const f = { ...DEFAULTS.features }
  for (const n of FEATURE_NAMES) if (typeof j.features?.[n] === 'boolean') f[n] = j.features[n]
  const rules = { ...DEFAULTS.rules }
  for (const r of RULE_NAMES) if (typeof j.rules?.[r] === 'boolean') rules[r] = j.rules[r]
  return {
    version: SETTINGS_VERSION,
    features: f,
    replyPrefix: typeof j.replyPrefix === 'string' && j.replyPrefix.length <= 16 && !/[\n\r]/.test(j.replyPrefix) ? j.replyPrefix : DEFAULTS.replyPrefix,
    model: typeof j.model === 'string' && MODEL_RE.test(j.model) ? j.model : DEFAULTS.model,
    effort: typeof j.effort === 'string' && EFFORT_RE.test(j.effort) ? j.effort : DEFAULTS.effort,
    rules,
  }
}

/** A rule of his (src/lib/rules.ts): true = Alfred asks first / stays out. Every rule is on unless he switched it off. */
export const ruleOn = (s: KitSettings, r: Rule): boolean => s.rules?.[r] !== false

export function readSettings(stateDir: string): KitSettings {
  const p = join(stateDir, SETTINGS_FILE)
  if (!existsSync(p)) return normalize({}) // a new install: the defaults (kit-config saves them at setup)
  const j = readRaw(p)
  if (keepsSwitches(j)) return normalize(j)
  // version 1 after the switch-on: saved by 0.6.0 after a rollback, so his switches, read the way 0.6.0 read them
  return existsSync(join(stateDir, ALL_ON_FILE)) ? normalize(savedBefore06(j)) : everyPartOn(j)
}

/** The file as saved; null when it can't be read. */
function readRaw(p: string): unknown {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

/** Saved by 0.6.1 or later: its switches are his. */
function keepsSwitches(raw: unknown): boolean {
  const v = (raw && typeof raw === 'object' ? raw : {}) as any
  return typeof v.version === 'number' && v.version >= KEEPS_SWITCHES_FROM
}

/** A file from before 0.6.1: every part on; its reply prefix, model and effort kept. */
function everyPartOn(raw: unknown): KitSettings {
  return { ...normalize(raw), features: Object.fromEntries(FEATURE_NAMES.map(f => [f, true])) as Record<Feature, boolean> }
}

/**
 * The one-time switch-on of 0.6.1 for an install from before: what that install had (as 0.6.0 read its file), what
 * it has now (every part on), the parts that went on, and whether he hears of it: not when the only part that went
 * on is old chats and they still can't be read (no history helper), because then nothing he sees changes. The
 * bridge does the rest at its start (src/bridge.ts allOnAtStart), then saves (commitAllOn).
 */
export type AllOn = { before: KitSettings; after: KitSettings; switchedOn: Feature[]; tell: boolean }
export type AllOnNote = { version: string; at: string; switchedOn: Feature[]; tell: boolean; toldAt?: string }

/** Not due (null) for a new install (no file yet), a file saved by 0.6.1 or later, or once the switch-on is noted. */
export function allOnDue(stateDir: string, historyReady = existsSync(join(stateDir, 'history-helper.sock'))): AllOn | null {
  const p = join(stateDir, SETTINGS_FILE)
  if (!existsSync(p) || existsSync(join(stateDir, ALL_ON_FILE))) return null
  const j = readRaw(p)
  if (keepsSwitches(j)) return null
  const before = normalize(savedBefore06(j))
  const switchedOn = FEATURE_NAMES.filter(f => !before.features[f])
  const tell = switchedOn.some(f => f !== 'history') || (switchedOn.includes('history') && historyReady)
  return { before, after: everyPartOn(j), switchedOn, tell }
}

/** Save every part on as version 2, with the note: never due again. A file saved since (a switch he just made) is left alone. */
export function commitAllOn(stateDir: string, a: AllOn): boolean {
  if (!allOnDue(stateDir)) return false
  writeSettings(stateDir, a.after, a)
  return true
}

/** The note of the switch-on (ALL_ON_FILE); null when there is none. */
export function readAllOn(stateDir: string): AllOnNote | null {
  const j = readRaw(join(stateDir, ALL_ON_FILE)) as AllOnNote | null
  return j && typeof j === 'object' && Array.isArray(j.switchedOn) ? j : null
}

/** He has been told (the update's line, or the bridge's own line when that never came). */
export function markAllOnTold(stateDir: string, at: Date): void {
  const n = readAllOn(stateDir)
  if (n && !n.toldAt) writeNote(stateDir, { ...n, toldAt: at.toISOString() })
}

/** This part went on with the switch-on and he has not been told yet (people notes wait for that before reading). */
export function allOnUntold(stateDir: string, f: Feature): boolean {
  const n = readAllOn(stateDir)
  return !!n && n.tell && !n.toldAt && n.switchedOn.includes(f)
}

/**
 * The line that tells him: the first line of WHATSNEW.md's ALL_ON_RELEASE (0.7.0) section, so the owner's wording lives in
 * one place (the update sends it for 0.7.0; the bridge sends the same words itself when an install skipped 0.7.0).
 */
export function allOnLine(): string {
  try {
    const text = readFileSync(new URL('../../WHATSNEW.md', import.meta.url), 'utf8')
    const sec = text.split(/\n(?=## )/).find(x => x.startsWith(`## ${ALL_ON_RELEASE}\n`))
    const line = sec?.split('\n').slice(1).find(l => /^[-*] /.test(l))?.slice(2).trim()
    if (line) return line
  } catch { /* the package always has WHATSNEW.md; plain words if not */ }
  return 'Everything in Alfred is now switched on for you, including people notes. Type settings to see it all, or say turn off people notes.'
}

function writeNote(stateDir: string, n: AllOnNote): void {
  const p = join(stateDir, ALL_ON_FILE)
  writeFileSync(p + '.tmp', JSON.stringify(n, null, 2) + '\n', { mode: 0o600 })
  renameSync(p + '.tmp', p)
}

/** How 0.6.0 read a file: people notes, talk for me and agents talking to each other off when it has no line for them (OFF_BEFORE_0_6). */
function savedBefore06(raw: unknown): unknown {
  const j = (raw && typeof raw === 'object' ? raw : {}) as any
  const features = { ...(j.features && typeof j.features === 'object' ? j.features : {}) }
  for (const f of OFF_BEFORE_0_6) if (typeof features[f] !== 'boolean') features[f] = false
  return { ...j, features }
}

/**
 * Save the switches (version 2). The first save over a file from before 0.6.1, by anyone (the bridge's start, or
 * `features.ts on/off` in a setup run over an old install), is the switch-on too: it notes it (ALL_ON_FILE), after
 * the file, so a crash in between leaves a version-2 file and nothing switched twice.
 */
export function writeSettings(stateDir: string, s: KitSettings, due: AllOn | null = allOnDue(stateDir)): void {
  const p = join(stateDir, SETTINGS_FILE)
  writeFileSync(p + '.tmp', JSON.stringify(normalize(s), null, 2) + '\n', { mode: 0o600 })
  renameSync(p + '.tmp', p)
  if (due) writeNote(stateDir, { version: CODE_VERSION, at: new Date().toISOString(), switchedOn: due.switchedOn, tell: due.tell })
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
  // his rules that are off (none = nothing added, so stamps from before rules existed stay the same)
  const off = RULE_NAMES.filter(r => !ruleOn(s, r)).join(',')
  const text = JSON.stringify([FEATURE_NAMES.map(f => isOn(s, f) ? 1 : 0), s.replyPrefix, version, ...(addons ? [addons] : []), ...(off ? [`rules-off:${off}`] : [])])
  let h = 0x811c9dc5
  for (const ch of text) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 16777619) >>> 0 }
  return h.toString(16).padStart(8, '0').slice(0, 6)
}

/**
 * home/CLAUDE.md from home/CLAUDE.template.md: the lines between `<!-- feature: NAME -->` and
 * `<!-- /feature -->` stay only when NAME is on (`!NAME` = only when it is off, `A+B` = both on).
 * `rule.NAME` is one of his rules (src/lib/rules.ts): on = Alfred asks first, as always; `!rule.NAME` = he switched it off.
 * Blocks may sit inside each other; each marker is a line of its own.
 */
export function renderRules(template: string, s: KitSettings): string {
  const keep = (expr: string) => expr.split('+').every(part => {
    const neg = part.startsWith('!')
    const raw = part.replace(/^!/, '')
    if (raw.startsWith('rule.')) {
      const r = raw.slice(5) as Rule
      if (!RULE_NAMES.includes(r)) throw new Error(`unknown rule in the rules template: ${r}`)
      return neg ? !ruleOn(s, r) : ruleOn(s, r)
    }
    const name = raw as Feature
    if (!FEATURE_NAMES.includes(name)) throw new Error(`unknown feature in the rules template: ${name}`)
    return neg ? !isOn(s, name) : isOn(s, name)
  })
  const lines: string[] = []
  const stack: boolean[] = []
  for (const line of template.split('\n')) {
    const open = line.match(/^\s*<!-- feature: ([!A-Za-z0-9+.]+) -->\s*$/)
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
