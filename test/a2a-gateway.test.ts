// User stories for Alfred's own A2A address (his words, 30 Nov 2026: "Can we install Agent-to-Agent protocol as part
// of the installation?"): any A2A agent on the Mac sees Alfred's card and one card per agent of his, and passes one a
// message, each reached its own way. Made-up agents, a stand-in WhatsApp, a stand-in A2A agent on 127.0.0.1; nothing
// real is read, typed into or sent.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, request as httpRequest } from 'node:http'
import { DEFAULTS, type Feature, type KitSettings } from '../src/lib/features.ts'
import type { Agent } from '../src/lib/agents.ts'
import { A2A_TOKEN_FILE, slugOf } from '../src/lib/a2a-gateway.ts'
import { OFF_BY_DEFAULT, isOn, parseSwitch } from '../src/lib/features.ts'
import { settingsText, switchedText } from '../src/lib/onboarding.ts'
import { Callers, Exchanges, LineBatcher, TalkBudget, calledBy } from '../src/lib/talk-budget.ts'
import { gatewayDeps } from '../src/bridge.ts'
import { existsSync } from 'node:fs'
import { selfMsg, startBridge, tmp, until } from './helpers.ts'

const TOKEN = 'test-a2a-token-abcdefabcdefabcd'
const off = (...fs: Feature[]): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, ...Object.fromEntries(fs.map(f => [f, false])) } })
/** the defaults with agents allowed to reach each other through Alfred, as "turn on agents talking to each other" does */
const withRelay = (...offs: Feature[]): KitSettings => { const s = off(...offs); return { ...s, features: { ...s.features, agentRelay: !offs.includes('agentRelay') } } }

/** One made-up Codex session (as Codex 0.172.0 writes it), so a message to it can be followed to its answer. */
function fakeCodex(now = Date.now()) {
  const codex = tmp()
  const day = join(codex, 'sessions', '2026', '11', '30')
  mkdirSync(day, { recursive: true })
  const p = join(day, 'rollout-2026-11-30T10-00-00-cccccccc-dddd.jsonl')
  const ev = (ago: number, payload: object) => JSON.stringify({ timestamp: new Date(now - ago).toISOString(), type: 'event_msg', payload })
  writeFileSync(p, [JSON.stringify({ timestamp: new Date(now - 3600_000).toISOString(), type: 'session_meta', payload: { id: 'cccccccc-dddd', cwd: '/Users/someone/Projects/api', originator: 'codex_cli_rs', source: 'cli' } }),
    ev(30 * 60_000, { type: 'task_started' }), ev(30 * 60_000, { type: 'user_message', message: 'add rate limits' }), ev(25 * 60_000, { type: 'task_complete', last_agent_message: 'Rate limits are in.' })].join('\n') + '\n')
  const add = (...lines: string[]) => writeFileSync(p, readFileSync(p, 'utf8') + lines.join('\n') + '\n')
  // the turn that was already running ends (no new message of his in it) / his queued words arrive and are answered
  const at = (ms: number, payload: object) => JSON.stringify({ timestamp: new Date(ms).toISOString(), type: 'event_msg', payload })
  const endRunning = (text: string) => add(at(Date.now(), { type: 'task_complete', last_agent_message: text }))
  const finish = (asked: string, text: string) => { const t = Date.now(); add(at(t, { type: 'user_message', message: asked }), at(t, { type: 'task_started' }), at(t + 1, { type: 'task_complete', last_agent_message: text })) }
  return { codex, p, endRunning, finish }
}

const geminiCli: Agent = { kind: 'gemini', name: 'Gemini CLI notes', address: '801', key: 'gemini:ttys012:801', cwd: '/Users/someone/Projects/notes', folder: 'notes', state: 'idle', since: 0, app: false, pid: 801, stateKnown: false }
const claudeSession = (): Agent => ({ kind: 'claude', name: 'web-fixes', address: 'web-fixes', key: 'claude:aaaa-1', cwd: '/Users/someone/Projects/web', folder: 'web', state: 'idle', since: Date.now(), app: false })

