// His own Claude connectors (Gmail, Google Calendar, Google Drive, Microsoft 365 for Outlook), connected from his
// phone. The owner, 12 Dec 2026: connectors and dependencies first class: his own Claude connectors first, a guided
// sign-in on his phone's yes next, and always a one-line answer, never silence.
//
// How (Claude Code docs, mcp, "Add a connector from your terminal"): `claude mcp add --web <name> <address>` adds a
// connector to his claude.ai account and prints a claude.ai link to finish on (Click Connect for a verified listing); it
// checks claude.ai while he works and ends by itself once it is connected (10 minutes at most). The bridge runs it, sends
// him the link, and when it ends connected, has the session start again once idle (connectors load at a session's start).
// Connectors load only on a claude.ai login: never with a `claude setup-token` token (also how ccd starts a session).
// NOT checked on a real claude.ai account here (no claude.ai login in a sandbox): the fresh-Mac run checks the link.

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NO_APPS_ON_SIGNIN, PREFIX } from './apps.ts'
import { PRODUCT } from './product.ts'

export const SERVICES = {
  gmail: { name: 'Gmail', address: 'https://gmailmcp.googleapis.com/mcp/v1', tools: /gmail/i },
  calendar: { name: 'Google Calendar', address: 'https://calendarmcp.googleapis.com/mcp/v1', tools: /calendar/i },
  drive: { name: 'Google Drive', address: 'https://drivemcp.googleapis.com/mcp/v1', tools: /drive/i },
  outlook: { name: 'Microsoft 365', address: 'https://microsoft365.mcp.claude.com/mcp', tools: /microsoft|outlook/i },
} as const
export type Service = keyof typeof SERVICES
export const CONNECTORS_PAGE = 'https://claude.ai/customize/connectors'
/** A short stamp in the state folder: a new one makes the session start again once idle (its stamp differs). */
export const CONNECT_STAMP = 'connectors-stamp'

/** "gmail", "Google Calendar", "outlook.com", "my calendar" -> the service; null = not one of them. */
export function serviceNamed(raw: unknown): Service | null {
  const t = String(raw ?? '').toLowerCase().replace(/^(my|the)\s+/, '').trim()
  if (/^(g ?mail|google mail|email|mail)$/.test(t)) return 'gmail'
  if (/^(google )?calendar$|^gcal$/.test(t)) return 'calendar'
  if (/^(google )?drive$|^gdrive$|^docs$/.test(t)) return 'drive'
  if (/^(outlook|outlook\.com|hotmail|live|microsoft|microsoft 365|office 365|onedrive|teams)$/.test(t)) return 'outlook'
  return null
}

/** How the session signs in to Claude: its own claude.ai login (connectors load), or a token (they never do). */
export function loginKind(o: { stateDir: string; tokenKeychain?: string }): 'login' | 'token' {
  if (existsSync(join(o.stateDir, 'claude-token'))) return 'token'
  if (o.tokenKeychain) return 'token'
  if (existsSync(join(o.stateDir, 'session-account.json'))) return 'token' // ccd started it on one of its accounts
  return 'login'
}

export const connectStamp = (stateDir: string): string => { try { return readFileSync(join(stateDir, CONNECT_STAMP), 'utf8').trim().slice(0, 40) } catch { return '' } }
export function bumpConnectStamp(stateDir: string, now = Date.now()): void { writeFileSync(join(stateDir, CONNECT_STAMP), `${now.toString(36)}\n`, { mode: 0o600 }) }

/** link: the claude.ai link to finish on, once printed (null = none in time); done: when the command ends, connected or not. */
export type Connecting = { link: Promise<string | null>; done: Promise<{ ok: boolean; said: string }> }
export type ConnectControl = { start(s: Service): Connecting }

