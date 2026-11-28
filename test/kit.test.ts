// User stories for what the kit changed from the first user's own assistant: it starts on Sonnet, it uses
// the Claude account its owner saved (or his normal login), it finds his own chat on any Mac, setup writes
// his own paths and generic names, and the 9:00 heads-up is on by default. Each story says what he reads
// or what runs on his Mac.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { detect, stableNode, labels, mcpConfig, parseConfig, plist, renderConfig, sessionConf, sessionSettings } from '../scripts/kit-config.ts'
import { HEADS_UP_LABEL, nextAt, seed } from '../scripts/heads-up.ts'
import { DEFAULTS } from '../src/lib/features.ts'
import { History } from '../src/lib/history.ts'
import { PRODUCT } from '../src/lib/product.ts'
import { APPLE, ME_LID, SELF_JID, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const KIT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }

/** A kit unzipped somewhere on someone's Mac, set up for a home folder that is not the first user's. */
function setUpKit(o: { token?: string } = {}) {
  const kit = join(realpathSync(tmp()), 'assistant-kit')
  const home = join(tmp(), 'pat')
  mkdirSync(join(kit, 'scripts'), { recursive: true })
  mkdirSync(join(kit, 'home'), { recursive: true })
  cpSync(join(KIT, 'scripts', 'run-session.sh'), join(kit, 'scripts', 'run-session.sh'))
  // a stand-in claude: shows what it was started with, and whether a token reached it (never the token)
  const fake = join(kit, 'fake-claude')
  writeFileSync(fake, '#!/bin/sh\necho "ARGV $0 $*"\n[ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] && echo "TOKEN-IN-ENV ${#CLAUDE_CODE_OAUTH_TOKEN}"\n[ -n "$ANTHROPIC_API_KEY" ] && echo "API-KEY-IN-ENV"\npwd\n')
  chmodSync(fake, 0o755)
  const c = detect({ kit, home, whichFn: n => (n === 'claude' ? fake : `/opt/homebrew/bin/${n}`) })
  writeFileSync(join(kit, 'config.env'), renderConfig(c))
  writeFileSync(join(kit, 'home', 'session.conf'), sessionConf(DEFAULTS))
  mkdirSync(c.CLAUDE_WA_STATE, { recursive: true })
  if (o.token) writeFileSync(join(c.CLAUDE_WA_STATE, 'claude-token'), o.token + '\n', { mode: 0o600 })
  return { kit, home, c }
}

