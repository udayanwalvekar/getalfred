// The fresh-Mac run B fixes (12 Dec 2026, ~/Handbooks/claude-whatsapp/alfred-sync/fresh-mac/run-B/results.md):
// Vault offered at a sign-in wall (its rules come first, the bridge decides), settings honest about email and Vault on a
// Mac where they can't work, the setup chat's questions hard to skip, and a welcome that promises only what works now.
// Nothing here reaches a real Vault, Gmail, WhatsApp or Mac setting: stand-ins and temp folders only.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, type KitSettings, renderRules } from '../src/lib/features.ts'
import { settingsText, switchedText } from '../src/lib/onboarding.ts'
import { EMAIL_CONNECT, EMAIL_KEEP, EMAIL_NO_CONNECTORS, EMAIL_REAUTH, EMAIL_SWITCH, VAULT_NOT_ADMIN_NOTE, blockedParts, emailBlock, vaultBlock, vaultCant } from '../src/lib/can-work.ts'
import { PRODUCT } from '../src/lib/product.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const REPO = new URL('..', import.meta.url).pathname
const TEMPLATE = readFileSync(join(REPO, 'home', 'CLAUDE.template.md'), 'utf8')
// Vault's how-to, read at a login wall (CLAUDE.md names it; moved there 16 Dec 2026 to keep CLAUDE.md under 40k)
const VAULT_RULES = readFileSync(join(REPO, 'home', 'vault-rules.template.md'), 'utf8')
const off = (...fs: string[]): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, ...Object.fromEntries(fs.map(f => [f, false])) } })
const vault = (o: { installed?: boolean; fits?: boolean | string; admin?: boolean } = {}) => ({
  installed: () => o.installed ?? false,
  fits: () => (o.fits ?? true) === true ? { ok: true as const } : { ok: false as const, why: typeof o.fits === 'string' ? o.fits : 'Vault needs a Mac with a Secure Enclave (a real Apple silicon Mac, not a virtual one)' },
  admin: () => o.admin ?? true,
})
const last = (dir: string, j: Record<string, unknown>) => writeFileSync(join(dir, 'apps-last.json'), JSON.stringify(j))
const apps = (dir: string, a: Record<string, { label: string; status: string }>) =>
  writeFileSync(join(dir, 'apps.json'), JSON.stringify({ scannedAt: new Date().toISOString(), apps: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, { ...v, firstSeen: new Date().toISOString() }])) }))

// ---------------------------------------------------------------------------------------------------- 1. Vault at a sign-in wall

