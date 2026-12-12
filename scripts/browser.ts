// Alfred's own browser (src/lib/agent-chrome.ts has the why). The command launchd, setup and the bridge run:
//
//   node scripts/browser.ts run             the hidden browser (launchd <prefix>.browser runs this): Chrome for Testing,
//                                           headless, DevTools on 127.0.0.1:BROWSER_PORT only, and the log of every page
//                                           and every non-GET request (<state>/browser-actions.log)
//   node scripts/browser.ts login [URL...]  a sign-in window on the same profile, for sites whose logins don't copy (Google).
//                                           The hidden browser stops while it is open (no DevTools port: nothing drives the
//                                           window while the person types). Quit it with Cmd-Q, or it closes by itself
//                                           after 10 minutes; the login is kept and the hidden browser comes back.
//   node scripts/browser.ts done            close a sign-in window now (logins kept)
//   node scripts/browser.ts import          copy the person's logins from their everyday Chrome (its Default profile),
//                                           never banking or money sites. One Mac keychain prompt ("Chrome Safe Storage").
//   node scripts/browser.ts wipe            the kill switch: the whole profile goes (every login), the browser starts empty
//   node scripts/browser.ts remove-banking  delete banking and money sites' cookies only
//   node scripts/browser.ts log [DAYS]      what the browser did (default: the last day)
//   node scripts/browser.ts status          one JSON line: running, port, logins copied, Chrome found
//   node scripts/browser.ts install         get Chrome for Testing (Playwright's, ~150 MB) when this Mac has none
//   node scripts/browser.ts prepare         make sure it runs: Chrome for Testing, the launchd job loaded and started
//   node scripts/browser.ts asked yes|no    setup noting the person's answer to "use your Chrome logins?"
//
// Every Chrome this starts has --use-mock-keychain (no keychain prompt from Chrome itself); the only keychain read is
// the import's one `security find-generic-password` for "Chrome Safe Storage", after the person's yes.

import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { BROWSER_FILES, LOGIN_MINUTES, type AskNote, type LoginsNote, answering, browsersPath, chromeArgs, chromeCookiesPath, chromeMajor, chromeProfiles, connect, pickProfile,
  findChrome, imported, logAction, readChromeCookies, readNote, removeBanking, setCookies, siteCount, summary, watch, writeNote } from '../src/lib/agent-chrome.ts'
import { CONFIG_FILE_PATH, KIT_DIR, STANDIN, STATE_DIR, isMain } from '../src/lib/paths.ts'
import { PRODUCT } from '../src/lib/product.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** This Mac's browser settings: config.env (setup wrote it), the environment first (tests and sandboxes). */
export function settings(env: NodeJS.ProcessEnv = process.env) {
  const conf: Record<string, string> = {}
  if (!env.CLAUDE_WA_NO_CONFIG) {
    try {
      for (const line of readFileSync(CONFIG_FILE_PATH, 'utf8').split('\n')) {
        const m = line.match(/^([A-Z_]+)="((?:[^"\\]|\\.)*)"\s*$/)
        if (m) conf[m[1]!] = m[2]!.replace(/\\(.)/g, '$1')
      }
    } catch {}
  }
  const state = STATE_DIR
  const prefix = env.CLAUDE_WA_LABEL_PREFIX || conf.LABEL_PREFIX || `local.${PRODUCT.name}`
  return {
    state,
    port: Number(env.CLAUDE_WA_BROWSER_PORT || conf.BROWSER_PORT || 0),
    mode: (env.CLAUDE_WA_BROWSER || conf.BROWSER || 'headless') as 'headless' | 'window' | 'off',
    label: `${prefix}.browser`,
    launchdDir: conf.LAUNCHD_DIR || join(KIT_DIR, 'launchd'),
    profile: join(state, BROWSER_FILES.profile),
    actions: join(state, BROWSER_FILES.actions),
    loginMinutes: Number(env.CLAUDE_WA_BROWSER_LOGIN_MINUTES) > 0 ? Number(env.CLAUDE_WA_BROWSER_LOGIN_MINUTES) : LOGIN_MINUTES,
    // sandbox runs only: the "window" made headless, so a test never puts a window on anyone's screen
    headlessLogin: STANDIN && env.CLAUDE_WA_BROWSER_LOGIN_HEADLESS === '1',
  }
}
type S = ReturnType<typeof settings>

/** The Chrome for Testing this version's Playwright wants, else any in Playwright's folder; '' = none yet. */
export function chromePath(): string {
  let wanted = ''
  try { wanted = createRequire(import.meta.url)('playwright-core').chromium.executablePath() } catch {}
  return findChrome(wanted, browsersPath())
}

