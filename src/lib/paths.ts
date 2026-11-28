// Where things are on this Mac. Nothing here is fixed to one person's home folder: the kit's own
// folder comes from where it was unzipped, the state folder from the kit's config.env (written by
// setup), else $HOME; programs from what setup found (written into the launchd files) or the usual
// Homebrew places. An environment variable always wins (the tests and the stand-in runs use them).

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRODUCT } from './product.ts'

/** The kit's folder (where it was unzipped). fileURLToPath: a space in the path stays a space. */
export const KIT_DIR = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')

/** config.env: in the kit's folder (the installed product links each version's config.env to one shared file). */
export const CONFIG_FILE_PATH = process.env.CLAUDE_WA_CONFIG || join(KIT_DIR, 'config.env')

/** config.env, as setup wrote it (so `node scripts/…` from his own shell sees the same folder and port as the services). */
function fromConfig(): Record<string, string> {
  try {
    const out: Record<string, string> = {}
    for (const line of readFileSync(CONFIG_FILE_PATH, 'utf8').split('\n')) {
      const m = line.match(/^([A-Z_]+)="((?:[^"\\]|\\.)*)"\s*$/)
      if (m) out[m[1]!] = m[2]!.replace(/\\(.)/g, '$1')
    }
    return out
  } catch { return {} }
}
const CONFIG = process.env.CLAUDE_WA_NO_CONFIG ? {} : fromConfig()

/** Logins, queue, logs and the switches live here; the session's deny rules keep the sensitive parts out of reach. */
export const STATE_DIR = process.env.CLAUDE_WA_STATE || CONFIG.CLAUDE_WA_STATE || join(homedir(), `.${PRODUCT.name}`, 'state')

/** The session's own folder (its rules, notebook and settings). In the installed product it lives outside the
 *  version folders, so an update never touches the notebook. */
export const HOME_DIR = process.env.CLAUDE_WA_HOME || CONFIG.HOME_DIR || join(KIT_DIR, 'home')

/** The product's folder on this Mac (~/.<product name>); empty for a kit run from its own folder. */
export const APP_DIR = process.env.CLAUDE_WA_APP_DIR ?? CONFIG.APP_DIR ?? ''

/** A stand-in WhatsApp (sandbox runs and tests): set in the environment OR in config.env, so no process of a
 *  stand-in install can ever reach the real WhatsApp, however it was started. */
export const STANDIN = process.env.CLAUDE_WA_STANDIN === '1' || CONFIG.STANDIN === '1'

/** A Claude token kept in the keychain (`service/account`), and the keychain file when HOME can't find it (sandboxes). */
export const TOKEN_KEYCHAIN = process.env.CLAUDE_WA_TOKEN_KEYCHAIN || CONFIG.TOKEN_KEYCHAIN || ''
export const TOKEN_KEYCHAIN_FILE = process.env.CLAUDE_WA_TOKEN_KEYCHAIN_FILE || CONFIG.TOKEN_KEYCHAIN_FILE || ''

/** The person's own Claude Code folder (settings.json, projects/): where "Message from your Claude" adds its two hooks. */
export const CLAUDE_CONFIG_DIR = CONFIG.CLAUDE_CONFIG_DIR || ''

/** The bridge's loopback port. */
export const PORT = Number(process.env.CLAUDE_WA_PORT || CONFIG.CLAUDE_WA_PORT || PRODUCT.port)

/** The hidden tmux session the assistant runs in. */
export const TMUX_NAME = process.env.CLAUDE_WA_TMUX_NAME || CONFIG.CLAUDE_WA_TMUX_NAME || PRODUCT.name

/** A program: the path setup wrote into the environment, else the first usual place that has it, else its bare name. */
export function findBin(name: string, envVar: string, extra: string[] = []): string {
  const set = process.env[envVar]
  if (set) return set
  return [...extra, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`].find(p => existsSync(p)) ?? name
}

export const TMUX_BIN = findBin('tmux', 'TMUX_BIN', CONFIG.TMUX_BIN ? [CONFIG.TMUX_BIN] : [])

/** Is this module the program that was started (`node file.ts`)? Works when the path has spaces too. */
export function isMain(metaUrl: string): boolean {
  try { return !!process.argv[1] && fileURLToPath(metaUrl) === realpathSync(process.argv[1]) } catch { return false }
}