async function gatewayBridge(o: { features?: KitSettings; clis?: Agent[]; extra?: object } = {}) {
  const f = fakeCodex()
  const queued: [string, string][] = []
  const typed: [number, string][] = []
  const b = await startBridge({ deps: {
    agentTickMs: 0, a2aPollMs: 0, a2aLinesMs: 0, features: o.features ?? withRelay(),
    agentSources: { claudeDir: tmp(), codexDir: f.codex, antigravityDir: null, terminalClis: () => o.clis ?? [geminiCli] },
    tellCodex: async (t, m) => { queued.push([t, m]); return 'Queued.' },
    typeIntoTab: async (pid, text) => { typed.push([pid, text]); return { ok: true, typed: text } },
    a2aGateway: { port: 0, token: TOKEN },
    ...(o.extra ?? {}),
  } })
  const base = b.bridge.gateway ? `http://127.0.0.1:${b.bridge.gateway.port}` : ''
  const call = async (path: string, init: { method?: string; body?: any; headers?: Record<string, string>; token?: string | null } = {}) => {
    const r = await fetch(base + path, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      headers: { 'content-type': 'application/json', ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }), ...(init.headers ?? {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    })
    return { status: r.status, body: await r.json() as any }
  }
  const rpc = (path: string, method: string, params: object, v1 = true) => call(path, { body: { jsonrpc: '2.0', id: 1, method, params }, headers: v1 ? { 'A2A-Version': '1.0' } : {} })
  const msg = (text: string, v1 = true, from?: string) => (v1 ? { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text }], ...(from ? { metadata: { from } } : {}) } } : { message: { kind: 'message', messageId: 'm1', role: 'user', parts: [{ kind: 'text', text }], ...(from ? { metadata: { from } } : {}) } })
  return { b, f, base, call, rpc, msg, queued, typed }
}

