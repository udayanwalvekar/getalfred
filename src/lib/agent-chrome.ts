// Alfred's own browser: a hidden Chrome for Testing with its own profile in the state folder, its DevTools port on
// 127.0.0.1 only (BROWSER_PORT, picked at setup, never 9224), started by launchd (<prefix>.browser), signed in with the
// person's logins COPIED from their everyday Chrome (with their yes; banking and money sites never), every page and
// every non-GET request logged on this Mac, a sign-in window for sites that won't copy, and a wipe.
//
// It works the way the first user's own agents' browser does (his words, 11 Dec 2026: "Alfred's browser is my browser,
// right?" ... "It should work exactly like mine, no?"). Chrome for Testing, not Google Chrome: links the person clicks
// in other apps never land in it, and it runs without --enable-automation, so no "controlled by automated test
// software" bar. --use-mock-keychain always: without it Chrome asks the Mac's keychain, and a prompt pops up.
//
// The pieces live here (plain Node, no packages: node:sqlite, node:crypto, the global WebSocket); scripts/browser.ts is
// the command launchd, setup and the bridge run.

import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Banking and money: banks, cards, brokers, payment gateways, wallets. Never copied in, and never a sign-in window.
 * The first user's own list (24 Oct 2026: social sites, Notion, Google and the rest stay), word for word.
 */
export const BANKING = /(^|\.)(icici\.bank\.in|icicibank\.com|hdfcbank\.com|onlinesbi\.sbi|sbi\.co\.in|sbicard\.com|axisbank\.com|kotak\.com|yesbank\.in|idfcfirstbank\.com|indusind\.com|federalbank\.co\.in|rblbank\.com|aubank\.in|hsbc\.co\.in|citi\.com|sc\.com|americanexpress\.com|chase\.com|wellsfargo\.com|barclays\.\w+|revolut\.com|wise\.com|paypal\.com|razorpay\.com|stripe\.com|stripecdn\.com|cashfree\.com|payu\.in|paytm\.com|phonepe\.com|cred\.club|zerodha\.com|groww\.in|upstox\.com|angelone\.in|smallcase\.com|indmoney\.com|kuvera\.in|camsonline\.com|kfintech\.com|mfcentral\.com|incometax\.gov\.in|goniyo\.com|jupiter\.money|fi\.money|mobikwik\.com|coinbase\.com|binance\.com|jpmcbankna\.demdex\.net)$/i

export const isBanking = (host: string): boolean => BANKING.test(String(host).replace(/^\./, ''))

/** Chrome counts time from 1 Jan 1601: the seconds from then to 1 Jan 1970. */
export const CHROME_EPOCH_S = -Date.UTC(1601, 0, 1) / 1000

/** The files in the state folder. */
export const BROWSER_FILES = {
  /** the profile: its cookies are the person's logins (the session may not read it) */
  profile: 'browser',
  /** every tab, page and non-GET request, one JSON line each (origin + path only, never a query, a body or a cookie) */
  actions: 'browser-actions.log',
  /** Chrome's own output */
  chromeLog: 'browser.log',
  /** the sign-in window's runs */
  loginLog: 'browser-login.log',
  /** the sign-in window's Chrome, while it is open */
  loginPid: 'browser-login.pid',
  /** when the logins were copied, how many sites; gone after a wipe (scripts/browser.ts writes it) */
  logins: 'browser-logins.json',
  /** the one-time ask to copy them: when, and his answer (the bridge and setup write it) */
  ask: 'browser-ask.json',
} as const

/** How long a sign-in window stays open at most before it closes by itself (logins kept): 10 minutes, as his. */
export const LOGIN_MINUTES = 10
/** Never this port: the first user's own agents' browser has it. */
export const RESERVED_PORTS = [9222, 9224]

// ---------------------------------------------------------------------------------------------------- Chrome for Testing

/** Where Playwright keeps its browsers (its own rule: PLAYWRIGHT_BROWSERS_PATH, else the Mac's cache folder). */
export function browsersPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const p = env.PLAYWRIGHT_BROWSERS_PATH
  return p && p !== '0' ? p : join(home, 'Library', 'Caches', 'ms-playwright')
}

const CFT = ['Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing']

/**
 * The Chrome for Testing to run: the one this version's Playwright wants (`wanted`), else the newest one in Playwright's
 * folder (another version's, or one another program put there). '' = none on this Mac yet (scripts/browser.ts install).
 */
