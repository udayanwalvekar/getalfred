// User stories for what the product adds on top of the kit, told from his side: the welcome after linking,
// "settings" and switching a part by words, his Claude Code and Codex agents (the list, the pings, a message
// to one), the one line about what's new after an update, and leaving WhatsApp's Linked devices on uninstall.
// All on the stand-in WhatsApp; nothing real is touched.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { DEFAULTS, FEATURE_NAMES, HEADS_UP_LABEL, type Feature, type KitSettings, CHAT_LABELS, parseSwitch, readSettings } from '../src/lib/features.ts'
import { settingsText, switchedText, welcomeMessages, firstName } from '../src/lib/onboarding.ts'
import { AgentWatcher, isAgentsAsk, listAgents, renderAgents, projectSlug } from '../src/lib/agents.ts'
import { WELCOME_DUE } from '../src/bridge.ts'
import { callTool, toolsFor } from '../src/channel.ts'
import { readProduct } from '../src/lib/product.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'
import { ALWAYS_LINE } from '../src/lib/gap-reports.ts'

const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const off = (...fs: Feature[]): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, ...Object.fromEntries(fs.map(f => [f, false])) } })
const say = (b: Awaited<ReturnType<typeof startBridge>>, id: string, text: string, pushName?: string) =>
  b.sock.emit('messages.upsert', { type: 'notify', messages: [{ ...selfMsg(id, text), ...(pushName ? { pushName } : {}) }] })
const toSession = async (b: Awaited<ReturnType<typeof startBridge>>) =>
  (await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'message').map((e: any) => e.payload.text)

// ---------------------------------------------------------------------------------------------- the welcome
const WELCOME_1 = `⚛️ Hi Sam! I run on your laptop, but you can talk to me here. I can:

• Work on your laptop, browser too
• Message people, make group intros
• Send you a brief every morning
• Talk to your other AI agents
• Build any feature you want`
const PEOPLE_TONIGHT = "People notes are on. Tonight I'll read your chats once and make a private note on this laptop about each person you talk to. That first read uses part of your Claude plan, more if you have years of chats. Say 'turn off people notes' to stop it."
const PEOPLE_LATER = "People notes are on. Once I can read your old chats, I'll read them that night once and make a private note on this laptop about each person you talk to. That first read uses part of your Claude plan, more if you have years of chats. Say 'turn off people notes' to stop it."
const WELCOME_2 = `⚛️ You can send me voice notes, photos, anything.\n\n${ALWAYS_LINE}\n\nIn any Claude chat on this laptop, you can also ask Claude to WhatsApp someone. You say yes in that chat, or here from the Claude app. For that I added two small hooks to your Claude Code.\n\n${PEOPLE_TONIGHT}`

test('just linked, he says "hi": two messages, word for word, and the hi never costs a model turn', async () => {
  const dir = tmp()
  writeFileSync(join(dir, WELCOME_DUE), 'now')
  const b = await startBridge({ dir, deps: { timings: FAST, agentTickMs: 0 } })
  try {
    say(b, 'W1', 'hi', 'Sam Rivera')
    await until(() => b.sock.toSelf().length >= 2)
    await tick(100)
    assert.deepEqual(b.sock.toSelf().map((m: any) => m.content.text), [WELCOME_1, WELCOME_2])
    assert.deepEqual(await toSession(b), [], 'the hi is answered by the welcome, not by the session')
    assert.ok(!existsSync(join(dir, WELCOME_DUE)), 'said once')
    // his next hi is an ordinary message
    say(b, 'W2', 'hi')
    await until(async () => (await toSession(b)).length > 0 as any)
    await tick(300)
    assert.equal(b.sock.toSelf().length, 2, 'no second welcome')
  } finally { await b.bridge.stop() }
})

test('just linked, his first message is a real ask: the welcome comes first, and the ask still reaches the assistant', async () => {
  const dir = tmp()
  writeFileSync(join(dir, WELCOME_DUE), 'now')
  const b = await startBridge({ dir, deps: { timings: FAST, agentTickMs: 0 } })
  try {
    say(b, 'A1', "what's on my plate today?", 'Sam')
    await until(() => b.sock.toSelf().length >= 2)
    await tick(400)
    assert.equal(b.sock.toSelf()[0]!.content.text, WELCOME_1)
    assert.deepEqual(await toSession(b), ["what's on my plate today?"])
  } finally { await b.bridge.stop() }
})

