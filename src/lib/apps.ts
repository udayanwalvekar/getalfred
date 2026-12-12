// Apps from her Claude account (claude.ai connectors) in Alfred's always-on session: only the ones she keeps.
//
// Why (fresh-Mac run, 12 Dec 2026, NB-2): on a claude.ai login every connector on the account loads into Claude Code
// with no step. In the test that was 12 of them, work ones included (Slack, Notion, a company admin tool), and Alfred
// read a real inbox at the first email story. Alfred's session runs with permission prompts off and is driven from
// WhatsApp, so what it can reach must be her choice, not whatever her account happens to have.
//
// How (Claude Code, checked on 2.1.346): a `deniedMcpServers` entry in a `--settings` file blocks a server by its
// name, and a claude.ai connector's name is its display name ("claude.ai Slack"; code.claude.com/docs/en/managed-mcp,
// "How serverName entries match"). Alfred's session starts with its own `--settings` (home/settings.json), so the
// list goes there and touches nothing of hers. It is a deny list, so it is made fresh before every session start
// (scripts/run-session.sh): `claude mcp list` (from the state folder, without Alfred's settings) names every
// connector the account has now; anything she hasn't kept, new ones included, is denied before the session loads.
//
// Defaults: the personal ones (Gmail, Google Calendar, Google Drive) on; everything else off until she says so.
// Her words on WhatsApp: "which apps can you use?", "let Alfred use Slack", "stop using Slack".
// Files in the state folder: apps.json (what the account has; written by the scan only), apps-choice.json (her
// choices; WhatsApp and `<name> apps on|off`), apps-told.json (what she was told about; the bridge only).

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PRODUCT } from './product.ts'

export const APPS_FILE = 'apps.json'
export const CHOICE_FILE = 'apps-choice.json'
export const TOLD_FILE = 'apps-told.json'
/** the last session start's apps check: { at, source: login | token | ccd, ok, applied } */
export const LAST_FILE = 'apps-last.json'
export const readLast = (stateDir: string): { at?: string; source?: string; ok?: boolean; applied?: boolean } => readJson(join(stateDir, LAST_FILE), {})
/** the connectors Claude Code fetches from claude.ai are named "claude.ai <display name>" */
export const PREFIX = 'claude.ai '

export type Found = { name: string; label: string; status: string }
export type AppsFile = { scannedAt: string | null; apps: Record<string, { label: string; firstSeen: string; status: string }> }
export type Choice = Record<string, 'on' | 'off'>

/** On by default (the coordinator's call, 12 Dec 2026): Gmail, Google Calendar, Google Drive. Everything else, new ones too, off until she says so. */
const PERSONAL = /^(gmail|google calendar|google drive)$/i
export const personal = (label: string): boolean => PERSONAL.test(label.trim())

/** `claude mcp list` -> the claude.ai connectors it names (any status: one that needs signing in is still listed) */
export function parseMcpList(text: string): Found[] {
  const out: Found[] = []
  for (const raw of text.split('\n')) {
    if (!raw.startsWith(PREFIX)) continue
    // the name runs up to the ": " before the connector's address (a name may hold ": " itself); without an address
    // (never for a real connector), up to the first ": "
    const m = raw.match(/^(claude\.ai .+?): (?:https?|wss?):\/\/.* - (\S.*)$/) ?? raw.match(/^(claude\.ai [^:]+?): .* - (\S.*)$/)
    if (!m) continue
    const name = m[1]!.trim()
    out.push({ name, label: name.slice(PREFIX.length), status: m[2]!.replace(/^[^\p{L}]+/u, '').trim() })
  }
  return out
}

function readJson<T>(path: string, empty: T): T {
  try { return JSON.parse(readFileSync(path, 'utf8')) as T } catch { return empty }
}
function writeJson(path: string, v: unknown): void {
  writeFileSync(path + '.tmp', JSON.stringify(v, null, 1) + '\n')
  renameSync(path + '.tmp', path)
}
export const readApps = (stateDir: string): AppsFile => readJson<AppsFile>(join(stateDir, APPS_FILE), { scannedAt: null, apps: {} })
export const readChoice = (stateDir: string): Choice => readJson<Choice>(join(stateDir, CHOICE_FILE), {})

/**
 * A scan's result into apps.json. One not in this scan is kept, marked "not seen now": dropping it would take it off
 * the deny list, and a scan that missed it (a slow server) must never let it load.
 */
