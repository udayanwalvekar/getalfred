// What the bridge does with Alfred's own browser (src/lib/agent-chrome.ts, scripts/browser.ts): his words "copy my logins
// again" and "forget my logins", his yes to the one-time "use your Chrome logins?" (installs from before 0.7.0), and a
// sign-in window when he says "sign me in to <site>" (the session's browser_sign_in tool). The real work runs in
// scripts/browser.ts, in a child process, so the bridge's own thread never waits on a keychain prompt.

import { spawn } from 'node:child_process'
import { existsSync, openSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BROWSER_FILES, type AskNote, answering, chromeProfiles, imported, readNote, writeNote } from './agent-chrome.ts'
import { ALL_ON_RELEASE } from './features.ts'

export type ImportError = 'no-chrome' | 'no-profile' | 'no-key' | 'denied' | 'timeout' | 'not-running' | 'not-ours' | 'signing-in' | 'cancelled' | 'failed'
/** `profile`: the Chrome profile copied (its name); `others`: her other Chrome profiles with logins (FB-22) */
export type ImportResult = { ok: true; sites: number; copied: number; bankingSkipped: number; profile?: string; others?: string[] } | { ok: false; error: ImportError; profiles?: string[] }

/** The bridge's handle on the browser (tests pass a stand-in). */
export type BrowserControl = {
  /** the browser is in use on this Mac (config.env: not BROWSER="off", and a port) */
  available(): boolean
  /** it answers on its port now */
  running(): Promise<boolean>
  /** make it run (Chrome for Testing got if missing, a one-time download; the launchd job started); true = it answers */
  ready(): Promise<boolean>
  /** this Mac has an everyday Chrome with logins to copy (any profile's cookies) */
  hasChromeLogins(): boolean
  /** the names of her Chrome profiles with logins, the one used last first (FB-22); left out = not known */
  profiles?(): string[]
  /** logins were copied in and not wiped since */
  imported(): boolean
  /** copy them (one keychain prompt on the Mac; up to ~10 minutes while it waits for his click); `profile` = a Chrome profile's name, else the one used last */
  importLogins(profile?: string): Promise<ImportResult>
  /** the kill switch: every login in Alfred's browser goes (a copy still running is stopped first, nothing copied) */
  forget(): Promise<{ ok: boolean; sites: number | null }>
  /** a sign-in window on the Mac for this page; returns once it is opening */
  signIn(url: string): Promise<{ ok: boolean; error?: string }>
}

