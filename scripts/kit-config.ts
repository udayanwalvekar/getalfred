// The kit's settings for THIS Mac, made by setup and read by everything else.
//
//   node scripts/kit-config.ts write [--state DIR] [--port N] [--tmux NAME] [--label-prefix P]
//       finds node, claude, tmux, whisper-cli, ffmpeg and the voice model on this Mac and writes config.env
//   node scripts/kit-config.ts files
//       (re)writes the files made from config.env and <state>/kit-settings.json: home/settings.json (the
//       session's deny rules), home/mcp-whatsapp.json (how the session starts the WhatsApp channel),
//       home/CLAUDE.md (the session's rules, only for the features that are on), home/session.conf
//       (model and effort) and launchd/*.plist
//   node scripts/kit-config.ts show
//       prints the settings (never a token)
//
// Nothing here is fixed to one person: paths come from where the kit was unzipped and from $HOME;
// programs from `command -v`; launchd labels are local.<product name>.* unless changed.

import { CLI, PRODUCT } from '../src/lib/product.ts'
import { denyEntries } from '../src/lib/apps.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type Feature, type KitSettings, isOn, readSettings, renderRules, writeSettings, SETTINGS_FILE } from '../src/lib/features.ts'
import { CONFIG_FILE_PATH, isMain } from '../src/lib/paths.ts'
import { peopleLabel, peoplePlist } from '../src/lib/people-job.ts'
import { addonsDirFor, loadAddons, rulesSection, syncSkills } from '../src/lib/addons.ts'
import { addHooks, guard, hasHooks, removeHooks } from '../src/lib/claude-hooks.ts'
import { installSkill, removeSkill, renderSkill, skillNames, skillPath } from '../src/lib/claude-skill.ts'
import { cliPath } from '../src/lib/product.ts'
import { CODE_VERSION } from '../src/lib/features.ts'
import { BROWSER_FILES, RESERVED_PORTS } from '../src/lib/agent-chrome.ts'
import { MAIL_MATCHER, hookMatcher } from '../src/lib/email.ts'
import { TOOLS } from '../src/channel.ts'
/** Alfred's own channel tools by name (the guard leaves them alone), and old names scheduled tasks may still use. */
export const OWN_TOOLS = [...TOOLS.map(t => t.name), 'draft_messages', 'show_draft', 'draft_status']
import { createServer } from 'node:net'

export const KIT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
export const CONFIG_FILE = 'config.env'
export const DEFAULT_LABEL_PREFIX = `local.${PRODUCT.name}`

export type KitConfig = {
  KIT_DIR: string
  CLAUDE_WA_STATE: string
  CLAUDE_WA_PORT: string
  CLAUDE_WA_TMUX_NAME: string
  LABEL_PREFIX: string
  NODE_BIN: string
  CLAUDE_BIN: string
  TMUX_BIN: string
  WHISPER_BIN: string
  FFMPEG_BIN: string
  WHISPER_MODEL: string
  /** the session's own folder: its rules, settings, notebook (default: the kit's home/) */
  HOME_DIR: string
  /** the history helper program: a path that stays the same across updates, so its Full Disk Access switch stays on */
  HELPER_BIN: string
  /** where the made launchd files go */
  LAUNCHD_DIR: string
  /** the installed product's folder (~/.<name>); empty for a kit run from its own folder */
  APP_DIR: string
  /** "1" = a stand-in WhatsApp (tests and sandbox runs only): nothing real is linked or sent */
  STANDIN: string
  /** the browser the session may use: "headless" (default: hidden), "window" (shown, for checking it by eye), or "off" */
  BROWSER: string
  /**
   * Alfred's own browser's DevTools port on 127.0.0.1 (src/lib/agent-chrome.ts): picked once at setup from the free
   * ports after the bridge's (never 9222 or 9224), then kept, so the session's browser tools always find it.
   */
  BROWSER_PORT: string
  /** a Claude token kept in the keychain instead of a file: "service/account" (empty = the token file or the Claude Code login) */
  TOKEN_KEYCHAIN: string
  /** the keychain file to read it from, when HOME can't find the login keychain (sandboxes) */
  TOKEN_KEYCHAIN_FILE: string
  /**
   * The person's own Claude Code folder (where settings.json and the chat records live): "Message from your Claude"
   * adds its two hooks to settings.json there. Empty = never touch it (a kit run from its own folder, tests).
   */
  CLAUDE_CONFIG_DIR: string
  /**
   * No longer used (since 20 Dec 2026 the weekly count and the problem reports can't be turned off): always written
   * empty, and a "1" from an older setup is dropped at the next rewrite. Kept as a key so older settings files read.
   */
  NO_COUNT: string
}

const KEYS: (keyof KitConfig)[] = ['KIT_DIR', 'CLAUDE_WA_STATE', 'CLAUDE_WA_PORT', 'CLAUDE_WA_TMUX_NAME', 'LABEL_PREFIX', 'NODE_BIN', 'CLAUDE_BIN', 'TMUX_BIN', 'WHISPER_BIN', 'FFMPEG_BIN', 'WHISPER_MODEL',
  'HOME_DIR', 'HELPER_BIN', 'LAUNCHD_DIR', 'APP_DIR', 'STANDIN', 'BROWSER', 'BROWSER_PORT', 'TOKEN_KEYCHAIN', 'TOKEN_KEYCHAIN_FILE', 'CLAUDE_CONFIG_DIR', 'NO_COUNT']

/** `command -v name` in a login-like PATH (Homebrew on Apple silicon and Intel, the native claude installer). */
export function which(name: string, home = homedir()): string {
  const path = [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', process.env.PATH ?? '', '/usr/bin', '/bin'].join(':')
  try {
    return execFileSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env: { ...process.env, PATH: path } }).trim()
  } catch { return '' }
}