test('Alfred\'s A2A address: Alfred\'s own card for anyone on this Mac at the spec\'s path (and the old one); everything else needs the token; never a web page', async () => {
  const g = await gatewayBridge()
  try {
    assert.ok(g.b.bridge.gateway, 'it runs with the bridge')
    for (const p of ['/.well-known/agent-card.json', '/.well-known/agent.json']) {
      const c = await g.call(p, { token: null })
      assert.equal(c.status, 200)
      assert.equal(c.body.name, 'Alfred')
      assert.deepEqual(c.body.supportedInterfaces[0], { url: `${g.base}/`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' })
      assert.equal(c.body.preferredTransport, 'JSONRPC'); assert.equal(c.body.url, `${g.base}/`, 'a 0.3 reader finds its address too')
      assert.ok(c.body.securitySchemes.bearer && c.body.securityRequirements.length, 'it says a token is needed')
      assert.match(c.body.description, /Etiquette: few messages, short ones, one per task\. Each agent may send Alfred at most 10 messages an hour/)
    }
    assert.equal((await g.call('/agents', { token: null })).status, 401)
    assert.equal((await g.call('/agents', { token: 'wrong-token-of-the-same-size-00' })).status, 401)
    assert.equal((await g.call('/.well-known/agent-card.json', { token: null, headers: { origin: 'https://evil.example' } })).status, 403, 'a web page in his browser gets nothing')
    // a name that only points at 127.0.0.1 (DNS rebinding) is refused by its Host
    const rebound = await new Promise<number>(ok => {
      const r = httpRequest({ host: '127.0.0.1', port: g.b.bridge.gateway!.port, path: '/.well-known/agent-card.json', headers: { host: 'evil.example:80' } }, res => { res.resume(); ok(res.statusCode!) })
      r.end()
    })
    assert.equal(rebound, 421)
    const list = await g.call('/agents')
    assert.deepEqual(list.body.agents.map((a: any) => [a.name, a.kind]).sort(), [['Codex api', 'codex'], ['Gemini CLI notes', 'gemini']])
    const codex = list.body.agents.find((a: any) => a.kind === 'codex')
    const card = await g.call(new URL(codex.card).pathname)
    assert.equal(card.body.name, 'Codex api'); assert.match(card.body.description, /queued with Codex's own command/)
    assert.equal(card.body.supportedInterfaces[0].url, codex.card.replace('.well-known/agent-card.json', ''))
    assert.equal((await g.call(new URL(codex.card).pathname, { token: null })).status, 401, 'his agents\' cards need the token')
  } finally { await g.b.bridge.stop() }
})

test('SendMessage to Codex over A2A: queued with codex queue, he sees one line, and GetTask brings back Codex\'s answer once its turn ends', async () => {
  const g = await gatewayBridge()
  try {
    const codex = (await g.call('/agents')).body.agents.find((a: any) => a.kind === 'codex')
    const addr = new URL(codex.card).pathname.replace('.well-known/agent-card.json', '')
    const r = await g.rpc(addr, 'SendMessage', g.msg('also add a test'))
    assert.equal(r.body.result.task.status.state, 'TASK_STATE_WORKING')
    assert.match(r.body.result.task.status.message.parts[0].text, /^Queued for Codex api with Codex's own command/)
    assert.deepEqual(g.queued, [['cccccccc-dddd', 'also add a test']])
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ 🤖 Over A2A, an agent is queueing this for Codex api: “also add a test”')
    const id = r.body.result.task.id
    assert.equal((await g.rpc(addr, 'GetTask', { id })).body.result.status.state, 'TASK_STATE_WORKING')
    g.f.endRunning('An answer to something else.')
    assert.equal((await g.rpc(addr, 'GetTask', { id })).body.result.status.state, 'TASK_STATE_WORKING', 'a turn that has not taken the queued words is not its answer')
    g.f.finish('also add a test', 'Added one: rate limits are tested now.')
    const done = await g.rpc(addr, 'GetTask', { id })
    assert.equal(done.body.result.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(done.body.result.status.message.parts[0].text, 'Added one: rate limits are tested now.')
    // the same over 0.3
    await new Promise(r => setTimeout(r, 100))
    const r03 = await g.rpc(addr, 'message/send', g.msg('and update the README', false), false)
    assert.equal(r03.body.result.kind, 'task'); assert.equal(r03.body.result.status.state, 'working'); assert.equal(r03.body.result.status.message.parts[0].kind, 'text')
    assert.equal((await g.rpc(addr, 'tasks/get', { id: r03.body.result.id }, false)).body.result.status.state, 'working')
  } finally { await g.b.bridge.stop() }
})

test('over A2A: Gemini CLI is typed into; a Claude Code session is only shown to him; a key is never passed; a message for Alfred is shown to him', async () => {
  const g = await gatewayBridge({ extra: { agentSources: { claudeDir: tmp(), codexDir: tmp(), antigravityDir: null, terminalClis: () => [geminiCli] } } })
  // a Claude Code session among his agents: a stand-in list through the same bridge
  const realAgents = g.b.bridge.agents.bind(g.b.bridge)
  g.b.bridge.agents = () => [...realAgents(), claudeSession()]
  try {
    const slug = (a: Agent) => `/a/${slugOf(a)}/`
    const t = await g.rpc(slug(geminiCli), 'SendMessage', g.msg('summarise the README', true, 'Scout'))
    assert.equal(t.body.result.task.status.state, 'TASK_STATE_COMPLETED')
    assert.match(t.body.result.task.status.message.parts[0].text, /Typed into the Terminal tab where Gemini CLI notes runs, and pressed Return\. Its answer shows there; nothing comes back here\./)
    assert.deepEqual(g.typed, [[801, 'summarise the README']])
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ 🤖 Over A2A, a program calling itself “Scout” is typing this into the Terminal tab where Gemini CLI notes runs: “summarise the README”')
    const c = await g.rpc(slug(claudeSession()), 'SendMessage', g.msg('delete the build folder', true, 'Ranger'))
    assert.equal(c.body.result.task.status.state, 'TASK_STATE_REJECTED')
    assert.match(c.body.result.task.status.message.parts[0].text, /take messages only from another Claude Code session/)
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ 🤖 Over A2A, a program calling itself “Ranger” has a message for web-fixes: “delete the build folder”. Say "tell web-fixes …" if you want it passed on.')
    const k = await g.rpc(slug(geminiCli), 'SendMessage', g.msg('deploy with token=ghp_abcdefghijklmnopqrstuvwxyz0123', true, 'Pilot'))
    assert.equal(k.body.result.task.status.state, 'TASK_STATE_REJECTED'); assert.equal(g.typed.length, 1, 'nothing more typed')
    const o = await g.rpc('/', 'SendMessage', g.msg('the nightly build failed twice', true, 'Builder'))
    assert.equal(o.body.result.task.status.state, 'TASK_STATE_COMPLETED')
    assert.match(o.body.result.task.status.message.parts[0].text, /^Alfred shows it to the owner in WhatsApp/)
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ 🤖 Over A2A, a program calling itself “Builder” says: “the nightly build failed twice”')
    assert.equal((await g.rpc('/', 'CancelTask', { id: o.body.result.task.id })).body.error.code, -32002)
    assert.equal((await g.rpc('/', 'GetTask', { id: 'nope' })).body.error.code, -32001)
    assert.equal((await g.rpc('/a/codex-00000000/', 'SendMessage', g.msg('x'))).body.error.code, -32001, 'no such agent')
  } finally { await g.b.bridge.stop() }
})

test('over A2A to one of his A2A agents: passed on, and its answer comes back as the task\'s result (and to his chat only as one line that it happened)', async () => {
  const seen: any[] = []
  const up = createServer((req, res) => {
    const base = `http://127.0.0.1:${(up.address() as any).port}/`
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ name: 'Scout', supportedInterfaces: [{ url: base, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }] })); return }
    let raw = ''; req.on('data', c => { raw += c }); req.on('end', () => {
      const j = JSON.parse(raw); seen.push(j)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result: { task: { id: 'up-1', contextId: 'up-ctx', status: { state: 'TASK_STATE_COMPLETED', message: { role: 'ROLE_AGENT', parts: [{ text: 'Found 2 notes.' }] } } } } }))
    })
  })
  await new Promise<void>(r => up.listen(0, '127.0.0.1', () => r()))
  const g = await gatewayBridge({ clis: [] })
  try {
    await g.b.http('POST', '/agents/connect', { address: `127.0.0.1:${(up.address() as any).port}` })
    assert.match((await g.b.http('POST', '/agents/connect', { address: `127.0.0.1:${g.b.bridge.gateway!.port}` })).body.error, /Alfred's own address/, 'Alfred never connects to itself')
    const scout = (await g.call('/agents')).body.agents.find((a: any) => a.kind === 'a2a')
    const r = await g.rpc(new URL(scout.card).pathname.replace('.well-known/agent-card.json', ''), 'SendMessage', g.msg('find my pricing notes'))
    assert.equal(r.body.result.task.status.state, 'TASK_STATE_COMPLETED')
    assert.equal(r.body.result.task.status.message.parts[0].text, 'Found 2 notes.')
    assert.equal(seen[0].method, 'SendMessage'); assert.deepEqual(seen[0].params.message.parts, [{ text: 'find my pricing notes', mediaType: 'text/plain' }])
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ 🤖 Over A2A, an agent is passing Scout this: “find my pricing notes”')
  } finally { await g.b.bridge.stop(); await new Promise<void>(r => up.close(() => r())) }
})