/** The real one: scripts/browser.ts in a child process with the bridge's own environment (its config and state folder). */
export function scriptBrowser(o: { stateDir: string; kitDir: string; configFile: string; node?: string; env?: NodeJS.ProcessEnv; home?: string }): BrowserControl {
  const node = o.node ?? process.execPath
  const script = join(o.kitDir, 'scripts', 'browser.ts')
  let copying: ReturnType<typeof spawn> | null = null
  const conf = () => {
    const c: Record<string, string> = {}
    try { for (const l of readFileSync(o.configFile, 'utf8').split('\n')) { const m = l.match(/^([A-Z_]+)="((?:[^"\\]|\\.)*)"\s*$/); if (m) c[m[1]!] = m[2]!.replace(/\\(.)/g, '$1') } } catch {}
    return c
  }
  const port = () => Number(conf().BROWSER_PORT) || 0
  const run = (args: string[], timeoutMs: number, track = false) => new Promise<{ code: number; out: any }>(r => {
    const p = spawn(node, [script, ...args], { cwd: o.kitDir, env: o.env ?? process.env, stdio: ['ignore', 'pipe', 'ignore'] })
    if (track) copying = p
    let text = ''
    p.stdout.on('data', d => { text += String(d) })
    const t = setTimeout(() => { try { p.kill('SIGTERM') } catch {} }, timeoutMs)
    p.on('exit', code => {
      clearTimeout(t)
      if (copying === p) copying = null
      let out: any = {}
      try { out = JSON.parse(text.trim().split('\n').at(-1) ?? '{}') } catch {}
      r({ code: code ?? 1, out })
    })
    p.on('error', () => { clearTimeout(t); r({ code: 1, out: {} }) })
  })
  return {
    available: () => { const c = conf(); return c.BROWSER !== 'off' && !!Number(c.BROWSER_PORT) },
    running: async () => !!port() && answering(port()),
    ready: async () => (await run(['prepare'], 20 * 60_000)).out.ok === true,
    hasChromeLogins: () => chromeProfiles(o.home).length > 0,
    profiles: () => chromeProfiles(o.home).map(p => p.name),
    imported: () => imported(o.stateDir),
    async importLogins(profile?: string) {
      const { out } = await run(['import', ...(profile ? ['--profile', profile] : [])], 12 * 60_000, true)
      const names = (v: unknown) => (Array.isArray(v) ? v.map(String).slice(0, 10) : undefined)
      if (out.ok) {
        const others = names(out.others)
        return { ok: true, sites: Number(out.sites) || 0, copied: Number(out.copied) || 0, bankingSkipped: Number(out.bankingSkipped) || 0, ...(typeof out.profile === 'string' ? { profile: out.profile } : {}), ...(others ? { others } : {}) }
      }
      const known: ImportError[] = ['no-chrome', 'no-profile', 'no-key', 'denied', 'timeout', 'not-running', 'not-ours', 'signing-in', 'cancelled']
      const profiles = names(out.profiles)
      return { ok: false, error: known.includes(out.error) ? out.error : 'failed', ...(profiles ? { profiles } : {}) }
    },
    async forget() {
      const c = copying
      if (c) { // a copy still waiting (on the keychain prompt, say): stopped first, so nothing comes back after the wipe
        await new Promise<void>(r => { c.once('exit', () => r()); try { c.kill('SIGTERM') } catch { r() } ; setTimeout(r, 15_000).unref() })
      }
      const { code, out } = await run(['wipe'], 2 * 60_000)
      return { ok: code === 0 && out.ok !== false, sites: typeof out.sites === 'number' ? out.sites : null }
    },
    async signIn(url: string) {
      // its own process group: a bridge restart (a switch, an update) never closes the window under him
      const log = openSync(join(o.stateDir, BROWSER_FILES.loginLog), 'a', 0o600)
      const p = spawn(node, [script, 'login', url], { cwd: o.kitDir, env: o.env ?? process.env, stdio: ['ignore', log, log], detached: true })
      p.unref()
      return { ok: !!p.pid }
    },
  }
}

// ---------------------------------------------------------------------------------------------------- his words

