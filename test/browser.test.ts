// Alfred's own browser (0.7.0): a hidden Chrome for Testing signed in with the person's Chrome logins, copied on their
// yes (banking never), every page logged, a sign-in window, a wipe. The owner, 11 Dec 2026: "It should work exactly
// like mine, no?". These tests never start a Chrome, never read a real Chrome or keychain: the cookie database and its
// key are made up (test/chrome-fixture.ts), and the bridge gets a stand-in browser.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BANKING, chromeArgs, findChrome, isBanking, readChromeCookies, shortUrl, signInUrl, siteCount, summary } from '../src/lib/agent-chrome.ts'
import { type BrowserControl, ASK_NO, BROWSER_OFF, COPYING, GETTING_READY, browserAskLine, browserWords, forgotText, importedText, readAsk, scriptBrowser } from '../src/lib/browser-control.ts'
import { ALL_ON_RELEASE, DEFAULTS, FEATURE_NAMES, allOnDue, allOnLine, readAllOn, readSettings, writeSettings } from '../src/lib/features.ts'
import { browserServer, detect, freeBrowserPort, mcpConfig, plist, sessionSettings, writeFiles } from '../scripts/kit-config.ts'
import { TOOLS, toolsFor } from '../src/channel.ts'
import { makeCookiesDb, TEST_PASSWORD } from './chrome-fixture.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

// ---------------------------------------------------------------------------------------------------- copying logins

test('his Chrome logins: decrypted with Chrome\'s own key, banking and money sites never, expired and partitioned ones skipped', async () => {
  const dir = tmp()
  const db = makeCookiesDb(join(dir, 'Cookies'), [
    { host: '.example.com', name: 'session', value: 'made-up-session-1', httpOnly: true, sameSite: 1 },
    { host: 'mail.example.com', name: 'pref', value: 'dark', sameSite: 2 },
    { host: '.example.org', name: 'sid', value: 'made-up-2', sameSite: 0, secure: false }, // None without Secure: Lax, as Chrome wants
    { host: 'plain.example.net', name: 'old', value: 'kept-in-the-clear', plain: true },
    { host: '.hdfcbank.com', name: 'bank', value: 'never' },
    { host: 'www.paypal.com', name: 'pp', value: 'never' },
    { host: '.example.com', name: 'gone', value: 'expired', expiresInS: -60 },
    { host: '.example.com', name: 'part', value: 'partitioned', partitioned: true },
    { host: '.example.com', name: 'tab', value: 'session-only', expiresInS: null },
  ])
  const r = await readChromeCookies(db, TEST_PASSWORD)
  const by = Object.fromEntries(r.cookies.map(c => [c.name, c]))
  assert.equal(by.session!.value, 'made-up-session-1', 'the 32-byte host hash of version 24 is taken off')
  assert.equal(by.session!.httpOnly, true)
  assert.equal(by.pref!.sameSite, 'Strict')
  assert.equal(by.sid!.sameSite, 'Lax')
  assert.equal(by.old!.value, 'kept-in-the-clear')
  assert.equal(by.tab!.expires, undefined, 'a session cookie stays one')
  assert.ok(by.session!.expires! > Date.now() / 1000)
  assert.deepEqual(Object.keys(by).sort(), ['old', 'pref', 'session', 'sid', 'tab'])
  assert.equal(r.banking, 2)
  assert.deepEqual(r.bankingSites, ['hdfcbank.com', 'www.paypal.com'])
  assert.equal(r.skipped, 2, 'expired + partitioned')
  // a wrong key decrypts nothing (never garbage cookies)
  const wrong = await readChromeCookies(db, 'not-the-key')
  assert.deepEqual(wrong.cookies.map(c => c.name), ['old'])
  // an older database (before version 24) has no host hash
  const old = makeCookiesDb(join(dir, 'old', 'Cookies'), [{ host: '.example.com', name: 'a', value: 'v-old' }], { version: 20 })
  assert.equal((await readChromeCookies(old, TEST_PASSWORD)).cookies[0]!.value, 'v-old')
})