test('the welcome promises only what is switched on, and works without a name', () => {
  const [m1, m2] = welcomeMessages(null, off('browser', 'agents', 'voice'))
  assert.match(m1!, /^Hi! I run on your laptop/)
  assert.doesNotMatch(m1!, /browser|Codex/)
  assert.match(m1!, /• Work on your laptop for you\n/, 'browser off: the first bullet without it')
  assert.doesNotMatch(welcomeMessages('Sam', off('addons'))[0]!, /feature/, 'build your own feature off: no word about it')
  for (const said of ['turn off build any feature', 'turn on build any feature you want']) assert.equal(parseSwitch(said)?.feature, 'addons', 'the welcome\'s own words switch it')
  assert.equal(m2, `You can send me messages, photos, anything.\n\n${ALWAYS_LINE}\n\nIn any Claude chat on this laptop, you can also ask Claude to WhatsApp someone. You say yes in that chat, or here from the Claude app. For that I added two small hooks to your Claude Code.\n\n${PEOPLE_TONIGHT}`)
  assert.equal(welcomeMessages(null, off('browser', 'agents', 'voice', 'fromClaude', 'people'))[1], `You can send me messages, photos, anything.\n\n${ALWAYS_LINE}`, 'message from your Claude off: no word about hooks')
  assert.doesNotMatch(welcomeMessages('Sam', off('history'))[1]!, /hooks/, 'it needs old chats too')
  assert.doesNotMatch(welcomeMessages('Sam', off('history'))[0]!, /Message people|brief every morning/, 'both need old chats')
  // fresh-Mac run B: old chats switched on, but this Mac can't read them yet: no promise of messaging or the brief, and
  // the hooks are said with what they wait for
  const [w1, w2] = welcomeMessages('Priya', DEFAULTS, { historyReady: false })
  assert.equal(w1, 'Hi Priya! I run on your laptop, but you can talk to me here. I can:\n\n• Work on your laptop, browser too\n• Talk to your other AI agents\n• Build any feature you want')
  assert.match(w2!, /I also added two small hooks to your Claude Code, so that once I can read your old chats, any Claude chat on this laptop can ask me to WhatsApp someone\./)
  assert.doesNotMatch(w2!, /You say yes in that chat/)
  assert.match(welcomeMessages('Priya', DEFAULTS, { historyReady: true })[0]!, /Message people, make group intros\n• Send you a brief every morning/)
  assert.equal(firstName('  Sam  Rivera '), 'Sam')
  assert.equal(firstName('📱'), null)
})

test('people notes start on (0.6.0): the welcome says once that they are on, when the first read happens, that it uses part of the Claude plan, and how to stop it', () => {
  assert.equal(welcomeMessages('Sam', DEFAULTS)[1]!.split('\n\n').at(-1), PEOPLE_TONIGHT)
  assert.equal(welcomeMessages('Sam', DEFAULTS, { historyReady: true })[1]!.split('\n\n').at(-1), PEOPLE_TONIGHT)
  // old chats switched on, but this Mac can't read them yet (the history helper's switch): no promise of tonight
  assert.equal(welcomeMessages('Sam', DEFAULTS, { historyReady: false })[1]!.split('\n\n').at(-1), PEOPLE_LATER)
  // old chats still off (setup from the Claude app turns them on after the welcome): still told, the read waits for them
  assert.equal(welcomeMessages('Sam', off('history'))[1]!.split('\n\n').at(-1), PEOPLE_LATER)
  assert.doesNotMatch(welcomeMessages('Sam', off('people')).join('\n'), /People notes/, 'off (an install that has them off): not a word')
  // a re-link (repair, a phone that logged out) gets the welcome again, but not this: nothing is "tonight" then
  assert.doesNotMatch(welcomeMessages('Sam', DEFAULTS, { first: false }).join('\n'), /People notes/)
  assert.deepEqual(parseSwitch('turn off people notes'), { feature: 'people', on: false }, 'the welcome\'s own words switch them off')
})

test('linked again later (repair, a phone that logged out): the welcome comes again, without the people notes paragraph', async () => {
  const dir = tmp()
  writeFileSync(join(dir, WELCOME_DUE), 'now')
  const b = await startBridge({ dir, deps: { timings: FAST, agentTickMs: 0 } })
  try {
    say(b, 'L1', 'hi', 'Sam Rivera')
    await until(() => b.sock.toSelf().length >= 2)
    assert.match(b.sock.toSelf()[1]!.content.text, /People notes are on/, 'the first link: told once')
    writeFileSync(join(dir, WELCOME_DUE), 'again') // what a new link writes
    say(b, 'L2', 'hi', 'Sam Rivera')
    await until(() => b.sock.toSelf().length >= 4)
    await tick(100)
    assert.equal(b.sock.toSelf()[2]!.content.text, WELCOME_1)
    assert.doesNotMatch(b.sock.toSelf()[3]!.content.text, /People notes/, 'not "tonight" again')
  } finally { await b.bridge.stop() }
})