const norm = (t: string) => t.toLowerCase().replace(/[’']/g, "'").replace(/[.!]+$/g, '').replace(/^(please|pls|plz|can you|could you)\s+/, '').replace(/\s+please$/, '').replace(/\s+/g, ' ').trim()

/** "copy my logins again" -> 'import'; "forget my logins" -> 'forget'; anything else -> null (it goes on as usual). */
export function browserWords(text: string): 'import' | 'forget' | null {
  const t = norm(text)
  if (/^(?:copy|import|bring over|use) (?:my |all my )?(?:chrome |browser )?(?:logins?|log-?ins|sign-?ins)(?: from (?:my )?(?:chrome|[\p{L}\p{N} .'-]{1,30}?)(?: profile)?)?(?: again| over)?(?: into (?:your|the|alfred's) browser)?$/u.test(t)) return 'import'
  if (/^(?:forget|wipe|delete|remove|clear|erase) (?:all )?(?:my |all my |the )?(?:chrome |browser )?(?:logins?|log-?ins|sign-?ins)(?: in (?:your|the|alfred's) browser)?$/.test(t)) return 'forget'
  return null
}

/** "copy my logins from Work" -> "Work" (a Chrome profile's name, as she says it); null = the one she used last. */
export function importFrom(text: string): string | null {
  const m = norm(text).match(/ from (?:my )?([\p{L}\p{N} .'-]{1,30}?)(?: profile)?(?: again| over)?(?: into (?:your|the|alfred's) browser)?$/u)
  const name = m?.[1]?.trim()
  return name && !/^(chrome|google chrome)$/.test(name) ? name : null
}

// ---------------------------------------------------------------------------------------------------- the one-time ask

/**
 * The lines of the release that brings this (WHATSNEW.md's ALL_ON_RELEASE section): the first tells him every part is
 * on (features.ts allOnLine), the second asks about his Chrome logins (this). The owner's words live in one place.
 */
export function browserAskLine(): string {
  try {
    const text = readFileSync(new URL('../../WHATSNEW.md', import.meta.url), 'utf8')
    const sec = text.split(/\n(?=## )/).find(x => x.startsWith(`## ${ALL_ON_RELEASE}\n`))
    const line = sec?.split('\n').slice(1).filter(l => /^[-*] /.test(l))[1]?.slice(2).trim()
    if (line) return line
  } catch {}
  return 'My browser can use your Chrome logins, so I can open your sites signed in as you (banking sites left out; nothing leaves this Mac). Want that? Say yes, then click Allow when your Mac asks.'
}

export const readAsk = (stateDir: string): AskNote => readNote<AskNote>(stateDir, BROWSER_FILES.ask)
export const writeAsk = (stateDir: string, a: AskNote): void => writeNote(stateDir, BROWSER_FILES.ask, a)

/** A plain no to the ask, besides the send checks' own no words ("no thanks", "not now", "skip"). */
export function saysNo(text: string): boolean {
  const t = text.toLowerCase().replace(/[’']/g, '').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim()
  return /^(?:no|nope|nah|nahi|no thanks|no thank you|no thx|not now|not yet|not really|no need|skip|skip it|later|maybe later|dont|dont copy|dont copy them|no dont)$/.test(t)
}

/** How long his yes may come after the ask (his first message after it, within a day). */
export const ASK_ANSWER_MS = 24 * 3600_000

// ---------------------------------------------------------------------------------------------------- the words he reads

// FR-11 (fresh-user stories, 12 Dec 2026): which window and which button, exactly
// NB-6: the window names "security" (not Alfred) and asks for the Mac password; Allow, not Always Allow (that would let
// any program on the Mac read Chrome's key without asking)
export const COPYING = 'Copying your Chrome logins into my browser. A window from "security" asks for your Mac password, to unlock Chrome\'s key: type it and click Allow (not Always Allow). Banking and payment sites are left out.'

export function importedText(r: ImportResult): string {
  if (r.ok) {
    const others = r.others?.length ? ` You have other Chrome profiles too (${r.others.join(', ')}). Say copy my logins from ${r.others[0]} to add that one's.` : ''
    return `Done. My browser is signed in as you on ${r.sites} site${r.sites === 1 ? '' : 's'} from your Chrome${r.profile && r.others?.length ? ` (${r.profile})` : ''}. Banking and payment sites were left out. The logins stay on this Mac. Say forget my logins to delete them.${others}`
  }
  switch (r.error) {
    case 'denied': return 'Your Mac\'s prompt was not allowed, so nothing was copied. Say copy my logins to try again.'
    case 'timeout': return 'Nobody clicked Allow on the Mac in 10 minutes, so nothing was copied. Say copy my logins when you\'re at your Mac.'
    case 'no-chrome': case 'no-key': return 'I can\'t find Chrome\'s logins on this Mac (Google Chrome; Safari\'s can\'t be copied), so there is nothing to copy. To sign in to a site in my browser, say sign me in to the site, like sign me in to linkedin.com, when you\'re at your Mac.'
    case 'no-profile': return `I can't find a Chrome profile by that name.${r.profiles?.length ? ` Yours: ${r.profiles.join(', ')}. Say copy my logins from ${r.profiles[0]}, for example.` : ''}`
    case 'signing-in': return 'A sign-in window is open on your Mac. Quit it (Cmd-Q) first, then say copy my logins.'
    case 'cancelled': return ''
    case 'not-running': case 'not-ours': return 'My browser isn\'t running right now, so nothing was copied. Say copy my logins again in a few minutes.'
    default: return 'Copying the logins failed, so nothing was copied. Say copy my logins to try again.'
  }
}

export const forgotText = (r: { ok: boolean; sites: number | null }): string => r.ok
  ? `Done. My browser forgot every login${r.sites ? ` (${r.sites} site${r.sites === 1 ? '' : 's'})` : ''}. Your own Chrome is untouched. Say copy my logins to copy them again.`
  : 'I could not delete the logins in my browser. Say forget my logins to try again.'

export const BROWSER_OFF = 'My browser is switched off. Type turn on browser first, then say copy my logins.'
export const GETTING_READY = 'Getting my browser ready first. The first time, that is a download of a few minutes.'
export const ASK_NO = 'OK, I won\'t copy them. Say copy my logins any time.'