test('the banking list is his, and sites count as sites, not cookies', () => {
  for (const h of ['hdfcbank.com', '.netbanking.hdfcbank.com', 'zerodha.com', 'kite.zerodha.com', 'www.paypal.com', 'barclays.com', 'razorpay.com']) assert.ok(isBanking(h), h)
  for (const h of ['google.com', 'linkedin.com', 'notion.so', 'myhdfcbank.com.example.org', 'notpaypal.com']) assert.ok(!isBanking(h), h)
  assert.ok(BANKING.source.includes('jpmcbankna\\.demdex\\.net'), 'word for word, his last entry included')
  assert.equal(siteCount(['.google.com', 'mail.google.com', 'accounts.google.com', 'www.linkedin.com', '.bbc.co.uk', 'news.bbc.co.uk']), 3)
})

test('the log keeps the origin and path only: never a query, a fragment or anything after them', () => {
  assert.equal(shortUrl('https://mail.example.com/inbox?token=secret#x'), 'https://mail.example.com/inbox')
  assert.equal(shortUrl('about:blank'), 'about:')
  const dir = tmp()
  const f = join(dir, 'browser-actions.log')
  const now = Date.now()
  writeFileSync(f, [
    { ts: new Date(now - 1000).toISOString(), event: 'open', url: 'https://a.example.com/x' },
    { ts: new Date(now - 900).toISOString(), event: 'open', url: 'https://a.example.com/y' },
    { ts: new Date(now - 800).toISOString(), event: 'action', type: 'XHR', method: 'POST', url: 'https://b.example.com/api' },
    { ts: new Date(now - 700).toISOString(), event: 'import' },
    { ts: new Date(now - 3 * 86400000).toISOString(), event: 'open', url: 'https://old.example.com/' },
  ].map(r => JSON.stringify(r)).join('\n') + '\n')
  const s = summary(f, 1, now)
  assert.match(s, /2 {2}a\.example\.com/)
  assert.match(s, /1 {2}b\.example\.com/)
  assert.match(s, /import/)
  assert.doesNotMatch(s, /old\.example\.com/)
})

// ---------------------------------------------------------------------------------------------------- the browser itself

test('the hidden browser: Chrome for Testing, the mock keychain always, DevTools on 127.0.0.1 only, no automation flag; the sign-in window has no DevTools port', () => {
  const hidden = chromeArgs({ profile: '/x/state/browser', major: '158', mode: 'hidden', port: 4527 })
  for (const f of ['--user-data-dir=/x/state/browser', '--use-mock-keychain', '--headless', '--remote-debugging-port=4527', '--remote-debugging-address=127.0.0.1', '--disable-blink-features=AutomationControlled', '--no-first-run']) assert.ok(hidden.includes(f), f)
  assert.ok(!hidden.some(a => /enable-automation/.test(a)))
  assert.ok(hidden.some(a => a.includes('Chrome/158.0.0.0') && !a.includes('Headless')), 'a user agent that says Chrome')
  const login = chromeArgs({ profile: '/x/state/browser', mode: 'login', urls: ['https://www.linkedin.com/login'] })
  assert.ok(login.includes('--use-mock-keychain') && login.includes('--test-type=gpu') && login.includes('https://www.linkedin.com/login'))
  assert.ok(!login.some(a => a.startsWith('--remote-debugging')), 'nothing can drive the window while he types')
  assert.ok(!login.includes('--headless'))
  assert.throws(() => chromeArgs({ profile: '/p', mode: 'hidden' }), /port/)
  // NB-9: nothing on the local network, so macOS never asks whether "node" may find devices there (both kinds; one
  // --disable-features only: Chrome keeps just the last one it is given)
  for (const args of [hidden, login]) {
    for (const f of ['--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns', '--webrtc-ip-handling-policy=default_public_interface_only']) assert.ok(args.includes(f), f)
    assert.equal(args.filter(a => a.startsWith('--disable-features')).length, 1)
  }
})