test('group intro in the welcome and settings: said in the messaging bullet while it is on (no extra bullet; gone when it or what it needs is off), its own line in settings, and the names he uses switch it', () => {
  const [m1] = welcomeMessages('Sam', DEFAULTS)
  assert.match(m1!, /• Message people, make group intros\n/)
  assert.equal(m1!.split('\n').filter(l => l.startsWith('• ')).length, welcomeMessages('Sam', off('groupIntro'))[0]!.split('\n').filter(l => l.startsWith('• ')).length, 'no extra bullet for it')
  assert.match(welcomeMessages('Sam', off('groupIntro'))[0]!, /• Message people for you\n/)
  assert.doesNotMatch(welcomeMessages('Sam', off('groupIntro'))[0]!, /group/)
  assert.doesNotMatch(welcomeMessages('Sam', off('sendChecks'))[0]!, /group|Message people/, 'it needs message people for you')
  assert.match(settingsText(DEFAULTS), /• ✅ Message people for you\n• ✅ Group intro\n/)
  assert.match(settingsText(off('groupIntro')), /• ⬜ Group intro\n/)
  for (const said of ['turn off group intro', 'turn off group intros', 'switch off the group intro feature', 'turn on make groups', 'turn on new groups', 'enable intro groups']) {
    assert.equal(parseSwitch(said)?.feature, 'groupIntro', said)
  }
  assert.equal(switchedText('groupIntro', false, DEFAULTS, off('groupIntro')), 'Group intro is off.')
  assert.equal(switchedText('groupIntro', true, off('sendChecks', 'groupIntro'), off('sendChecks')), "Group intro is on, but it needs Message people for you too. Say 'turn on message people for you'.")
})

/** Every bullet he switches by or reads in the welcome fits on one line of a phone: at most 37 characters
 *  ("• ✅ " included). The real check at 390 px (headless Chrome, WhatsApp's bubble) is scripts/check-phone-width.ts. */
test('every bullet in the welcome and the settings fits one line of a phone (no numbers in the settings)', () => {
  const lines = [...welcomeMessages('Sam', DEFAULTS)[0]!.split('\n'), ...settingsText(DEFAULTS).split('\n')].filter(l => l.startsWith('•'))
  assert.equal(lines.length, 5 + CHAT_LABELS.length) // group intro rides on the messaging bullet, the browser on the first
  for (const l of lines) assert.ok([...l].length <= 37, `"${l}" is ${[...l].length} characters`)
  assert.doesNotMatch(settingsText(DEFAULTS), /^\s*\d+\./m)
})

// ---------------------------------------------------------------------------------------------- settings
test('he types "settings": every part with ✅ or ⬜ in bullets, then how to change one; answered at once, never by a model', async () => {
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, features: off('agentPings') } })
  try {
    say(b, 'S1', 'Settings')
    await until(() => b.sock.toSelf().length >= 1)
    const t = b.sock.toSelf()[0]!.content.text as string
    assert.match(t, /^⚛️ Here's what's on:\n\n• ✅ Morning brief at 9\n• ✅ Message people for you\n/)
    assert.match(t, /• ⬜ Ping me when an agent is done/)
    assert.match(t, /\n\nSay 'turn off morning brief' to change one\.$/)
    await tick(300)
    assert.deepEqual(await toSession(b), [])
  } finally { await b.bridge.stop() }
})

test('"turn off morning brief": the real switch changes, the 9:00 task is gone, he is told in one line, and the session restarts later with it off', async () => {
  const applied: KitSettings[] = []
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, afterSwitch: async s => { applied.push(s) } } })
  try {
    await b.http('POST', '/reminders', { at: new Date(Date.now() + 3600_000).toISOString(), text: 'Write his morning heads-up', kind: 'task', repeat: 'daily', label: HEADS_UP_LABEL })
    say(b, 'T1', 'turn off morning brief')
    await until(() => b.sock.toSelf().length >= 1)
    assert.equal(b.sock.toSelf()[0]!.content.text, '⚛️ Morning brief is off.')
    assert.equal(readSettings(b.dir).features.headsUp, false, 'the settings file on disk')
    assert.equal((await b.http('GET', '/reminders')).body.reminders.filter((r: any) => r.label === HEADS_UP_LABEL).length, 0)
    await until(() => applied.length > 0)
    assert.equal(applied[0]!.features.headsUp, false, 'the files are re-made and the bridge restarts')
    assert.deepEqual(await toSession(b), [])
    // and back on: one daily task again
    say(b, 'T2', 'Turn on the brief.')
    await until(() => b.sock.toSelf().length >= 2)
    assert.equal(b.sock.toSelf()[1]!.content.text, '⚛️ Morning brief is on.')
    const tasks = (await b.http('GET', '/reminders')).body.reminders.filter((r: any) => r.label === HEADS_UP_LABEL)
    assert.equal(tasks.length, 1); assert.equal(tasks[0].repeat, 'daily'); assert.equal(new Date(tasks[0].dueAt).getHours(), 9)
  } finally { await b.bridge.stop() }
})

test('"turn off old chats" says what else goes with it; "turn off the lights" is not a switch and goes to the assistant', async () => {
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0 } })
  try {
    say(b, 'O1', 'turn off old chats')
    await until(() => b.sock.toSelf().length >= 1)
    assert.equal(b.sock.toSelf()[0]!.content.text, '⚛️ Read your old chats is off. So are Morning brief, Message people for you, Group intro, Message from your Claude, Tidy your chats, People notes, Talk for me, Bets and EA mode, since they need it.')
    say(b, 'O2', 'turn off the lights')
    await until(async () => (await toSession(b)).length > 0 as any, 2000)
    await tick(300)
    assert.deepEqual(await toSession(b), ['turn off the lights'])
    assert.equal(parseSwitch('turn the browser off')?.feature, 'browser')
    assert.equal(parseSwitch('disable pings')?.on, false)
  } finally { await b.bridge.stop() }
})