test('a fresh kit starts its assistant on Sonnet at medium effort, with permission prompts off and its deny rules, and never puts the token on a command line', () => {
  const token = 'sk-ant-oat01-' + 'Z'.repeat(60)
  const { kit, c } = setUpKit({ token })
  const printed = execFileSync('/bin/zsh', [join(kit, 'scripts', 'run-session.sh'), '--print'], { encoding: 'utf8' })
  assert.match(printed, /--model sonnet --effort medium/)
  assert.match(printed, /--dangerously-skip-permissions/)
  assert.match(printed, new RegExp(`--settings ${join(kit, 'home', 'settings.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(printed, /--dangerously-load-development-channels server:whatsapp/)
  assert.match(printed, /account: token file/)
  assert.ok(!printed.includes('sk-ant'), 'the check never prints the token')
  // and when it really starts: the token is in the environment only, never in the arguments, and no API key
  const ran = execFileSync('/usr/bin/env', ['-i', 'HOME=' + c.KIT_DIR, 'PATH=/usr/bin:/bin', 'ANTHROPIC_API_KEY=sk-should-not-pass', '/bin/zsh', join(kit, 'scripts', 'run-session.sh')], { encoding: 'utf8' })
  assert.match(ran, /^ARGV .*--model sonnet --effort medium/m)
  assert.ok(!/^ARGV .*sk-ant/m.test(ran), 'not in the arguments')
  assert.match(ran, new RegExp(`TOKEN-IN-ENV ${token.length}`), 'the whole token, in the environment')
  assert.doesNotMatch(ran, /API-KEY-IN-ENV/, 'a pay-per-use key is never passed on')
  assert.match(ran, new RegExp(`${join(kit, 'home').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'), 'it runs in the kit\'s home folder (where its rules are)')
})

test('no token saved: the session starts on his normal Claude Code login, and says so', () => {
  const { kit } = setUpKit()
  const printed = execFileSync('/bin/zsh', [join(kit, 'scripts', 'run-session.sh'), '--print'], { encoding: 'utf8' })
  assert.match(printed, /account: Claude Code login/)
  const ran = execFileSync('/usr/bin/env', ['-i', 'PATH=/usr/bin:/bin', 'CLAUDE_CODE_OAUTH_TOKEN=leftover', '/bin/zsh', join(kit, 'scripts', 'run-session.sh')], { encoding: 'utf8' })
  assert.doesNotMatch(ran, /TOKEN-IN-ENV/, 'a stray token from the environment is not used either')
})

test('setup writes his own paths and generic names: nothing points at another person\'s Mac', () => {
  const { kit, home, c } = setUpKit()
  assert.equal(c.KIT_DIR, kit)
  assert.equal(c.CLAUDE_WA_STATE, join(home, `.${PRODUCT.name}`, 'state'))
  assert.deepEqual(labels(c), { bridge: `local.${PRODUCT.name}.bridge`, session: `local.${PRODUCT.name}.session`, history: `local.${PRODUCT.name}.history` })
  assert.deepEqual(parseConfig(renderConfig(c)), c, 'config.env reads back exactly')
  for (const k of ['bridge', 'session', 'history'] as const) {
    const p = plist(k, c)
    assert.match(p, new RegExp(`<string>${labels(c)[k]}</string>`))
    assert.ok(!/\/Users\/(?!someone)/.test(p.replaceAll(kit, '').replaceAll(home, '').replaceAll(homedir(), '')), `${k}: only the folders of whoever ran setup`)
    if (k !== 'history') assert.match(p, new RegExp(`<key>CLAUDE_WA_CLAUDE_BIN</key><string>${c.CLAUDE_BIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`), 'the claude setup found')
  }
  assert.match(plist('history', c), /<string>[^<]*\/bin\/wa-history-copy<\/string><\/array>/, 'the helper starts with no arguments')
  const deny = JSON.parse(sessionSettings(c)).permissions.deny as string[]
  for (const want of ['/session/**)', '/token)', '/claude-token)', '/bridge.sqlite3*)']) assert.ok(deny.some(d => d.startsWith('Read(') && d.endsWith(want)), `the session can't read ${want}`)
  assert.ok(deny.some(d => d.startsWith('Edit(') && d.endsWith('/**)')), 'the session can change nothing in the state folder')
  assert.ok(deny.includes(`Bash(*${PRODUCT.port}*)`), 'nor talk to the bridge\'s port from a shell')
  for (const k of ['bridge', 'session'] as const) assert.match(plist(k, c), /<key>USER<\/key><string>[^<]+<\/string>/, `${k}: the user name, so the keychain login is found`)
  for (const f of ['src/**', 'scripts/**', 'setup.sh', 'config.env', 'home/settings.json', 'home/session.conf', 'home/CLAUDE.md']) {
    assert.ok(deny.includes(`Edit(/${kit}/${f})`), `the session can't change ${f} (what runs it, or its own rules)`)
  }
  assert.ok(!deny.some(d => /home\/topics|roundup-prompt/.test(d)), 'its notebook and the heads-up prompt stay its own to edit')
  assert.ok(deny.includes('Bash(*CLAUDE_CODE_OAUTH_TOKEN*)'))
  assert.equal(JSON.parse(sessionSettings(c)).remoteControlAtStartup, false, 'no Remote Control at the session\'s start')
  assert.doesNotMatch(readFileSync(join(KIT, 'scripts', 'run-session.sh'), 'utf8'), /^\s*export CLAUDE_CODE_SUBPROCESS_ENV_SCRUB/m, 'that switch forces permission prompts back on (measured on 2.1.332)')
  const mcp = JSON.parse(mcpConfig(c)).mcpServers.whatsapp
  assert.deepEqual(mcp.args, [join(kit, 'src', 'channel.ts')])
  assert.equal(mcp.alwaysLoad, true, 'the WhatsApp tools are never hidden behind tool search')
  assert.deepEqual(mcp.env, { CLAUDE_WA_STATE: c.CLAUDE_WA_STATE, CLAUDE_WA_PORT: String(PRODUCT.port) })
})

/** His chats on a Mac where the "Message yourself" chat is stored under his number or under his LID. */
function chatsWithSelf(jid: string, ref: number): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const t = Date.now() / 1000 - APPLE
  db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(ref, 0, 0, 0, 0, t - 30, jid, 'buy milk', 'You', ref * 10)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(ref * 10, 1, 0, ref, null, null, t - 30, null, null, 'SELF-1', 'buy milk')
  db.close()
  return src
}

test('a fresh chat reads his own "Message yourself" chat by asking for "me": found from his own WhatsApp id, whatever its ref on this Mac', async () => {
  for (const [jid, ref] of [[SELF_JID, 9], [`${ME_LID}@lid`, 544]] as const) {
    const dir = tmp()
    const b = await startBridge({ dir, history: new History({ source: chatsWithSelf(jid, ref), workDir: join(dir, 'hc'), maxAgeMs: 0 }) })
    try {
      for (const word of ['me', 'Me', 'message yourself']) {
        const r = await b.http('GET', `/history/read?chat=${encodeURIComponent(word)}&limit=15`)
        assert.equal(r.status, 200, JSON.stringify(r.body))
        assert.equal(r.body.chat.ref, `c${ref}`, `"${word}" finds his chat (stored as ${jid.endsWith('@lid') ? 'LID' : 'number'})`)
        assert.deepEqual(r.body.messages.map((m: any) => m.text), ['buy milk'])
        assert.ok(!JSON.stringify(r.body).includes(jid), 'his own number never reaches the session')
      }
    } finally { await b.bridge.stop() }
  }
  // WhatsApp on this Mac has not stored his own chat yet: a plain answer, not some other chat
  const dir = tmp()
  const b = await startBridge({ dir, history: new History({ source: makeChatStorage(tmp()), workDir: join(dir, 'hc'), maxAgeMs: 0 }) })
  try {
    const r = await b.http('GET', '/history/read?chat=me')
    assert.equal(r.status, 400)
    assert.match(r.body.error, /"Message yourself" chat is not in WhatsApp on this Mac yet/)
  } finally { await b.bridge.stop() }
})

test('the bridge says which Claude account the talker uses, never the token', async () => {
  const b = await startBridge({ deps: { claudeAccount: () => 'token file' } })
  try {
    const h = (await b.http('GET', '/health')).body
    assert.equal(h.claudeAccount, 'token file')
    assert.ok(!JSON.stringify(h).includes('sk-ant'))
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------
// The 9:00 morning heads-up

function http(b: Awaited<ReturnType<typeof startBridge>>) {
  return async (method: string, path: string, body?: unknown) => {
    const r = await b.http(method, path, body)
    if (r.status !== 200) throw new Error(r.body.error)
    return r.body
  }
}

test('setup turns on one daily 9:00 heads-up; running setup again adds nothing, and once he has cancelled it, it stays cancelled', async () => {
  const b = await startBridge({ deps: { timings: FAST } })
  try {
    const at8pm = new Date(2026, 10, 27, 20, 15)
    assert.match(nextAt(9, 0, at8pm), /^2026-11-28T09:00:00[+-]\d\d:\d\d$/, 'tomorrow 9:00 on this Mac\'s clock')
    assert.match(nextAt(9, 0, new Date(2026, 10, 27, 7, 0)), /^2026-11-27T09:00:00/, 'today, if 9:00 is still to come')
    assert.match(await seed(http(b), { stateDir: b.dir }), /^set: every day at 09:00/)
    assert.match(await seed(http(b), { stateDir: b.dir }), /already set up once/)
    const list = (await b.http('GET', '/reminders')).body
    const mine = list.reminders.filter((r: any) => r.label === HEADS_UP_LABEL)
    assert.equal(mine.length, 1)
    assert.equal(mine[0].kind, 'task')
    assert.equal(mine[0].repeat, 'daily')
    assert.equal(new Date(mine[0].dueAt).getHours(), 9)
    assert.match(mine[0].text, /roundup-prompt\.md/)
    // "stop the morning brief": the session cancels it; setup run again does not bring it back
    await b.http('POST', '/reminders', { action: 'cancel', id: mine[0].id })
    assert.match(await seed(http(b), { stateDir: b.dir }), /already set up once/)
    assert.equal((await b.http('GET', '/reminders')).body.reminders.length, 0)
  } finally { await b.bridge.stop() }
})

test('9:00 comes while the assistant is free: it gets the heads-up as a turn of its own, once; nothing is sent to him by the bridge itself', async () => {
  let now = new Date(2026, 10, 28, 8, 59, 30).getTime()
  const s = { turn: false as boolean | null }
  const b = await startBridge({ now: () => now, deps: { timings: FAST, turnRunning: async () => s.turn, interrupt: async () => true, hardStop: async () => true, talk: async () => null } })
  try {
    await seed(http(b), { stateDir: b.dir, now: new Date(now) })
    now += 60_000
    await b.bridge.remindTick()
    await until(() => false, 200)
    const ev = (await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled')
    assert.equal(ev.length, 1)
    assert.equal(ev[0].payload.label, HEADS_UP_LABEL)
    assert.match(ev[0].payload.text, /^Write his morning heads-up[\s\S]*roundup-prompt\.md[\s\S]*repeats daily/)
    assert.equal(b.sock.toSelf().length, 0, 'the session writes the heads-up; the bridge sends him nothing of its own')
    await b.bridge.remindTick()
    await until(() => false, 150)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled').length, 1, 'once')
  } finally { await b.bridge.stop() }
})

test('9:00 comes while the assistant is in the middle of a job: the heads-up waits, is never pushed into the running work, and comes once the turn ends', async () => {
  let now = new Date(2026, 10, 28, 8, 59, 30).getTime()
  const s = { turn: true as boolean | null, interrupts: 0 }
  const b = await startBridge({ now: () => now, deps: { timings: FAST, turnRunning: async () => s.turn, interrupt: async () => { s.interrupts++; return true }, hardStop: async () => true, talk: async () => null } })
  try {
    await seed(http(b), { stateDir: b.dir, now: new Date(now) })
    now += 60_000
    await b.bridge.remindTick()
    now += 10 * 60_000 // long past the cap that would interrupt for one of HIS messages
    await until(() => false, 300)
    assert.equal(s.interrupts, 0, 'never cuts into running work')
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled').length, 0)
    s.turn = false
    await until(() => false, 300)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled').length, 1)
  } finally { await b.bridge.stop() }
})

test('the Mac slept through three mornings while a heads-up was still waiting: one copy waits, never a pile of three', async () => {
  let now = new Date(2026, 10, 28, 8, 59, 30).getTime()
  const s = { turn: true as boolean | null }
  const b = await startBridge({ now: () => now, deps: { timings: FAST, turnRunning: async () => s.turn, interrupt: async () => true, hardStop: async () => true, talk: async () => null } })
  try {
    await seed(http(b), { stateDir: b.dir, now: new Date(now) })
    for (let day = 0; day < 3; day++) { now += 24 * 3600_000; await b.bridge.remindTick() }
    assert.equal(b.bridge.store.heldRows().filter(h => h.kind === 'scheduled').length, 1)
    s.turn = false
    await until(() => false, 300)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled').length, 1)
  } finally { await b.bridge.stop() }
})

test('he says "stop the morning brief": the assistant can find it by its label and cancel it, and no heads-up comes the next morning', async () => {
  let now = new Date(2026, 10, 28, 10, 0).getTime()
  const b = await startBridge({ now: () => now, deps: { timings: FAST, turnRunning: async () => false, interrupt: async () => true, hardStop: async () => true, talk: async () => null } })
  try {
    await seed(http(b), { stateDir: b.dir, now: new Date(now) })
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('H1', 'stop the morning brief', { ts: Math.floor(now / 1000) + 1 })] })
    const reached = async () => (await b.http('GET', '/events?after=0&wait=0')).body.events.some((e: any) => e.kind === 'message')
    for (let i = 0; i < 40 && !(await reached()); i++) await tick(25)
    assert.ok((await b.http('GET', '/events?after=0&wait=0')).body.events.some((e: any) => e.kind === 'message' && e.payload.text === 'stop the morning brief'), 'not a stop word: it reaches the assistant')
    const list = (await b.http('GET', '/reminders')).body
    assert.match(list.text, /morning heads-up/, 'the list names it by its label')
    const id = list.reminders.find((r: any) => r.label === HEADS_UP_LABEL).id
    assert.match((await b.http('POST', '/reminders', { action: 'cancel', id })).body.text, /cancelled #\d+ \(morning heads-up\)/)
    now += 24 * 3600_000
    await b.bridge.remindTick()
    await until(() => false, 200)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled').length, 0)
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------
// What ships

function shipped(dir = KIT): string[] {
  const out: string[] = []
  const skip = new Set(['node_modules', '.git', 'bin', 'launchd', 'state'])
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      // the kit's own .claude (agents' worktrees, gitignored) is never shipped; home/.claude (the helpers) is
      if (skip.has(e.name) || (d === dir && e.name === '.claude')) continue
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(ts|md|sh|c|json)$/.test(e.name) && e.name !== 'package-lock.json' && e.name !== 'npm-shrinkwrap.json' && !['config.env', 'settings.json', 'mcp-whatsapp.json'].includes(e.name) && statSync(p).size < 2_000_000) out.push(p)
    }
  }
  walk(dir)
  return out
}

test('nothing in the kit points at one person\'s Mac or carries a phone number', () => {
  const files = shipped()
  assert.ok(files.length > 30)
  for (const f of files) {
    // a sha256 (64 hex letters, e.g. the privacy scan's pins) can hold a run of digits: not a phone number
    const text = readFileSync(f, 'utf8').replace(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g, '<sha256>')
    const rel = relative(KIT, f)
    // a home folder path of a real user (tests use /Users/someone)
    assert.doesNotMatch(text, /\/Users\/(?!someone\b)[a-z][\w.-]*/, `${rel}: a home folder path`)
    // phone-number shapes: +<country> numbers, and runs of 10-13 digits that are not the made-up 555-01xx range or a group id
    for (const m of text.matchAll(/\+\d{1,3}[\s-]?\d{3,5}[\s-]?\d{3,6}[\s-]?\d{0,6}\b/g)) {
      assert.match(m[0].replace(/\D/g, ''), /^1?5550100/, `${rel}: "${m[0]}" looks like a phone number (made-up ones use the 555-0100 range)`)
    }
    for (const m of text.matchAll(/(?<![\d.])\d{10,13}(?![\d])/g)) {
      const n = m[0]
      const after = text.slice(m.index! + n.length, m.index! + n.length + 6)
      assert.ok(/^1?555010\d+$/.test(n) || /^5550100\d+$/.test(n) || after.startsWith('@g.us') || /^1[6-9]\d{8}$/.test(n) && !after.startsWith('@'), `${rel}: "${n}" looks like a phone number`)
    }
  }
})

test('the node path setup writes survives a Homebrew upgrade (the versioned Cellar folder is replaced by the stable one)', () => {
  assert.equal(stableNode('/opt/homebrew/Cellar/node@24/24.15.0/bin/node', p => p === '/opt/homebrew/opt/node@24/bin/node'), '/opt/homebrew/opt/node@24/bin/node')
  assert.equal(stableNode('/usr/local/Cellar/node/25.1.0/bin/node', p => p === '/usr/local/opt/node/bin/node'), '/usr/local/opt/node/bin/node')
  assert.equal(stableNode('/Users/someone/.nvm/versions/node/v24.1.0/bin/node', () => false), '/Users/someone/.nvm/versions/node/v24.1.0/bin/node')
})

test('a bridge set up by the kit never copies WhatsApp\'s data itself: with no history helper installed, history says how to set it up (no pop-up named "node")', async () => {
  const dir = tmp()
  let copied = 0
  const h = new History({ source: makeChatStorage(tmp()), workDir: join(dir, 'hc'), maxAgeMs: 0, helperSocket: join(dir, 'no-helper.sock'), requireHelper: true, copier: async () => { copied++; return { error: 'x' } } })
  const b = await startBridge({ dir, history: h })
  try {
    const r = await b.http('GET', '/history/chats')
    assert.equal(r.status, 503)
    assert.match(r.body.error, /history helper is not installed[\s\S]* history/)
    assert.equal(copied, 0)
  } finally { await b.bridge.stop() }
})