test('which Chrome for Testing: the one Playwright wants, else the newest there, else none', () => {
  const dir = tmp()
  const exe = (rev: number, arch = 'chrome-mac-arm64') => join(dir, `chromium-${rev}`, arch, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
  assert.equal(findChrome(exe(1254), dir), '')
  for (const [rev, arch] of [[999, 'chrome-mac-arm64'], [1208, 'chrome-mac-arm64'], [1255, 'chrome-mac-x64']] as const) { mkdirSync(join(exe(rev, arch), '..'), { recursive: true }); writeFileSync(exe(rev, arch), '') }
  mkdirSync(join(dir, 'chromium_headless_shell-2000'), { recursive: true })
  assert.equal(findChrome(exe(1254), dir), exe(1255, 'chrome-mac-x64'), 'the newest by number (1255 > 999), any Mac chip folder')
  assert.equal(findChrome(exe(1208), dir), exe(1208), 'the wanted one when it is there')
})

test('the port: picked once from the free ones after the bridge\'s, never 9222 or 9224, never one in use', async () => {
  assert.equal(await freeBrowserPort(4517, async () => true), 4527)
  const busy = new Set([4527, 4528])
  assert.equal(await freeBrowserPort(4517, async p => !busy.has(p)), 4529)
  assert.equal(await freeBrowserPort(9212, async () => true), 9223, 'from 9222 on: 9222 skipped')
  assert.equal(await freeBrowserPort(9214, async () => true), 9225, '9224 is skipped even when it looks free')
})

test('the session\'s browser tools drive Alfred\'s browser over DevTools on 127.0.0.1; the session can\'t read its profile, use its port or ask for Chrome\'s key', () => {
  const dir = tmp()
  const c = { ...detect({ kit: dir, state: join(dir, 'state'), browserPort: 4527 }), NODE_BIN: '/usr/bin/node' }
  const b = JSON.parse(mcpConfig(c)).mcpServers.browser
  assert.deepEqual(b.args.slice(1), ['--cdp-endpoint', 'http://127.0.0.1:4527', '--image-responses', 'omit'])
  assert.ok(!b.args.includes('--isolated') && !b.args.includes('--user-data-dir'), 'its own pages, so it browses signed in')
  assert.equal(browserServer({ ...c, BROWSER: 'off' }), null)
  assert.equal(browserServer({ ...c, BROWSER_PORT: '' }), null)
  const deny: string[] = JSON.parse(sessionSettings(c)).permissions.deny
  for (const d of [`Read(/${join(dir, 'state')}/browser/**)`, 'Bash(*4527*)', 'Bash(*Chrome Safe Storage*)', 'Bash(*browser.ts*)', 'Bash(*browser import*)', 'Bash(*browser wipe*)']) assert.ok(deny.includes(d), d)
  const p = plist('browser', c)
  assert.match(p, /<string>scripts\/browser\.ts<\/string><string>run<\/string>/)
  assert.match(p, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/)
  assert.match(p, /\.browser<\/string>/)
  assert.doesNotMatch(p, /CLAUDE_WA_SERVICE/)
})

test('its launchd file is made while the browser is on and taken away when it goes off', () => {
  const dir = tmp()
  const kit = join(dir, 'kit')
  mkdirSync(join(kit, 'home', '.claude', 'agents'), { recursive: true })
  // every rules template the product ships (CLAUDE.md's and the side files', scripts/kit-config.ts SIDE_RULES), and the rest
  const homeFiles = readdirSync(new URL('../home/', import.meta.url)).filter(f => f.endsWith('.template.md')).concat(['roundup-prompt.md', 'claude-skill.md'])
  for (const f of homeFiles) writeFileSync(join(kit, 'home', f), readFileSync(new URL(`../home/${f}`, import.meta.url), 'utf8'))
  mkdirSync(join(kit, 'home', 'topics'), { recursive: true })
  writeFileSync(join(kit, 'home', 'topics', 'INDEX.md'), '')
  for (const a of ['builder.md', 'addon-builder.md', 'ea-sweep.md']) writeFileSync(join(kit, 'home', '.claude', 'agents', a), '')
  const c = { ...detect({ kit, state: join(dir, 'state'), browserPort: 4527 }), NODE_BIN: '/usr/bin/node' }
  const file = join(kit, 'launchd', 'local.alfred.browser.plist')
  writeFiles(c)
  assert.ok(existsSync(file))
  writeSettings(c.CLAUDE_WA_STATE, { ...readSettings(c.CLAUDE_WA_STATE), features: { ...DEFAULTS.features, browser: false } })
  writeFiles(c)
  assert.ok(!existsSync(file), 'switched off: no browser')
  assert.equal(JSON.parse(readFileSync(join(kit, 'home', 'mcp-whatsapp.json'), 'utf8')).mcpServers.browser, undefined)
})

test('sign-in pages: a real site on the internet, never a bank, never this Mac', () => {
  assert.deepEqual(signInUrl('linkedin.com'), { url: 'https://linkedin.com/', host: 'linkedin.com' })
  assert.deepEqual(signInUrl('https://www.linkedin.com/login'), { url: 'https://www.linkedin.com/login', host: 'www.linkedin.com' })
  for (const [u, why] of [['https://netbanking.hdfcbank.com/', /banking/], ['paypal.com', /banking/], ['javascript:alert(1)', /web page/], ['file:///etc/passwd', /web page/],
    ['http://example.com/login', /https/], ['https://127.0.0.1:4527/json', /internet/], ['https://localhost:4517/', /internet/], ['https://router.local/', /internet/], ['https://[::1]/', /internet/],
    ['https://x.localhost/', /internet/], ['https://nas.home.arpa/', /internet/], ['https://printer.lan/', /internet/],
    ['https://user:pw@example.com/', /password/], ['', /no site/]] as const) {
    const r = signInUrl(u)
    assert.ok('error' in r && why.test(r.error), `${u}: ${JSON.stringify(r)}`)
  }
})

test('his words: "copy my logins (again)" and "forget my logins"; "turn off browser" stays the switch', () => {
  for (const t of ['copy my logins', 'Copy my logins again', 'copy my chrome logins', 'please copy my logins again.', 'import my logins', 'use my Chrome logins']) assert.equal(browserWords(t), 'import', t)
  for (const t of ['forget my logins', 'Forget my logins!', 'wipe my logins', 'delete all my logins', 'forget my browser logins', 'clear my logins']) assert.equal(browserWords(t), 'forget', t)
  for (const t of ['turn off browser', 'copy my logins to Sam', 'what are my logins', 'forget it', 'yes', 'log me in']) assert.equal(browserWords(t), null, t)
})

test('the session gets browser_sign_in with the browser on, and none with it off; its description stays short', () => {
  assert.ok(toolsFor(DEFAULTS).some(t => t.name === 'browser_sign_in'))
  assert.ok(!toolsFor({ ...DEFAULTS, features: { ...DEFAULTS.features, browser: false } }).some(t => t.name === 'browser_sign_in'))
  assert.ok(TOOLS.find(t => t.name === 'browser_sign_in')!.description.length < 1000)
})

// ---------------------------------------------------------------------------------------------------- WhatsApp

/** A stand-in for the real browser: what the bridge asked it to do. */
function standIn(o: { chrome?: boolean; result?: Awaited<ReturnType<BrowserControl['importLogins']>>; running?: boolean } = {}) {
  const calls: string[] = []
  let done = false, up = o.running ?? true
  const ctl: BrowserControl = {
    available: () => true,
    running: async () => up,
    ready: async () => { calls.push('ready'); up = true; return true },
    hasChromeLogins: () => o.chrome ?? true,
    imported: () => done,
    importLogins: async () => { calls.push('import'); const r = o.result ?? { ok: true, sites: 3, copied: 12, bankingSkipped: 1 }; if (r.ok) done = true; return r },
    forget: async () => { calls.push('forget'); done = false; return { ok: true, sites: 3 } },
    signIn: async url => { calls.push(`signIn ${url}`); return { ok: true } },
  }
  return { calls, ctl }
}
const toSelf = (sock: any): string[] => sock.toSelf().map((m: any) => String(m.content.text).replace(/^⚛️ /, ''))
const WHATSNEW = readFileSync(new URL('../WHATSNEW.md', import.meta.url), 'utf8')
const newsOf = (v: string) => `Updated to ${v}. What's new:\n` + (WHATSNEW.split(/\n(?=## )/).find(s => s.startsWith(`## ${v}\n`)) ?? '').split('\n').slice(1).filter(l => l.trim()).map(l => l.replace(/^[-*] /, '• ')).slice(0, 4).join('\n')
const NEWS = newsOf(ALL_ON_RELEASE)
const afterUpdate = (dir: string, deps: Record<string, unknown> = {}) =>
  startBridge({ dir, deps: { agentTickMs: 0, features: readSettings(dir), allOn: allOnDue(dir, true), historyReady: () => true, ...deps } })
const updatedTo = (dir: string, version = ALL_ON_RELEASE, text = NEWS) => writeFileSync(join(dir, 'whats-new.json'), JSON.stringify({ version, text }))
const oldInstall = (features: Record<string, boolean> = { people: false }) => {
  const dir = tmp()
  writeFileSync(join(dir, 'kit-settings.json'), JSON.stringify({ version: 1, features: { ...DEFAULTS.features, ...features } }))
  return dir
}

test('0.7.0 is one message: every part on and "use your Chrome logins?", the news lines are WHATSNEW.md\'s 0.7.0 section and nothing of 0.6.1 goes', () => {
  assert.equal(ALL_ON_RELEASE, '0.7.0')
  assert.equal(NEWS, `Updated to 0.7.0. What's new:\n• ${allOnLine()}\n• ${browserAskLine()}`)
  assert.match(browserAskLine(), /Chrome logins/)
  assert.match(browserAskLine(), /Say yes/)
  assert.ok(!/^## 0\.6\.1$/m.test(WHATSNEW), '0.6.1 was never released: its line lives in 0.7.0')
})

test('an install from before 0.7.0: one WhatsApp message carries both; his "yes" right after copies his logins, he clicks Allow on the Mac, and he hears how many sites', async () => {
  const dir = oldInstall()
  const b = standIn()
  const a = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
  await a.bridge.stop()
  updatedTo(dir)
  const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
  try {
    await until(() => toSelf(c.sock).length >= 1)
    await tick(200)
    assert.deepEqual(toSelf(c.sock), [NEWS], 'one message, nothing more (the bridge\'s own late line does not come too)')
    assert.ok(readAsk(dir).askedAt)
    c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y1', 'Yes please')] })
    await until(() => toSelf(c.sock).length >= 3)
    assert.deepEqual(b.calls, ['import'])
    assert.deepEqual(toSelf(c.sock).slice(1), [COPYING, importedText({ ok: true, sites: 3, copied: 12, bankingSkipped: 1 })])
    assert.match(toSelf(c.sock)[2]!, /signed in as you on 3 sites/)
    assert.equal(readAsk(dir).answer, 'yes')
    // a later "yes" is just a word again
    c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y2', 'yes')] })
    await tick(200)
    assert.deepEqual(b.calls, ['import'])
  } finally { await c.bridge.stop() }
  // and never asked again
  const d = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
  try { await tick(200); assert.deepEqual(toSelf(d.sock), []) } finally { await d.bridge.stop() }
})

test('his first message after the ask decides: "no" is answered and nothing is copied; anything else lets the ask go, and a later "yes" is not taken for it', async () => {
  for (const [first, then, said] of [['No thanks', null, ASK_NO], ['what else is new?', 'yes', null]] as const) {
    const dir = oldInstall()
    const b = standIn()
    const a = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
    await a.bridge.stop()
    updatedTo(dir)
    const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
    try {
      await until(() => toSelf(c.sock).length >= 1)
      await tick(50) // the send finishing (the bridge notes what it sent last)
      c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('F1', first)] })
      await tick(150)
      if (then) { c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('F2', then)] }); await tick(150) }
      assert.deepEqual(b.calls, [], `${first}: nothing copied`)
      assert.equal(readAsk(dir).answer, said ? 'no' : 'lapsed')
      if (said) assert.equal(toSelf(c.sock).at(-1), said)
      // his own words still work any time
      c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('F3', 'copy my logins')] })
      await until(() => b.calls.length > 0)
      assert.deepEqual(b.calls, ['import'])
    } finally { await c.bridge.stop() }
  }
})