test('1: the rules put Vault\'s call before the sign-in window, every time, and leave the decision to the bridge; without Vault, the window as before', () => {
  const on = renderRules(TEMPLATE, DEFAULTS)
  const browser = on.slice(on.indexOf('## Your browser, signed in as him'), on.indexOf('\n## ', on.indexOf('## Your browser, signed in as him') + 5))
  const first = browser.indexOf('call `vault` cmd offer'), window = browser.indexOf('offer "sign me in to <site>"')
  assert.ok(first > 0 && window > first, 'Vault\'s call comes first, then the window')
  assert.match(browser, /A sign-in page you or a helper reached \(never before trying: his copied logins often get in\)/, 'a helper\'s wall too, and only a real one (the first live run offered before the page was even opened)')
  assert.match(browser, /you call `vault` cmd offer\*\* \(never a helper: it reports the wall to you\)/, 'a helper\'s offer lands before the session\'s own lines, so his yes would no longer be to Vault (third live run)')
  assert.match(browser, /before a word to him about it, every time, also after a no/, 'the second live run skipped the call after his no')
  assert.match(browser, /is the bridge's call, not yours/)
  assert.match(browser, /the window below only when it says so/)
  // the old wording let the session skip it ("not offered now": it read that as its own choice)
  assert.doesNotMatch(on, /Offer the window when Vault can't help/)
  // Vault's own section says the same call, with what to pass, and stands without the browser
  const noBrowser = renderRules(TEMPLATE, off('browser'))
  assert.match(noBrowser, /At a login wall, a one-time code, or anything about Vault: read `vault-rules\.md` in this folder first/)
  assert.match(renderRules(VAULT_RULES, off('browser')), /\*\*A login wall\*\* \(no signed-in session for that site, browser or not\): `vault` cmd offer first \(url, reason login, job = his ask in a few words\), from your own turn/)
  assert.doesNotMatch(noBrowser, /A sign-in page you or a helper reached/, 'the browser bullet is not there without the browser')
  // Vault off: not a word about it, and the window is the way
  const noVault = renderRules(TEMPLATE, off('vault'))
  assert.doesNotMatch(noVault, /vault/i)
  assert.match(noVault, /- A site wants a sign-in: the window\.\n- The window: offer "sign me in to <site>", then call `browser_sign_in`/)
  assert.doesNotMatch(on, /A site wants a sign-in: the window/, 'with Vault on, the window only on the bridge\'s answer')
})

test('1: the bridge answers that call on every Mac: an offer where Vault can run, nothing said where it can\'t (the window instead)', async () => {
  for (const [name, v, said] of [
    ['a Mac that can run it', vault(), true],
    ['a virtual Mac (no Secure Enclave)', vault({ fits: false }), false],
    ['no Chrome', vault({ fits: 'Vault needs Google Chrome in Applications (its own browser is a copy of it)' }), false],
    ['not an administrator', vault({ admin: false }), false],
  ] as const) {
    const dir = tmp()
    const b = await startBridge({ dir, deps: { vault: { ...v, atMac: () => true, send: async () => ({}), openInstaller: async () => ({ ok: true }), openUninstaller: async () => ({ ok: true }) }, browser: { available: () => true } as any } })
    try {
      const before = b.sock.toSelf().length
      const r = await b.http('POST', '/vault', { cmd: 'offer', url: 'https://www.amazon.in/ap/signin', reason: 'login', job: 'check my recent orders' })
      assert.equal(r.status, 200, name)
      const text = r.body.text as string
      await tick(50)
      const sent = b.sock.toSelf().slice(before).map((m: any) => String(m.content.text))
      if (said) {
        assert.equal(sent.length, 1, name)
        assert.match(sent[0]!, /www\.amazon\.in wants me to sign in\. I can remember this sign-in so I do it by myself next time, with Vault/)
        assert.match(text, /He was just offered Vault/)
      } else {
        assert.equal(sent.length, 0, `${name}: nothing said to him`)
        assert.match(text, /no offer\. Offer "sign me in to www\.amazon\.in" \(a window on his Mac\) instead\./, name)
      }
    } finally { await b.bridge.stop() }
  }
})

// ---------------------------------------------------------------------------------------------------- 2. settings, honest

test('2: email can\'t work on a sign-in that loads no connectors, or a login with no Gmail it may use; each with its one line', () => {
  const dir = tmp()
  assert.equal(emailBlock(dir), null, 'a login never scanned yet: not known, so not blocked')
  writeFileSync(join(dir, 'claude-token'), 'x')
  assert.equal(emailBlock(dir), EMAIL_SWITCH(), 'a saved token (setup\'s "Claude can\'t be reached from the background")')
  assert.match(EMAIL_SWITCH(), new RegExp(`switch ${PRODUCT.title} to my Claude login\\.$`))
  last(dir, { source: 'token', ok: false })
  assert.equal(emailBlock(dir), EMAIL_SWITCH())
  const ccd = tmp()
  last(ccd, { source: 'ccd', ok: false })
  assert.equal(emailBlock(ccd), EMAIL_NO_CONNECTORS, 'ccd\'s accounts: never "switch to my Claude login"')
  assert.doesNotMatch(EMAIL_NO_CONNECTORS, /switch/)
  const login = tmp()
  last(login, { source: 'login', ok: true })
  apps(login, {})
  assert.equal(emailBlock(login), EMAIL_CONNECT)
  apps(login, { 'claude.ai Gmail': { label: 'Gmail', status: 'connected' } })
  assert.equal(emailBlock(login), null, 'Gmail there and kept (a personal app: kept by default)')
  writeFileSync(join(login, 'apps-choice.json'), JSON.stringify({ 'claude.ai Gmail': 'off' }))
  assert.equal(emailBlock(login), EMAIL_KEEP())
  writeFileSync(join(login, 'apps-choice.json'), '{}')
  apps(login, { 'claude.ai Gmail': { label: 'Gmail', status: 'needs auth' } })
  assert.equal(emailBlock(login), EMAIL_REAUTH)
  last(login, { source: 'login', ok: false })
  assert.equal(emailBlock(login), null, 'a failed scan says nothing about Gmail')
  assert.equal(emailBlock(login, { kind: 'token' }), EMAIL_NO_CONNECTORS, 'the caller\'s own word on the sign-in wins')
})

test('2: Vault can\'t work where it can\'t go (no Secure Enclave, no Chrome, Intel, older macOS) or for a non-administrator; in already = it works', () => {
  assert.equal(vaultBlock(undefined), null)
  assert.equal(vaultBlock(vault()), null)
  assert.equal(vaultBlock(vault({ installed: true, fits: false })), null, 'in already')
  assert.equal(vaultBlock(vault({ fits: false })), 'Saved passwords (Vault): Vault needs a Mac with a Secure Enclave (a real Apple silicon Mac, not a virtual one), so it can\'t go on this Mac.')
  assert.equal(vaultBlock(vault({ fits: 'Vault needs Google Chrome in Applications (its own browser is a copy of it)' })), vaultCant('Vault needs Google Chrome in Applications (its own browser is a copy of it)'))
  assert.equal(vaultBlock(vault({ admin: false })), VAULT_NOT_ADMIN_NOTE)
  assert.equal(VAULT_NOT_ADMIN_NOTE, 'Saved passwords (Vault): Vault needs an administrator\'s Mac password to install, and your Mac account isn\'t an administrator.')
  // only for parts that are on
  const dir = tmp(); writeFileSync(join(dir, 'claude-token'), 'x')
  // (the phone alert if WhatsApp drops waits for its one step on the phone until he asks for it: src/lib/phonealert.ts)
  assert.deepEqual(Object.keys(blockedParts(DEFAULTS, { stateDir: dir, vault: vault({ fits: false }) })).sort(), ['email', 'phoneAlert', 'vault'])
  assert.deepEqual(blockedParts(off('email', 'vault', 'phoneAlert'), { stateDir: dir, vault: vault({ fits: false }) }), {})
})

test('2: "settings" shows them ⬜ with the label words kept, and the one line each; the switch line says it too', () => {
  const blocked = { email: EMAIL_SWITCH(), vault: vaultCant('Vault needs a Mac with a Secure Enclave (a real Apple silicon Mac, not a virtual one)') }
  const t = settingsText(DEFAULTS, undefined, { historyReady: true, blocked })
  assert.match(t, /• ⬜ Read and send email\n/)
  assert.match(t, /• ⬜ Saved passwords \(Vault\)\n/)
  assert.ok(t.includes(blocked.email) && t.includes(blocked.vault))
  assert.match(settingsText(DEFAULTS, undefined, { historyReady: true }), /• ✅ Read and send email\n[\s\S]*• ✅ Saved passwords \(Vault\)\n/, 'nothing blocked: as before')
  assert.equal(switchedText('vault', true, off('vault'), DEFAULTS, { product: 'x', blocked }), `Saved passwords (Vault) is on. ${blocked.vault}`)
  assert.equal(switchedText('vault', false, DEFAULTS, off('vault'), { product: 'x', blocked }), 'Saved passwords (Vault) is off.')
})

test('2: on the bridge, "settings" on a token sign-in and a Mac that can\'t run Vault (fresh-Mac run B)', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'claude-token'), 'sk-ant-made-up')
  last(dir, { source: 'token', ok: false })
  const b = await startBridge({ dir, deps: { vault: { ...vault({ fits: false }), atMac: () => true, send: async () => ({}), openInstaller: async () => ({ ok: true }), openUninstaller: async () => ({ ok: true }) } } })
  try {
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('S1', 'settings')] })
    await until(() => b.sock.toSelf().some((m: any) => /Here's what's on/.test(String(m.content.text))))
    const t = String(b.sock.toSelf().find((m: any) => /Here's what's on/.test(String(m.content.text)))!.content.text)
    assert.match(t, /• ⬜ Read and send email\n/)
    assert.match(t, /• ⬜ Saved passwords \(Vault\)\n/)
    assert.ok(t.includes(EMAIL_SWITCH()), 'what would make email work')
    assert.ok(t.includes('Vault needs a Mac with a Secure Enclave'), 'and why Vault can\'t')
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- 3. the local network