/** The settings setup writes; anything not found is left empty (setup says what is missing). */
export function detect(o: { kit?: string; home?: string; state?: string; port?: number; tmux?: string; labelPrefix?: string; whichFn?: (n: string) => string; appDir?: string; standin?: boolean; browser?: string; browserPort?: number | string; claudeConfig?: string } = {}): KitConfig {
  const home = o.home ?? homedir()
  const w = o.whichFn ?? ((n: string) => which(n, home))
  const model = join(home, 'models', 'whisper', 'ggml-large-v3-turbo-q5_0.bin')
  const kit = o.kit ?? KIT
  const app = o.appDir ?? ''
  return {
    KIT_DIR: kit,
    CLAUDE_WA_STATE: o.state ?? join(home, `.${PRODUCT.name}`, 'state'),
    CLAUDE_WA_PORT: String(o.port ?? PRODUCT.port),
    CLAUDE_WA_TMUX_NAME: o.tmux ?? PRODUCT.name,
    LABEL_PREFIX: o.labelPrefix ?? DEFAULT_LABEL_PREFIX,
    // The node running setup is the one that passed the version check; launchd gets its full path, in the
    // form that survives a Homebrew upgrade (…/opt/node@24/bin/node, not the versioned …/Cellar/… folder).
    NODE_BIN: stableNode(process.execPath),
    CLAUDE_BIN: w('claude'),
    TMUX_BIN: w('tmux'),
    WHISPER_BIN: w('whisper-cli'),
    FFMPEG_BIN: w('ffmpeg'),
    WHISPER_MODEL: model,
    HOME_DIR: app ? join(app, 'home') : join(kit, 'home'),
    HELPER_BIN: app ? join(app, 'bin', 'wa-history-copy') : join(kit, 'bin', 'wa-history-copy'),
    LAUNCHD_DIR: app ? join(app, 'launchd') : join(kit, 'launchd'),
    APP_DIR: app,
    STANDIN: o.standin ? '1' : '',
    BROWSER: o.browser ?? 'headless',
    BROWSER_PORT: o.browserPort ? String(o.browserPort) : '',
    TOKEN_KEYCHAIN: process.env.CLAUDE_WA_TOKEN_KEYCHAIN ?? '',
    TOKEN_KEYCHAIN_FILE: process.env.CLAUDE_WA_TOKEN_KEYCHAIN_FILE ?? '',
    CLAUDE_CONFIG_DIR: o.claudeConfig ?? '',
    NO_COUNT: '',
  }
}

/**
 * /opt/homebrew/Cellar/node@24/24.15.0/bin/node -> /opt/homebrew/opt/node@24/bin/node (when that exists);
 * <app>/node/node-v24.24.0-darwin-arm64/bin/node (Alfred's own Node from nodejs.org) -> <app>/node/current/bin/node
 */
export function stableNode(execPath: string, exists: (p: string) => boolean = existsSync): string {
  const m = execPath.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/)
  if (m) {
    const opt = `${m[1]}/opt/${m[2]}/bin/node`
    if (exists(opt)) return opt
  }
  const own = execPath.match(/^(.*\/node)\/node-v[0-9.]+-darwin-(arm64|x64)\/bin\/node$/)
  if (own && exists(`${own[1]}/current/bin/node`)) return `${own[1]}/current/bin/node`
  return execPath
}

const quote = (v: string) => `"${v.replace(/(["\\$`])/g, '\\$1')}"`

export function renderConfig(c: KitConfig): string {
  return [
    `# Made by setup for this Mac. Change a value, then run: ${CLI()} restart`,
    ...KEYS.map(k => `${k}=${quote(c[k] ?? '')}`),
    '',
  ].join('\n')
}

export function parseConfig(text: string): Partial<KitConfig> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z_]+)="((?:[^"\\]|\\.)*)"\s*$/)
    if (m && (KEYS as string[]).includes(m[1]!)) out[m[1]!] = m[2]!.replace(/\\(.)/g, '$1')
  }
  return out as Partial<KitConfig>
}

export function readConfig(kit = KIT): KitConfig {
  const p = kit === KIT ? CONFIG_FILE_PATH : join(kit, CONFIG_FILE)
  if (!existsSync(p)) throw new Error(`no ${CONFIG_FILE} yet: run setup first`)
  const c = parseConfig(readFileSync(p, 'utf8'))
  for (const k of ['KIT_DIR', 'CLAUDE_WA_STATE', 'CLAUDE_WA_PORT', 'NODE_BIN'] as const) if (!c[k]) throw new Error(`${CONFIG_FILE} has no ${k}`)
  return { ...detect({ kit: c.KIT_DIR, appDir: c.APP_DIR }), ...c } as KitConfig
}

export const labels = (c: Pick<KitConfig, 'LABEL_PREFIX'>) => ({
  bridge: `${c.LABEL_PREFIX}.bridge`,
  session: `${c.LABEL_PREFIX}.session`,
  history: `${c.LABEL_PREFIX}.history`,
  browser: `${c.LABEL_PREFIX}.browser`,
})

/**
 * A free port for Alfred's own browser: the first one from the bridge's port + 10 upward (then from - 10 downward) that nothing on this Mac listens on
 * (the bridge has its port, + 1 for the stand-in's control and + 2 for the A2A address). Never 9222 or 9224 (the
 * usual DevTools ports; another browser on this Mac may have them).
 */