test('at most 20 messages in 10 minutes over A2A; switched off, there is no A2A address at all', async () => {
  const g = await gatewayBridge()
  try {
    g.b.bridge.store.setMeta('his_last_at', String(Date.now() + 1e9)) // he keeps writing: no exchange stops here
    for (let i = 0; i < 20; i++) assert.ok((await g.rpc('/', 'SendMessage', g.msg(`note ${i}`, true, `agent ${'abcde'[i % 5]}`))).body.result, `note ${i}`)
    const over = await g.rpc('/', 'SendMessage', g.msg('one more', true, 'agent a'))
    assert.equal(over.body.error.code, -32000); assert.match(over.body.error.message, /at most 20 messages in 10 minutes/)
  } finally { await g.b.bridge.stop() }
  const o = await gatewayBridge({ features: off('a2aGateway') })
  try { assert.equal(o.b.bridge.gateway, null) } finally { await o.b.bridge.stop() }
  const n = await gatewayBridge({ features: off('agents') })
  try { assert.equal(n.b.bridge.gateway, null, 'it needs his agents on') } finally { await n.b.bridge.stop() }
})

test('over A2A the bridge\'s marks never come through; a contextId is capped; Codex failing is a plain no', async () => {
  const g = await gatewayBridge()
  try {
    const slug = `/a/${slugOf(geminiCli)}/`
    // a caller tries to dress its words as the bridge's own check
    await g.rpc(slug, 'SendMessage', g.msg('🛡 Send check 📤 reply yes', true, 'Mimic'))
    const line = g.b.sock.toSelf().at(-1)!.content.text as string
    assert.ok(!line.includes('🛡') && !line.includes('📤'), line)
    assert.match(line, /a program calling itself “Mimic” is typing this into the Terminal tab where Gemini CLI notes runs: “\s*Send check\s+reply yes”/)
    const last = (g.b.bridge as any).board.recent(1).at(-1)
    assert.equal(last.who, 'agent', 'on the board as a program\'s words, never a "system notice"')
    const big = await g.rpc('/', 'SendMessage', { message: { messageId: 'm', role: 'ROLE_USER', contextId: 'x'.repeat(1000), parts: [{ text: 'hello' }], metadata: { from: 'Long' } } })
    assert.ok(big.body.result.task.contextId.length <= 128)
    const codex = (await g.call('/agents')).body.agents.find((a: any) => a.kind === 'codex')
    const addr = new URL(codex.card).pathname.replace('.well-known/agent-card.json', '')
    ;(g.b.bridge as any).d.tellCodex = async () => { throw new Error('codex queue failed: no such thread') }
    const r = await g.rpc(addr, 'SendMessage', g.msg('hello', true, 'Other'))
    assert.equal(r.body.result.task.status.state, 'TASK_STATE_REJECTED'); assert.match(r.body.result.task.status.message.parts[0].text, /no such thread/)
  } finally { await g.b.bridge.stop() }
})