// ---------------------------------------------------------------------------------------------------- processes

/** Chrome's main processes on this profile (helpers carry the flag too, with --type=...). */
export function chromePids(profile: string, which: 'any' | 'login' | 'hidden' = 'any'): number[] {
  let out = ''
  try { out = execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 32 << 20 }) } catch { return [] }
  const flag = `--user-data-dir=${profile}`
  return out.split('\n').flatMap(l => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(l)
    if (!m) return []
    const cmd = m[2]!
    const at = cmd.indexOf(flag)
    if (at < 0) return []
    const next = cmd[at + flag.length]
    if (next !== undefined && next !== ' ') return [] // another profile whose folder name starts with this one's
    if (/ --type=/.test(cmd) || !/Chrome for Testing/.test(cmd)) return []
    const login = cmd.includes('--test-type=gpu')
    if (which === 'login' && !login) return []
    if (which === 'hidden' && login) return []
    return [Number(m[1])]
  })
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }

async function stopPids(pids: number[], graceMs = 20_000): Promise<void> {
  for (const p of pids) { try { process.kill(p, 'SIGTERM') } catch {} } // Chrome saves its cookies on TERM
  const end = Date.now() + graceMs
  while (pids.some(alive) && Date.now() < end) await sleep(250)
  for (const p of pids) if (alive(p)) { try { process.kill(p, 'SIGKILL') } catch {} }
}

// ---------------------------------------------------------------------------------------------------- launchd

const domain = () => `gui/${userInfo().uid}`
const launchctl = (args: string[]) => new Promise<boolean>(r => execFile('/bin/launchctl', args, { timeout: 15_000 }, e => r(!e)))
const loaded = (s: S) => launchctl(['print', `${domain()}/${s.label}`])
const agentPlist = (s: S) => join(homedir(), 'Library', 'LaunchAgents', `${s.label}.plist`)

/** Stop the hidden browser for a moment (a sign-in window, a wipe); true = it was launchd's, so start it again after. */
async function pauseHidden(s: S): Promise<boolean> {
  const was = await loaded(s)
  if (was) await launchctl(['bootout', `${domain()}/${s.label}`])
  const end = Date.now() + 30_000
  while (chromePids(s.profile, 'hidden').length && Date.now() < end) await sleep(250)
  await stopPids(chromePids(s.profile, 'hidden')) // one launchd did not stop (or no launchd: a kit run by hand)
  return was
}

async function resumeHidden(s: S): Promise<void> {
  const dst = agentPlist(s), src = join(s.launchdDir, `${s.label}.plist`)
  // only while the browser is still in use: switched off, or removed, in the meantime = it stays stopped
  if (!existsSync(src)) return
  try { mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true }); copyFileSync(src, dst) } catch {}
  for (let i = 0; i < 3 && !(await loaded(s)); i++) { if (await launchctl(['bootstrap', domain(), dst])) break; await sleep(1000) }
}

// ---------------------------------------------------------------------------------------------------- commands

/** The hidden browser, for as long as launchd keeps this running. */
async function run(s: S): Promise<number> {
  if (s.mode === 'off') { console.log('browser: switched off in config.env (BROWSER="off")'); return 0 }
  if (!s.port) { console.error('browser: no BROWSER_PORT in config.env: run setup'); return 0 }
  const exe = chromePath()
  if (!exe) { console.error('browser: no Chrome for Testing on this Mac yet (node scripts/browser.ts install)'); return 0 } // launchd leaves it stopped
  mkdirSync(s.profile, { recursive: true, mode: 0o700 })
  // a sign-in window holds the profile: never two Chromes on it
  while (chromePids(s.profile, 'login').length) await sleep(2000)
  // the port must be free: another program on it would get the session's browsing, and the copied logins
  if (await answering(s.port)) { console.error(`browser: PROBLEM port ${s.port} is taken by another program; nothing started`); await sleep(30_000); return 1 }
  const child = spawn(exe, chromeArgs({ profile: s.profile, major: chromeMajor(exe), mode: s.mode === 'window' ? 'window' : 'hidden', port: s.port }), { stdio: ['ignore', 'inherit', 'inherit'] })
  let stopping = false, exited = false
  const stop = () => { stopping = true; try { child.kill('SIGTERM') } catch {}; setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 20_000).unref() }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, stop)
  const done = new Promise<number>(r => child.on('exit', () => { exited = true; r(stopping ? 0 : 1) }))
  writeNote(s.state, 'browser-run.json', { pid: process.pid, chrome: child.pid, version: version(), port: s.port, at: new Date().toISOString() })
  void (async () => {
    while (!exited) {
      if (await answering(s.port)) { try { await watch(s.port, s.actions) } catch {} }
      if (!exited) await sleep(3000)
    }
  })()
  return done
}