export async function freeBrowserPort(bridgePort: number, isFree: (p: number) => Promise<boolean> = portFree): Promise<number> {
  // above it; and when the bridge's port is near the top (a test's bridge gets any port the Mac hands out: 0.11.3's
  // release check got 65527 and there was no room above), below it
  const above = Array.from({ length: 190 }, (_, i) => bridgePort + 10 + i).filter(p => p < 65536)
  const below = Array.from({ length: 190 }, (_, i) => bridgePort - 10 - i).filter(p => p >= 1024)
  for (const p of [...above, ...below]) {
    if (RESERVED_PORTS.includes(p)) continue
    if (await isFree(p)) return p
  }
  throw new Error('no free port for the browser')
}

/** Nothing listens on 127.0.0.1:port right now. */
export function portFree(port: number): Promise<boolean> {
  return new Promise(r => {
    const srv = createServer()
    srv.once('error', () => r(false))
    srv.listen(port, '127.0.0.1', () => srv.close(() => r(true)))
  })
}

/** Is Alfred's own browser in use here? (switched on, not "off" in config.env, and a port) */
export const browserOn = (c: KitConfig, s?: KitSettings): boolean => c.BROWSER !== 'off' && !!c.BROWSER_PORT && (!s || isOn(s, 'browser'))