test('the logins line goes only where it fits: not without Chrome, not with the browser off, not when they are copied already; the rest of the news still goes', async () => {
  for (const [what, b, features] of [
    ['no Chrome on this Mac', standIn({ chrome: false }), {}],
    ['the browser switched off', standIn(), { browser: false }],
  ] as const) {
    const dir = oldInstall({ people: false, ...features })
    const a = await afterUpdate(dir, { browser: b.ctl })
    await a.bridge.stop()
    if ('browser' in features) writeSettings(dir, { ...readSettings(dir), features: { ...readSettings(dir).features, browser: false } })
    updatedTo(dir)
    const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
    try {
      await until(() => toSelf(c.sock).length >= 1)
      await tick(200)
      assert.deepEqual(toSelf(c.sock), [`Updated to 0.7.0. What's new:\n• ${allOnLine()}`], what)
      assert.equal(readAsk(dir).askedAt, undefined, what)
    } finally { await c.bridge.stop() }
  }
  // a 0.6.0 install that already had every part on: only the logins line
  const dir = oldInstall({})
  const b = standIn()
  const a = await afterUpdate(dir, { browser: b.ctl })
  await a.bridge.stop()
  assert.equal(readAllOn(dir)!.tell, false)
  updatedTo(dir)
  const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
  try {
    await until(() => toSelf(c.sock).length >= 1)
    await tick(200)
    assert.deepEqual(toSelf(c.sock), [`Updated to 0.7.0. What's new:\n• ${browserAskLine()}`])
  } finally { await c.bridge.stop() }
})