export function findChrome(wanted: string, dir: string, exists: (p: string) => boolean = existsSync): string {
  if (wanted && exists(wanted)) return wanted
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return '' }
  const found = names.map(n => /^chromium-(\d+)$/.exec(n)).filter((m): m is RegExpExecArray => !!m)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .flatMap(m => ['chrome-mac-arm64', 'chrome-mac-x64', 'chrome-mac'].map(arch => join(dir, m[0], arch, ...CFT)))
  return found.find(p => exists(p)) ?? ''
}

/** Chrome's major version, for a user agent that says "Chrome", not "HeadlessChrome". */
export function chromeMajor(exe: string): string {
  try {
    const plist = readFileSync(join(exe, '..', '..', 'Info.plist'), 'utf8')
    return /<key>CFBundleShortVersionString<\/key>\s*<string>(\d+)\./.exec(plist)?.[1] ?? ''
  } catch { return '' }
}

/**
 * The flags, as his: its own profile, the mock keychain (no keychain prompt, ever), no first-run screens, no automation
 * flag, a normal user agent. Hidden: --headless with the DevTools port on 127.0.0.1. A sign-in window: no port at all
 * (nothing can drive it while he types) and --test-type=gpu, which hides the "Chrome for Testing is only for automated
 * testing" bar (Chromium skips it for GPU tests: chrome/browser/ui/startup/infobar_utils.cc, IsGpuTest).
 *
 * Nothing on the local network (NB-9, fresh-Mac run B, 12 Dec 2026: "Allow 'node' to find devices on local networks?"
 * came up during a browser job on macOS 26). This Chrome is started by node (the launchd job runs scripts/browser.ts), so
 * macOS asks in node's name for whatever Chrome does on the local network. A page that opens a WebRTC connection (sign-in
 * pages' bot checks do) makes Chrome bind UDP 5353 and multicast mDNS names that hide this Mac's address; Cast discovery
 * (the Media Router) browses the network too, which is why Playwright turns it off for its own Chrome. Measured on this
 * Chrome (159) under a sandbox that refuses those packets: today's flags bind 5353 on such a page; with these three,
 * nothing, and a page still gets a public (STUN) candidate but never this Mac's private address.
 */
export const NO_LOCAL_NETWORK = ['--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns', '--webrtc-ip-handling-policy=default_public_interface_only']
export function chromeArgs(o: { profile: string; major?: string; mode: 'hidden' | 'window' | 'login'; port?: number; urls?: string[]; headlessLogin?: boolean }): string[] {
  const ua = o.major ? [`--user-agent=Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${o.major}.0.0.0 Safari/537.36`] : []
  const base = [`--user-data-dir=${o.profile}`, '--use-mock-keychain', '--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled', ...NO_LOCAL_NETWORK, ...ua]
  if (o.mode === 'login') return [...base, '--test-type=gpu', ...(o.headlessLogin ? ['--headless'] : []), ...(o.urls?.length ? o.urls : ['about:blank'])]
  if (!o.port || !Number.isInteger(o.port)) throw new Error('no DevTools port')
  return [...base, ...(o.mode === 'hidden' ? ['--headless'] : []), '--window-size=1440,900', '--remote-debugging-address=127.0.0.1', `--remote-debugging-port=${o.port}`, 'about:blank']
}

// ---------------------------------------------------------------------------------------------------- the person's Chrome

/** Their everyday Chrome's cookies: a profile's folder (Default, Profile 1, …), Default unless said. */
export const chromeCookiesPath = (home = homedir(), profile = 'Default'): string => join(chromeDataDir(home), profile, 'Cookies')
export const chromeDataDir = (home = homedir()): string => join(home, 'Library', 'Application Support', 'Google', 'Chrome')

export type ChromeProfile = { dir: string; name: string; lastUsed: boolean }
/**
 * Every Chrome profile with logins to copy, the one she used last first (FB-22 in the fresh-user stories, 12 Dec 2026:
 * only the first profile was ever read, so someone who lives in a second one got a signed-out browser). Names come from
 * Chrome's own "Local State" (what Chrome's profile menu shows); a profile it doesn't name is shown by its folder.
 */