/** The PATH every service gets: the programs setup found first, then the system. */
export function servicePath(c: KitConfig): string {
  const dirs = [c.NODE_BIN, c.CLAUDE_BIN, c.TMUX_BIN, c.WHISPER_BIN, c.FFMPEG_BIN].filter(Boolean).map(p => dirname(p))
  return [...new Set([...dirs, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':')
}

/** What the bridge, the keeper and the scripts read from their environment. */
export function serviceEnv(c: KitConfig): Record<string, string> {
  // HOME and USER are set on purpose: Claude Code finds his normal login in the keychain under his user name.
  const env: Record<string, string> = {
    HOME: homedir(), USER: userInfo().username, LOGNAME: userInfo().username,
    PATH: servicePath(c),
    CLAUDE_WA_STATE: c.CLAUDE_WA_STATE,
    CLAUDE_WA_PORT: c.CLAUDE_WA_PORT,
    CLAUDE_WA_TMUX_NAME: c.CLAUDE_WA_TMUX_NAME,
  }
  if (c.CLAUDE_BIN) env.CLAUDE_WA_CLAUDE_BIN = c.CLAUDE_BIN
  if (c.TMUX_BIN) env.TMUX_BIN = c.TMUX_BIN
  if (c.WHISPER_BIN) env.CLAUDE_WA_WHISPER_BIN = c.WHISPER_BIN
  if (c.FFMPEG_BIN) env.CLAUDE_WA_FFMPEG_BIN = c.FFMPEG_BIN
  if (c.WHISPER_MODEL) env.CLAUDE_WA_WHISPER_MODEL = c.WHISPER_MODEL
  // the installed product: every service reads the one shared settings file, whichever version runs
  if (c.APP_DIR) { env.CLAUDE_WA_CONFIG = join(c.APP_DIR, CONFIG_FILE); env.CLAUDE_WA_APP_DIR = c.APP_DIR }
  if (c.STANDIN === '1') env.CLAUDE_WA_STANDIN = '1'
  // where Playwright keeps Chrome for Testing, when the person moved it (Alfred's browser runs the one there)
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) env.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH
  env.CLAUDE_WA_HOME = c.HOME_DIR
  // a service may end itself to restart (launchd starts it again): the bridge does this after a switch changed
  env.CLAUDE_WA_SERVICE = '1'
  return env
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function plist(component: 'bridge' | 'session' | 'history' | 'browser', c: KitConfig): string {
  const l = labels(c)[component]
  const log = (name: string) => `  <key>StandardOutPath</key><string>${xml(join(c.CLAUDE_WA_STATE, name))}</string>\n  <key>StandardErrorPath</key><string>${xml(join(c.CLAUDE_WA_STATE, name))}</string>`
  const env = Object.entries(serviceEnv(c)).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')
  const args = (a: string[]) => `<array>${a.map(x => `<string>${xml(x)}</string>`).join('')}</array>`
  const head = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n`
  if (component === 'history') {
    // Its own launchd agent on purpose: macOS holds the process launchd started to account, and a Full
    // Disk Access switch (or an Allow) belongs to this one small program. No arguments: its paths are compiled in.
    return `${head}<!-- The history helper: the only program that opens WhatsApp Desktop's data (src/native/wa-history-copy.c). -->
<plist version="1.0"><dict>
  <key>Label</key><string>${l}</string>
  <key>ProgramArguments</key>${args([c.HELPER_BIN || join(c.KIT_DIR, 'bin', 'wa-history-copy')])}
  <key>StandardErrorPath</key><string>${xml(join(c.CLAUDE_WA_STATE, 'history-helper.log'))}</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
</dict></plist>
`
  }
  if (component === 'browser') {
    // Alfred's own browser (scripts/browser.ts run): Chrome for Testing, hidden, DevTools on 127.0.0.1:BROWSER_PORT only.
    // Restarted when it stops by itself; left stopped when it ends cleanly (no Chrome for Testing yet: the bridge or setup
    // gets it, then starts it). Not Background: the session browses with it while he waits.
    const benv = Object.entries(serviceEnv(c)).filter(([k]) => k !== 'CLAUDE_WA_SERVICE').map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join('')
    return `${head}<!-- Alfred's own browser: hidden Chrome for Testing with its own profile; his logins copied only on his yes. -->
<plist version="1.0"><dict>
  <key>Label</key><string>${l}</string>
  <key>ProgramArguments</key>${args([c.NODE_BIN, 'scripts/browser.ts', 'run'])}
  <key>WorkingDirectory</key><string>${xml(c.KIT_DIR)}</string>
  <key>EnvironmentVariables</key><dict>${benv}</dict>
${log(BROWSER_FILES.chromeLog)}
  <key>RunAtLoad</key><true/><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>10</integer>
</dict></plist>
`
  }
  const program = component === 'bridge' ? [c.NODE_BIN, 'src/bridge.ts'] : ['/bin/zsh', 'scripts/session-keeper.sh']
  return `${head}<plist version="1.0"><dict>
  <key>Label</key><string>${l}</string>
  <key>ProgramArguments</key>${args(program)}
  <key>WorkingDirectory</key><string>${xml(c.KIT_DIR)}</string>
  <key>EnvironmentVariables</key><dict>${env}</dict>
${log(component === 'bridge' ? 'bridge.log' : 'session.log')}
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>${component === 'bridge' ? 10 : 30}</integer>
</dict></plist>
`
}

/**
 * Rules files the session reads only when needed, each made from home/<name>.template.md while its part is on.
 * CLAUDE.md names each one at the moment it is needed ("read `groups.md` in this folder first"), with the rules that
 * must hold before then; the how-to lives here. Why: Claude Code warns about a CLAUDE.md over ~40k characters, and with
 * every part on it had reached ~52k (the sync release, 12 Dec 2026). test/kit.test.ts holds it under 40k.
 */
export const SIDE_RULES: [Feature, string][] = [
  ['eaMode', 'ea-prompt.md'], ['memory', 'learning.md'],
  ['sendChecks', 'groups.md'], ['headsUp', 'brief-areas.md'], ['people', 'people-notes.md'], ['talkForMe', 'talk-for-me.md'],
  ['addons', 'addons.md'], ['freshChat', 'notebook.md'], ['vault', 'vault-rules.md'],
  // files, forwards and every other WhatsApp action, and lookups (16 Dec 2026, from the owner's own assistant)
  ['sendChecks', 'whatsapp-actions.md'],
  // the bets he makes with people he names (17 Dec 2026, from the owner's own assistant)
  ['bets', 'bets.md'],
]
/** The product's words in the rules that differ per Mac: the add-ons folder and the add-on check command. */
export const fillRules = (text: string, addonsDir: string, addonCheck: string): string => text.replaceAll('{{ADDONS_DIR}}', addonsDir).replaceAll('{{ADDON_CHECK}}', addonCheck)

/**
 * The session's own settings: deny rules that keep the WhatsApp login, the two tokens, the bridge's queue
 * and its port out of the session's reach, even with permission prompts off (deny rules still apply then).
 * Nothing in the state folder may be changed by the session, and no shell command may touch it; only the
 * photos and files the bridge saved for it (media/, history-copy/media-* and fetched-m*) stay readable, because the
 * channel hands the session those paths to Read.
 */
export function sessionSettings(c: KitConfig): string {
  const state = c.CLAUDE_WA_STATE
  const p = state.startsWith(homedir() + '/') ? '~' + state.slice(homedir().length) : '/' + state // "//abs" = an absolute path in a rule
  const tail = state.split('/').filter(Boolean).slice(-2).join('/') // e.g. .alfred/state
  // The kit's own code and settings: the session must not change what runs it (or its own deny rules).
  // Its notebook (home/topics), the heads-up prompt (home/roundup-prompt.md), and what he likes (home/preferences.md,
  // home/guides/) stay editable. EA mode's rules (ea-prompt.md: never pay, send checks only) are the product's.
  const kit = '/' + c.KIT_DIR
  const kitFiles = ['src/**', 'scripts/**', 'test/**', 'launchd/**', 'setup.sh', 'config.env', 'package.json', 'package-lock.json',
    'home/settings.json', 'home/mcp-whatsapp.json', 'home/session.conf', 'home/CLAUDE.md', 'home/CLAUDE.template.md',
    ...SIDE_RULES.flatMap(([, f]) => [`home/${f}`, `home/${f.replace(/\.md$/, '.template.md')}`]), 'bin/**', 'product.json']
  // The session's own folder outside the kit (the installed product): what is made for it stays out of its reach too.
  const homeDir = c.HOME_DIR && c.HOME_DIR !== join(c.KIT_DIR, 'home') ? '/' + c.HOME_DIR : ''
  const homeFiles = homeDir ? ['settings.json', 'mcp-whatsapp.json', 'session.conf', 'CLAUDE.md', 'CLAUDE.local.md', ...SIDE_RULES.map(([, f]) => f), 'signin.md', '.claude/**'].map(f => `Edit(${homeDir}/${f})`) : []
  // The installed product: every version, the link to the one in use, the settings, the helper, the launchd files.
  const app = c.APP_DIR ? '/' + c.APP_DIR : ''
  const appFiles = app ? ['versions/**', 'current/**', 'previous/**', 'config.env', 'bin/**', 'launchd/**', 'install-state.json', 'no-apple-tools/**', 'node/**'].map(f => `Edit(${app}/${f})`) : []
  return JSON.stringify({
    // The session is driven from WhatsApp, not claude.ai: no Remote Control at its start (his own setting may
    // turn it on for his other sessions; with a token it fails anyway).
    remoteControlAtStartup: false,
    // apps from her Claude account she hasn't kept (src/lib/apps.ts): never loaded in this session. run-session.sh
    // scans the account and rewrites this list before every start, so a connector added since is off too.
    ...(denyEntries(state).length ? { deniedMcpServers: denyEntries(state) } : {}),
    // the product's skill in his own Claude Code (claude-skill.ts) is for his other chats: this session is the product.
    // Vault's own skill (its installer puts one in his Claude Code) is off here too: this session reaches Vault only
    // through its `vault` tool, which keeps banking sites out and logs every use (src/lib/vault.ts).
    skillOverrides: Object.fromEntries([...skillNames(), 'vault'].map(n => [n, 'off'])),
    // Email: every call to a mail tool passes the guard first, also with permission prompts off (measured 12 Dec 2026
    // on Claude Code 2.1.345). Only Gmail's send_message goes, and only as the email he said yes to (scripts/mail-guard.ts).
    hooks: mailHooks(c),
    permissions: {
      deny: [
        `Read(${p}/session/**)`,
        `Read(${p}/token)`,
        `Read(${p}/claude-token)`,
        // a token kept in the keychain instead: the session never asks the keychain for it (a guard, like the rest)
        ...(c.TOKEN_KEYCHAIN ? ['Bash(*find-generic-password*)', 'Bash(*dump-keychain*)'] : []),
        `Read(${p}/bridge.sqlite3*)`,
        // Alfred's own browser: its profile holds his logins; the session browses through its browser tools only
        `Read(${p}/${BROWSER_FILES.profile}/**)`,
        ...(c.BROWSER_PORT ? [`Bash(*${c.BROWSER_PORT}*)`] : []),
        'Bash(*Chrome Safe Storage*)',
        // copying his logins (one keychain prompt) and wiping them are his own words to the bridge, never the session's
        'Bash(*browser.ts*)', 'Bash(*browser import*)', 'Bash(*browser wipe*)',
        `Edit(${p}/**)`,
        ...kitFiles.map(f => `Edit(${kit}/${f})`),
        ...homeFiles,
        ...appFiles,
        // his own Claude Code instructions and settings: what every one of his sessions reads
        'Edit(~/.claude/CLAUDE.md)', 'Edit(~/.claude/settings.json)', 'Edit(~/.claude/settings.local.json)',
        `Edit(/${join(c.KIT_DIR, 'home', 'CLAUDE.local.md')})`,
        `Bash(*${tail}*)`,
        `Bash(*${c.CLAUDE_WA_PORT}*)`,
        'Bash(*CLAUDE_CODE_OAUTH_TOKEN*)',
        'Bash(*whiskeysockets*)',
        'Bash(*useMultiFileAuthState*)',
        // Vault: through the `vault` tool only (banking sites refused there, every use logged); never its command,
        // its folders or its socket, and never its owner commands (they ask for his Mac password)
        ...VAULT_DENY,
        // the email guard holds the bridge's key: the session never runs it itself
        'Bash(*mail-guard*)',
        ...REENTRY_DENY,
      ],
    },
  }, null, 2) + '\n'
}

/** Vault's command, folders and socket, for the session's shell: it uses the `vault` tool instead. */
export const VAULT_DENY = [
  'Bash(vault *)', 'Bash(vault)', 'Bash(*/bin/vault*)', 'Bash(*AgentVault*)', 'Bash(*vault-root*)', 'Bash(*gateway.sock*)',
  'Bash(*&& vault *)', 'Bash(*; vault *)', 'Bash(*;vault *)', 'Bash(*| vault *)', 'Bash(*|vault *)', 'Bash(*$(vault *)', 'Bash(*`vault *)',
  'Bash(*sudo *vault*)', 'Bash(*vault-install*)', 'Bash(*vault.ts*)', 'Bash(*cli vault*)', 'Bash(* vault install*)',
  'Bash(*env vault*)', 'Bash(*command vault*)', 'Bash(*exec vault*)', 'Bash(*/Library/Agent*)', 'Bash(*nc -U*)', 'Bash(*socat*)', 'Bash(*.sock*)',
]

/**
 * Another Claude or Codex started from the session's shell would have his connectors without the session's guard (no
 * hook there): a way around his yes (review, 12 Dec 2026). The session's helpers are Agent-tool helpers, not these.
 */
export const REENTRY_DENY = [
  // `claude mcp list` stays (add-ons check his connections with it): only a Claude that would run a prompt
  'Bash(*claude -p*)', 'Bash(*claude --print*)', 'Bash(*claude * -p*)', 'Bash(*claude * --print*)', 'Bash(*claude*--dangerously*)', 'Bash(*claude*--permission-mode*)',
  'Bash(ccd *)', 'Bash(*/ccd *)', 'Bash(*&& ccd *)', 'Bash(*; ccd *)',
  'Bash(*codex exec*)', 'Bash(*codex e *)', 'Bash(*codex*--full-auto*)', 'Bash(*codex*--dangerously*)',
]

/** A word for the shell, quoted (paths with spaces). */
const sh = (s: string) => `'${String(s).replace(/'/g, `'\\''`)}'`

/**
 * The session's hooks: the guard before and after every connector tool (any MCP tool but Alfred's own channel and its
 * browser: Claude's Gmail connector is mcp__claude_ai_Gmail__*, Slack mcp__claude_ai_Slack__*). Always there, whatever is
 * switched on, and whatever apps he lets Alfred use: reads go untouched, every change waits for his yes to the exact
 * call, an email only through email_check (with email off, every send is refused).
 */
export function mailHooks(c: KitConfig): Record<string, unknown> {
  const run = (mode: string) => ({
    type: 'command',
    command: `CLAUDE_WA_STATE=${sh(c.CLAUDE_WA_STATE)} CLAUDE_WA_PORT=${sh(c.CLAUDE_WA_PORT)} ${sh(c.NODE_BIN || 'node')} ${sh(join(c.KIT_DIR, 'scripts', 'mail-guard.ts'))} ${mode}`,
    timeout: 30,
  })
  const matcher = hookMatcher(OWN_TOOLS)
  return {
    PreToolUse: [{ matcher, hooks: [run('pre')] }],
    PostToolUse: [{ matcher, hooks: [run('post')] }],
    PostToolUseFailure: [{ matcher, hooks: [run('post')] }],
  }
}
export { MAIL_MATCHER }

/**
 * How the session starts the WhatsApp channel (the channel finds the bridge through these two values).
 * alwaysLoad: the WhatsApp tools are always in the prompt, never deferred behind tool search. Measured on
 * Claude Code 2.1.332 with Sonnet: with them deferred, the session answered in the terminal instead of
 * calling reply, so he got nothing.
 */
export function mcpConfig(c: KitConfig, s?: KitSettings): string {
  const browser = browserServer(c, s)
  return JSON.stringify({
    mcpServers: {
      whatsapp: {
        alwaysLoad: true,
        command: c.NODE_BIN,
        args: [join(c.KIT_DIR, 'src', 'channel.ts')],
        env: { CLAUDE_WA_STATE: c.CLAUDE_WA_STATE, CLAUDE_WA_PORT: c.CLAUDE_WA_PORT },
      },
      ...(browser ? { browser } : {}),
    },
  }, null, 2) + '\n'
}

/**
 * The browser the session can use: Playwright's MCP server (Microsoft), shipped with the kit, driving ALFRED'S OWN
 * browser over DevTools on 127.0.0.1:BROWSER_PORT (src/lib/agent-chrome.ts, launchd <prefix>.browser): hidden, its
 * own profile, signed in with the person's logins copied from their everyday Chrome on their yes (banking sites never),
 * every page logged. It uses that browser's own pages (not a fresh, signed-out context). Before 0.7.0 the MCP server
 * started a browser of its own with an empty profile (the owner, 11 Dec 2026: "It should work exactly like mine, no?").
 */
export function browserServer(c: KitConfig, s?: KitSettings): Record<string, unknown> | null {
  if (c.BROWSER === 'off' || (s && !isOn(s, 'browser')) || !c.BROWSER_PORT) return null
  const cli = join(c.KIT_DIR, 'node_modules', '@playwright', 'mcp', 'cli.js')
  return {
    command: c.NODE_BIN,
    args: [cli, '--cdp-endpoint', `http://127.0.0.1:${c.BROWSER_PORT}`, '--image-responses', 'omit'],
  }
}

/** home/session.conf: what the keeper and the watchdog read (made from the settings file; edit that instead). */
export function sessionConf(s: KitSettings): string {
  return [
    '# Made from kit-settings.json in the state folder. Change it with: node scripts/features.ts model <name> [effort]',
    '# The keeper reads this at every session start; the watchdog restarts an idle session that runs anything else.',
    `MODEL="${s.model}"`,
    `EFFORT="${s.effort}"`,
    '',
  ].join('\n')
}

export function writeFiles(c: KitConfig): string[] {
  mkdirSync(c.CLAUDE_WA_STATE, { recursive: true, mode: 0o700 })
  if (!existsSync(join(c.CLAUDE_WA_STATE, SETTINGS_FILE))) writeSettings(c.CLAUDE_WA_STATE, readSettings(c.CLAUDE_WA_STATE))
  const s = readSettings(c.CLAUDE_WA_STATE)
  const home = c.HOME_DIR || join(c.KIT_DIR, 'home')
  const shipped = join(c.KIT_DIR, 'home')
  const launchd = c.LAUNCHD_DIR || join(c.KIT_DIR, 'launchd')
  mkdirSync(join(home, 'topics'), { recursive: true })
  // Build your own feature: the add-ons he said yes to add their rules to CLAUDE.md and their skills to the session's
  // skills; one that is broken or changed since his yes is left out (the bridge tells him). Never stops the rest.
  const addonsDir = addonsDirFor(c.CLAUDE_WA_STATE)
  const addonCheck = `${c.NODE_BIN} ${join(c.KIT_DIR, 'scripts', 'addons.ts')} check`
  let rules = fillRules(renderRules(readFileSync(join(shipped, 'CLAUDE.template.md'), 'utf8'), s), addonsDir, addonCheck)
  let addonsOn: ReturnType<typeof loadAddons>['on'] = []
  if (isOn(s, 'addons')) {
    try { addonsOn = loadAddons(addonsDir, c.CLAUDE_WA_STATE).on } catch { addonsOn = [] }
    rules = `${rules.trimEnd()}\n\n${rulesSection(addonsOn, addonsDir)}\n`
  }
  try { syncSkills(addonsOn, join(home, '.claude', 'skills')) } catch { /* a skill that can't be copied is left out */ }
  const out: [string, string][] = [
    [join(home, 'settings.json'), sessionSettings(c)],
    [join(home, 'mcp-whatsapp.json'), mcpConfig(c, s)],
    [join(home, 'CLAUDE.md'), rules],
    [join(home, 'session.conf'), sessionConf(s)],
  ]
  // Long rules a part reads only when needed (CLAUDE.md points at them: SIDE_RULES). Made from the product's templates at
  // every update and switch, like CLAUDE.md (only what is on is in them); none while their part is off, so nothing can
  // follow them then.
  for (const [part, file] of SIDE_RULES) {
    if (isOn(s, part)) out.push([join(home, file), fillRules(renderRules(readFileSync(join(shipped, file.replace(/\.md$/, '.template.md')), 'utf8'), s), addonsDir, addonCheck)])
    else rmSync(join(home, file), { force: true })
  }
  if (home !== shipped) {
    // The session's own folder lives outside the version folders: the helper definitions are ours and follow
    // every update; the heads-up prompt, the notebook and what he likes (preferences, job guides) are his, so they are
    // only put there the first time.
    for (const agent of ['builder.md', 'addon-builder.md', 'ea-sweep.md']) out.push([join(home, '.claude', 'agents', agent), readFileSync(join(shipped, '.claude', 'agents', agent), 'utf8')])
    mkdirSync(join(home, '.claude', 'agents'), { recursive: true })
    mkdirSync(join(home, 'guides'), { recursive: true })
    for (const f of ['roundup-prompt.md', join('topics', 'INDEX.md'), 'preferences.md', join('guides', 'INDEX.md')]) {
      if (!existsSync(join(home, f))) writeFileSync(join(home, f), readFileSync(join(shipped, f), 'utf8'))
    }
  }
  for (const k of ['bridge', 'session', 'history'] as const) out.push([join(launchd, `${labels(c)[k]}.plist`), plist(k, c)])
  // Alfred's own browser: its launchd file while it is in use, none while it is off (the bridge stops it then)
  const browserFile = join(launchd, `${labels(c).browser}.plist`)
  if (browserOn(c, s)) out.push([browserFile, plist('browser', c)])
  else rmSync(browserFile, { force: true })
  // people notes, once a night: always written and loaded; the script does nothing while the part is off
  out.push([join(launchd, `${peopleLabel(c)}.plist`), peoplePlist(c, serviceEnv(c))])
  mkdirSync(launchd, { recursive: true })
  for (const [p, text] of out) writeFileSync(p, text)
  return [...out.map(([p]) => p), ...claudeHooks(c, s), ...claudeSkill(c, s)]
}

/**
 * The product's skill in the person's own Claude Code (<their Claude Code folder>/skills/<name>/SKILL.md): what it is
 * and how to use it from any chat, saying only what is on. Made again at every update and every switch. Only for the
 * installed product, which knows that folder. A skill of theirs with the same name is never touched.
 */
export function claudeSkill(c: KitConfig, s: KitSettings): string[] {
  if (!c.APP_DIR || !c.CLAUDE_CONFIG_DIR) return []
  try {
    const template = readFileSync(join(c.KIT_DIR, 'home', 'claude-skill.md'), 'utf8')
    const home = homedir()
    const short = (p: string) => (p.startsWith(home + '/') ? '~' + p.slice(home.length) : p)
    // Alfred's A2A address and its token's file (the bridge's port + 2: src/lib/a2a-gateway.ts)
    const a2a = { url: `http://127.0.0.1:${Number(c.CLAUDE_WA_PORT) + 2}`, tokenFile: short(join(c.CLAUDE_WA_STATE, 'a2a-token')) }
    const o = { cli: cliPath(c.APP_DIR, home), version: CODE_VERSION, appDir: short(c.APP_DIR), a2a, home: short(c.HOME_DIR || join(c.APP_DIR, 'home')) }
    const r = installSkill(c.CLAUDE_CONFIG_DIR, name => renderSkill(template, s, { ...o, name }), c.CLAUDE_WA_STATE)
    if (r.theirs.length) console.error(`kit-config: a skill of theirs is called ${r.theirs.join(' and ')}; it is left as it is${r.path ? '' : ', so the product\'s own skill was not added'}`)
    return r.changed && r.path ? [r.path] : []
  } catch (e) {
    console.error(`kit-config: the Claude Code skill was not changed: ${(e as Error).message}`)
    return []
  }
}

/**
 * Message from your Claude: its two hooks in the person's own Claude Code settings while the part is on, none while
 * it is off (switched off, or something it needs is off). Only for the installed product, which knows that folder.
 * The flag file is what the hook script checks first, so an off part does nothing even before the hooks are gone.
 */
export function claudeHooks(c: KitConfig, s: KitSettings): string[] {
  if (!c.APP_DIR || !c.CLAUDE_CONFIG_DIR) return []
  const settings = join(c.CLAUDE_CONFIG_DIR, 'settings.json')
  const flag = join(c.CLAUDE_WA_STATE, 'terminal-on')
  try {
    if (isOn(s, 'fromClaude')) {
      if (!existsSync(settings)) writeFileSync(join(c.CLAUDE_WA_STATE, SETTINGS_MADE), `${settings}\n`, { mode: 0o600 })
      const r = addHooks(settings, c.APP_DIR)
      if (r === 'unreadable') { rmSync(flag, { force: true }); console.error(`kit-config: ${settings} is not plain JSON, so its two hooks were not added (message from your Claude stays off)`); return [] }
      writeFileSync(flag, 'message from your Claude is on\n', { mode: 0o600 })
      return r === 'added' ? [settings] : []
    }
    rmSync(flag, { force: true })
    return unhook(c) === 'removed' ? [settings] : []
  } catch (e) {
    console.error(`kit-config: the Claude Code hooks were not changed: ${(e as Error).message}`)
    return []
  }
}

/** Marks a Claude Code settings file that was not there before our hooks: once only {} is left, it goes again. */
const SETTINGS_MADE = 'claude-settings-made'

/** Our two hooks out of his Claude Code settings; a file we made for them goes again once nothing else is in it. */
export function unhook(c: KitConfig): 'removed' | 'none' | 'unreadable' {
  rmSync(join(c.CLAUDE_WA_STATE, 'terminal-on'), { force: true })
  if (!c.APP_DIR || !c.CLAUDE_CONFIG_DIR) return 'none'
  const settings = join(c.CLAUDE_CONFIG_DIR, 'settings.json')
  const r = removeHooks(settings, c.APP_DIR)
  const made = join(c.CLAUDE_WA_STATE, SETTINGS_MADE)
  if (existsSync(made) && r !== 'unreadable') {
    try {
      if (readFileSync(made, 'utf8').trim() === settings && existsSync(settings) && readFileSync(settings, 'utf8').trim() === '{}') { guard(settings); rmSync(settings) }
    } catch {}
    rmSync(made, { force: true })
  }
  return r === 'unreadable' ? 'unreadable' : r === 'removed' ? 'removed' : 'none'
}

function arg(args: string[], name: string): string | undefined {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : undefined
}

if (isMain(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2)
  try {
    if (mode === 'write') {
      // Programs are looked up again; the folder, port, tmux name and labels keep what was set before
      // unless given now (a later `config --port N` must not quietly move the WhatsApp login elsewhere).
      const was: Partial<KitConfig> = existsSync(CONFIG_FILE_PATH) ? parseConfig(readFileSync(CONFIG_FILE_PATH, 'utf8')) : {}
      const port = arg(rest, '--port') ?? was.CLAUDE_WA_PORT
      const c = detect({
        state: arg(rest, '--state') ?? was.CLAUDE_WA_STATE, port: port ? Number(port) : undefined,
        tmux: arg(rest, '--tmux') ?? was.CLAUDE_WA_TMUX_NAME, labelPrefix: arg(rest, '--label-prefix') ?? was.LABEL_PREFIX,
        kit: arg(rest, '--kit') ?? was.KIT_DIR, appDir: arg(rest, '--app-dir') ?? was.APP_DIR,
        standin: (arg(rest, '--standin') ?? was.STANDIN) === '1', browser: arg(rest, '--browser') ?? was.BROWSER,
        // the person's Claude Code folder: what setup saw (CLAUDE_CONFIG_DIR, else ~/.claude); kept across updates
        claudeConfig: arg(rest, '--claude-config') ?? was.CLAUDE_CONFIG_DIR ?? ((arg(rest, '--app-dir') ?? was.APP_DIR) ? (process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')) : ''),
      })
      if (!['headless', 'window', 'off'].includes(c.BROWSER)) throw new Error('--browser must be headless, window or off')
      // Alfred's own browser's port: what was picked before, else a free one now (kept from then on)
      c.BROWSER_PORT = arg(rest, '--browser-port') ?? was.BROWSER_PORT ?? ''
      if (!c.BROWSER_PORT) c.BROWSER_PORT = String(await freeBrowserPort(Number(c.CLAUDE_WA_PORT)))
      if (!/^\d{2,5}$/.test(c.BROWSER_PORT) || RESERVED_PORTS.includes(Number(c.BROWSER_PORT))) throw new Error('--browser-port must be a number, not 9222 or 9224')
      if (!/^\d{2,5}$/.test(c.CLAUDE_WA_PORT)) throw new Error('--port must be a number')
      if (!/^[A-Za-z0-9._-]+$/.test(c.CLAUDE_WA_TMUX_NAME) || !/^[A-Za-z0-9.-]+$/.test(c.LABEL_PREFIX)) throw new Error('--tmux / --label-prefix: letters, digits, dots and dashes only')
      writeFileSync(CONFIG_FILE_PATH, renderConfig(c))
      console.log(`wrote ${CONFIG_FILE_PATH}`)
    } else if (mode === 'files') {
      for (const p of writeFiles(readConfig())) console.log(`wrote ${p}`)
    } else if (mode === 'unhook') {
      // uninstall: our two hooks out of his Claude Code settings, nothing else there changes
      const r = unhook(readConfig())
      console.log(r === 'removed' ? 'removed the two Claude Code hooks' : r === 'unreadable' ? 'the Claude Code settings are not plain JSON: nothing changed there' : 'no Claude Code hooks to remove')
      if (r === 'unreadable') process.exit(1)
    } else if (mode === 'unskill') {
      // uninstall, or going back to a version without it: our skill out of his Claude Code, never a skill of his
      const c = readConfig()
      const gone = c.APP_DIR && c.CLAUDE_CONFIG_DIR ? removeSkill(c.CLAUDE_CONFIG_DIR, c.CLAUDE_WA_STATE) : []
      console.log(gone.length ? 'removed the Claude Code skill' : 'no Claude Code skill to remove')
    } else if (mode === 'hooked') {
      // are the two hooks in his Claude Code settings now? (exit 0 = yes)
      const c = readConfig()
      process.exit(c.APP_DIR && c.CLAUDE_CONFIG_DIR && hasHooks(join(c.CLAUDE_CONFIG_DIR, 'settings.json'), c.APP_DIR) ? 0 : 1)
    } else if (mode === 'skilled') {
      // is the product's skill in his Claude Code now? (exit 0 = yes)
      const c = readConfig()
      process.exit(c.APP_DIR && c.CLAUDE_CONFIG_DIR && skillPath(c.CLAUDE_CONFIG_DIR) ? 0 : 1)
    } else if (mode === 'show') {
      process.stdout.write(renderConfig(readConfig()))
    } else if (mode === 'label') {
      console.log(labels(readConfig())[rest[0] as 'bridge' | 'session' | 'history' | 'browser'] ?? '')
    } else {
      console.error('usage: kit-config.ts write [--state DIR] [--port N] [--tmux NAME] [--label-prefix P] [--claude-config DIR] | files | show | unhook | unskill | hooked | skilled | label <bridge|session|history|browser>')
      process.exit(2)
    }
  } catch (e) {
    console.error(`kit-config: ${(e as Error).message}`)
    process.exit(1)
  }
}