test('an install that skips 0.7.0 still hears both, once, in one message from the bridge itself', async () => {
  const dir = oldInstall()
  const b = standIn()
  const a = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
  await a.bridge.stop()
  updatedTo(dir, '9.9.9', "Updated to 9.9.9. What's new:\n• A small fix so WhatsApp works every time.")
  const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
  try {
    await until(() => toSelf(c.sock).length >= 2)
    await tick(200)
    assert.deepEqual(toSelf(c.sock), ["Updated to 9.9.9. What's new:\n• A small fix so WhatsApp works every time.", `${allOnLine()}\n\n${browserAskLine()}`])
    c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y1', 'yes')] })
    await until(() => b.calls.length > 0)
    assert.deepEqual(b.calls, ['import'])
  } finally { await c.bridge.stop() }
  const d = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
  try { await tick(200); assert.deepEqual(toSelf(d.sock).filter(t => t !== COPYING && !/^Done/.test(t)), [], 'once') } finally { await d.bridge.stop() }
})

test('a new install is asked at setup, never on WhatsApp', async () => {
  const dir = tmp()
  const b = standIn()
  const c = await startBridge({ dir, deps: { agentTickMs: 0, browser: b.ctl, allOnLineAfterMs: 20 } })
  try { await tick(200); assert.deepEqual(toSelf(c.sock), []); assert.equal(readAsk(dir).askedAt, undefined) } finally { await c.bridge.stop() }
})