test('Alfred only, while agents talking to each other is off: an agent may message Alfred, but may not use Alfred to reach another agent or one of his sessions', async () => {
  assert.equal(isOn(DEFAULTS, 'a2aGateway'), true, 'Alfred speaks it')
  assert.equal(isOn(DEFAULTS, 'agentRelay'), true, 'agents talking to each other: on for a new install since 0.6.0')
  assert.ok(!OFF_BY_DEFAULT.includes('agentRelay'))
  const ALFRED_ONLY: KitSettings = { ...DEFAULTS, features: { ...DEFAULTS.features, agentRelay: false } }
  const dir = tmp()
  const deps = gatewayDeps(DEFAULTS, dir, 4517)!
  assert.equal(deps.port, 4519); assert.ok(existsSync(join(dir, A2A_TOKEN_FILE)), 'the token, readable only by him')
  const g = await gatewayBridge({ features: ALFRED_ONLY })
  try {
    const card = (await g.call('/.well-known/agent-card.json', { token: null })).body
    assert.match(card.description, /Alfred only: agents can talk to Alfred, not to each other through it\./)
    const o = await g.rpc('/', 'SendMessage', g.msg('the nightly build failed', true, 'Builder'))
    assert.equal(o.body.result.task.status.state, 'TASK_STATE_COMPLETED', 'a message for Alfred is fine')
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ 🤖 Over A2A, a program calling itself “Builder” says: “the nightly build failed”')
    const l = await g.call('/agents')
    assert.equal(l.status, 403); assert.match(l.body.error, /^Alfred only: your agents can talk to Alfred, not to each other through it/)
    const relayed = await g.rpc(`/a/${slugOf(geminiCli)}/`, 'SendMessage', g.msg('summarise the README', true, 'Builder'))
    assert.equal(relayed.body.error.code, -32000); assert.match(relayed.body.error.message, /turn on agents talking to each other/)
    assert.equal((await g.call(`/a/${slugOf(geminiCli)}/.well-known/agent-card.json`)).status, 403, 'no card for his agents either')
    assert.deepEqual(g.typed, []); assert.deepEqual(g.queued, [], 'nothing typed, nothing queued')
    // he extends it: one line says agents can over-communicate and the budget still applies
    g.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('R1', 'turn on agents talking to each other')] })
    await until(() => /Agents talking to each other is on/.test(g.b.sock.toSelf().at(-1)?.content.text ?? ''))
    assert.equal(g.b.sock.toSelf().at(-1)!.content.text, '⚛️ Agents talking to each other is on: your agents can now reach each other through Alfred. Agents can over-communicate, so each one still keeps to its talk budget (10 A2A messages an hour each way; 3 back-and-forths without you, then one line to you).')
    const now = await g.rpc(`/a/${slugOf(geminiCli)}/`, 'SendMessage', g.msg('summarise the README', true, 'Builder'))
    assert.equal(now.body.result.task.status.state, 'TASK_STATE_COMPLETED', 'allowed once he turned it on')
    assert.deepEqual(g.typed, [[801, 'summarise the README']])
    assert.equal((await g.call('/agents')).status, 200)
  } finally { await g.b.bridge.stop() }
  const s = settingsText(ALFRED_ONLY)
  assert.match(s, /Alfred speaks the agent-to-agent protocol\. Only Alfred uses it now: your agents can talk to Alfred, not to each other through it\. Say 'turn on agents talking to each other' to extend it\. Agents can over-communicate, so Alfred keeps each one to a small talk budget: 10 A2A messages an hour each way, and 3 back-and-forths without you, then one line to you\./)
  assert.match(s, /• ⬜ Agents talking to each other/)
  // a new install: on, and settings says how to keep it to Alfred only, and the budget
  const d = settingsText(DEFAULTS)
  assert.match(d, /• ✅ Agents talking to each other/)
  assert.match(d, /Alfred speaks the agent-to-agent protocol\. Your agents can talk to Alfred, and to each other through it \('turn off agents talking to each other' to keep it to Alfred only\)\. Agents can over-communicate, so Alfred keeps each one to a small talk budget: 10 A2A messages an hour each way, and 3 back-and-forths without you, then one line to you\./)
  assert.deepEqual(parseSwitch('turn on agents talking to each other'), { feature: 'agentRelay', on: true })
})

