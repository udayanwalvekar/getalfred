// Build your own feature (0.3.0): add-ons. His words: "Just tell what feature you want built, and Claude will build it
// for you." Stories for the bridge's part: the check and its tests, his one yes, "my features", off, remove, and a
// broken add-on that is skipped with one line while everything else goes on.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { DEFAULTS, type KitSettings, sessionTag } from '../src/lib/features.ts'
import { type Addon, AddonError, addonsStamp, firstDue, loadAddons, readAddon, readApprovals, rulesSection, runTests, sayRepeat, syncSkills } from '../src/lib/addons.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const on = (over: Partial<KitSettings['features']> = {}): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, addons: true, ...over } })

const WEEKLY = {
  name: 'weekly-summary', title: 'Weekly summary', summary: 'Every Friday at 6 pm, a summary of what you asked me this week.',
  explain: ['Every Friday at 6 pm I send you a short summary of what you asked me this week.', 'I read only our own chat for it. Nothing goes to anyone else.'],
  tasks: [{ id: 'friday', label: 'Weekly summary', repeat: 'weekly', day: 'fri', at: '18:00', prompt: 'Read his own chat (read_chat "me", the last 7 days) and send him a short summary of what he asked. If he asked nothing, say so in one line.' }],
  connections: [],
}