test('"copy my logins again" copies; a keychain no or no click is said plainly; "forget my logins" wipes, also with the browser switched off', async () => {
  const denied = standIn({ result: { ok: false, error: 'denied' } })
  const a = await startBridge({ deps: { agentTickMs: 0, browser: denied.ctl } })
  try {
    a.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('C1', 'Copy my logins again')] })
    await until(() => toSelf(a.sock).length >= 2)
    assert.deepEqual(toSelf(a.sock), [COPYING, importedText({ ok: false, error: 'denied' })])
    assert.match(toSelf(a.sock)[1]!, /not allowed, so nothing was copied/)
  } finally { await a.bridge.stop() }
  for (const [error, says] of [['timeout', /10 minutes/], ['signing-in', /Cmd-Q/], ['not-running', /isn't running/]] as const) assert.match(importedText({ ok: false, error }), says)
  const none = standIn({ chrome: false })
  const n = await startBridge({ deps: { agentTickMs: 0, browser: none.ctl } })
  try {
    n.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('C2', 'copy my logins')] })
    await until(() => toSelf(n.sock).length >= 1)
    assert.match(toSelf(n.sock)[0]!, /can't find Chrome's logins/)
    assert.deepEqual(none.calls, [], 'no keychain prompt for nothing')
  } finally { await n.bridge.stop() }
  const off = standIn()
  const o = await startBridge({ deps: { agentTickMs: 0, browser: off.ctl, features: { ...DEFAULTS, features: { ...DEFAULTS.features, browser: false } } } })
  try {
    o.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('C3', 'copy my logins')] })
    await until(() => toSelf(o.sock).length >= 1)
    assert.equal(toSelf(o.sock)[0], BROWSER_OFF)
    o.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('C4', 'Forget my logins')] })
    await until(() => toSelf(o.sock).length >= 2)
    assert.deepEqual(off.calls, ['forget'])
    assert.equal(toSelf(o.sock)[1], forgotText({ ok: true, sites: 3 }))
    assert.match(toSelf(o.sock)[1]!, /forgot every login \(3 sites\)\. Your own Chrome is untouched/)
  } finally { await o.bridge.stop() }
})