test('3: Alfred\'s Chrome is started with nothing that looks on the local network (macOS asks in node\'s name otherwise)', async () => {
  const { chromeArgs, NO_LOCAL_NETWORK } = await import('../src/lib/agent-chrome.ts')
  assert.deepEqual(NO_LOCAL_NETWORK, ['--disable-features=MediaRouter,WebRtcHideLocalIpsWithMdns', '--webrtc-ip-handling-policy=default_public_interface_only'])
  for (const mode of ['hidden', 'window', 'login'] as const) {
    const a = chromeArgs({ profile: '/p', mode, port: 4527 })
    for (const f of NO_LOCAL_NETWORK) assert.ok(a.includes(f), `${mode}: ${f}`)
  }
  // and the one line, should a Mac still ask
  assert.match(readFileSync(join(REPO, 'SETUP.md'), 'utf8'), /If your Mac ever asks whether "node" may find devices on your local network, click Don't Allow\. Alfred doesn't need\n  that\./)
})

// ---------------------------------------------------------------------------------------------------- 4. setup and the welcome

test('4: SETUP.md: the questions come one at a time, in order, and are never "optional steps"; the sign-in detour finishes the whole setup', () => {
  const page = readFileSync(join(REPO, 'SETUP.md'), 'utf8')
  const at = (t: string) => { const i = page.indexOf(t); assert.ok(i >= 0, `SETUP.md says: ${t}`); return i }
  at('These are questions you ask,\n   not a list of "optional steps" to mention. The setup is done only when each was asked.')
  const rule = at('Then the questions, in this order, each in its own message, waiting for the answer before the next')
  assert.ok(rule > at('## 8. Check it works') && rule < at('Then the apps from their Claude account'), 'said before the first question')
  at('never "tell me if you want any of them"')
  at('Ask, don\'t report: "old chats are off for now" is not the offer.')
  // the order the rule names is the order on the page
  assert.ok(at('Then the apps from their Claude account') < at('Then their Desktop, Documents and Downloads') && at('Then their Desktop, Documents and Downloads') < at('Then offer to keep it awake') && at('Then offer to keep it awake') < at('## 9. Old chats') && at('## 9. Old chats') < at('## 10. Their Chrome logins'))
  // after the token step: the whole setup again (repair), never link or start alone, then steps 7 to 10
  const detour = page.slice(at('## Claude can\'t be reached from the background'), at('## Switch Alfred to the Claude login'))
  assert.match(detour, /`nohup ~\/\.alfred\/current\/bin\/cli repair > "\$\{TMPDIR:-\/tmp\}\/alfred-setup\.log" 2>&1 &`/)
  assert.match(detour, /Never `link` or `start` instead: they skip the rest of the setup\. Wait as in step 7\./)
  // the yes stays out of the repair line (npm.test.ts: a repair never turns prompts off by itself); start carries it,
  // only after the repair says it is set up but not started
  assert.match(detour, /If it says it is set up but not\n  started, their yes from step 4 stands: `ALFRED_ACCEPT_PROMPTS_OFF=1 ~\/\.alfred\/current\/bin\/cli start`\n  Then steps 8 to 10/)
  // the setup's own error line says the same
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  assert.match(cli, /Then finish the setup as that section of SETUP\.md says \(a repair in the background, never link or start instead: they skip the rest\), then its steps 8 to 10\./)
  // and the setup's last line names the questions still to ask (no terminal: the chat reads it in step 7)
  assert.match(cli, /setup_asks\(\) \{[\s\S]*Next, for the chat setting this up \(SETUP\.md steps 8 to 10\): ask each, one question at a time/)
  const fin = cli.slice(cli.indexOf('finish_screen() {'), cli.indexOf('\n}\n', cli.indexOf('finish_screen() {')))
  assert.match(fin, /say "To see how it is, link WhatsApp again or remove it: \$ME again"\n    \[\[ -n \$next \]\] && say "\$next"\n    return 0/, 'last, so the chat\'s tail of the log shows it')
})

// ---------------------------------------------------------------------------------------------------- the stand-in itself

test('every program file parses (main\'s scripts/sim.ts lost a "}" in the lane merges, so no stand-in run could start)', async () => {
  const { stripTypeScriptTypes } = await import('node:module') as any
  const { readdirSync } = await import('node:fs')
  const bad: string[] = []
  for (const d of ['scripts', 'src', 'src/lib']) {
    for (const f of readdirSync(join(REPO, d)).filter(x => x.endsWith('.ts'))) {
      try { stripTypeScriptTypes(readFileSync(join(REPO, d, f), 'utf8')) } catch (e) { bad.push(`${d}/${f}: ${String((e as Error).message).split('\n')[0]}`) }
    }
  }
  assert.deepEqual(bad, [])
})

// ---------------------------------------------------------------------------------------------------- after the fresh review

test('review: the closing line, run for real under pipe_fail: old chats that are readable are not asked again; WhatsApp for Mac missing is; Chrome logins once answered are not', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdirSync, chmodSync } = await import('node:fs')
  const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
  const fn = (name: string) => { const i = cli.indexOf(`${name}() {`); assert.ok(i >= 0, name); const one = cli.indexOf('\n', i); return /\}\s*$/.test(cli.slice(i, one)) ? cli.slice(i, one) : cli.slice(i, cli.indexOf('\n}\n', i) + 2) }
  const app = tmp(), wa = join(tmp(), 'WhatsApp.app')
  mkdirSync(join(app, 'current', 'scripts'), { recursive: true }); mkdirSync(wa)
  // the helper's status as it prints it with WhatsApp for Mac closed: the line, a pause, then more lines (grep -q has gone)
  writeFileSync(join(app, 'current', 'scripts', 'history-helper.sh'), 'print "helper running (pid 1). Full Disk Access: ON"\nsleep 0.2\nfor i in {1..2000}; do print "NOTE: WhatsApp for Mac is closed"; done\n')
  chmodSync(join(app, 'current', 'scripts', 'history-helper.sh'), 0o755)
  const run = (o: { wa: string; browser?: string }) => execFileSync('/bin/zsh', ['-c', [
    'setopt pipe_fail extended_glob', `APP=${app}`, `WHATSAPP_APP=${o.wa}`,
    'files_ok() { return 1 }', 'awake_on() { return 0 }', `browser_in_use() { return ${o.browser ? 0 : 1} }`, `kit() { print -r -- '${o.browser ?? ''}' }`,
    fn('history_readable'), fn('setup_asks'), 'setup_asks',
  ].join('\n')], { encoding: 'utf8' }).trim()
  for (let i = 0; i < 3; i++) assert.equal(run({ wa }), 'Next, for the chat setting this up (SETUP.md steps 8 to 10): ask each, one question at a time, and wait for each answer: their Desktop, Documents and Downloads.')
  assert.match(run({ wa: join(tmp(), 'none') }), /getting WhatsApp for Mac, for old chats\.$/)
  assert.match(run({ wa, browser: '{"chromeLogins":true,"imported":false,"asked":null}' }), /their Chrome logins\.$/)
  assert.doesNotMatch(run({ wa, browser: '{"chromeLogins":true,"imported":false,"asked":"no"}' }), /Chrome/, 'he said no already')
  // the other two places that read it the same way
  assert.doesNotMatch(cli, /history-helper\.sh status 2>\/dev\/null \| grep -q/)
  // and the line is worked out before "Done." is printed (the chat's wait stops at "Done.")
  const fin = cli.slice(cli.indexOf('finish_screen() {'), cli.indexOf('\n}\n', cli.indexOf('finish_screen() {')))
  assert.ok(fin.indexOf('next=$(setup_asks)') > 0 && fin.indexOf('next=$(setup_asks)') < fin.indexOf('say "Done. Now:'))
})

