import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ClaudeAuth, buildPrompt, childEnv, cleanToken, keychainItem, makePicker, realSpawn, validEmoji, type KeychainItem, type Spawner,
} from '../src/lib/reactpick.ts'
import { SELF_JID, selfMsg, startBridge, tick, tmp } from './helpers.ts'

test('emoji validation: exactly one emoji, trimmed; words, several emoji and ✅ refused', () => {
  for (const ok of ['👀', '👍', '🔍', '✍️', '🧠', '🤍', '🎂', '🧳', '👍🏽', '👨‍👩‍👧', '🇮🇳']) assert.equal(validEmoji(ok), ok, ok)
  assert.equal(validEmoji('  🍜\n'), '🍜')
  for (const bad of ['', '   ', 'ok', '👍 yes', 'Emoji: 👍', '👍👍', '"👍"', '👍.', '1', '1️⃣', '✅', '✔️', '☑️', null, undefined, 'x'.repeat(40)]) {
    assert.equal(validEmoji(bad as any), null, String(bad))
  }
})

test('prompt: voice notes carry the transcript, images without text say so', () => {
  assert.match(buildPrompt({ text: 'yes' }), /Message: yes/)
  assert.match(buildPrompt({ mediaType: 'ptt', transcript: 'kal ka plan' }), /voice note[\s\S]*Transcript: kal ka plan/)
  assert.match(buildPrompt({ mediaType: 'image' }), /image with no text/)
  assert.match(buildPrompt({ mediaType: 'image', text: 'what is this' }), /image with this caption[\s\S]*Message: what is this/)
})

test('picker: success, garbage, non-zero exit, timeout; token only in the child env', async () => {
  const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv; stdin: string; timeoutMs: number }[] = []
  let next: Awaited<ReturnType<Spawner>> = { code: 0, stdout: '🔍\n', timedOut: false }
  const spawn: Spawner = async (cmd, args, o) => { calls.push({ cmd, args, ...o }); return next }
  const fails: string[] = []
  const pick = makePicker({ token: () => 'sk-ant-oat-SECRET', spawn, claudeBin: '/x/claude', timeoutMs: 1234, onFailure: w => fails.push(w) })

  assert.equal(await pick({ text: 'check the invoice' }), '🔍')
  const c = calls[0]!
  assert.equal(c.cmd, '/x/claude')
  assert.equal(c.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat-SECRET')
  assert.equal(c.env.ANTHROPIC_API_KEY, undefined)
  assert.match(c.env.PATH!, /\.local\/bin/)
  assert.ok(!c.args.join(' ').includes('SECRET'), 'token never in argv')
  assert.ok(!c.args.join(' ').includes('check the invoice'), 'message goes on stdin')
  assert.match(c.stdin, /check the invoice/)
  assert.deepEqual(c.args.slice(0, 3), ['-p', '--model', 'haiku'])
  assert.equal(c.timeoutMs, 1234)

  next = { code: 0, stdout: 'I would react with 👍', timedOut: false }
  assert.equal(await pick({ text: 'yes' }), null)
  next = { code: 0, stdout: '✅', timedOut: false }
  assert.equal(await pick({ text: 'done' }), null)
  next = { code: 1, stdout: '', timedOut: false }
  assert.equal(await pick({ text: 'x' }), null)
  next = { code: null, stdout: '', timedOut: true }
  assert.equal(await pick({ text: 'x' }), null)
  assert.deepEqual(fails, ['garbage', 'garbage', 'exit', 'timeout'])

  // no token saved: the call still goes, on his normal Claude Code login (no token in the child's environment at all)
  next = { code: 0, stdout: '👍', timedOut: false }
  const before = process.env.CLAUDE_CODE_OAUTH_TOKEN
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'INHERITED-FROM-SOMEWHERE'
  try {
    const login = makePicker({ token: () => null, spawn, onFailure: w => fails.push(w) })
    assert.equal(await login({ text: 'ok' }), '👍')
    assert.equal(calls.at(-1)!.env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'his login decides, not a stray token')
  } finally { if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = before }
})

test('real spawner kills a child that hangs past the timeout', async () => {
  const t0 = Date.now()
  const r = await realSpawn(process.execPath, ['-e', 'setTimeout(() => console.log("👍"), 10000)'], { env: process.env, stdin: '', timeoutMs: 200, cwd: tmp() })
  assert.equal(r.timedOut, true)
  assert.ok(Date.now() - t0 < 2000)
  const ok = await realSpawn(process.execPath, ['-e', 'process.stdin.on("data", d => process.stdout.write(String(d).trim()))'], { env: process.env, stdin: '🧠', timeoutMs: 5000, cwd: tmp() })
  assert.deepEqual([ok.code, ok.stdout, ok.timedOut], [0, '🧠', false])
})