test('"sign me in to <site>": the session\'s browser_sign_in opens the window and the bridge tells him; banks and this Mac are refused; nothing with the browser off', async () => {
  const b = standIn()
  const s = await startBridge({ deps: { agentTickMs: 0, browser: b.ctl } })
  try {
    const r = await s.http('POST', '/browser/signin', { url: 'https://www.linkedin.com/login' })
    assert.equal(r.status, 200)
    assert.deepEqual(b.calls, ['signIn https://www.linkedin.com/login'])
    await until(() => toSelf(s.sock).length >= 1)
    assert.match(toSelf(s.sock)[0]!, /^A sign-in window for www\.linkedin\.com is opening on your Mac\. .*Cmd-Q\. It closes by itself in 10 minutes/)
    assert.match(r.body.text, /Do not repeat it/)
    for (const url of ['https://netbanking.hdfcbank.com/', 'http://127.0.0.1:4527/json/version']) assert.equal((await s.http('POST', '/browser/signin', { url })).status, 400, url)
    assert.equal(b.calls.length, 1)
  } finally { await s.bridge.stop() }
  const off = await startBridge({ deps: { agentTickMs: 0, browser: b.ctl, features: { ...DEFAULTS, features: { ...DEFAULTS.features, browser: false } } } })
  try { assert.equal((await off.http('POST', '/browser/signin', { url: 'linkedin.com' })).status, 403) } finally { await off.bridge.stop() }
})

test('a "yes" for a message waiting for his yes is never taken for the logins', async () => {
  // the order in the bridge: a waiting send check reads his answer first; the logins ask only sees what nothing else took
  const src = readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8')
  assert.ok(src.indexOf('outcome = readAnswer(') < src.indexOf('await this.onBridgeWord(ev, raw, prevAt)'))
  assert.match(src, /\|\| waitingChecks\(this\.store\)\.length\) \{ answer\('lapsed'\); return false \}/)
  assert.match(src, /this\.store\.getMeta\('last_self_tag'\) !== Bridge\.ASK_TAG/)
  assert.ok(FEATURE_NAMES.includes('browser'))
})