function version(): string {
  try { return JSON.parse(readFileSync(join(KIT_DIR, 'package.json'), 'utf8')).version } catch { return '' }
}

/** A sign-in window on the same profile; returns once it is closed and the hidden browser is back. */
async function login(s: S, urls: string[]): Promise<number> {
  const exe = chromePath()
  if (!exe) { console.log(JSON.stringify({ ok: false, error: 'no-browser' })); return 5 }
  const args = chromeArgs({ profile: s.profile, major: chromeMajor(exe), mode: 'login', urls, headlessLogin: s.headlessLogin })
  if (chromePids(s.profile, 'login').length) {
    // one is open already: the page opens there, as a new tab (Chrome hands it to the running window)
    spawn(exe, args, { stdio: 'ignore', detached: true }).unref()
    for (const u of urls) logAction(s.actions, { event: 'sign-in', site: hostOf(u), note: 'opened in the window already open' })
    console.log(JSON.stringify({ ok: true, already: true }))
    return 0
  }
  mkdirSync(s.profile, { recursive: true, mode: 0o700 })
  const was = await pauseHidden(s)
  let child: ReturnType<typeof spawn> | null = null
  const end = async () => { if (child && child.exitCode == null) await stopPids([child.pid!]) }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => void end().finally(async () => { rmSync(join(s.state, BROWSER_FILES.loginPid), { force: true }); if (was) await resumeHidden(s); process.exit(0) }))
  try {
    child = spawn(exe, args, { stdio: 'ignore' })
    writeFileSync(join(s.state, BROWSER_FILES.loginPid), String(child.pid), { mode: 0o600 })
    for (const u of urls) logAction(s.actions, { event: 'sign-in', site: hostOf(u) })
    console.log(JSON.stringify({ ok: true, pid: child.pid, minutes: s.loginMinutes }))
    const closed = new Promise<void>(r => child!.on('exit', () => r()))
    const t = setTimeout(() => {
      console.error(`browser: the sign-in window was open ${s.loginMinutes} minutes; closing it (logins kept)`)
      void stopPids([child!.pid!], 30_000)
    }, s.loginMinutes * 60_000)
    await closed
    clearTimeout(t)
    logAction(s.actions, { event: 'sign-in-closed' })
  } finally {
    rmSync(join(s.state, BROWSER_FILES.loginPid), { force: true })
    if (was) await resumeHidden(s)
  }
  return 0
}

const hostOf = (u: string) => { try { return new URL(u).hostname } catch { return '?' } }

async function closeLogin(s: S): Promise<number> {
  const pids = chromePids(s.profile, 'login')
  if (!pids.length) { console.log('no sign-in window is open'); return 0 }
  await stopPids(pids)
  console.log('sign-in window closed (logins kept); the hidden browser is coming back')
  return 0
}

/** The "Chrome Safe Storage" password: one keychain prompt on the Mac, waited for at most 10 minutes. */
function chromePassword(): Promise<{ ok: true; password: string } | { ok: false; error: 'denied' | 'timeout' | 'no-key' }> {
  // sandbox runs only: a made-up key from a file; a sandbox never asks the real keychain
  if (STANDIN) {
    const f = process.env.CLAUDE_WA_BROWSER_TEST_KEY_FILE
    if (!f) return Promise.resolve({ ok: false, error: 'denied' })
    return Promise.resolve({ ok: true, password: readFileSync(f, 'utf8').trim() })
  }
  return new Promise(r => { keychain = execFile('/usr/bin/security', ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'], { timeout: 10 * 60_000, encoding: 'utf8' }, (e, out, err) => {
    keychain = null
    if (!e) return r({ ok: true, password: String(out).trim() })
    if ((e as any).killed) return r({ ok: false, error: 'timeout' })
    if ((e as any).code === 44 || /could not be found/i.test(String(err))) return r({ ok: false, error: 'no-key' })
    r({ ok: false, error: 'denied' })
  }) })
}
let keychain: ReturnType<typeof execFile> | null = null