export function chromeProfiles(home = homedir(), exists: (p: string) => boolean = existsSync): ChromeProfile[] {
  let info: Record<string, any> = {}, last = ''
  try {
    const st = JSON.parse(readFileSync(join(chromeDataDir(home), 'Local State'), 'utf8'))
    info = st?.profile?.info_cache ?? {}
    last = String(st?.profile?.last_used ?? '')
  } catch {}
  const dirs = new Set<string>(['Default', ...Object.keys(info)])
  const out: ChromeProfile[] = []
  for (const dir of dirs) {
    if (!/^(Default|Profile \d+|[\w .-]{1,40})$/.test(dir) || dir.includes('..')) continue
    if (!exists(chromeCookiesPath(home, dir))) continue
    const name = String(info[dir]?.name ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || dir
    out.push({ dir, name, lastUsed: dir === (last || 'Default') })
  }
  return out.sort((a, b) => Number(b.lastUsed) - Number(a.lastUsed))
}

/** The profile meant by `wanted` (its name or folder, any case), else the one used last; null = none to copy. */
export function pickProfile(profiles: ChromeProfile[], wanted?: string | null): ChromeProfile | null {
  if (wanted) {
    const w = wanted.trim().toLowerCase()
    return profiles.find(p => p.name.toLowerCase() === w || p.dir.toLowerCase() === w) ?? null
  }
  return profiles[0] ?? null
}

export type CdpCookie = { name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; expires?: number; sameSite?: 'None' | 'Lax' | 'Strict' }
export type ReadCookies = { cookies: CdpCookie[]; banking: number; bankingSites: string[]; skipped: number }

/** Chrome's key from the "Chrome Safe Storage" password, as Chrome on a Mac makes it. */
export const chromeKey = (password: string): Buffer => pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')

/**
 * Every cookie in a Chrome Cookies database, decrypted with `password`, as CDP Storage.setCookies takes them. Never
 * banking or money sites, never expired or partitioned ones. The database is read from a copy (Chrome keeps it open).
 */
export async function readChromeCookies(db: string, password: string, nowS = Date.now() / 1000): Promise<ReadCookies> {
  const { DatabaseSync } = await import('node:sqlite')
  const dir = mkdtempSync(join(tmpdir(), 'alfred-cookies-'))
  let rows: any[], ver: number
  try {
    chmodSync(dir, 0o700)
    copyFileSync(db, join(dir, 'c.db'))
    for (const ext of ['-wal', '-journal']) if (existsSync(db + ext)) copyFileSync(db + ext, join(dir, `c.db${ext}`))
    const d = new DatabaseSync(join(dir, 'c.db'), { readOnly: true })
    try {
      ver = Number((d.prepare("SELECT value FROM meta WHERE key='version'").get() as any)?.value ?? 0)
      const st = d.prepare('SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, is_persistent, top_frame_site_key FROM cookies')
      st.setReadBigInts(true)
      rows = st.all() as any[]
    } finally { d.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
  const key = chromeKey(password)
  const out: CdpCookie[] = []
  const bankingSites = new Set<string>()
  let banking = 0, skipped = 0
  for (const r of rows) {
    const host = String(r.host_key)
    if (r.top_frame_site_key) { skipped++; continue }
    if (isBanking(host)) { banking++; bankingSites.add(host.replace(/^\./, '')); continue }
    let value = String(r.value ?? '')
    const enc = Buffer.from(r.encrypted_value ?? [])
    if (!value && enc.length > 3 && enc.subarray(0, 3).toString() === 'v10') {
      try {
        const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
        let b = Buffer.concat([d.update(enc.subarray(3)), d.final()])
        if (ver >= 24) b = b.subarray(32) // since version 24 the value starts with a SHA-256 of its host
        value = b.toString('utf8')
      } catch { skipped++; continue }
    } else if (!value && enc.length) { skipped++; continue } // another scheme: not ours to read
    const persistent = Number(r.is_persistent)
    const exp = persistent ? Number(BigInt(r.expires_utc) / 1000000n) - CHROME_EPOCH_S : 0
    if (persistent && exp < nowS) { skipped++; continue }
    const c: CdpCookie = { name: String(r.name), value, domain: host, path: String(r.path || '/'), secure: !!Number(r.is_secure), httpOnly: !!Number(r.is_httponly) }
    if (persistent) c.expires = exp
    const ss = ({ 0: 'None', 1: 'Lax', 2: 'Strict' } as const)[Number(r.samesite) as 0 | 1 | 2]
    if (ss) c.sameSite = ss === 'None' && !c.secure ? 'Lax' : ss
    out.push(c)
  }
  return { cookies: out, banking, bankingSites: [...bankingSites].sort(), skipped }
}

/** How many sites a list of cookie hosts is ("mail.google.com" and ".google.com" are one site). */
export function siteCount(hosts: string[]): number {
  const site = (h: string) => {
    const p = h.replace(/^\./, '').toLowerCase().split('.')
    const n = p.length >= 3 && p[p.length - 1]!.length === 2 && p[p.length - 2]!.length <= 3 ? 3 : 2 // co.in, com.au
    return p.slice(-n).join('.')
  }
  return new Set(hosts.filter(Boolean).map(site)).size
}

// ---------------------------------------------------------------------------------------------------- DevTools

export type Cdp = { ws: WebSocket; send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>; on: (h: (m: any) => void) => void; close: () => void }

/** A DevTools connection to the browser on 127.0.0.1:port (never another host). */
export async function connect(port: number, timeoutMs = 5000): Promise<Cdp> {
  const ctl = AbortSignal.timeout(timeoutMs)
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: ctl })).json() as { webSocketDebuggerUrl?: string }
  const url = String(v.webSocketDebuggerUrl ?? '')
  if (!url.startsWith(`ws://127.0.0.1:${port}/`)) throw new Error('the browser named a DevTools address that is not this Mac')
  const ws = new WebSocket(url)
  await new Promise<void>((ok, bad) => {
    const t = setTimeout(() => bad(new Error('DevTools did not answer')), timeoutMs)
    ws.onopen = () => { clearTimeout(t); ok() }
    ws.onerror = () => { clearTimeout(t); bad(new Error('DevTools refused the connection')) }
  })
  let id = 0
  const wait = new Map<number, [(v: any) => void, (e: Error) => void]>()
  const handlers: ((m: any) => void)[] = []
  ws.onmessage = e => {
    let m: any
    try { m = JSON.parse(String(e.data)) } catch { return }
    if (m.id && wait.has(m.id)) { const [ok, bad] = wait.get(m.id)!; wait.delete(m.id); m.error ? bad(new Error(m.error.message)) : ok(m.result) }
    else for (const h of handlers) h(m)
  }
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => new Promise<any>((ok, bad) => {
    const i = ++id
    wait.set(i, [ok, bad])
    ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
  return { ws, send, on: h => { handlers.push(h) }, close: () => { try { ws.close() } catch {} } }
}

/** Is the hidden browser answering on its port? */
export async function answering(port: number, timeoutMs = 1500): Promise<boolean> {
  try { return (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })).ok } catch { return false }
}