test('in other words ("stop sending me agent pings"), the assistant switches it with set_feature: same switch, the bridge tells him', async () => {
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0 } })
  try {
    const client = { get: async (p: string) => (await b.http('GET', p)).body, post: async (p: string, body: any) => { const r = await b.http('POST', p, body); if (r.status !== 200) throw new Error(r.body.error); return r.body } }
    const said = await callTool(client, 'set_feature', { feature: 'agentPings', on: false })
    assert.match(said, /Ping me when an agent is done is off\. \(The bridge has told him/)
    assert.equal(readSettings(b.dir).features.agentPings, false)
    assert.equal(b.sock.toSelf().at(-1)!.content.text, '⚛️ Ping me when an agent is done is off.')
    await assert.rejects(callTool(client, 'set_feature', { feature: 'everything', on: false }), /no part called "everything"/)
    // switching ON is his alone: the session can only have the bridge ask him (a voice note, other words); nothing turns
    // on before his own yes (16 Dec 2026: before, it told him to type "turn on X")
    assert.match(await callTool(client, 'set_feature', { feature: 'agentPings', on: true }), /The bridge will ask him itself, as the last thing he sees, when your turn ends: "Turn on Ping me when an agent is done\? Say yes to turn it on\."/)
    assert.equal(readSettings(b.dir).features.agentPings, false)
    assert.match(await callTool(client, 'settings', {}), /⬜ Ping me when an agent is done/)
    assert.ok(toolsFor(DEFAULTS).some(t => t.name === 'set_feature'))
  } finally { await b.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------- agents
/** Made-up Claude Code and Codex records, the way Claude Code 2.1.332 and Codex 0.172.0 write them. */
function fakeAgents(now = Date.now()) {
  const root = tmp()
  const claude = join(root, 'claude'), codex = join(root, 'codex')
  mkdirSync(join(claude, 'sessions'), { recursive: true })
  const session = (pid: number, id: string, name: string, cwd: string, status: string, ago: number, extra: object = {}) => {
    writeFileSync(join(claude, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd, name, kind: 'interactive', entrypoint: 'cli', status, statusUpdatedAt: now - ago, ...extra }))
    const dir = join(claude, 'projects', projectSlug(cwd))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${id}.jsonl`), [
      { type: 'user', message: { role: 'user', content: 'fix the login bug on the signup page' } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed it: the form now checks the email first. Tests pass.' }] } },
    ].map(x => JSON.stringify(x)).join('\n') + '\n')
  }
  session(101, 'aaaa-1', 'web-fixes', '/Users/someone/Projects/web', 'busy', 12 * 60_000)
  session(102, 'bbbb-2', 'notes', '/Users/someone/Projects/notes', 'idle', 30 * 60_000)
  session(103, 'cccc-3', 'WhatsApp-abc123', '/Users/someone/.assistant/home', 'idle', 1000) // the assistant itself
  session(999, 'dddd-4', 'gone', '/Users/someone/old', 'busy', 1000) // its process has ended
  const day = join(codex, 'sessions', '2026', '11', '27')
  mkdirSync(day, { recursive: true })
  const rollout = (id: string, originator: string, cwd: string, events: object[]) => {
    const p = join(day, `rollout-2026-11-27T10-00-00-${id}.jsonl`)
    writeFileSync(p, [{ timestamp: new Date(now - 3600_000).toISOString(), type: 'session_meta', payload: { id, cwd, originator, source: originator === 'codex_exec' ? 'exec' : 'cli' } }, ...events].map(x => JSON.stringify(x)).join('\n') + '\n')
    return p
  }
  const ev = (ago: number, payload: object) => ({ timestamp: new Date(now - ago).toISOString(), type: 'event_msg', payload })
  rollout('11111111-aaaa', 'codex_cli_rs', '/Users/someone/Projects/api', [ev(20 * 60_000, { type: 'task_started' }), ev(20 * 60_000, { type: 'user_message', message: 'add rate limits to the API' })])
  rollout('22222222-bbbb', 'codex_exec', '/Users/someone/Projects/x', [ev(60_000, { type: 'task_started' })])
  return { claude, codex, day, rollout, ev, now }
}
const alive = (pid: number) => pid !== 999

test('"what are my agents doing?": one line each for his Claude Code and Codex sessions, never the assistant itself, a closed one, or a run another tool started', async () => {
  const f = fakeAgents()
  const sources = { claudeDir: f.claude, codexDir: f.codex, alive, selfCwds: ['/Users/someone/.assistant/home'] }
  const list = listAgents({ ...sources, now: f.now })
  assert.deepEqual(list.map(a => a.name).sort(), ['Codex api', 'notes', 'web-fixes'])
  const text = renderAgents(list, f.now)
  assert.match(text, /• \*web-fixes\* \(web\): working, 12 min\nYou asked: fix the login bug on the signup page\nNow: Fixed it/) // his 23 Dec 2026: "maybe some more details of what is working right now"
  assert.match(text, /• \*Codex api\*: working, 20 min · “add rate limits to the API”/)
  assert.match(text, /• \*notes\* \(notes\): idle, 30 min · “Fixed it: the form now checks the email first\. Te…”/)
  assert.ok(isAgentsAsk('what are my agents doing?') && isAgentsAsk("What's codex up to") && !isAgentsAsk('what are my plans'))
  // through WhatsApp: the bridge answers at once
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, agentSources: sources } })
  try {
    say(b, 'G1', 'what are my agents doing?')
    await until(() => b.sock.toSelf().length >= 1)
    assert.match(b.sock.toSelf()[0]!.content.text, /^⚛️ Your agents right now:\n\n• \*web-fixes\*/)
    assert.deepEqual(await toSession(b), [])
  } finally { await b.bridge.stop() }
})

test('a ping when a long job finishes or an agent waits for him; short turns and old states stay quiet', () => {
  const f = fakeAgents()
  const sources = { claudeDir: f.claude, codexDir: f.codex, alive, selfCwds: [] }
  const w = new AgentWatcher({ minBusyMs: 2 * 60_000 })
  assert.deepEqual(w.tick(listAgents({ ...sources, now: f.now }), f.now), [], 'the first look only learns what is there')
  // web-fixes (busy for 12 min) goes idle; notes starts waiting for a permission answer
  writeFileSync(join(f.claude, 'sessions', '101.json'), JSON.stringify({ pid: 101, sessionId: 'aaaa-1', cwd: '/Users/someone/Projects/web', name: 'web-fixes', status: 'idle', statusUpdatedAt: f.now }))
  writeFileSync(join(f.claude, 'sessions', '102.json'), JSON.stringify({ pid: 102, sessionId: 'bbbb-2', cwd: '/Users/someone/Projects/notes', name: 'notes', status: 'waiting', waitingFor: 'permission to run npm publish', statusUpdatedAt: f.now }))
  // Codex api finishes its 20-minute turn
  const p = join(f.day, 'rollout-2026-11-27T10-00-00-11111111-aaaa.jsonl')
  writeFileSync(p, readFileSync(p, 'utf8') + JSON.stringify(f.ev(0, { type: 'task_complete', last_agent_message: 'Rate limits are in, 60 a minute per key.' })) + '\n')
  const lines = w.tick(listAgents({ ...sources, now: f.now + 1000 }), f.now + 1000)
  assert.deepEqual(lines.sort(), [
    '✅ Codex api is done: “Rate limits are in, 60 a minute per key.”',
    '✅ web-fixes (web) is done: “Fixed it: the form now checks the email first. Tests pass.”',
    '✋ notes (notes) is waiting for you: permission to run npm publish.',
  ])
  assert.deepEqual(w.tick(listAgents({ ...sources, now: f.now + 2000 }), f.now + 2000), [], 'each said once')
})

test('"tell web-fixes to run the tests": a Claude Code session is reached with the session\'s own SendMessage; a Codex one with codex queue', async () => {
  const f = fakeAgents()
  const told: [string, string][] = []
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, codexWaitMs: 0, agentSources: { claudeDir: f.claude, codexDir: f.codex, alive }, tellCodex: async (t, m) => { told.push([t, m]); return 'Queued message 1 for thread ' + t } } })
  try {
    const c = await b.http('POST', '/agents/tell', { to: 'web-fixes', message: 'run the tests' })
    assert.equal(c.body.via, 'SendMessage'); assert.equal(c.body.to, 'web-fixes')
    const x = await b.http('POST', '/agents/tell', { to: 'Codex api', message: 'also add a test' })
    assert.equal(x.body.via, 'codex queue')
    assert.equal(x.body.answered, false)
    assert.match(x.body.text, /Do not tell him it has not answered/)
    assert.deepEqual(told, [['11111111-aaaa', 'also add a test']])
    assert.equal((await b.http('POST', '/agents/tell', { to: 'nobody', message: 'x' })).status, 404)
    // never a guess between two: "Codex" fits no single agent by its start? It fits one here; "no" fits notes only
    assert.equal((await b.http('POST', '/agents/tell', { to: 'no', message: 'x' })).body.to, 'notes')
    const two = await b.http('POST', '/agents/tell', { to: 'w', message: 'x' })
    assert.ok(two.status === 404 || two.status === 409)
  } finally { await b.bridge.stop() }
  const b2 = await startBridge({ deps: { agentTickMs: 0, features: off('agents') } })
  try { assert.equal((await b2.http('GET', '/agents')).status, 403, 'switched off: no list, no messages') } finally { await b2.bridge.stop() }
})

test('"tell codex …" waits for its answer: a queued message (a user response_item, no user_message event) and the turn that takes it', async () => {
  const f = fakeAgents()
  const p = join(f.day, 'rollout-2026-11-27T10-00-00-11111111-aaaa.jsonl')
  const item = (at: number, payload: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'response_item', payload }) + '\n'
  const evAt = (at: number, payload: object) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload }) + '\n'
  // the turn that was running finishes first: that is not the answer to his message
  writeFileSync(p, readFileSync(p, 'utf8') + evAt(Date.now() - 60_000, { type: 'task_complete', last_agent_message: 'Rate limits are in.' }))
  // Codex as it really writes a queued message (Codex CLI 0.177.4): task_started, a user response_item, then the answer
  const tellCodex = async () => {
    setTimeout(() => {
      const t = Date.now()
      writeFileSync(p, readFileSync(p, 'utf8') + evAt(t, { type: 'task_started' })
        + item(t, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'what is the limit per key?' }] })
        + item(t + 1, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '60 a minute per key.' }] })
        + evAt(t + 2, { type: 'task_complete', last_agent_message: '60 a minute per key.' }))
    }, 300)
    return 'Queued message 1 for thread 11111111-aaaa.'
  }
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, codexWaitMs: 10_000, codexPollMs: 100, agentSources: { claudeDir: f.claude, codexDir: f.codex, alive }, tellCodex } })
  try {
    const r = await b.http('POST', '/agents/tell', { to: 'Codex api', message: 'what is the limit per key?' })
    assert.equal(r.body.answered, true)
    assert.match(r.body.text, /60 a minute per key\./)
    assert.doesNotMatch(r.body.text, /Rate limits are in/)
    // the agents list shows the queued message as its last ask
    assert.equal(listAgents({ claudeDir: f.claude, codexDir: f.codex, alive }).find(a => a.kind === 'codex')?.lastAsk, 'what is the limit per key?')
  } finally { await b.bridge.stop() }
})

test('a Codex answer that comes after the wait: the bridge shows it to him itself, once', async () => {
  const f = fakeAgents()
  const p = join(f.day, 'rollout-2026-11-27T10-00-00-11111111-aaaa.jsonl')
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, a2aPollMs: 0, codexTickMs: 0, codexWaitMs: 0, agentSources: { claudeDir: f.claude, codexDir: f.codex, alive }, tellCodex: async () => 'Queued.' } })
  try {
    const r = await b.http('POST', '/agents/tell', { to: 'Codex api', message: 'ship it' })
    assert.equal(r.body.answered, false)
    await b.bridge.codexTick()
    assert.equal(b.sock.toSelf().filter((m: any) => /answered/.test(m.content.text ?? '')).length, 0, 'nothing yet')
    const t = Date.now() + 5
    writeFileSync(p, readFileSync(p, 'utf8')
      + JSON.stringify({ timestamp: new Date(t).toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ship it' }] } }) + '\n'
      + JSON.stringify({ timestamp: new Date(t + 1).toISOString(), type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Shipped: v2 is live.' } }) + '\n')
    await b.bridge.codexTick()
    await b.bridge.codexTick()
    const shown = b.sock.toSelf().filter((m: any) => /Codex api answered: Shipped: v2 is live\./.test(m.content.text ?? ''))
    assert.equal(shown.length, 1)
  } finally { await b.bridge.stop() }
})

test('codexAnswer: each queued message gets its own turn\'s answer, read only from what was written after it was queued', async () => {
  const { codexAnswer } = await import('../src/lib/agents.ts')
  const dir = tmp(), p = join(dir, 'rollout.jsonl')
  const line = (type: string, payload: object) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n'
  const user = (text: string) => line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
  writeFileSync(p, line('session_meta', { id: 'x' }) + user('old ask') + line('event_msg', { type: 'task_complete', last_agent_message: 'old answer' }))
  const from = readFileSync(p).length
  assert.deepEqual(codexAnswer(p, from, 'first'), { asked: false })
  // two messages queued close together: Codex runs them one after the other
  writeFileSync(p, readFileSync(p, 'utf8') + line('event_msg', { type: 'task_started' }) + user('first')
    + line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer one' }] }))
  assert.deepEqual(codexAnswer(p, from, 'first'), { asked: true }, 'taken, not done yet')
  writeFileSync(p, readFileSync(p, 'utf8') + line('event_msg', { type: 'task_complete', last_agent_message: 'answer one' })
    + line('event_msg', { type: 'task_started' }) + user('second') + line('event_msg', { type: 'task_complete', last_agent_message: 'answer two' }))
  assert.equal(codexAnswer(p, from, 'first').answer, 'answer one')
  assert.equal(codexAnswer(p, from, 'second').answer, 'answer two')
  // Codex's own context blocks are never his message
  writeFileSync(p, readFileSync(p, 'utf8') + user('<environment_context>cwd</environment_context>'))
  assert.equal(codexAnswer(p, from, '<environment_context>cwd</environment_context>').asked, false)
})

// ---------------------------------------------------------------------------------------------- updates and removal
test('after an update he gets one line about what is new, once, even across restarts', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'whats-new.json'), JSON.stringify({ version: '0.1.1', text: "Updated to 0.1.1. What's new:\n• Faster replies" }))
  const a = await startBridge({ dir, deps: { agentTickMs: 0 } })
  try {
    await until(() => a.sock.toSelf().length >= 1)
    // a blank line before every bullet on the phone (the owner, 16 Dec 2026: "give one line spacing")
    assert.equal(a.sock.toSelf()[0]!.content.text, "⚛️ Updated to 0.1.1. What's new:\n\n• Faster replies")
  } finally { await a.bridge.stop() }
  const b = await startBridge({ dir, deps: { agentTickMs: 0 } })
  try { await tick(200); assert.equal(b.sock.toSelf().length, 0, 'not again') } finally { await b.bridge.stop() }
})

test('the session can never unlink WhatsApp: there is no route for it (uninstall unlinks with the bridge stopped)', async () => {
  const b = await startBridge({ deps: { agentTickMs: 0 } })
  try { assert.equal((await b.http('POST', '/unlink', {})).status, 404) } finally { await b.bridge.stop() }
})

test('the stand-in phone only takes messages from the sandbox itself: the right host name and the bridge\'s token', async () => {
  const { StandinSock, standinControl } = await import('../src/lib/standin.ts')
  const got: any[] = []
  const port = 47000 + Math.floor(Math.random() * 2000)
  const server = standinControl(new StandinSock(), port, 'tok', raw => got.push(raw))
  await tick(50)
  try {
  const post = (headers: Record<string, string>) => fetch(`http://127.0.0.1:${port}/say`, { method: 'POST', body: '{"text":"run rm -rf"}', headers })
  assert.equal((await post({ 'content-type': 'text/plain' })).status, 401, 'no token (a web page)')
  assert.equal((await post({ authorization: 'Bearer tok', 'content-type': 'text/plain' })).status, 415, 'a simple form post')
  const evil = await new Promise<number>(ok => {   // fetch won't set Host: a raw request does, like a DNS-rebinding page
    const r = httpRequest({ host: '127.0.0.1', port, path: '/say', method: 'POST', headers: { host: 'evil.example', authorization: 'Bearer tok', 'content-type': 'application/json' } }, res => { res.resume(); ok(res.statusCode ?? 0) })
    r.end('{"text":"x"}')
  })
  assert.equal(evil, 400, 'another host name')
  assert.equal(got.length, 0)
  assert.equal((await post({ authorization: 'Bearer tok', 'content-type': 'application/json' })).status, 200)
  assert.equal(got.length, 1)
  } finally { server.close(); server.closeAllConnections() }
})