/** The process listening on 127.0.0.1:port (lsof), or 0. */
function listener(port: number): number {
  try { return Number(execFileSync('/usr/sbin/lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 10_000 }).trim().split('\n')[0]) || 0 } catch { return 0 }
}

/**
 * Wait for the hidden browser (it may be starting) and connect, checking it is OURS: the process listening on the port
 * is the Chrome for Testing running on Alfred's profile. Another program on the port never gets the logins.
 */
async function ours(s: S, waitMs = 30_000) {
  const end = Date.now() + waitMs
  while (!(await answering(s.port)) && Date.now() < end) await sleep(500)
  if (!(await answering(s.port))) return null
  const owner = listener(s.port)
  if (!owner || !chromePids(s.profile, 'hidden').includes(owner)) throw new Error(`the browser on port ${s.port} is not Alfred's own`)
  return connect(s.port)
}

async function importLogins(s: S, wanted?: string): Promise<number> {
  const out = (o: object, code: number) => { console.log(JSON.stringify(o)); return code }
  // which Chrome profile: the one she named (its name or folder), else the one she used last
  const profiles = chromeProfiles()
  const prof = pickProfile(profiles, wanted)
  if (!prof) return out({ ok: false, error: wanted && profiles.length ? 'no-profile' : 'no-chrome', profiles: profiles.map(p => p.name) }, 4)
  const others = profiles.filter(p => p.dir !== prof.dir).map(p => p.name)
  const db = chromeCookiesPath(undefined, prof.dir)
  if (!existsSync(db)) return out({ ok: false, error: 'no-chrome' }, 4)
  if (chromePids(s.profile, 'login').length) return out({ ok: false, error: 'signing-in' }, 6)
  // Alfred's own browser first: the keychain prompt only once there is somewhere for the logins to go
  let cdp
  try { cdp = await ours(s) } catch (e) { return out({ ok: false, error: 'not-ours', detail: (e as Error).message }, 5) }
  if (!cdp) return out({ ok: false, error: 'not-running' }, 5)
  // "forget my logins" while this waits: stop, with nothing copied (the keychain prompt goes with it)
  let cancelled = false
  const cancel = () => { cancelled = true; try { keychain?.kill('SIGTERM') } catch {} }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, cancel)
  const pw = await chromePassword()
  if (cancelled) { cdp.close(); return out({ ok: false, error: 'cancelled' }, 9) }
  if (!pw.ok) { cdp.close(); return out({ ok: false, error: pw.error }, pw.error === 'timeout' ? 3 : pw.error === 'no-key' ? 4 : 2) }
  const read = await readChromeCookies(db, pw.password)
  if (cancelled) { cdp.close(); return out({ ok: false, error: 'cancelled' }, 9) }
  const res = await setCookies(cdp, read.cookies)
  cdp.close()
  const sites = siteCount(read.cookies.map(c => c.domain))
  writeNote(s.state, BROWSER_FILES.logins, { importedAt: new Date().toISOString(), sites, cookies: res.ok, bankingSkipped: read.banking } satisfies LoginsNote)
  logAction(s.actions, { event: 'import', copied: res.ok, failed: res.failed, sites, bankingSkipped: read.banking })
  return out({ ok: true, copied: res.ok, failed: res.failed, sites, bankingSkipped: read.banking, bankingSites: read.bankingSites.length, otherSkipped: read.skipped, profile: prof.name, others }, 0)
}

/** The kill switch: the whole profile goes (cookies, saved data, history), and the browser starts again empty. */
async function wipe(s: S): Promise<number> {
  let sites: number | null = null
  try {
    const cdp = await ours(s, 2000)
    if (cdp) { sites = siteCount(((await cdp.send('Storage.getCookies')).cookies as any[]).map(c => c.domain)); cdp.close() }
  } catch {}
  await stopPids(chromePids(s.profile, 'login'))
  rmSync(join(s.state, BROWSER_FILES.loginPid), { force: true })
  const was = await pauseHidden(s)
  rmSync(s.profile, { recursive: true, force: true })
  mkdirSync(s.profile, { recursive: true, mode: 0o700 })
  writeNote(s.state, BROWSER_FILES.logins, { wipedAt: new Date().toISOString() } satisfies LoginsNote)
  logAction(s.actions, { event: 'wipe', sites, by: process.env.CLAUDE_WA_BROWSER_REASON || 'manual' })
  if (was) await resumeHidden(s)
  const left = existsSync(join(s.profile, 'Default', 'Cookies'))
  console.log(JSON.stringify({ ok: !left, sites, restarted: was }))
  return left ? 1 : 0
}

async function banking(s: S): Promise<number> {
  const cdp = await ours(s, 5000).catch(() => null)
  if (!cdp) { console.log(JSON.stringify({ ok: false, error: 'not-running' })); return 5 }
  const r = await removeBanking(cdp)
  cdp.close()
  logAction(s.actions, { event: 'remove-banking', removed: r.removed, sites: r.sites })
  console.log(JSON.stringify({ ok: true, ...r }))
  return 0
}

async function status(s: S): Promise<number> {
  const note = readNote<LoginsNote>(s.state, BROWSER_FILES.logins)
  console.log(JSON.stringify({
    chrome: chromePath(), port: s.port, running: s.port ? await answering(s.port) : false, signingIn: chromePids(s.profile, 'login').length > 0,
    imported: imported(s.state), sites: note.importedAt ? note.sites ?? null : null, importedAt: note.importedAt ?? null, chromeLogins: chromeProfiles().length > 0, profiles: chromeProfiles().map(p => p.name),
    asked: readNote<AskNote>(s.state, BROWSER_FILES.ask).answer ?? null,
  }))
  return 0
}

/**
 * Make sure the hidden browser runs (the bridge at its start, and before a copy): Chrome for Testing got if missing,
 * the launchd job loaded, started if it is loaded but stopped (it stops cleanly when Chrome for Testing was missing),
 * then up to a minute for it to answer. Only while the browser is in use (its launchd file is made).
 */
async function prepare(s: S): Promise<number> {
  const out = (o: object, code: number) => { console.log(JSON.stringify(o)); return code }
  if (s.mode === 'off' || !s.port || !existsSync(join(s.launchdDir, `${s.label}.plist`))) return out({ ok: false, error: 'off' }, 7)
  if (!chromePath() && (await install()) !== 0) return out({ ok: false, error: 'no-browser' }, 5)
  if (chromePids(s.profile, 'login').length) return out({ ok: true, signingIn: true }, 0)
  if (!(await loaded(s))) await resumeHidden(s)
  else if (!(await answering(s.port))) await launchctl(['kickstart', `${domain()}/${s.label}`])
  const end = Date.now() + 60_000
  while (!(await answering(s.port)) && Date.now() < end) await sleep(500)
  const up = await answering(s.port)
  return out({ ok: up, ...(up ? {} : { error: 'not-running' }) }, up ? 0 : 5)
}

/** Chrome for Testing from Playwright (its own download, ~150 MB, into Playwright's folder), only when there is none. */
async function install(): Promise<number> {
  const have = chromePath()
  if (have) { console.log(`browser: ${have}`); return 0 }
  const cli = join(KIT_DIR, 'node_modules', 'playwright', 'cli.js')
  const code = await new Promise<number>(r => spawn(process.execPath, [cli, 'install', '--no-shell', 'chromium'], { stdio: 'inherit' }).on('exit', c => r(c ?? 1)))
  const now = chromePath()
  console.log(now ? `browser: ${now}` : 'browser: Chrome for Testing did not install')
  return now ? 0 : code || 1
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const s = settings()
  const [cmd, ...rest] = argv
  switch (cmd) {
    case 'run': return run(s)
    case 'login': return login(s, rest.length ? rest : ['about:blank'])
    case 'done': return closeLogin(s)
    case 'import': return importLogins(s, rest[0] === '--profile' ? rest.slice(1).join(' ') : undefined)
    case 'profiles': console.log(JSON.stringify(chromeProfiles().map(p => ({ name: p.name, folder: p.dir, lastUsed: p.lastUsed })))); return 0
    case 'wipe': return wipe(s)
    case 'remove-banking': return banking(s)
    case 'log': console.log(summary(s.actions, Number(rest[0]) || 1)); return 0
    case 'status': return status(s)
    case 'install': return install()
    case 'prepare': return prepare(s)
    case 'asked': {
      const a = rest[0] === 'yes' ? 'yes' : rest[0] === 'no' ? 'no' : null
      if (!a) break
      writeNote(s.state, BROWSER_FILES.ask, { askedAt: new Date().toISOString(), by: 'setup', answer: a, answeredAt: new Date().toISOString() } satisfies AskNote)
      return 0
    }
  }
  console.error('usage: browser.ts run | login [URL...] | done | import | wipe | remove-banking | log [DAYS] | status | install | prepare | asked yes|no')
  return 2
}

if (isMain(import.meta.url)) main().then(c => process.exit(c), e => { console.error(`browser: ${(e as Error).message}`); process.exit(1) })
