// Saved passwords: Vault (github.com/udayanwalvekar/vault), the person's own password vault on this Mac, installed
// only on their yes. The owner's words, 12 Dec 2026: "saved logins + 2FA codes so Alfred signs in by itself ... Each
// use logged; payment/banking logins excluded."
//
// How it fits (the feasibility check, 12 Dec 2026): Vault's gateway runs as a hidden macOS account and drives its OWN
// Chrome over a private pipe; it never types into another browser and never hands out cookies. So Alfred does the
// signed-in part of a task in Vault's browser, through Vault's socket, exactly as Vault's own agents do: open the page,
// `login` (Vault types the password, and the authenticator code when a key is saved), then see / click / type there.
// Nothing in Vault changed for this. Alfred's own browser stays as it was.
//
// What Alfred adds around it:
//  - banking and payment sites are refused BEFORE Vault is asked (open, goto, and login on a tab that is on one);
//  - every use goes in <state>/vault-uses.log (0600): the command, the site, the result. Never what was typed, never a
//    ref's text, never a page. Vault keeps its own log as well (`log`);
//  - Alfred talks to Vault's socket directly, so nothing typed (a code from an email) is ever on a command line;
//  - only the agent commands: the owner's (add, import, 2fa, remove, unlock, update, uninstall) need his Mac password
//    and stay his, in Terminal.
//  - installing Vault: only on his yes, in a Terminal window on his Mac where he types his Mac password (Vault's own
//    installer). Never silently.

import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { arch, release, tmpdir } from 'node:os'
import { join } from 'node:path'
import { isBanking } from './agent-chrome.ts'

/** Vault's public install line (its README), run in a Terminal window he sees. */
export const VAULT_INSTALL = 'curl -fsSL https://raw.githubusercontent.com/udayanwalvekar/vault/main/install.sh | bash'
export const VAULT_APP = '/Library/AgentVault'
export const VAULT_FILES = { uses: 'vault-uses.log', offer: 'vault-offer.json', installer: 'vault-install.command', uninstaller: 'vault-uninstall.command' } as const
/** What the session may ask Vault for: its agent commands. */
export const AGENT_COMMANDS = ['open', 'goto', 'see', 'click', 'type', 'press', 'login', 'tick', 'tabs', 'close', 'status', 'log'] as const
export type AgentCommand = (typeof AGENT_COMMANDS)[number]
/** Who Alfred is in Vault's own log. */
export const CALLER = 'alfred'
/** What the bridge tags the offer: his yes counts only while it is the last thing he got. */
export const VAULT_TAG = 'vault-offer'
/** Offered at most once in this long when he said no or let it go (the coordinator's call, 12 Dec 2026). */
export const OFFER_EVERY_MS = 30 * 24 * 3600_000

const hosts = (...list: string[]) => new RegExp('(^|\\.)(' + list.map(h => h.replace(/\./g, '\\.')).join('|') + ')$', 'i')
/** Vault's own "money" group (github.com/udayanwalvekar/vault cli/sites.mjs, MIT), word for word, so the two never disagree. */
const VAULT_MONEY = hosts('chase.com', 'wellsfargo.com', 'citi.com', 'capitalone.com', 'americanexpress.com', 'discover.com',
  'usbank.com', 'schwab.com', 'fidelity.com', 'vanguard.com', 'etrade.com', 'robinhood.com', 'paypal.com', 'venmo.com', 'stripe.com', 'wise.com', 'revolut.com',
  'monzo.com', 'n26.com', 'coinbase.com', 'binance.com', 'kraken.com', 'gemini.com', 'cash.app', 'klarna.com', 'affirm.com', 'mercury.com', 'brex.com', 'ramp.com',
  'payoneer.com', 'sbi.co.in', 'onlinesbi.sbi', 'sbicard.com', 'kotak.com', 'paytm.com', 'phonepe.com', 'razorpay.com', 'cred.club', 'zerodha.com', 'groww.in',
  'upstox.com', 'angelone.in', 'policybazaar.com', 'intuit.com', 'quickbooks.com', 'xero.com')