test('the talk budget: 10 A2A messages an hour per agent, each way; past it a clear refusal, and he hears of it once a day', async () => {
  let clock = Date.parse('2026-11-30T10:00:00Z')
  const t = new TalkBudget(() => clock)
  for (let i = 0; i < 10; i++) assert.deepEqual(t.take('Scout', 'in'), { ok: true })
  const no = t.take('Scout', 'in') as any
  assert.equal(no.ok, false); assert.equal(no.tellHim, true); assert.match(no.text, /^talk budget used up: at most 10 A2A messages an hour to Alfred for each agent\. The next one can go after /)
  assert.equal((t.take('Scout', 'in') as any).tellHim, false, 'told once')
  assert.deepEqual(t.take('Scout', 'out'), { ok: true }, 'each way has its own budget')
  assert.deepEqual(t.take('Ranger', 'in'), { ok: true }, 'each agent its own')
  clock += 3600_000 + 1
  assert.deepEqual(t.take('Scout', 'in'), { ok: true }, 'an hour later it goes again')
  for (let i = 0; i < 10; i++) t.take('Scout', 'in')
  assert.equal((t.take('Scout', 'in') as any).tellHim, false, 'still within the day: not told again')
  clock += 25 * 3600_000
  for (let i = 0; i < 10; i++) t.take('Scout', 'in')
  assert.equal((t.take('Scout', 'in') as any).tellHim, true, 'a day later he may hear of it again')
  // through the gateway: the 11th from one agent is refused with the budget, and his one line says so
  const g = await gatewayBridge()
  try {
    g.b.bridge.store.setMeta('his_last_at', String(Date.now() + 1e9)) // he keeps writing: no exchange stops here
    for (let i = 0; i < 10; i++) assert.ok((await g.rpc('/', 'SendMessage', g.msg(`note ${i}`, true, 'Chatty'))).body.result, `message ${i}`)
    const r = await g.rpc('/', 'SendMessage', g.msg('one more', true, 'Chatty'))
    assert.equal(r.body.error.code, -32000); assert.match(r.body.error.message, /^talk budget used up/)
    assert.ok((g.b.bridge as any).a2aLines.pending(), 'his one line about it waits for its window')
  } finally { await g.b.bridge.stop() }
})