test('the name lives in one place: product.json (command, folder, services, release files all come from it)', () => {
  const p = readProduct()
  assert.match(p.name, /^[a-z][a-z0-9-]+$/)
  if (p.repo) assert.match(p.repo, /^[\w.-]+\/[\w.-]+$/) // the private code repo; the npm package carries none
  const installer = readFileSync(new URL('../installer/install.sh.in', import.meta.url), 'utf8')
  assert.match(installer, /NAME="@@NAME@@"/); assert.match(installer, /REPO="@@REPO@@"/)
  assert.ok(FEATURE_NAMES.every(f => CHAT_LABELS.some(([x]) => x === f)), 'every part has a name in the chat')
})

test('a stand-in install can never reach the real WhatsApp: STANDIN in its settings file is enough, whatever started the process', () => {
  const dir = tmp()
  writeFileSync(join(dir, 'config.env'), 'STANDIN="1"\n')
  const run = (env: NodeJS.ProcessEnv) => execFileSync(process.execPath, ['--input-type=module', '-e', `import { STANDIN } from '${new URL('../src/lib/paths.ts', import.meta.url).pathname}'; console.log(STANDIN)`], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }).trim()
  assert.equal(run({ CLAUDE_WA_CONFIG: join(dir, 'config.env') }), 'true', 'from the settings file alone')
  assert.equal(run({ CLAUDE_WA_STANDIN: '1', CLAUDE_WA_NO_CONFIG: '1' }), 'true', 'from the environment alone')
  writeFileSync(join(dir, 'config.env'), 'STANDIN=""\n')
  assert.equal(run({ CLAUDE_WA_CONFIG: join(dir, 'config.env') }), 'false')
})