test('a "yes" meant for something else never copies: the session asked a question since, or he quote-replied to another message; a quote-reply to the ask itself does', async () => {
  for (const [what, act, copies] of [
    ['the session asked something since', async (c: any) => { await c.bridge.sendSelf('Want me to draft a reply to Sam?', undefined, 'msg', false, 'reply') }, false],
    ['a quote-reply to another message', null, false],
    ['a quote-reply to the ask', null, true],
  ] as const) {
    const dir = oldInstall()
    const b = standIn()
    const a = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
    await a.bridge.stop()
    updatedTo(dir)
    const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
    try {
      await until(() => toSelf(c.sock).length >= 1)
      await tick(50)
      if (act) await act(c)
      const askId = readAsk(dir).ids?.[0]
      assert.ok(askId, 'the ask\'s message id is kept')
      const quotedId = what === 'a quote-reply to another message' ? 'SOME-OTHER-MSG' : what === 'a quote-reply to the ask' ? askId : undefined
      c.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Q1', 'yes', quotedId ? { quotedId } : {})] })
      await tick(250)
      assert.deepEqual(b.calls.filter(x => x === 'import'), copies ? ['import'] : [], what)
      assert.equal(readAsk(dir).answer, copies ? 'yes' : 'lapsed', what)
    } finally { await c.bridge.stop() }
  }
})

test('his words answer the ask even before it is put: "forget my logins" first, then the update never asks', async () => {
  const dir = oldInstall()
  const b = standIn()
  const a = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 60_000 })
  try {
    a.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('W1', 'forget my logins')] })
    await until(() => b.calls.includes('forget'))
    assert.equal(readAsk(dir).answer, 'no')
  } finally { await a.bridge.stop() }
  updatedTo(dir)
  const c = await afterUpdate(dir, { browser: b.ctl, allOnLineAfterMs: 50 })
  try {
    await until(() => toSelf(c.sock).length >= 1)
    await tick(200)
    assert.deepEqual(toSelf(c.sock), [`Updated to 0.7.0. What's new:\n• ${allOnLine()}`], 'only the switch-on line')
  } finally { await c.bridge.stop() }
})

test('the browser first, then the keychain: right after an update it may still be getting ready, and he is told', async () => {
  const b = standIn({ running: false })
  const s = await startBridge({ deps: { agentTickMs: 0, browser: b.ctl } })
  try {
    s.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('R1', 'copy my logins')] })
    await until(() => toSelf(s.sock).length >= 3)
    assert.deepEqual(b.calls, ['ready', 'import'])
    assert.equal(toSelf(s.sock)[0], GETTING_READY)
    assert.equal(toSelf(s.sock)[1], COPYING)
  } finally { await s.bridge.stop() }
})

test('"forget my logins" while a copy waits on the keychain stops the copy first: nothing comes back after the wipe', async () => {
  // the real scriptBrowser, with a stand-in browser.ts: the copy waits until it is stopped; the wipe notes when it ran
  const kit = tmp(), state = tmp()
  mkdirSync(join(kit, 'scripts'), { recursive: true })
  writeFileSync(join(kit, 'scripts', 'browser.ts'), `import { appendFileSync } from 'node:fs'
const [cmd] = process.argv.slice(2), log = (w) => appendFileSync(${JSON.stringify(join(state, 'order'))}, w + '\\n')
if (cmd === 'import') {
  log('import started')
  process.on('SIGTERM', () => { log('import stopped'); console.log(JSON.stringify({ ok: false, error: 'cancelled' })); process.exit(9) })
  setInterval(() => {}, 1000)
} else if (cmd === 'wipe') { log('wipe'); console.log(JSON.stringify({ ok: true, sites: 2 })) }
`)
  const ctl = scriptBrowser({ stateDir: state, kitDir: kit, configFile: join(kit, 'config.env') })
  const copy = ctl.importLogins()
  await until(() => existsSync(join(state, 'order')))
  const r = await ctl.forget()
  assert.deepEqual(await copy, { ok: false, error: 'cancelled' })
  assert.deepEqual(r, { ok: true, sites: 2 })
  assert.deepEqual(readFileSync(join(state, 'order'), 'utf8').trim().split('\n'), ['import started', 'import stopped', 'wipe'])
  assert.equal(importedText({ ok: false, error: 'cancelled' }), '', 'he hears the forget, not a failed copy')
})