/** Put cookies in, 200 at a time; one bad cookie never costs the rest. */
export async function setCookies(cdp: Cdp, cookies: CdpCookie[]): Promise<{ ok: number; failed: number }> {
  let ok = 0, failed = 0
  for (let i = 0; i < cookies.length; i += 200) {
    const batch = cookies.slice(i, i + 200)
    try { await cdp.send('Storage.setCookies', { cookies: batch }); ok += batch.length }
    catch { for (const c of batch) { try { await cdp.send('Storage.setCookies', { cookies: [c] }); ok++ } catch { failed++ } } }
  }
  return { ok, failed }
}

/** Delete the banking and money sites' cookies (any that got in, through a sign-in window or a page). */
export async function removeBanking(cdp: Cdp): Promise<{ removed: number; sites: string[] }> {
  const { cookies } = await cdp.send('Storage.getCookies')
  const bad = (cookies as any[]).filter(c => isBanking(c.domain))
  if (bad.length) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', background: true })
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    for (const c of bad) await cdp.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path, ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}) }, sessionId).catch(() => {})
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {})
  }
  return { removed: bad.length, sites: [...new Set(bad.map(c => String(c.domain).replace(/^\./, '')))].sort() }
}

// ---------------------------------------------------------------------------------------------------- the log

const LOG_MAX = 20 * 1024 * 1024

/** One line in the actions log (0600; at 20 MB the old one moves to .1). */
export function logAction(file: string, rec: Record<string, unknown>, now = new Date()): void {
  try {
    if (existsSync(file) && statSync(file).size > LOG_MAX) renameSync(file, `${file}.1`)
    appendFileSync(file, JSON.stringify({ ts: now.toISOString(), ...rec }) + '\n', { mode: 0o600 })
    chmodSync(file, 0o600)
  } catch { /* a log that can't be written never stops the browser */ }
}

/** origin + path only: never a query string, a fragment, a body or a cookie. */
export function shortUrl(u: string): string {
  try {
    const x = new URL(u)
    return x.protocol === 'http:' || x.protocol === 'https:' ? x.origin + x.pathname : x.protocol
  } catch { return '?' }
}

/**
 * Watch the browser until it goes away: every tab, every page opened and every request that is not a read (POST, PUT,
 * DELETE, ... : forms, posts, purchases, API writes), as his guard does. Resolves when the connection closes.
 */