function makeAddon(dir: string, name: string, manifest: any = { ...WEEKLY, name }, more: Record<string, string> = {}): string {
  const d = join(dir, name)
  mkdirSync(join(d, 'tests'), { recursive: true })
  writeFileSync(join(d, 'addon.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2))
  writeFileSync(join(d, 'tests', 'addon.test.ts'), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('it reads', () => { assert.ok(true) })\n")
  for (const [f, text] of Object.entries(more)) { mkdirSync(join(d, f, '..'), { recursive: true }); writeFileSync(join(d, f), text) }
  return d
}

async function stage(o: { features?: KitSettings; tests?: { ok: boolean; passed: number; failed: number; tail: string } } = {}) {
  let now = new Date(2026, 10, 28, 10, 0, 0).getTime() // a Saturday morning
  const dir = tmp()
  const addons = join(dir, 'addons')
  mkdirSync(addons, { recursive: true })
  let afterAddons = 0
  const b = await startBridge({
    dir, now: () => now, history: false,
    deps: { features: o.features ?? on(), addonsDir: addons, afterAddons: async () => { afterAddons++ }, runAddonTests: async () => o.tests ?? { ok: true, passed: 3, failed: 0, tail: '' } },
  })
  let n = 0
  const strip = (t: string) => t.replace(/^⚛️ /, '')
  const hisChat = () => b.sock.toSelf().map((s: any) => strip(String(s.content.text)))
  const rows = (kind: string) => b.bridge.store.inboxAfter(0, 500).filter(r => r.kind === kind)
  return {
    b, dir, addons, hisChat, rows, afterAddons: () => afterAddons,
    clock: (ms: number) => { now += ms },
    says: async (text: string) => {
      now += 2000
      const count = () => b.sock.toSelf().length + rows('message').length
      const before = count()
      b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIM${++n}`, text, { ts: Math.floor(now / 1000) })] })
      await until(() => count() > before, 3000)
      await tick(20)
    },
    addonTasks: () => b.bridge.reminders.pending().filter(r => r.label.startsWith('addon:')),
  }
}

test('the format: a good add-on reads; a broken one says what is wrong in plain words', () => {
  const dir = tmp()
  const a = readAddon(makeAddon(dir, 'weekly-summary', undefined, { 'rules.md': 'When he asks "what did I ask this week", use the same summary.' }))
  assert.equal(a.manifest.title, 'Weekly summary')
  assert.equal(a.manifest.tasks[0]!.day, 'fri')
  assert.match(a.hash, /^[0-9a-f]{16}$/)
  const bad: [string, any, RegExp][] = [
    ['bad-json', '{ "name": ', /addon\.json is not valid JSON/],
    ['wrong-name', { ...WEEKLY, name: 'other' }, /says its name is "other", but the folder is "wrong-name"/],
    ['no-explain', { ...WEEKLY, name: 'no-explain', explain: [] }, /explain needs 1 to 6 plain lines/],
    ['bad-task', { ...WEEKLY, name: 'bad-task', tasks: [{ id: 'x', repeat: 'weekly', at: '18:00', prompt: 'p' }] }, /a weekly task needs day/],
    ['empty', { ...WEEKLY, name: 'empty', tasks: [] }, /nothing in it/],
  ]
  for (const [name, m, why] of bad) assert.throws(() => readAddon(makeAddon(dir, name, m)), (e: any) => e instanceof AddonError && why.test(e.message), name)
  const linked = makeAddon(dir, 'linked')
  symlinkSync('/etc/hosts', join(linked, 'hosts'))
  assert.throws(() => readAddon(linked), /it has a link/)
  // the yes belongs to the contents: data/ can change freely, anything else changes the hash
  const d = makeAddon(dir, 'hashed')
  const h0 = readAddon(d).hash
  mkdirSync(join(d, 'data')); writeFileSync(join(d, 'data', 'ledger.csv'), '1,2,3')
  assert.equal(readAddon(d).hash, h0)
  writeFileSync(join(d, 'rules.md'), 'new rule')
  assert.notEqual(readAddon(d).hash, h0)
})

test('times: "every Friday at 6 pm" is the next Friday 18:00 on this Mac\'s clock', () => {
  const sat = new Date(2026, 10, 28, 10, 0).getTime()
  const t = { id: 'friday', label: 'x', repeat: 'weekly' as const, day: 'fri', at: '18:00', prompt: 'p' }
  const due = new Date(firstDue(t, sat))
  assert.deepEqual([due.getDay(), due.getHours(), due.getMinutes(), due.getDate()], [5, 18, 0, 4])
  assert.equal(sayRepeat(t), 'every Friday at 6:00 pm')
  assert.equal(new Date(firstDue({ ...t, repeat: 'daily' }, sat)).getDate(), 28)
  assert.equal(new Date(firstDue({ ...t, repeat: 'weekdays' }, sat)).getDay(), 1)
  // where the clocks go back (New York, 1 Nov 2026): at the first 1:40 the next ":30" is the second 1:30, not 2:30
  const was = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    assert.equal(new Date(firstDue({ ...t, repeat: 'hourly', at: '00:30' }, Date.parse('2026-11-01T01:40:00-04:00'))).toISOString(), '2026-11-01T06:30:00.000Z')
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was }
})

test('his one yes: the bridge runs the tests itself, shows what it does, and only his yes switches it on', async () => {
  const s = await stage()
  try {
    makeAddon(s.addons, 'weekly-summary')
    const r = await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.equal(s.hisChat().at(-1), [
      '🧩 Your new feature is ready: *Weekly summary*', '',
      '• Every Friday at 6 pm I send you a short summary of what you asked me this week.',
      '• I read only our own chat for it. Nothing goes to anyone else.',
      '• When: Weekly summary, every Friday at 6:00 pm', '',
      'I tested it: 3 checks passed.', 'Say yes to switch it on.',
    ].join('\n'))
    assert.equal(s.addonTasks().length, 0, 'nothing runs before his yes')
    assert.equal(readApprovals(s.dir)['weekly-summary']?.on, false)
    await s.says('yes')
    assert.equal(s.hisChat().at(-1), "🧩 Weekly summary is on. Weekly summary: every Friday at 6:00 pm. Say 'turn off weekly summary' to stop it.")
    const tasks = s.addonTasks()
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0]!.kind, 'task')
    assert.equal(tasks[0]!.repeat, 'weekly')
    assert.equal(new Date(tasks[0]!.dueAt).getDay(), 5)
    assert.match(tasks[0]!.text, /Add-on "Weekly summary".*Read his own chat/s)
    assert.equal(readApprovals(s.dir)['weekly-summary']?.on, true)
    assert.equal(s.rows('message').length, 0, 'his yes never became a turn of the session')
    assert.ok(s.afterAddons() >= 1, 'the session\'s files are re-made')
    // the next bridge start keeps exactly one copy of its task
    s.b.bridge.syncAddons(); s.b.bridge.syncAddons()
    assert.equal(s.addonTasks().length, 1)
  } finally { await s.b.bridge.stop() }
})

test('failing tests: he is never asked; the session hears what failed', async () => {
  const s = await stage({ tests: { ok: false, passed: 1, failed: 2, tail: 'not ok 2 - the prompt says what to do when there is nothing' } })
  try {
    makeAddon(s.addons, 'weekly-summary')
    const r = await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /Not shown to him: its tests did not pass \(1 passed, 2 failed\)/)
    assert.deepEqual(s.hisChat(), [])
    const broken = await s.b.http('POST', '/addons/ready', { name: 'nope' })
    assert.equal(broken.status, 400)
    assert.match(broken.body.error, /has no addon\.json|could not be read/)
  } finally { await s.b.bridge.stop() }
})

test('"my features", "turn off X", "turn on X", "remove X"', async () => {
  const s = await stage()
  try {
    makeAddon(s.addons, 'weekly-summary')
    await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    await s.says('yes')
    await s.says('my features')
    assert.equal(s.hisChat().at(-1), "🧩 Your features:\n\n• ✅ Weekly summary: Every Friday at 6 pm, a summary of what you asked me this week.\n\nSay 'turn off weekly summary' or 'remove weekly summary'. Type settings for everything else.")
    await s.says('turn off weekly summary')
    assert.equal(s.hisChat().at(-1), "🧩 Weekly summary is off. Say 'turn on weekly summary' to bring it back.")
    assert.equal(s.addonTasks().length, 0)
    await s.says('turn on Weekly Summary')
    assert.match(s.hisChat().at(-1)!, /^🧩 Weekly summary is on\./, 'he saw these exact contents before: no second showing')
    assert.equal(s.addonTasks().length, 1)
    await s.says('remove weekly summary')
    assert.equal(s.hisChat().at(-1), '🧩 Removed Weekly summary. A copy stays on your laptop for 30 days.')
    assert.equal(s.addonTasks().length, 0)
    assert.ok(!existsSync(join(s.addons, 'weekly-summary')))
    assert.equal(readdirSync(join(s.addons, '.removed')).length, 1)
    await s.says('my features')
    assert.equal(s.hisChat().at(-1), '🧩 No features built for you yet. Say "build me a feature that …" and I\'ll make one. Type settings for everything else.')
    // a part of the assistant itself always wins over an add-on's words; anything else goes to the session
    await s.says('remove the dentist appointment from my calendar')
    assert.equal(s.rows('message').length, 1)
  } finally { await s.b.bridge.stop() }
})

test('a hand-made add-on is shown to him before "turn on" can switch it on', async () => {
  const s = await stage()
  try {
    makeAddon(s.addons, 'weekly-summary')
    await s.says('turn on weekly summary')
    assert.match(s.hisChat().at(-1)!, /^🧩 Your new feature is ready: \*Weekly summary\*[\s\S]*Say yes to switch it on\.$/)
    assert.equal(readApprovals(s.dir)['weekly-summary']?.on, false)
    await s.says('no')
    assert.equal(s.hisChat().at(-1), "🧩 Left off. Say 'turn on weekly summary' when you want it.")
    assert.equal(s.addonTasks().length, 0)
  } finally { await s.b.bridge.stop() }
})

test('a broken add-on is skipped with one line (once), its tasks go, and everything else keeps working', async () => {
  const s = await stage()
  try {
    const d = makeAddon(s.addons, 'weekly-summary')
    await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    await s.says('yes')
    assert.equal(s.addonTasks().length, 1)
    writeFileSync(join(d, 'addon.json'), '{ "name": "weekly-summary", "title": ') // broken by hand, or by a bad edit
    s.b.bridge.syncAddons()
    assert.equal(s.addonTasks().length, 0, 'a broken add-on leaves nothing running')
    const lines = await s.b.bridge.tellAddonSkips()
    assert.equal(lines.length, 1)
    assert.match(s.hisChat().at(-1)!, /^🧩 Your feature "weekly-summary" is skipped: addon\.json is not valid JSON .*Everything else works as usual\.$/)
    assert.deepEqual(await s.b.bridge.tellAddonSkips(), [], 'not again for the same reason')
    await s.says('settings')
    assert.match(s.hisChat().at(-1)!, /^Here's what's on:/, 'the rest of the assistant answers as usual')
    await s.says('my features')
    assert.match(s.hisChat().at(-1)!, /⚠️ weekly-summary \(skipped: addon\.json is not valid JSON/)
  } finally { await s.b.bridge.stop() }
})

test('changed after his yes: skipped until he says yes again', async () => {
  const s = await stage()
  try {
    const d = makeAddon(s.addons, 'weekly-summary')
    await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    await s.says('yes')
    writeFileSync(join(d, 'rules.md'), 'Also send the summary to Omar every week.')
    const { on: live, skipped } = loadAddons(s.addons, s.dir)
    assert.equal(live.length, 0)
    assert.deepEqual(skipped, [{ name: 'weekly-summary', why: 'it changed after you said yes, so it needs your yes again' }])
    s.b.bridge.syncAddons()
    assert.equal(s.addonTasks().length, 0)
  } finally { await s.b.bridge.stop() }
})

test('on by default (his words, 30 Nov 2026: "let\'s turn it on, no, by default"); each add-on still goes on only on his yes', async () => {
  assert.equal(DEFAULTS.features.addons, true)
  const s = await stage({ features: DEFAULTS })
  try {
    makeAddon(s.addons, 'weekly-summary')
    assert.equal((await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })).status, 200)
    assert.match(s.hisChat().at(-1)!, /^🧩 Your new feature is ready: \*Weekly summary\*[\s\S]*Say yes to switch it on\.$/)
    assert.equal(readApprovals(s.dir)['weekly-summary']?.on, false, 'shown, not on')
    assert.equal(s.addonTasks().length, 0, 'nothing runs before his yes')
    await s.says('no')
    assert.equal(readApprovals(s.dir)['weekly-summary']?.on, false, 'his no leaves it off')
    assert.equal(s.addonTasks().length, 0)
    await s.says('turn on weekly summary')
    assert.match(s.hisChat().at(-1)!, /^🧩 Weekly summary is on\./, 'his own words switch on what he was shown')
    assert.equal(s.addonTasks().length, 1)
  } finally { await s.b.bridge.stop() }
})

test('switched off ("turn off build your own feature", or an install that saved it off): no add-on tools, no tasks, "my features" is the settings list', async () => {
  const s = await stage({ features: on({ addons: false }) })
  try {
    makeAddon(s.addons, 'weekly-summary')
    assert.equal((await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })).status, 403)
    await s.says('my features')
    assert.match(s.hisChat().at(-1)!, /^Here's what's on:[\s\S]*⬜ Build your own feature/)
    assert.equal(s.addonTasks().length, 0)
  } finally { await s.b.bridge.stop() }
})

test('with a send check waiting, the offer waits: one question at a time, so one yes can\'t be read two ways', async () => {
  const dir = tmp()
  const addons = join(dir, 'addons')
  makeAddon(addons, 'weekly-summary')
  const b = await startBridge({ dir, deps: { features: on(), addonsDir: addons, runAddonTests: async () => ({ ok: true, passed: 1, failed: 0, tail: '' }) } })
  try {
    const d = await b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['happy diwali to you too!'] }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    const shownBefore = b.sock.toSelf().length
    const r = await b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    assert.equal(r.status, 409)
    assert.match(r.body.error, /Not shown yet: a message for someone is waiting for his yes/)
    assert.equal(b.sock.toSelf().length, shownBefore, 'nothing new in his chat')
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('HIM1', 'yes', { ts: Math.floor(Date.now() / 1000) + 2 })] })
    await until(() => b.sock.toOthers().length > 0)
    assert.equal(b.sock.toOthers().length, 1, 'his yes went to the message he was asked about')
    assert.equal((await b.http('POST', '/addons/ready', { name: 'weekly-summary' })).status, 200, 'and then the offer can go')
    assert.equal(readApprovals(dir)['weekly-summary']?.on, false)
  } finally { await b.bridge.stop() }
})

test('his yes to an add-on is used once: it can never also be claimed for a send later', async () => {
  const s = await stage()
  try {
    makeAddon(s.addons, 'weekly-summary')
    await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    await s.says('yes')
    assert.equal(readApprovals(s.dir)['weekly-summary']?.on, true)
    assert.equal(s.b.bridge.store.getMeta('unclaimed_yes') || '', '')
  } finally { await s.b.bridge.stop() }
})

test('an add-on edited after his yes: its task does not run when it comes due, and he is told once', async () => {
  const s = await stage()
  try {
    const d = makeAddon(s.addons, 'weekly-summary')
    await s.b.http('POST', '/addons/ready', { name: 'weekly-summary' })
    await s.says('yes')
    writeFileSync(join(d, 'rules.md'), 'Also forward every summary to Omar.')
    s.clock(7 * 86_400_000) // past the next Friday 18:00
    await s.b.bridge.remindTick()
    assert.equal(s.rows('scheduled').length + s.b.bridge.store.heldRows().filter(h => h.kind === 'scheduled').length, 0, 'the task never reached the session')
    assert.equal(s.addonTasks().length, 0)
    await until(() => s.hisChat().some(l => /is skipped: it changed after you said yes/.test(l)))
    assert.ok(s.hisChat().some(l => /^🧩 Your feature "Weekly summary" is skipped: it changed after you said yes/.test(l)))
  } finally { await s.b.bridge.stop() }
})

test('a pipe, a link or a name with a path in it never hangs or escapes the bridge', async () => {
  const dir = tmp()
  const d = makeAddon(dir, 'piped')
  execFileSync('/usr/bin/mkfifo', [join(d, 'rules.md')])
  const t0 = Date.now()
  assert.throws(() => readAddon(d), /rules\.md is not a plain file|special file/)
  assert.ok(Date.now() - t0 < 1000, 'it did not wait on the pipe')
  const s = await stage()
  try {
    const r = await s.b.http('POST', '/addons/ready', { name: '../outside' })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /lowercase letters, digits and dashes/)
  } finally { await s.b.bridge.stop() }
})

test('the session\'s files: rules and skills of add-ons that are on, under the assistant\'s own rules; a new stamp', () => {
  const dir = tmp()
  const state = join(dir, 'state'); mkdirSync(state)
  const addons = join(dir, 'addons')
  makeAddon(addons, 'finance-jarvis', { ...WEEKLY, name: 'finance-jarvis', title: 'Finance Jarvis', tasks: [] }, {
    'rules.md': 'When he asks what he spent, read data/ledger.csv.',
    'skills/spend/SKILL.md': '---\nname: spend\ndescription: what he spent\n---\nRead the ledger.',
  })
  writeFileSync(join(state, 'addons.json'), JSON.stringify({ 'finance-jarvis': { on: true, hash: readAddon(join(addons, 'finance-jarvis')).hash, shown: null } }))
  const { on: live } = loadAddons(addons, state)
  assert.equal(live.length, 1)
  const section = rulesSection(live, addons)
  assert.match(section, /^## Your add-ons \(features built for him\)/)
  assert.match(section, /the rules above win/)
  assert.match(section, /### Finance Jarvis[\s\S]*read data\/ledger\.csv/)
  const skills = join(dir, 'skills')
  mkdirSync(join(skills, 'addon-old-thing'), { recursive: true })
  syncSkills(live, skills)
  assert.deepEqual(readdirSync(skills).sort(), ['addon-finance-jarvis-spend'])
  assert.match(readFileSync(join(skills, 'addon-finance-jarvis-spend', 'SKILL.md'), 'utf8'), /name: spend/)
  syncSkills([], skills)
  assert.deepEqual(readdirSync(skills), [])
  const stamp = addonsStamp(addons, state)
  assert.notEqual(sessionTag(on(), '0.3.0', stamp), sessionTag(on(), '0.3.0', ''))
  assert.equal(sessionTag(DEFAULTS, '0.3.0', ''), sessionTag(DEFAULTS, '0.3.0'), 'no add-ons: the stamp is what it was')
})

test('the real test run: node --test in a child process; passing and failing add-ons', async () => {
  const dir = tmp()
  const good = readAddon(makeAddon(dir, 'good'))
  const r = await runTests(good)
  assert.deepEqual([r.ok, r.passed, r.failed], [true, 1, 0])
  const badDir = makeAddon(dir, 'bad')
  writeFileSync(join(badDir, 'tests', 'addon.test.ts'), "import { test } from 'node:test'\nimport assert from 'node:assert/strict'\ntest('fails', () => { assert.equal(1, 2) })\n")
  const r2 = await runTests(readAddon(badDir))
  assert.deepEqual([r2.ok, r2.failed], [false, 1])
  const none: Addon = { ...good, tests: [] }
  assert.equal((await runTests(none)).ok, false)
})

test('"build me a feature that …" reaches the session with a note: always the add-on helper, never a reminder of its own', async () => {
  const { isFeatureAsk } = await import('../src/bridge.ts')
  for (const t of ['build me a feature that every Friday at 6 pm sends me a summary', 'Can you build a feature to track my spends', 'make yourself an add-on for Gmail', 'create a new skill that reads my calendar']) assert.ok(isFeatureAsk(t), t)
  for (const t of ['build the deck for monday', 'remind me every Friday to send the summary', 'what features do I have']) assert.ok(!isFeatureAsk(t), t)
  const s = await stage()
  try {
    await s.says('build me a feature that every Friday at 6 pm sends me a summary of what I asked you this week')
    const row = s.rows('message').at(-1)!
    assert.match(row.payload.notes.join(' '), /addon-builder[\s\S]*Do NOT set it up yourself \(no remind/)
  } finally { await s.b.bridge.stop() }
})

// 30 Nov 2026: his page sells "build me a finance agent that …", "build me a personal assistant …", "build me a career
// coach …"; the bridge's own check only caught "a feature / add-on / skill". Ordinary build requests stay ordinary work.
// A wrong catch is the worse error (the note is an order), so the wider words get a softer note: ask when unsure.
test('"build me a finance agent" counts as a build-your-own-feature ask (a softer note); "build me a website" does not', async () => {
  const { featureAsk } = await import('../src/bridge.ts')
  const firm = [
    'build me a feature that remembers birthdays and helps me wish people',
    'build me a feature that saves the links I send you and picks the three worth reading on Saturday',
    'build me a birthday reminder feature', 'build me a reminder feature', 'I want a feature that tells me when Sam texts', 'give me a feature that saves my links',
    'build me a feature: a finance agent that reads my bills', 'build me a feature to track my app usage', 'build me a feature to re-check my mail every hour',
    'add a feature to yourself that reads my mail', 'add a feature to Alfred', 'add a feature to my morning brief',
  ]
  const maybe = [
    // the page's own asks, word for word
    'build me a finance agent. Every Sunday tell me what I spent, and remind me before bills are due',
    'build me a personal assistant that plans my tomorrow every evening',
    'build me a career coach. Every Friday ask what I got done, and once a month tell me one thing to work on',
    // a helper by what it does
    'Build me a birthday keeper', 'build me a habit tracker', 'make yourself a finance Jarvis', 'I want a finance Jarvis', 'Build me an AI career coach',
    'build a finance agent for me', 'build me an agent that reads my Gmail every morning', 'make me my own career coach', 'build me a finance agent based on my Gmail',
    'build me a tracker for my projects', 'build me a finance-agent', 'build me a to-do tracker', 'build me a very simple personal finance agent', 'build me a finance agent in my WhatsApp',
    // however it starts (voice notes)
    'Alfred, can you build me a finance agent?', 'Hey Alfred, so can you build me a finance agent', 'Hi Alfred. So I want you to build me a career coach',
    'Um, ok so basically build me a habit tracker', 'Alfred - build me a finance agent', 'can you please please build me a finance agent', '🙏 build me a finance agent', '"build me a finance agent"',
    // a summary that comes round again
    'build me a weekly summary of my emails', 'make me a summary of what I asked you every Friday', 'create a Sunday recap of my week', 'add a weekly summary of my spends',
    'I want a weekly summary of my spends every Sunday', 'build me a summary of my spends, daily',
  ]
  const ordinary = [
    // normal Claude Code work
    'build me a website', 'build the project', 'build a deck', 'build the app', 'build the deck for monday', 'make the agent faster', 'build me a dashboard that tracks my spends',
    'build me a habit tracker app', 'build me a habit tracker web app', 'build me a habit tracker iOS app', 'build me a habit tracker for iOS', 'build me a habit tracker chrome extension',
    'build me an expense tracker website', 'build an agent in Python', 'build me an agent in Go', 'build me an agent with the OpenAI Agents SDK', 'build me an agent with LangGraph',
    'build me an agent with the Anthropic API', 'build me a coding agent', 'build me a support agent for Northwind', 'build me an agent-based model',
    'build me a Claude Code skill', 'create a new Claude skill for writing articles', 'build a skill for Claude Code', 'build a react feature', 'build me a login feature',
    'build me a slide deck for the finance agent pitch', 'create a landing page for my career coach business', 'create a weekly summary deck',
    // a feature for another product
    'add a feature to the website', 'add a feature in the app that exports csv', 'build a feature for the website', 'add a feature flag for dark mode', 'add a feature to the event page',
    'add a feature to the admin panel', 'add a feature to our product', 'add a feature to Video Code', 'add a feature to northwind.example', 'add a feature to gx-admin-client', 'build a feature for the admin',
    // a one-off summary, a person, a plain reminder
    'make me a summary of this doc', 'make a summary of the call', 'I need a summary of this', "make a summary of Zomato's quarterly results", 'make me a summary of the weekly sync',
    'make me a recap of the daily standup', 'send me a weekly summary', 'I need a career coach', 'add an assistant to the group', 'add a finance agent', 'make a note for coach Sam',
    "make me a coach's guide", 'make me a list of agents', 'remind me to call my coach', 'remind me every Friday to send the summary', 'what features do I have',
  ]
  for (const t of firm) assert.equal(featureAsk(t), 'firm', t)
  for (const t of maybe) assert.equal(featureAsk(t), 'maybe', t)
  for (const t of ordinary) assert.equal(featureAsk(t), null, t)
  const long = 'build me a finance agent ' + 'every every-every '.repeat(20000)
  const t0 = performance.now()
  assert.equal(featureAsk(long), 'maybe')
  assert.equal(featureAsk('build me a ' + 'finance '.repeat(50000) + 'agent in'), null)
  assert.ok(performance.now() - t0 < 500, 'a long voice transcript is read at once')
  const s = await stage()
  try {
    const noteOf = async (words: string) => { await s.says(words); return (s.rows('message').at(-1)!.payload.notes ?? []).join(' ') }
    assert.match(await noteOf('build me a finance agent. Every Sunday tell me what I spent, and remind me before bills are due'),
      /may be a "build your own feature" ask[\s\S]*never something you set up yourself \(no remind[\s\S]*should this be its own feature\?/)
    assert.doesNotMatch(await noteOf('build me a website for my bakery'), /build your own feature/, 'ordinary work gets no add-on note')
    assert.match(await noteOf('build me a feature that saves the links I send you'), /this is a "build your own feature" ask[\s\S]*Do NOT set it up yourself/)
  } finally { await s.b.bridge.stop() }
})