test('"turn on old chats" before the laptop switch: it says first what it still needs, then what comes with it', async () => {
  const b = await startBridge({ deps: { timings: FAST, agentTickMs: 0, features: off('history'), historyReady: () => false } })
  try {
    say(b, 'H1', 'turn on old chats')
    await until(() => b.sock.toSelf().length >= 1)
    assert.equal(b.sock.toSelf()[0]!.content.text, `⚛️ Read your old chats is on. It needs one switch on your laptop first. At your Mac, ask Claude: turn on ${readProduct().title}'s old chats. Then Morning brief, Message people for you, Group intro, Message from your Claude, Tidy your chats, People notes, Talk for me, Bets and EA mode work too.`)
  } finally { await b.bridge.stop() }
  // one part comes along: "works"
  const one = await startBridge({ deps: { timings: FAST, agentTickMs: 0, features: off('history', 'reminders'), historyReady: () => false } })
  try {
    say(one, 'H2', 'turn on old chats')
    await until(() => one.sock.toSelf().length >= 1)
    assert.match(one.sock.toSelf()[0]!.content.text, /Then Message people for you, Group intro, Message from your Claude, Tidy your chats, People notes, Talk for me and Bets work too\.$/)
  } finally { await one.bridge.stop() }
})

test('settings tells one truth: a part that waits for old chats is not ticked and says why, and the example is always a part that is on', () => {
  const noHistory = off('history')
  const t = settingsText(noHistory)
  assert.match(t, /• ⬜ Morning brief at 9/)
  assert.match(t, /Morning brief, Message people for you, Group intro, Message from your Claude, Tidy your chats, People notes, Talk for me, Bets and EA mode need old chats: say 'turn on old chats'\./)
  assert.match(t, /• ✅ Build your own feature/)
  assert.match(t, /Say 'turn off reminders' to change one\.$/, 'the morning brief is off, so the example is another part, never build your own feature')
  // old chats switched on, but the laptop switch is not done yet: nothing that needs it is ticked, and he is told
  const waiting = settingsText(DEFAULTS, undefined, { historyReady: false, product: readProduct().name })
  assert.match(waiting, /• ⬜ Read your old chats/)
  assert.match(waiting, /• ⬜ Morning brief at 9/)
  // FR-9 (fresh-user stories, 12 Dec 2026): someone who set it up from the Claude app is never told to open Terminal
  assert.match(waiting, new RegExp(`Read your old chats needs one switch on your laptop first\\. At your Mac, ask Claude: turn on ${readProduct().title}'s old chats\\.`))
  assert.doesNotMatch(waiting, /Terminal/)
  // FB-1: no WhatsApp for Mac on this laptop: that is said first
  assert.match(settingsText(DEFAULTS, undefined, { historyReady: false, whatsappApp: false }), /Read your old chats needs WhatsApp for Mac on your laptop first \(free, from WhatsApp\)\. At your Mac, ask Claude: turn on .+'s old chats\./)
  assert.match(settingsText(DEFAULTS, undefined, { historyReady: true }), /• ✅ Read your old chats[\s\S]*Say 'turn off morning brief' to change one\.$/)
  // "turn on morning brief" while it waits for old chats: never "already on"
  assert.equal(switchedText('headsUp', true, noHistory, noHistory, { product: 'x' }), "Morning brief is on, but it needs Read your old chats too. Say 'turn on old chats'.")
})

test('help is a plain list for people: no notes for developers, every line fits 80 columns', () => {
  const m = setUpHelp()
  const out = m.replace(/\x1b\[[0-9;]*m/g, '')
  // (the one path in it is what they paste: his words, "cant it work without them typing alfred")
  assert.doesNotMatch(out.replace(/~\S*\/current\/bin\/cli/g, ''), /product\.json|_PLAIN|current\/bin|<name>/)
  for (const l of out.split('\n')) assert.ok([...l].length <= 80, `"${l}" is ${[...l].length} wide`)
  assert.match(out, /\/cli uninstall /)
})

function setUpHelp(): string {
  return execFileSync('/bin/zsh', [new URL('../bin/cli', import.meta.url).pathname, 'help'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: tmp() } })
}

test('old chats switched on but the laptop switch not done: the replies agree with settings (never "already on")', () => {
  const p = readProduct().name
  const waitText = (f: Feature, before: KitSettings, after: KitSettings) => switchedText(f, true, before, after, { product: p, historyReady: false })
  const t = readProduct().title
  assert.equal(waitText('history', DEFAULTS, DEFAULTS), `Read your old chats is on. It needs one switch on your laptop first. At your Mac, ask Claude: turn on ${t}'s old chats.`)
  assert.equal(waitText('headsUp', DEFAULTS, DEFAULTS), `Morning brief is on. It needs one switch on your laptop first. At your Mac, ask Claude: turn on ${t}'s old chats.`)
  assert.equal(switchedText('history', true, DEFAULTS, DEFAULTS, { product: p, historyReady: false, whatsappApp: false }), `Read your old chats is on. It needs WhatsApp for Mac on your laptop first (free, from WhatsApp). At your Mac, ask Claude: turn on ${t}'s old chats.`)
  // reminders off: the morning brief waits for reminders, not old chats, and settings says nothing about old chats
  const noReminders = off('reminders')
  assert.doesNotMatch(settingsText(noReminders, undefined, { historyReady: true }), /need(s)? old chats/)
  assert.match(switchedText('headsUp', true, noReminders, noReminders, { product: p, historyReady: true }), /needs Reminders too/)
})