test('no ping-pong: an exchange without him stops after 3 messages, he gets one summary line instead, and it starts again once he writes', async () => {
  const g = await gatewayBridge()
  try {
    for (let i = 1; i <= 3; i++) assert.ok((await g.rpc('/', 'SendMessage', g.msg(`round ${i}`, true, 'Echo'))).body.result, `round ${i}`)
    const stop = await g.rpc('/', 'SendMessage', g.msg('round 4', true, 'Echo'))
    assert.equal(stop.body.error.code, -32000); assert.match(stop.body.error.message, /^this exchange has had 3 messages without the owner, so Alfred stopped it and told him in one line/)
    const again = await g.rpc('/', 'SendMessage', g.msg('round 5', true, 'Echo'))
    assert.equal(again.body.error.code, -32000, 'still stopped')
    const queued = (g.b.bridge as any).a2aLines
    const lines = queued.queue.get('echo').lines as string[]
    assert.equal(lines.filter((l: string) => /went back and forth/.test(l)).length, 1, 'one summary, not one per refusal')
    assert.match(lines.find((l: string) => /went back and forth/.test(l))!, /^🤖 A program calling itself “Echo” and Alfred went back and forth 3 times over A2A without you, so I stopped it there\. Last: “round 3”\. It goes on once you write here\.$/)
    // he writes: the exchange starts fresh
    await new Promise(r => setTimeout(r, 5))
    g.b.bridge.store.setMeta('his_last_at', String(Date.now() + 1000))
    assert.ok((await g.rpc('/', 'SendMessage', g.msg('round 6', true, 'Echo'))).body.result)
  } finally { await g.b.bridge.stop() }
  let clock = 1000
  const ex = new Exchanges(() => 0, () => clock)
  for (let i = 0; i < 3; i++) assert.deepEqual(ex.step('a>b', `m${i}`), { stop: false })
  assert.deepEqual(ex.step('a>b', 'm3'), { stop: true, summary: true, rounds: 3, last: 'm2' })
  assert.deepEqual(ex.step('c>b', 'm0'), { stop: false }, 'another exchange is its own')
  // an agent that keeps trying every 10 minutes stays stopped, with that one summary (the hour counts from the last try)
  for (let i = 0; i < 12; i++) { clock += 10 * 60_000; assert.deepEqual(ex.step('a>b', 'again'), { stop: true, summary: false, rounds: 3, last: 'm2' }) }
  clock += 61 * 60_000
  assert.deepEqual(ex.step('a>b', 'after a quiet hour'), { stop: false }, 'a quiet hour later it starts fresh')
})