export function mergeScan(stateDir: string, found: Found[], now = new Date()): { added: string[]; apps: AppsFile } {
  const prev = readApps(stateDir)
  const apps: AppsFile = { scannedAt: now.toISOString(), apps: {} }
  for (const [name, v] of Object.entries(prev.apps)) apps.apps[name] = { ...v, status: 'not seen now' }
  const added: string[] = []
  for (const f of found) {
    const was = prev.apps[f.name]
    if (!was) added.push(f.name)
    apps.apps[f.name] = { label: f.label, firstSeen: was?.firstSeen ?? now.toISOString(), status: f.status }
  }
  writeJson(join(stateDir, APPS_FILE), apps)
  return { added, apps }
}

/** Is this connector on for Alfred: her choice, else the default (personal = on). */
export function isKept(name: string, label: string, choice: Choice): boolean {
  return choice[name] ? choice[name] === 'on' : personal(label)
}

export type AppRow = { name: string; label: string; on: boolean; status: string; byHer: boolean }
export function rows(stateDir: string): AppRow[] {
  const a = readApps(stateDir), c = readChoice(stateDir)
  return Object.entries(a.apps)
    .map(([name, v]) => ({ name, label: v.label, on: isKept(name, v.label, c), status: v.status, byHer: !!c[name] }))
    .sort((x, y) => Number(y.on) - Number(x.on) || x.label.localeCompare(y.label))
}

/** What she sees: the account's apps now (one gone from the account stays on the deny list, out of sight). */
export const shownRows = (stateDir: string): AppRow[] => rows(stateDir).filter(r => r.status !== 'not seen now')

/** The names Alfred's session must not load: every connector the account has that she hasn't kept. */
export function deniedNames(stateDir: string): string[] {
  return rows(stateDir).filter(r => !r.on).map(r => r.name).sort()
}

/** For the session's settings file (scripts/kit-config.ts and `apps.ts apply`). */
export const denyEntries = (stateDir: string) => deniedNames(stateDir).map(serverName => ({ serverName }))

/** Changes with what the session may load, so the watchdog restarts an idle session after she changes it. '' = none known. */
export function appsStamp(stateDir: string): string {
  const d = deniedNames(stateDir)
  if (!d.length && !Object.keys(readApps(stateDir).apps).length) return ''
  let h = 0x811c9dc5
  for (const ch of JSON.stringify(d)) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 16777619) >>> 0 }
  return 'apps' + h.toString(16).padStart(8, '0').slice(0, 6)
}

/** What she was told about (the bridge's first-start line and new-app lines; `<name> apps list` at setup counts too). */
export const readTold = (stateDir: string): { at: string | null; names: string[] } => readJson(join(stateDir, TOLD_FILE), { at: null, names: [] as string[] })
export function writeTold(stateDir: string, names: string[], now = new Date()): void {
  const was = readTold(stateDir)
  writeJson(join(stateDir, TOLD_FILE), { at: now.toISOString(), names: [...new Set([...was.names, ...names])].sort() })
}

/** Her choice for one connector (WhatsApp words, `<name> apps on|off`). */
export function choose(stateDir: string, name: string, on: boolean): void {
  const c = readChoice(stateDir)
  c[name] = on ? 'on' : 'off'
  writeJson(join(stateDir, CHOICE_FILE), c)
}

/** The connector she means: its label ("Slack", "google calendar"), or a word of it ("calendar", "drive"); null = none or more than one. */
export function findApp(stateDir: string, words: string): AppRow | null {
  const w = words.trim().toLowerCase().replace(/^(the |my )/, '').replace(/ (app|connector)$/, '')
  if (!w) return null
  const all = rows(stateDir)
  const exact = all.filter(r => r.label.toLowerCase() === w || r.name.toLowerCase() === w)
  if (exact.length === 1) return exact[0]!
  const part = all.filter(r => r.label.toLowerCase().split(/\s+/).includes(w))
  return part.length === 1 ? part[0]! : null
}

// ---------------------------------------------------------------------------------------------------- her words