const MORE_MONEY = hosts('pnbindia.in', 'dbs.com', 'icicidirect.com', 'hdfcsec.com', 'hsbc.com', 'westernunion.com', 'remitly.com', 'zelle.com', 'square.com', 'squareup.com', 'mobikwik.com', 'bharatpe.com', 'amazonpay.in')

/**
 * Banking, payment, investing and crypto sites: never through Vault. The owner's banking list (Alfred's browser leaves
 * the same sites out), Vault's own money group, any site with "bank" in its name, and the pay / payments / billing /
 * checkout / wallet parts of other sites.
 */
export function isMoneySite(host: string): boolean {
  const h = String(host).toLowerCase().replace(/^\.+|\.+$/g, '')
  if (!h) return false
  if (isBanking(h) || VAULT_MONEY.test(h) || MORE_MONEY.test(h)) return true
  if (/(^|\.)(hsbc|binance|icicidirect|hdfcsec|paypal)\.[a-z.]+$/.test(h)) return true
  const labels = h.split('.')
  if (labels.slice(0, -1).some(l => /bank/.test(l))) return true
  if (labels.length > 2 && /^(pay|payment|payments|billing|checkout|wallet|upi|netbanking)$/.test(labels[0]!)) return true
  return false
}

/**
 * Mail sites: never through Vault either. An email leaves only through Claude's Gmail connector after his yes to the
 * exact email; a webmail page in a browser would be a way around that. Google's sign-in too (it signs him out everywhere).
 */
export function isMailSite(host: string): boolean {
  const h = String(host).toLowerCase().replace(/^\.+|\.+$/g, '')
  return /^(mail|webmail|email|owa|outlook)\./.test(h) || /(^|\.)google\.[a-z.]+$|(^|\.)(gmail|youtube)\.com$/.test(h) || /(^|\.)(yahoo|zoho)\.[a-z.]+$/.test(h)
    || hosts('outlook.com', 'live.com', 'office.com', 'office365.com', 'microsoftonline.com', 'icloud.com', 'aol.com', 'proton.me', 'protonmail.com', 'fastmail.com', 'hey.com').test(h)
}

/** The site of a page ("https://app.example.com/x" -> "https://app.example.com"), or null when it is no https page. */
export function siteOf(url: unknown): { origin: string; host: string } | null {
  try { const u = new URL(String(url)); return u.protocol === 'https:' ? { origin: u.origin, host: u.hostname } : null } catch { return null }
}

// ---------------------------------------------------------------------------------------------------- this Mac

export type VaultFit = { ok: true } | { ok: false; why: string }

/**
 * Vault's own needs (its installer and its key tool check the same): Apple silicon, macOS 26 or newer, a Secure Enclave
 * (its keys live there, with no fallback: gateway/vaultkey.swift), Google Chrome in /Applications.
 */
export function vaultFits(o: { arch?: string; darwinMajor?: number; chrome?: boolean; secureEnclave?: boolean } = {}): VaultFit {
  // Node's own build, unless this Mac is Apple silicon running an Intel Node (Rosetta: a Mac moved over from Intel)
  const a = o.arch ?? (arch() === 'arm64' || spawnSync('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64'], { encoding: 'utf8', timeout: 5000 }).stdout?.trim() === '1' ? 'arm64' : arch())
  const major = o.darwinMajor ?? Number(release().split('.')[0])
  if (a !== 'arm64') return { ok: false, why: 'Vault needs a Mac with Apple silicon' }
  if (!(major >= 25)) return { ok: false, why: 'Vault needs macOS 26 or newer' }
  if (!(o.secureEnclave ?? hasSecureEnclave())) return { ok: false, why: 'Vault needs a Mac with a Secure Enclave (a real Apple silicon Mac, not a virtual one)' }
  if (!(o.chrome ?? existsSync('/Applications/Google Chrome.app'))) return { ok: false, why: 'Vault needs Google Chrome in Applications (its own browser is a copy of it)' }
  return { ok: true }
}