test('his Claude account: the token he saved with claude setup-token is used; with no token file, his normal Claude Code login', () => {
  const dir = tmp()
  const path = join(dir, 'claude-token')
  let now = 1_000_000
  const logs: any[] = []
  const auth = new ClaudeAuth({ path, now: () => now, ttlMs: 60_000, log: (e, d) => logs.push(d) })
  assert.equal(auth.token(), null, 'no file: his normal login')
  assert.equal(auth.source, 'Claude Code login')
  writeFileSync(path, 'sk-ant-oat01-' + 'A'.repeat(40) + '\n')
  chmodSync(path, 0o644)
  assert.equal(auth.token(), null, 'read at most once a minute')
  now += 61_000
  assert.equal(auth.token(), 'sk-ant-oat01-' + 'A'.repeat(40), 'a token saved later is picked up without a restart')
  assert.equal(auth.source, 'token file')
  assert.equal(statSync(path).mode & 0o777, 0o600, 'the file is made private again')
  assert.equal(childEnv(auth.token()).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-' + 'A'.repeat(40))
  assert.equal(childEnv(auth.token()).ANTHROPIC_API_KEY, undefined, 'never a pay-per-use key')
  writeFileSync(path, 'my password is hunter2')
  now += 61_000
  assert.equal(auth.token(), null, 'something that is not a token is never sent anywhere')
  assert.ok(logs.every(l => !JSON.stringify(l).includes('sk-ant')), 'the log never carries the token')
  assert.equal(cleanToken('  sk-ant-oat01-' + 'b'.repeat(30) + '  '), 'sk-ant-oat01-' + 'b'.repeat(30))
})

test('his Claude account from the keychain: used when there is no token file, read at use, never logged; the token file still wins', () => {
  const dir = tmp()
  const path = join(dir, 'claude-token')
  let now = 1_000_000
  const logs: any[] = []
  const asked: KeychainItem[] = []
  const kc = keychainItem('ccd/test-account', '/tmp/some.keychain-db')!
  assert.deepEqual(kc, { service: 'ccd', account: 'test-account', file: '/tmp/some.keychain-db' })
  assert.equal(keychainItem('no slash'), null)
  assert.equal(keychainItem('a/b; rm -rf /'), null, 'only plain names reach the security command')
  const auth = new ClaudeAuth({ path, now: () => now, log: (e, d) => logs.push(d), keychain: kc, readKeychain: k => { asked.push(k); return 'sk-ant-oat01-' + 'K'.repeat(40) } })
  assert.equal(auth.token(), 'sk-ant-oat01-' + 'K'.repeat(40))
  assert.equal(auth.source, 'keychain')
  assert.equal(asked.length, 1, 'read once, then cached for a minute')
  writeFileSync(path, 'sk-ant-oat01-' + 'F'.repeat(40) + '\n')
  now += 61_000
  assert.equal(auth.token(), 'sk-ant-oat01-' + 'F'.repeat(40), 'a saved token file wins')
  assert.equal(auth.source, 'token file')
  assert.ok(logs.every(l => !JSON.stringify(l).includes('sk-ant')), 'the log never carries the token')
  const none = new ClaudeAuth({ path: join(dir, 'nope'), keychain: kc, readKeychain: () => null })
  assert.equal(none.token(), null, 'an unreadable item = his normal login')
  assert.equal(new ClaudeAuth({ path: join(dir, 'nope') }).token(), null, 'nothing configured (tests run without config) = his normal login')
})

test('bridge: a normal message gets 👀 at once, then the picked emoji; the queue does not wait for the pick', async () => {
  let release!: (e: string) => void
  const asked: any[] = []
  const { bridge, sock, http } = await startBridge({ pickReaction: i => { asked.push(i); return new Promise(r => { release = r }) } })
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('P1', 'can you find the Acme invoice?')] })
    await tick(30)
    const reacts = () => sock.sent.filter(s => s.jid === SELF_JID && s.content.react?.key.id === 'P1').map(s => s.content.react.text)
    assert.deepEqual(reacts(), ['👀'])
    const ev = (await http('GET', '/events?after=0&wait=0')).body.events
    assert.equal(ev.length, 1, 'queued for Claude before the pick returned')
    assert.deepEqual(asked, [{ text: 'can you find the Acme invoice?', mediaType: undefined, transcript: undefined }])
    release('🔍')
    await tick(30)
    assert.deepEqual(reacts(), ['👀', '🔍'])
  } finally { await bridge.stop() }
})