const norm = (t: string) => t.trim().toLowerCase().replace(/[’']/g, "'").replace(/[?.!]+$/, '').replace(/\s+/g, ' ')
const who = () => `(?:${PRODUCT.title.toLowerCase()}|you)`

/**
 * "which apps can you use?" -> list; "let Alfred use Slack" / "start using Slack" -> on; "stop using Slack" -> off;
 * "turn on/off Slack" -> on/off only when Slack is one of her apps (`exact`: the bridge says "can't find" only for the
 * unmistakable on-words). Casual words ("you can use notion", "don't use gmail") are left to the session: they are
 * often answers to its question, and switching a work app on needs her plain ask.
 */
export function appsWords(text: string): { do: 'list' } | { do: 'on' | 'off'; what: string; exact: boolean } | null {
  const t = norm(text)
  if (/^(which|what) (apps|connectors|connected apps)( from my claude( account)?)? (can|do) you (use|see|have)( access to)?$|^(my |your )?(apps|connectors) list$|^list (my |your )?(apps|connectors)$/.test(t)) return { do: 'list' }
  let m = t.match(new RegExp(`^(?:please )?(?:let ${who()} use|start using) (.{2,60}?)(?: too| again| please)?$`))
  if (m) return { do: 'on', what: m[1]!, exact: true }
  m = t.match(/^(?:please )?stop using (.{2,60}?)(?: anymore| any more| please)?$/)
  if (m) return { do: 'off', what: m[1]!, exact: false }
  m = t.match(/^(?:please )?turn (on|off) (.{2,60}?)(?: please)?$/)
  if (m) return { do: m[1] as 'on' | 'off', what: m[2]!, exact: false }
  return null
}

/** The list she reads ("which apps can you use?", and at the first start). */
/** Words for a sign-in that loads no connectors (ccd's accounts, a saved token): what she can't have, and why. */
export const NO_APPS_ON_SIGNIN = `Apps from your Claude account (Gmail, Calendar and the rest) don't load with the kind of Claude sign-in I use on this Mac, so I can't use any of them.`

export function appsListText(r: AppRow[], source?: string, lastOk = true): string {
  if (source && source !== 'login') return NO_APPS_ON_SIGNIN
  if (!r.length) return `I can't see any apps from your Claude account right now. To give me one (Gmail, Calendar, Drive and more), connect it at claude.ai/customize/connectors. I see it at my next fresh start.`
  const on = r.filter(x => x.on), off = r.filter(x => !x.on)
  const auth = (x: AppRow) => /needs auth/i.test(x.status) ? ' (needs signing in at claude.ai)' : ''
  return [
    `Apps from your Claude account:`, '',
    ...on.map(x => `• ✅ ${x.label}${auth(x)}`), ...off.map(x => `• ⬜ ${x.label}`), '',
    !lastOk && on.length ? `I use only the ticked ones, but none of them loaded at my last start (I couldn't check your account then). I try again at my next fresh start.` : on.length ? `I use only the ticked ones.` : `I use none of them now.`,
    [off.length ? `Say let ${PRODUCT.title} use ${off[0]!.label} to add one` : '', on.length ? `stop using ${on[0]!.label} to take one away` : ''].filter(Boolean).join(', or ') + '.',
  ].join('\n')
}

/** Said once, the first time Alfred sees her account's apps (and for new ones later): what it uses, what it leaves alone. */
export function firstAppsText(r: AppRow[]): string | null {
  if (!r.length) return null
  const on = r.filter(x => x.on).map(x => x.label), off = r.filter(x => !x.on).map(x => x.label)
  return [
    `Your Claude account has ${r.length} connected app${r.length === 1 ? '' : 's'}.`,
    on.length ? `I'll use ${list(on)}.` : `I'm not using any of them yet.`,
    off.length ? `I'm leaving ${list(off)} alone${r.some(x => !x.on && !x.byHer) ? ' (apps other than Gmail, Calendar and Drive stay off until you say so)' : ''}.` : '',
    `Say which apps can you use any time, or let ${PRODUCT.title} use ${off[0] ?? on[0]}.`,
  ].filter(Boolean).join(' ')
}

export function newAppsText(added: AppRow[]): string | null {
  if (!added.length) return null
  const on = added.filter(x => x.on).map(x => x.label), off = added.filter(x => !x.on).map(x => x.label)
  return [
    `New on your Claude account: ${list(added.map(x => x.label))}.`,
    on.length ? `I'll use ${list(on)}.` : '',
    off.length ? `I'm not using ${list(off)}. Say let ${PRODUCT.title} use ${off[0]} to change that.` : '',
  ].filter(Boolean).join(' ')
}

const list = (xs: string[]) => xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`

export const appOnText = (label: string, personalApp: boolean) =>
  `OK, I'll use ${label}${personalApp ? '' : ' too'}. It takes effect at my next fresh start, in a minute or two.`
export const appOffText = (label: string) => `OK, I've stopped using ${label}. It takes effect at my next fresh start, in a minute or two.`
export const appUnknownText = (what: string, r: AppRow[]) => r.length
  ? `I can't find an app called ${what} on your Claude account. The ones there: ${list(r.map(x => x.label))}. If you just connected it at claude.ai, I see it at my next fresh start.`
  : `I can't see any apps from your Claude account right now, so there is no ${what} to use. Connect it at claude.ai/customize/connectors; I see it at my next fresh start.`