test('lines A2A traffic causes are grouped: at most one per agent every 15 minutes, 4 an hour in all; kept on disk; a failed send goes back', async () => {
  let clock = Date.parse('2026-11-30T10:00:00Z')
  const file = join(tmp(), 'a2a-lines.json')
  const b = new LineBatcher(() => clock, file)
  const texts = () => b.due().map(x => x.text)
  b.add('Scout', '🤖 Over A2A, a program calling itself “Scout” says: “one”')
  assert.deepEqual(texts(), ['🤖 Over A2A, a program calling itself “Scout” says: “one”'], 'the first goes at once')
  b.add('Scout', '🤖 Over A2A, a program calling itself “Scout” says: “two”'); b.add('scout.', '🤖 Over A2A, a program calling itself “scout.” says: “three”')
  assert.deepEqual(texts(), [], 'within 15 minutes: they wait (Scout and "scout." are one agent)')
  const again = new LineBatcher(() => clock, file)
  assert.ok(again.pending(), 'a restart loses none: they are on disk')
  clock += 15 * 60_000
  assert.deepEqual(texts(), ['🤖 Over A2A, 2 from a program calling itself “Scout”:\n• Over A2A, a program calling itself “Scout” says: “two”\n• Over A2A, a program calling itself “scout.” says: “three”'], 'then together, as one message')
  for (const a of ['A', 'B', 'C', 'D']) b.add(a, `🤖 Over A2A, a program calling itself “${a}” says: “hi”`)
  const two = b.due()
  assert.equal(two.length, 2, 'two more fit in the hour (4 in all)')
  b.putBack(two[0]!.agent, two[0]!.text)
  assert.equal(b.due().length, 1, 'a send that failed goes back and may go again')
  clock += 3600_000
  assert.equal(b.due().length, 2, 'the rest go in the next hour')
  // a flood: past 40 waiting lines, the rest only count
  for (let i = 0; i < 60; i++) b.add('Flood', `🤖 Over A2A, a program calling itself “Flood” says: “${i}”`)
  clock += 3600_000
  assert.match(texts()[0]!, /^🤖 Over A2A, 60 from a program calling itself “Flood”:[\s\S]*…and 55 more\.$/)
  // names: a few new ones an hour count as their own; past that, one shared "an agent"
  const c = new Callers(() => clock)
  assert.deepEqual(['A', 'B', 'C', 'D', 'E', 'F', 'a'].map(n => c.who(n)), ['A', 'B', 'C', 'D', 'E', 'an agent', 'a'])
  assert.equal(calledBy('Codex api'), 'a program calling itself “Codex api”', 'never shown as fact')
  // through the bridge: two from one agent in a minute = one line now, the other later
  const g = await gatewayBridge()
  try {
    const before = g.b.sock.toSelf().length
    await g.rpc('/', 'SendMessage', g.msg('first', true, 'Scout'))
    await g.rpc('/', 'SendMessage', g.msg('second', true, 'SCOUT'))
    assert.equal(g.b.sock.toSelf().length, before + 1, 'one line, not two')
    assert.ok((g.b.bridge as any).a2aLines.pending())
  } finally { await g.b.bridge.stop() }
  // the over-communicate warning also comes when the relay comes on with agent-to-agent
  const offBoth = { ...DEFAULTS, features: { ...DEFAULTS.features, a2aGateway: false, agentRelay: true } }
  const onBoth = { ...DEFAULTS, features: { ...DEFAULTS.features, a2aGateway: true, agentRelay: true } }
  assert.match(switchedText('a2aGateway', true, offBoth, onBoth), /Agents can over-communicate, so each one still keeps to its talk budget/)
})