export async function watch(port: number, file: string): Promise<void> {
  const cdp = await connect(port)
  const tabs = new Map<string, string>()
  cdp.on(m => {
    const p = m.params ?? {}
    try {
      if (m.method === 'Target.attachedToTarget' && p.targetInfo?.type === 'page') {
        tabs.set(p.sessionId, String(p.targetInfo.targetId).slice(0, 8))
        cdp.send('Network.enable', {}, p.sessionId).catch(() => {})
        cdp.send('Page.enable', {}, p.sessionId).catch(() => {})
        logAction(file, { event: 'tab', tab: tabs.get(p.sessionId), url: shortUrl(p.targetInfo.url) })
      } else if (m.method === 'Page.frameNavigated' && !p.frame?.parentId) {
        logAction(file, { event: 'open', tab: tabs.get(m.sessionId), url: shortUrl(p.frame.url) })
      } else if (m.method === 'Network.requestWillBeSent' && !['GET', 'HEAD', 'OPTIONS'].includes(p.request?.method)) {
        logAction(file, { event: 'action', tab: tabs.get(m.sessionId), method: p.request.method, type: p.type, url: shortUrl(p.request.url), from: shortUrl(p.documentURL) })
      }
    } catch {}
  })
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true })
  logAction(file, { event: 'watching' })
  await new Promise<void>(r => { cdp.ws.onclose = () => r(); cdp.ws.onerror = () => r() })
}

/** What the browser did in the last `days` days, in plain lines. */
export function summary(file: string, days = 1, now = Date.now()): string {
  if (!existsSync(file)) return 'Nothing logged yet.'
  const since = now - days * 86400000
  const opens: Record<string, number> = {}, actions: Record<string, number> = {}
  const events: string[] = []
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l) continue
    let r: any
    try { r = JSON.parse(l) } catch { continue }
    if (Date.parse(r.ts) < since) continue
    let site = String(r.url ?? '')
    try { if (site.startsWith('http')) site = new URL(site).hostname } catch {}
    if (r.event === 'open') opens[site] = (opens[site] ?? 0) + 1
    else if (r.event === 'action' && ['Document', 'XHR', 'Fetch'].includes(r.type)) actions[site] = (actions[site] ?? 0) + 1
    else if (['import', 'wipe', 'remove-banking', 'sign-in'].includes(r.event)) events.push(`  ${r.ts} ${r.event}${r.site ? ` ${r.site}` : ''}`)
  }
  const top = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `  ${v}  ${k}`).join('\n')
  return `Pages opened (last ${days} day${days === 1 ? '' : 's'}):\n${top(opens) || '  none'}\nForms, posts and other writes, by site (some are analytics):\n${top(actions) || '  none'}\nLogins:\n${events.join('\n') || '  none'}`
}

// ---------------------------------------------------------------------------------------------------- notes

export type LoginsNote = { importedAt?: string; sites?: number; cookies?: number; bankingSkipped?: number; wipedAt?: string }
export type AskNote = { askedAt?: string; by?: 'setup' | 'whatsapp'; answer?: 'yes' | 'no' | 'lapsed'; answeredAt?: string; ids?: string[] }

export function readNote<T>(stateDir: string, name: string): T {
  try { return JSON.parse(readFileSync(join(stateDir, name), 'utf8')) as T } catch { return {} as T }
}
export function writeNote(stateDir: string, name: string, v: object): void {
  const p = join(stateDir, name)
  writeFileSync(`${p}.tmp`, JSON.stringify(v, null, 2) + '\n', { mode: 0o600 })
  renameSync(`${p}.tmp`, p)
}

/** The logins were copied in and not wiped since. */
export const imported = (stateDir: string): boolean => !!readNote<LoginsNote>(stateDir, BROWSER_FILES.logins).importedAt

/**
 * A sign-in page he asked for, made safe: https only, a real host on the internet (never this Mac or its
 * network: the bridge, the browser's own port), never a banking or money site. A bare "linkedin.com" gets https://.
 */
export function signInUrl(raw: string): { url: string; host: string } | { error: string } {
  let s = String(raw ?? '').trim()
  if (!s) return { error: 'no site given' }
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`
  let u: URL
  try { u = new URL(s) } catch { return { error: 'that is not a web address' } }
  if (u.protocol !== 'https:') return { error: 'only a web page on https can be opened for a sign-in' }
  if (u.username || u.password) return { error: 'a web address with a name or password in it is refused' }
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!host.includes('.') || /(^|\.)(localhost|local|internal|lan|home|arpa|test|invalid)$/.test(host) || /^\[|^\d+\.\d+\.\d+\.\d+$/.test(host)) return { error: 'only a site on the internet, by its name (like linkedin.com)' }
  if (isBanking(host)) return { error: 'banking and payment sites stay out of this browser: no sign-in window for them' }
  return { url: u.toString(), host }
}