type Run = (cmd: string, args: string[]) => { status: number | null; stdout?: string | null }
const runQuiet: Run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 })
let enclave: boolean | undefined
/**
 * This Mac has a Secure Enclave (fresh-Mac run B, 12 Dec 2026: settings said ✅ for Vault on a virtual Mac, where Vault's
 * key tool stops at start). A virtual Mac has none (macOS guests on Apple silicon get no Secure Enclave); a real Apple
 * silicon Mac shows macOS's AppleSEPManager. Unreadable = yes: Vault's own installer checks again. Asked once per process.
 */
export function hasSecureEnclave(run: Run = runQuiet): boolean {
  if (run === runQuiet && enclave !== undefined) return enclave
  let yes = true
  if (run('/usr/sbin/sysctl', ['-n', 'kern.hv_vmm_present']).stdout?.trim() === '1') yes = false
  else {
    const r = run('/usr/sbin/ioreg', ['-rc', 'AppleSEPManager', '-d', '1'])
    if (r.status === 0) yes = /AppleSEPManager/.test(r.stdout ?? '')
  }
  if (run === runQuiet) enclave = yes
  return yes
}

// ---------------------------------------------------------------------------------------------------- the bridge's handle

export type VaultReply = Record<string, unknown>
export type VaultControl = {
  /** this Mac can run Vault */
  fits(): VaultFit
  /** his Mac account is an administrator (Vault's installer needs an administrator's password) */
  admin(): boolean
  /** he is at the Mac now: the screen is unlocked and it was used in the last 2 minutes (the installer waits for his password there) */
  atMac(): boolean
  /** Vault is installed here (its program and its socket) */
  installed(): boolean
  /** one agent command to Vault's gateway (its socket); the reply as Vault gave it */
  send(req: { cmd: AgentCommand } & Record<string, string>): Promise<VaultReply>
  /** a Terminal window on his Mac running Vault's installer; returns once it is opening */
  openInstaller(): Promise<{ ok: boolean; error?: string }>
  /** a Terminal window running Vault's own uninstall (his Mac password, then he types DELETE) */
  openUninstaller(): Promise<{ ok: boolean; error?: string }>
}

/** The real one: Vault's socket, and Terminal for the installer. Paths can be moved for sandbox runs. */
export function realVault(o: { stateDir: string; sock?: string; app?: string; installLine?: string; fits?: () => VaultFit; open?: (file: string) => Promise<number>; admin?: () => boolean; atMac?: () => boolean }): VaultControl {
  const app = o.app ?? process.env.CLAUDE_WA_VAULT_APP ?? VAULT_APP
  const sock = o.sock ?? process.env.CLAUDE_WA_VAULT_SOCK ?? `${app}-run/gateway.sock`
  const line = o.installLine ?? VAULT_INSTALL
  const open = o.open ?? ((file: string) => new Promise<number>(r => {
    const p = spawn('/usr/bin/open', ['-a', 'Terminal', file], { stdio: 'ignore' })
    p.on('exit', code => r(code ?? 1)); p.on('error', () => r(1))
  }))
  return {
    fits: o.fits ?? (() => vaultFits()),
    admin: o.admin ?? isAdmin,
    atMac: o.atMac ?? atTheMac,
    installed: () => existsSync(join(app, 'bin', 'vault')) && existsSync(sock),
    send: req => socketCall(sock, { ...req, caller: CALLER }),
    openInstaller: () => openScript(VAULT_FILES.installer, installerScript(line), open),
    openUninstaller: () => openScript(VAULT_FILES.uninstaller, uninstallerScript(join(app, 'bin', 'vault')), open),
  }
}

/** His Mac account is in the admin group. */
export function isAdmin(): boolean {
  const r = spawnSync('/usr/bin/id', ['-Gn'], { encoding: 'utf8', timeout: 5000 })
  return r.status === 0 && r.stdout.split(/\s+/).includes('admin')
}