/** The real one: `claude mcp add --web`, on his own Claude login (never a token), nothing opened on the Mac's screen. */
export function realConnect(o: { claudeBin: string; env?: NodeJS.ProcessEnv; linkWaitMs?: number; spawnFn?: typeof spawn }): ConnectControl {
  return {
    start(s) {
      const svc = SERVICES[s]
      const env = { ...(o.env ?? process.env) }
      for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete env[k]
      env.BROWSER = 'true' // a link for his phone; no browser tab on a Mac nobody is at (if Claude Code honours it)
      const p = (o.spawnFn ?? spawn)(o.claudeBin, ['mcp', 'add', '--web', svc.name, svc.address], { env, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      let resolveLink: (l: string | null) => void = () => {}
      const linkP = new Promise<string | null>(r => { resolveLink = r })
      const look = (d: unknown) => { out += String(d); const m = out.match(/https:\/\/claude\.ai\/[^\s"'<>)]+/); if (m) resolveLink(m[0]) }
      p.stdout?.on('data', look); p.stderr?.on('data', look)
      const linkTimer = setTimeout(() => resolveLink(null), o.linkWaitMs ?? 30_000); linkTimer.unref?.()
      const killTimer = setTimeout(() => { try { p.kill('SIGTERM') } catch {} }, 11 * 60_000); killTimer.unref?.()
      const done = new Promise<{ ok: boolean; said: string }>(r => {
        p.on('exit', code => { clearTimeout(killTimer); resolveLink(null); r({ ok: code === 0 && !/doesn't list|couldn't|can't use|failed|error/i.test(out), said: out.replace(/\s+/g, ' ').trim().slice(-300) }) })
        p.on('error', e => { clearTimeout(killTimer); resolveLink(null); r({ ok: false, said: e.message }) })
      })
      return { link: linkP, done }
    },
  }
}

// ---------------------------------------------------------------------------------------------------- the words he reads

/**
 * A sign-in that never gets connectors. A token file (`claude setup-token`): the one fix is setup's "switch Alfred to my
 * Claude login" (SETUP.md "Switch Alfred to the Claude login"; "fix Alfred's sign-in" is only for a login that ran out).
 * A key in the keychain or a ccd account: no switch there, said the way setup says it (src/lib/apps.ts).
 */
export const tokenText = (s: Service, tokenFile = true) => tokenFile
  ? `${SERVICES[s].name} can't connect while I run on a saved Claude token: Claude only gives connectors to a normal Claude sign-in. At your Mac, open the Claude app and say: switch ${PRODUCT.title} to my Claude login.`
  : NO_APPS_ON_SIGNIN
export const linkText = (s: Service, link: string) => `Connect ${SERVICES[s].name}: tap this, press Connect and sign in. I'll know when it's done.\n${link}`
export const pageText = (s: Service) => `Connect ${SERVICES[s].name}: open ${CONNECTORS_PAGE} on your phone, tap ${SERVICES[s].name}, then Connect and sign in. Then say done.`
/** Connected on his ask from here: that counts as his yes to Alfred using it (src/lib/apps.ts), said in the same line. */
export const connectedText = (s: Service) => `${SERVICES[s].name} is connected, and I'll use it since you asked for it. I'll pick it up in a moment.`
/** The connector his Claude account names for a service connected from here (`claude mcp add --web <name>`). */
export const connectorName = (s: Service) => `${PREFIX}${SERVICES[s].name}`
/** On his Claude account already, but he hasn't let Alfred use it: the one step, never the connect flow. */
export const notKeptText = (label: string) => `${label} is on your Claude account, but I'm not using it. Say let ${PRODUCT.title} use ${label} to change that.`
export const notConnectedText = (s: Service) => `${SERVICES[s].name} isn't connected yet. Say connect ${s === 'outlook' ? 'Outlook' : SERVICES[s].name} when you want to try again.`
export const OUTLOOK_NOTE = 'Claude\'s Outlook connector (Microsoft 365) reads mail and calendar; it can\'t send. Emails go out from Gmail only.'
export const OTHER_MAIL = 'I can read Gmail and Outlook for now. For another mail service there is no Claude connector yet.'