test('review: asked again while his answer to the offer is pending, or right after his no: nothing more is said; another site later gets the window', async () => {
  const dir = tmp()
  const b = await startBridge({ dir, deps: { vault: { ...vault(), atMac: () => true, send: async () => ({}), openInstaller: async () => ({ ok: true }), openUninstaller: async () => ({ ok: true }) }, browser: { available: () => true } as any } })
  const offer = (url: string) => b.http('POST', '/vault', { cmd: 'offer', url, reason: 'login', job: 'check my orders' })
  try {
    assert.match((await offer('https://www.amazon.in/ap/signin')).body.text, /He was just offered Vault/)
    const n = b.sock.toSelf().length
    assert.match((await offer('https://www.amazon.in/ap/signin')).body.text, /hasn't answered yet: say nothing about this sign-in now/)
    assert.equal(b.sock.toSelf().length, n, 'not offered twice')
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('N1', 'no')] })
    await until(() => b.sock.toSelf().some((m: any) => /OK, no Vault/.test(String(m.content.text))))
    assert.match((await offer('https://www.amazon.in/ap/signin')).body.text, /He said no to Vault just now and was told how to say "sign me in to www\.amazon\.in": say nothing more/)
    assert.match((await offer('https://www.linkedin.com/login')).body.text, /not again for 30 days[\s\S]*Offer "sign me in to www\.linkedin\.com"/)
  } finally { await b.bridge.stop() }
})