test('bridge: same-as-ack, null and failing picks change nothing; voice notes are picked from the transcript', async () => {
  const answers: (string | null | Error)[] = ['👀', null, new Error('boom'), '🤍']
  const asked: any[] = []
  const { bridge, sock } = await startBridge({ pickReaction: async i => { asked.push(i); const a = answers.shift()!; if (a instanceof Error) throw a; return a } })
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('A1', 'hmm'), selfMsg('A2', 'ok'), selfMsg('A3', 'x')] })
    await tick(40)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('V1', '', { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } } })] })
    await tick(40)
    const r = sock.sent.filter(s => s.content.react).map(s => `${s.content.react.key.id}:${s.content.react.text}`)
    assert.deepEqual(r, ['A1:👀', 'A2:👀', 'A3:👀', 'V1:👀', 'V1:🤍'])
    assert.equal(asked[3].transcript, 'kal ka plan confirm karo')
    assert.equal(asked[3].mediaType, 'ptt')
  } finally { await bridge.stop() }
})

test('bridge: if the session reacts before the pick lands, the pick is dropped', async () => {
  let release!: (e: string) => void
  const { bridge, sock, http } = await startBridge({ pickReaction: () => new Promise(r => { release = r }) })
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('S1', 'build it')] })
    await tick(20)
    assert.equal((await http('POST', '/self/react', { messageId: 'S1', emoji: '✅' })).status, 200)
    release('🧠')
    await tick(30)
    assert.deepEqual(sock.sent.filter(s => s.content.react).map(s => s.content.react.text), ['👀', '✅'])
  } finally { await bridge.stop() }
})

test('bridge: draft approvals and cancels never trigger a pick', async () => {
  let picks = 0
  const { bridge, sock, http } = await startBridge({ pickReaction: async () => { picks++; return '🧠' } })
  try {
    await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('GO', 'go', { ts: Math.floor(Date.now() / 1000) + 2 })] })
    await tick(50)
    await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['again'] }] })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('NO', 'no', { ts: Math.floor(Date.now() / 1000) + 3 })] })
    await tick(50)
    assert.equal(picks, 0)
    assert.deepEqual(sock.sent.filter(s => s.content.react).map(s => s.content.react.text), ['✅', '🗑️'])
  } finally { await bridge.stop() }
})

test('bridge: a "go" that did not send keeps the plain 👀; a "yes" that answers the session\'s question, with nothing waiting, still gets a pick', async () => {
  let picks = 0
  const { bridge, sock, http } = await startBridge({ pickReaction: async () => { picks++; return '👍' } })
  try {
    await http('POST', '/self/send', { text: 'Want me to check Felix?' })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y1', 'yes')] })
    await tick(40)
    assert.equal(picks, 1, 'nothing waiting and he is answering a question: "yes" is ordinary and gets picked')
    await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    await http('POST', '/self/send', { text: 'Also, should I move the 4 pm call?' }) // the session asked something else after the words went up
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('G2', 'go', { ts: Math.floor(Date.now() / 1000) + 2 })] })
    await tick(50)
    assert.equal(sock.toOthers().length, 0)
    assert.equal(picks, 1, 'unsent "go" must not get a picked 👍')
    assert.deepEqual(sock.sent.filter(s => s.content.react).map(s => `${s.content.react.key.id}:${s.content.react.text}`), ['Y1:👀', 'Y1:👍', 'G2:👀'])
  } finally { await bridge.stop() }
})

test('a Claude call started by launchd finds his normal login: the user name is always set (Claude Code looks his login up in the keychain under it)', () => {
  const before = { USER: process.env.USER, LOGNAME: process.env.LOGNAME }
  delete process.env.USER; delete process.env.LOGNAME
  try {
    const env = childEnv(null)
    assert.ok(env.USER && env.USER.length > 0, 'USER is filled in from the user database')
    assert.equal(env.LOGNAME, env.USER)
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'and no token: his own login')
  } finally {
    if (before.USER !== undefined) process.env.USER = before.USER
    if (before.LOGNAME !== undefined) process.env.LOGNAME = before.LOGNAME
  }
})