/** Seconds since the keyboard or mouse was last used, and whether the screen is locked (macOS's own ioreg). */
export function macUse(run: (args: string[]) => string = args => spawnSync('/usr/sbin/ioreg', args, { encoding: 'utf8', timeout: 5000 }).stdout ?? ''): { idleS: number | null; locked: boolean } {
  const idle = run(['-c', 'IOHIDSystem', '-d', '4']).match(/"HIDIdleTime"\s*=\s*(\d+)/)
  const root = run(['-n', 'Root', '-d', '1'])
  return { idleS: idle ? Math.round(Number(idle[1]) / 1e9) : null, locked: /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(root) }
}
export function atTheMac(): boolean {
  const u = macUse()
  return u.idleS != null && u.idleS < 120 && !u.locked
}

/**
 * A Terminal window running one script, written fresh into a new private folder (0700, made for it; never a file that was
 * there before, never through a link: review, 12 Dec 2026), so nothing else can swap what he is asked to type his Mac
 * password into. The script removes its folder when it ends.
 */
async function openScript(name: string, text: string, open: (file: string) => Promise<number>): Promise<{ ok: boolean; error?: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'alfred-vault-'))
  const file = join(dir, name)
  writeFileSync(file, text, { mode: 0o700, flag: 'wx' })
  chmodSync(file, 0o700)
  const code = await open(file)
  return code === 0 ? { ok: true } : { ok: false, error: 'Terminal did not open' }
}

/** The file Terminal runs: says what it is, runs Vault's own installer, then removes itself. */
export function installerScript(line = VAULT_INSTALL): string {
  return [
    '#!/bin/bash',
    '# Alfred opened this on your yes: Vault\'s own installer (github.com/udayanwalvekar/vault).',
    'clear',
    'echo',
    'echo "  Installing Vault: your saved passwords, in a locked account on this Mac."',
    'echo "  Alfred signs in with them and never sees one. It asks for your Mac password (or Touch ID) once."',
    'echo',
    line,
    'echo',
    'echo "  You can close this window."',
    'rm -rf "$(dirname "$0")"',
    '',
  ].join('\n')
}