test('review: Vault is in but can\'t sign in there (no saved login): the window is the other way, said by the bridge', async () => {
  const dir = tmp()
  const tabs = new Map<number, string>()
  const v = { ...vault({ installed: true }), atMac: () => true, openInstaller: async () => ({ ok: true }), openUninstaller: async () => ({ ok: true }),
    send: async (req: any) => req.cmd === 'open' ? (tabs.set(1, req.url), { tab: 1, url: req.url })
      : req.cmd === 'tabs' ? { tabs: [...tabs].map(([tab, url]) => ({ tab, url })) }
        : req.cmd === 'login' ? { result: 'no_login', origin: 'https://app.northwind.example' } : {} }
  const b = await startBridge({ dir, deps: { vault: v as any, browser: { available: () => true } as any } })
  try {
    await b.http('POST', '/vault', { cmd: 'open', url: 'https://app.northwind.example/login' })
    const r = await b.http('POST', '/vault', { cmd: 'login', tab: '1' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.match(r.body.text, /"no_login"[\s\S]*offer "sign me in to app\.northwind\.example" \(a window on his Mac\) as the other way/)
  } finally { await b.bridge.stop() }
})

test('review: a claude.ai login whose account lists no connector at all: email needs Gmail connected; one that saw Gmail before stays unknown', () => {
  const dir = tmp()
  last(dir, { source: 'login', ok: false, why: 'no claude.ai connector listed' })
  assert.equal(emailBlock(dir), EMAIL_CONNECT)
  apps(dir, { 'claude.ai Gmail': { label: 'Gmail', status: 'not seen now' } })
  assert.equal(emailBlock(dir), null, 'claude.ai\'s list may just not have loaded this time')
  last(dir, { source: 'login', ok: false, why: 'timed out' })
  assert.equal(emailBlock(tmp()), null)
})