/** The file Terminal runs to remove Vault: Vault's own uninstall (his Mac password, then he types DELETE), then removes itself. */
export function uninstallerScript(bin: string): string {
  const q = `'${bin.replace(/'/g, `'\\''`)}'`
  return [
    '#!/bin/bash',
    '# Alfred opened this on your words: Vault\'s own uninstall. It deletes Vault and every password in it.',
    'clear',
    'echo',
    'echo "  Removing Vault and every password in it. It asks for your Mac password, then for DELETE."',
    'echo',
    `${q} uninstall`,
    'echo',
    'echo "  You can close this window."',
    'rm -rf "$(dirname "$0")"',
    '',
  ].join('\n')
}

/** One request, one JSON answer (Vault's gateway protocol: a line of JSON each way, one request per connection). */
export function socketCall(path: string, req: Record<string, unknown>, timeoutMs = 115_000): Promise<VaultReply> {
  return new Promise((resolve, reject) => {
    let out = '', done = false
    const c = connect(path, () => c.write(JSON.stringify(req) + '\n'))
    const finish = (f: () => void) => { if (done) return; done = true; clearTimeout(t); f() }
    const t = setTimeout(() => finish(() => { c.destroy(); reject(new Error('Vault did not answer in time')) }), timeoutMs)
    c.on('data', d => { out += d; if (out.length > 2_000_000) finish(() => { c.destroy(); reject(new Error('Vault answered too much')) }) })
    c.on('end', () => finish(() => { try { resolve(JSON.parse(out.trim().split('\n')[0] || '{}')) } catch { reject(new Error('Vault gave an answer that is not JSON')) } }))
    c.on('error', e => finish(() => reject(new Error(`Vault is not answering (${(e as NodeJS.ErrnoException).code ?? e.message})`))))
  })
}

// ---------------------------------------------------------------------------------------------------- one use

export class VaultRefused extends Error {}
/** Said plainly, with the why (FR-18). */
export const MAIL_REFUSAL = (host: string) => `${host} is a mail or Google sign-in page. Alfred never uses those through Vault: his mail goes only through Claude's Gmail connector, after his yes to the exact email.`
export const moneyRefusal = (host: string) => `${host} is a banking or payment site. Alfred never signs in to banks or payment sites, because they move money: he signs in there himself.`

const STR = (v: unknown, max: number) => (v == null ? undefined : String(v).slice(0, max))

/**
 * The session's `vault` tool: checks, then one command to Vault. Banking and payment sites are refused here; the
 * owner's commands don't exist here. Returns Vault's answer, and the line for the log (never typed text).
 */
export async function useVault(v: VaultControl, args: Record<string, unknown>): Promise<{ reply: VaultReply; log: Record<string, unknown> }> {
  const cmd = String(args.cmd ?? '') as AgentCommand
  if (!AGENT_COMMANDS.includes(cmd)) throw new VaultRefused(`no vault command "${cmd.slice(0, 20)}". Commands: ${AGENT_COMMANDS.join(', ')}. Saving, importing or removing a login is his, in Terminal (vault add / vault import / vault remove).`)
  const req: { cmd: AgentCommand } & Record<string, string> = { cmd }
  const tab = args.tab == null ? undefined : String(args.tab)
  if (tab != null && !/^\d{1,6}$/.test(tab)) throw new VaultRefused('tab: the number Vault gave (vault open answers {"tab": N})')
  if (tab != null) req.tab = tab
  for (const [k, max] of [['ref', 20], ['key', 20], ['account', 200], ['lines', 4]] as const) { const x = STR(args[k], max); if (x != null) req[k] = x }
  if (cmd === 'type') { const x = STR(args.text, 2000); if (x == null) throw new VaultRefused('type: text is needed'); req.text = x }
  let site: { origin: string; host: string } | null = null
  if (cmd === 'open' || cmd === 'goto') {
    site = siteOf(args.url)
    if (!site) throw new VaultRefused('url: an https:// page')
    if (isMoneySite(site.host)) throw new VaultRefused(moneyRefusal(site.host))
    if (isMailSite(site.host)) throw new VaultRefused(MAIL_REFUSAL(site.host))
    req.url = String(args.url)
  }
  if (['goto', 'see', 'click', 'type', 'press', 'login', 'tick', 'close'].includes(cmd) && tab == null) throw new VaultRefused(`${cmd}: tab is needed`)
  if (cmd === 'login') {
    // the page Vault would sign in on: never a banking or payment site
    const list = await v.send({ cmd: 'tabs' })
    const here = (Array.isArray(list.tabs) ? list.tabs as any[] : []).find(t => String(t.tab) === tab)
    site = siteOf(here?.url)
    if (!here) throw new VaultRefused('no such tab (vault tabs lists them)')
    // fail closed: a sign-in only on an https page Alfred can read, never a bank or a mail site
    if (!site) throw new VaultRefused('sign-ins happen only on an https page: this tab is not on one (see it first)')
    if (isMoneySite(site.host)) throw new VaultRefused(moneyRefusal(site.host))
    if (isMailSite(site.host)) throw new VaultRefused(MAIL_REFUSAL(site.host))
  }
  const reply = await v.send(req)
  const result = typeof reply.result === 'string' ? reply.result : typeof reply.error === 'string' ? 'error' : 'ok'
  const origin = typeof reply.origin === 'string' ? siteOf(reply.origin)?.origin : site?.origin
  return { reply, log: { cmd, ...(tab != null ? { tab: Number(tab) } : {}), ...(origin ? { site: origin } : {}), result, ...(typeof reply.tab === 'number' ? { tab: reply.tab } : {}) } }
}

/** One line per use in <state>/vault-uses.log (0600). The record holds no typed text by construction (useVault). */
export function logUse(stateDir: string, rec: Record<string, unknown>, now = new Date()): void {
  const p = join(stateDir, VAULT_FILES.uses)
  try {
    if (existsSync(p) && lstatSync(p).size > 5 * 1024 * 1024) renameSync(p, p + '.1')
    writeFileSync(p, JSON.stringify({ ts: now.toISOString(), ...rec }) + '\n', { flag: 'a', mode: 0o600 })
  } catch { /* a log that can't be written never stops a sign-in */ }
}

/** What the session gets back: Vault's answer, plus one line when it signed in, so it knows the rest happens in that tab. */
export function replyText(reply: VaultReply, cmd: AgentCommand): string {
  const text = JSON.stringify(reply)
  if (cmd === 'login' && reply.result === 'signed_in') return `${text}\nSigned in, in Vault's browser. Do the rest of the task in this tab (see, click, type), and close it when done. Anything that sends, posts, buys or books still waits for his yes.`
  return text
}

// ---------------------------------------------------------------------------------------------------- the offer, in the moment

/**
 * Vault is offered when it helps, not at setup (the coordinator's call, 12 Dec 2026, which the owner left to them):
 * the first time a job hits a sign-in his copied Chrome logins don't get past, or a site asks for a one-time code. At
 * most once in 30 days when he says no or lets it go; "install vault" works any time. The part being on means Alfred may
 * offer it, never that it installs it.
 */
export type VaultOffer = { at?: string; reason?: 'login' | 'code'; site?: string; job?: string; answer?: 'yes' | 'no' | 'lapsed'; answeredAt?: string; ids?: string[]
  /** an install under way: waiting for him at the Mac, or its window open (a bridge restart picks it up again) */
  installing?: 'waiting' | 'opened'; installingAt?: string }

export function readVaultOffer(stateDir: string): VaultOffer {
  try { return JSON.parse(readFileSync(join(stateDir, VAULT_FILES.offer), 'utf8')) } catch { return {} }
}
export function writeVaultOffer(stateDir: string, a: VaultOffer): void {
  const p = join(stateDir, VAULT_FILES.offer)
  writeFileSync(p + '.tmp', JSON.stringify(a) + '\n', { mode: 0o600 })
  renameSync(p + '.tmp', p)
}
/** Offered within the last 30 days (whatever he said): not again yet. */
export const offeredLately = (o: VaultOffer, now: number): boolean => !!o.at && now - Date.parse(o.at) < OFFER_EVERY_MS

/** The offer at a sign-in wall: the bridge's line, the last thing he sees, answered with a plain yes. A PROPOSAL until the owner says yes to the words. */
export const offerLine = (host?: string): string => `${host ? `${host} wants me to sign in. ` : ''}I can remember this sign-in so I do it by myself next time, with Vault, a free password vault on your Mac. I never see the password. Want it? Say yes.`
/** The offer at a code: one line the session adds to its own message asking for the code (his reply there is the code, so the yes is "install vault"). */
export const OFFER_CODE_LINE = 'I could also remember this sign-in so I do it by myself next time, with Vault, a free password vault on your Mac: say install vault if you want it.'
export const declinedText = (host: string | undefined, browser: boolean): string => host && browser
  ? `OK, no Vault. To sign in to ${host} now, say sign me in to ${host}: a window opens on your Mac.`
  : 'OK, no Vault. Say install vault any time.'

/**
 * His own words, any time: "install vault"; "lock vault" (no sign-ins until he unlocks it in Terminal); "remove vault" or
 * "forget my passwords" (Vault's own uninstall, in Terminal; "forget my logins" stays the browser's kill switch).
 */
export function vaultWords(text: string): 'install' | 'lock' | 'remove' | null {
  const t = text.toLowerCase().replace(/[’']/g, "'").replace(/[.!]+$/g, '').replace(/^(please|pls|plz|can you|could you)\s+/, '').replace(/\s+please$/, '').replace(/\s+/g, ' ').trim()
  if (/^(?:install|set up|setup|get|add) (?:the )?vault(?: for me)?(?: now)?$/.test(t)) return 'install'
  if (/^(?:lock|stop|pause) (?:my |the )?vault(?: now)?$/.test(t)) return 'lock'
  if (/^(?:remove|uninstall|delete) (?:my |the )?vault$|^(?:forget|delete|remove|wipe) (?:all )?(?:of )?my (?:saved )?passwords$/.test(t)) return 'remove'
  return null
}

// ---------------------------------------------------------------------------------------------------- the words he reads

export const OPENING = 'I opened Vault\'s installer in a Terminal window on your Mac. At your Mac, type your Mac password there (or use Touch ID). It takes a minute; then it offers to bring in your Chrome passwords (banks stay out). If you\'re away, it gives up after a few minutes: say install vault when you\'re back.'
export const installedText = (logins: number, job?: string): string => logins > 0
  ? `Vault is in, with ${logins} saved login${logins === 1 ? '' : 's'} (banks and other risky sites stayed out). ${job ? `Going back to: ${job}.` : 'When a site asks me to sign in, I use it.'}`
  : `Vault is in, but it holds none of your passwords yet. In Terminal, vault import brings in your Chrome passwords (banks stay out), or vault add https://site.example you@example.com (in Terminal) adds one.${job ? ` Then say try again, and I'll go back to: ${job}.` : ''}`
export const NOT_FINISHED = 'Vault isn\'t in yet. If its window is still open on your Mac, finish there; if it was closed or stopped, say install vault to try again.'
export const BUSY = 'Vault\'s installer is already open, or waiting for you at the Mac. I\'ll tell you when it\'s in.'
export const INSTALL_CALLED_OFF = 'OK, I won\'t open Vault\'s installer. Nothing was installed.'
export const LOCK_FAILED = 'I couldn\'t lock Vault (it didn\'t answer), so I didn\'t go on. In Terminal: vault lock, then vault uninstall.'
export const NONE = 'Vault isn\'t installed here, so there is nothing to lock.'
export const LOCKED_TEXT = 'Vault is locked: nothing signs in until you unlock it in Terminal with vault unlock (your Mac password).'
export const REMOVING = 'Vault is locked now, so nothing signs in. Removing it is open in a Terminal window on your Mac: type your Mac password, then DELETE. That deletes Vault and every password in it; your Chrome passwords stay.'
export const REMOVE_WHEN_BACK = 'Vault is locked now, so nothing signs in. Removing it needs your Mac password typed at the Mac: I\'ll open it the next time you\'re there.'
export const REMOVED = 'Vault is removed, with every password in it. Your Chrome passwords are untouched.'
export const NOT_INSTALLED = 'Vault isn\'t installed here, so there is nothing to remove.'
export const ALREADY = 'Vault is already installed here. When a site asks me to sign in, I use it.'
export const VAULT_OFF = 'Saved passwords are switched off. Type turn on saved passwords first.'
export const VAULT_NO = 'OK, no Vault. Say install vault any time.'
export const notFitText = (why: string, browser = true) => `${why}, so it can't go on this Mac.${browser ? ' Sign-ins still work another way: at your Mac, say sign me in to the site.' : ' For a sign-in, sign in there yourself.'}`
export const NOT_ADMIN = 'Vault needs an administrator\'s Mac password to install, and your Mac account isn\'t an administrator. Ask whoever set up this Mac to run it, or skip it: sign-ins still work with sign me in to the site.'
export const WHEN_BACK = 'Vault\'s installer needs your Mac password typed at the Mac, and you\'re away from it. I\'ll open it the next time you\'re at your Mac and tell you here.'
export const OPEN_NOW = 'You\'re at your Mac: Vault\'s installer is open there now. Type your Mac password in the Terminal window (or use Touch ID).'
