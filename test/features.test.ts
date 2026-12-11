// Parts he can switch off (node scripts/features.ts off NAME). A part that is off is really off: the
// session is not offered its tools, the bridge refuses its routes, its rules are left out of what the
// session reads, and nothing about it reaches him. One story per part, told from his side.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULTS, FEATURE_NAMES, type Feature, type KitSettings, OFF_BEFORE_0_6, OFF_BY_DEFAULT, isOn, normalize, readSettings, renderRules, sessionTag, writeSettings } from '../src/lib/features.ts'
import { TOOLS, instructions, toolsFor, callTool } from '../src/channel.ts'
import { decideWatch, emptyState, sessionModel } from '../src/lib/watchdog.ts'
import { HEADS_UP_LABEL } from '../scripts/heads-up.ts'
import { SELF_JID, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const TEMPLATE = readFileSync(new URL('../home/CLAUDE.template.md', import.meta.url), 'utf8')
const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const off = (...fs: Feature[]): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, ...Object.fromEntries(fs.map(f => [f, false])) } })
const names = (s: KitSettings) => toolsFor(s).map(t => t.name)

/** The group intro part of what the session reads: from its first line to the next top-level line. */
function groupPart(text: string, start: RegExp): string {
  const i = text.search(start)
  assert.ok(i >= 0, 'the group intro rule is there')
  const rest = text.slice(i)
  const end = rest.slice(1).search(/\n(- |<|#)/)
  return end < 0 ? rest : rest.slice(0, end + 1)
}

test('group intro reads before it writes (30 Nov 2026): his chat with each, their people note, his email, his own intros; asks only what they leave open; writes the way he introduces people', () => {
  const people = DEFAULTS
  const noPeople = { ...DEFAULTS, features: { ...DEFAULTS.features, people: false } }
  assert.ok(isOn(people, 'people') && !isOn(noPeople, 'people'), 'people notes start on (0.6.0); off here')
  for (const [label, s] of [['people notes off', noPeople], ['people notes on', people]] as const) {
    // CLAUDE.md only: the channel instructions stay under what Claude Code keeps of them (test/channel.test.ts)
    assert.doesNotMatch(instructions(true, s), /Group intro/, `${label}: not in the channel instructions`)
    const g = groupPart(renderRules(TEMPLATE, s), /- \*\*Group intro: a new group/)
    const at = `CLAUDE.md, ${label}`
    // the order: find each chat, read, his intros, ask only what is missing, write like his, then the one check
    const order = ['list_chats', 'read_chat', 'Gmail', '\n' + '@' + 'intros.md\n', 'do not ask him anything', "What's the context for", 'Work or personal?', 'his intros from step 3', 'Letting you folks take this ahead', '"Lena, please meet Sam." with who Sam is', 'Work:', 'Personal:', 'A group with them that he already has', 'only item is the group']
    let last = -1
    for (const w of order) {
      const k = g.indexOf(w)
      assert.ok(k > last, `${at}: "${w}" comes after the step before it\n${g}`)
      last = k
    }
    // his words (30 Nov 2026): "Why should it ask me work or personal if the person has told them on email or on WhatsApp?"
    assert.match(g, /Decide from what you read; ask only what it does not tell you/, at)
    assert.match(g, /If the chats or emails already show why they should meet and whether it is work or personal \(one of them asked him "connect me with a designer"/, `${at}: a clear chat means no question`)
    assert.match(g, /"Work or personal\?" only when the chats leave that open/, `${at}: never asked by default`)
    assert.match(g, /"What's the context for Chen\?" for someone the chats say nothing useful about \(ask it outright: a hint like "not sure where Chen fits" is not enough\)/, `${at}: a live run's hint was not a question`)
    assert.match(g, /end your turn/, `${at}: a question ends the turn, so his answer comes back before any words go up`)
    assert.match(g, /No intro words in that message/, `${at}: the question carries no words meant for them (the first time he sees those is the check)`)
    assert.doesNotMatch(g, /Skip the question only when his ask/, `${at}: the old ask-by-default rule is gone`)
    // his words: "see how I introduce, and then do that": his own intros pulled in from intros.md, the search only without them
    assert.match(g, /a few of his own recent intros, read from his WhatsApp when this chat started \(`intros\.md` in this folder\):\n\n@intros\.md\n\n/, `${at}: the import on a line of its own`)
    assert.match(g, /They are the model for the message: write the new one in their shape, words, casing and length, even when the reason to meet is obvious\. Never reuse their names, facts or group names\./, at)
    assert.match(g, /put your draft next to them: the same greeting, the same way of pairing people .*If it does not read like one of his, rewrite it\./, `${at}: the live run wrote its own words with his intros right there`)
    assert.match(g, /If `intros\.md` shows none, `search_messages` with kind "group" for "please meet"/, at)
    assert.match(g, /"Sam, please meet Lena\." with who Lena is, then "Lena, please meet Sam\." with who Sam is/, `${at}: both ways, as he does`)
    assert.match(g, /With none, this shape: "Hey folks,\\n\\nVery happy to make this intro\.\\n\\nSam, please meet Lena\. .*Letting you folks take this ahead\."/, `${at}: one whole example (the live run without his intros did not use the shape from its description)`)
    assert.match(g, /One warm line, only when his words or the chats back it/, `${at}: a live run took "one of the sharpest designers I know" from the example with nothing behind it`)
    assert.match(g, /One message, or two at most \(a greeting, then the intro\)/, `${at}: a live run sent four`)
    assert.match(g, /Short when the reason is simple .*a paragraph each when there is real context/, `${at}: as long as his own, not a fixed length`)
    assert.match(g, /named the way he names his groups/, at)
    assert.match(g, /the bridge refuses the check and names it\. Tell him in one line \("You already have Northwind <> Tidewater with both\. Write there, or a new group\?"\) and end your turn; only on his "new group", put it up again with `group\.new_anyway: true`\. A new group never takes the name of one of his chats either\./, `${at}: a live run on his real chats remade an existing group`)
    assert.match(g, /Never reuse their names, facts or group names\./, at)
    assert.match(g, /in `note` what you went by and which of his intros you followed/, `${at}: one place for the note`)
    assert.doesNotMatch(g.slice(g.indexOf('With none, this shape')), /^[^(]*sharpest/, `${at}: the example has no praise of its own (a live run copied it)`)
    assert.match(g, /read only, never send or draft there/, `${at}: his email is only read`)
    assert.match(g, /role, company/, `${at}: work intros say who each one is`)
    assert.match(g, /warm and casual/, `${at}: personal intros are warm`)
    assert.match(g, /happy for the others to know: nothing about money \(a funding round, a raise, a price, a salary\) unless he says to, nothing about health or what they told him in private/, `${at}: a live run told the group about a funding round`)
    assert.doesNotMatch(g, /bare|no roles or pitch recap|two to four lines/i, `${at}: the old rules are replaced`)
    // the people note only when people notes are on (it would point at pages that do not exist)
    if (s === people) {
      assert.match(g, /people note/, at)
      assert.match(g, /people\/INDEX\.md/, at)
      assert.match(g, /Role and company from a people note are fine; never a quote, and nothing only the note says/, `${at}: in step with the people notes' own privacy line`)
      assert.match(g, /goes into their (people note|page) in the same turn, with the date/, `${at}: what he says about someone is kept`)
    } else assert.doesNotMatch(g, /people note|people\/INDEX/, `${at}: no people notes while they are off`)
    // the rest of the part as before
    assert.match(g, /ONE contact that holds all the words/, at)
    assert.match(g, /invite link/, at)
    assert.match(g, /Not sure the group was made/, at)
  }
  // group intro off: no import of his intros at all
  assert.doesNotMatch(renderRules(TEMPLATE, { ...DEFAULTS, features: { ...DEFAULTS.features, groupIntro: false } }), /@intros\.md/)
  // nowhere the session reads still says intros are bare
  for (const s of [DEFAULTS, people]) {
    assert.doesNotMatch(instructions(true, s), /Intro messages are bare|no roles or pitch recap/)
    assert.doesNotMatch(renderRules(TEMPLATE, s), /Intro messages are bare|no roles or pitch recap/)
  }
  // the tool itself points at the order
  const tool = toolsFor(DEFAULTS).find(t => t.name === 'send_check') as any
  assert.match(tool.description, /only after reading their chats, and asking him only what they do not tell you/)
})

test('the settings file: a version, every part on by default, the Sonnet session, the ⚛️ prefix; a broken file falls back value by value', () => {
  const dir = tmp()
  assert.deepEqual(readSettings(dir), DEFAULTS, 'no file yet: everything on')
  assert.equal(DEFAULTS.version, 1)
  assert.deepEqual(FEATURE_NAMES.filter(f => !DEFAULTS.features[f]), [], 'every part on (his words, 11 Dec 2026: "Alfred by default should have all the features on")')
  assert.deepEqual(OFF_BY_DEFAULT, [])
  assert.equal(DEFAULTS.features.addons, true, 'build your own feature is on by default (his words, 30 Nov 2026: "let\'s turn it on, no, by default")')
  assert.equal(DEFAULTS.model, 'sonnet'); assert.equal(DEFAULTS.effort, 'medium'); assert.equal(DEFAULTS.replyPrefix, '⚛️ ')
  writeSettings(dir, off('reminders'))
  assert.equal(readSettings(dir).features.reminders, false)
  const n = normalize({ features: { talker: 'yes', voice: false }, model: 'rm -rf /', replyPrefix: 'a\nb' })
  assert.equal(n.features.talker, true, 'a value that is not true/false keeps the default')
  assert.equal(n.features.voice, false)
  assert.equal(n.model, 'sonnet', 'a model name that is not a plain name is refused')
  assert.equal(n.replyPrefix, '⚛️ ')
  assert.notEqual(sessionTag(DEFAULTS), sessionTag(off('voice')), 'flipping a part changes the stamp the watchdog compares')
})

test('0.6.0: every part on for a new install; an install that already has a settings file keeps what it had, also a file from before a part existed', () => {
  const fresh = tmp()
  assert.ok(FEATURE_NAMES.every(f => readSettings(fresh).features[f]), 'no file yet (a new install): every part on')
  // a file saved by 0.5.0's setup: every switch written, three of them off
  const saved = tmp()
  writeFileSync(join(saved, 'kit-settings.json'), JSON.stringify({ version: 1, features: { ...DEFAULTS.features, people: false, talkForMe: false, agentRelay: false } }))
  assert.deepEqual(FEATURE_NAMES.filter(f => !readSettings(saved).features[f]), ['agentRelay', 'people', 'talkForMe'], 'a saved switch always wins')
  // a file from an older version, made before those parts existed and never switched since: no line for them, and that install had them off
  const old = tmp()
  writeFileSync(join(old, 'kit-settings.json'), JSON.stringify({ version: 1, features: { talker: true, history: true, sendChecks: false } }))
  assert.deepEqual(OFF_BEFORE_0_6, ['people', 'talkForMe', 'agentRelay'])
  for (const f of OFF_BEFORE_0_6) assert.equal(readSettings(old).features[f], false, `${f}: still off`)
  assert.equal(readSettings(old).features.sendChecks, false, 'its own lines are kept')
  assert.equal(readSettings(old).features.addons, true, 'a part that was on by default before stays on by default')
  // an unreadable file: the defaults, but as an install that has a file (those three off, as before 0.6.0)
  const broken = tmp()
  writeFileSync(join(broken, 'kit-settings.json'), '{ not json')
  assert.deepEqual(FEATURE_NAMES.filter(f => !readSettings(broken).features[f]), ['agentRelay', 'people', 'talkForMe'])
  // a switch he makes is saved whole: every line written, so the old-file rule never touches it again
  writeSettings(old, { ...readSettings(old), features: { ...readSettings(old).features, people: true } })
  assert.equal(readSettings(old).features.people, true)
  assert.equal(readSettings(old).features.talkForMe, false)
})

test('send checks off: he asks "reply to Sam", the assistant has no way to send and is told to say so plainly; his "yes" is just a word, and nothing reaches anyone', async () => {
  const s = off('sendChecks')
  assert.ok(!names(s).some(n => n.startsWith('send_check')), 'no send tools offered')
  assert.match(instructions(true, s), /Messaging other people is switched off here[\s\S]*give him the words to copy/)
  assert.doesNotMatch(instructions(true, s), /send_check/)
  const rules = renderRules(TEMPLATE, s)
  assert.match(rules, /## Messaging other people: switched off/)
  assert.doesNotMatch(rules, /send_check/)
  await assert.rejects(callTool({ get: async () => ({}), post: async () => ({ sent: true }) }, 'send_check', { items: [] }, s), /unknown tool/)
  const b = await startBridge({ deps: { features: s } })
  try {
    const r = await b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['hi Sam'] }] })
    assert.equal(r.status, 403)
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y1', 'yes')] })
    await tick(80)
    const ev = (await b.http('GET', '/events?after=0&wait=0')).body.events
    assert.equal(ev.filter((e: any) => e.kind === 'message').at(-1).payload.text, 'yes', 'his yes goes to the assistant as an ordinary word')
    assert.equal(b.sock.toOthers().length, 0)
    assert.deepEqual((await b.http('GET', '/drafts/pending')).body, {})
  } finally { await b.bridge.stop() }
})

test('group intro: on by default (nothing happens without his yes), needs send checks; off, the assistant is never offered new groups and the bridge refuses one', async () => {
  assert.equal(DEFAULTS.features.groupIntro, true)
  assert.ok(isOn(DEFAULTS, 'groupIntro'))
  assert.ok(!isOn(off('sendChecks'), 'groupIntro'), 'it needs send checks')
  assert.ok(!isOn(off('history'), 'groupIntro'), 'and so old chats')
  const tool = (s: KitSettings) => toolsFor(s).find(t => t.name === 'send_check') as any
  // on: the tool says how, and its schema has the group item; the session has the rule; the rules file has the section
  assert.match(tool(DEFAULTS).description, /A NEW GROUP he asked for \(group intro/)
  assert.ok(tool(DEFAULTS).inputSchema.properties.items.items.properties.group, 'the group item is in the schema')
  assert.doesNotMatch(instructions(true, DEFAULTS), /Group intro/, 'its rule lives in CLAUDE.md: the channel instructions stay under what Claude Code keeps (test/channel.test.ts)')
  assert.match(renderRules(TEMPLATE, DEFAULTS), /\*\*Group intro: a new group to introduce people\*\*/)
  // off: not a word about new groups anywhere the session reads, and the schema has no group item
  const s = off('groupIntro')
  assert.doesNotMatch(tool(s).description, /new group|group intro/i)
  assert.equal(tool(s).inputSchema.properties.items.items.properties.group, undefined)
  assert.ok(tool(s).inputSchema.properties.items.items.properties.messages, 'the rest of send_check is as before')
  assert.doesNotMatch(instructions(true, s), /Group intro/)
  assert.doesNotMatch(renderRules(TEMPLATE, s), /Group intro|new group/i)
  assert.match(TOOLS.find(t => t.name === 'set_feature')!.description, /groupIntro \(group intro/)
  const b = await startBridge({ deps: { features: s } })
  try {
    const r = await b.http('POST', '/drafts', { items: [{ to: 'Coast Crew', group: { name: 'Coast Crew', members: ['Lena Ortiz', 'Hugo'] }, messages: ['hi both'] }] })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /making new groups is switched off on this Mac/)
    assert.equal(b.sock.groups.length, 0)
    assert.equal(b.sock.toSelf().length, 0, 'nothing reached his chat')
  } finally { await b.bridge.stop() }
})

test('reminders off: no way to set one, the bridge refuses, one set before never fires; an approved timed message to someone can still be listed and called off', async () => {
  const s = off('reminders')
  assert.ok(!names(s).includes('remind'))
  assert.ok(names(s).includes('cancel_reminder') && names(s).includes('reminders'), 'send checks still need them for "don\'t send the 9 am one"')
  assert.ok(!names(off('reminders', 'sendChecks')).some(n => ['remind', 'reminders', 'cancel_reminder'].includes(n)), 'both off: none of them')
  assert.doesNotMatch(renderRules(TEMPLATE, s), /## Reminders|`remind`/)
  assert.ok(!isOn(s, 'headsUp'), 'the heads-up needs reminders: it is off too')
  let now = Date.now()
  const dir = tmp()
  const before = await startBridge({ dir, now: () => now })
  await before.http('POST', '/reminders', { at: new Date(now + 60_000).toISOString(), text: 'Stretch' })
  await before.bridge.stop()
  const b = await startBridge({ dir, now: () => now, deps: { features: s } })
  try {
    assert.equal((await b.http('POST', '/reminders', { at: new Date(now + 60_000).toISOString(), text: 'x' })).status, 403)
    now += 2 * 60_000
    await b.bridge.remindTick()
    assert.equal(b.sock.toSelf().filter((m: any) => /⏰/.test(m.content.text)).length, 0, 'he gets no ⏰ line')
    // a message he approved for later: listed, and he can still say "don't send it"
    const r = await b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['see you at 8'] }], sendAt: new Date(now + 3 * 3600_000).toISOString() })
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('OK1', 'yes', { ts: Math.floor(now / 1000) + 5 })] })
    await until(() => b.bridge.store.getDraft(r.body.code)?.status === 'scheduled', 2000)
    const list = (await b.http('GET', '/reminders')).body
    assert.equal(list.reminders.length, 0, 'his old reminder is not listed while reminders are off')
    assert.equal(list.scheduledSends.length, 1)
    assert.equal((await b.http('POST', '/reminders', { action: 'cancel', draft: r.body.code })).status, 200)
    assert.equal(b.sock.toOthers().length, 0)
  } finally { await b.bridge.stop() }
})

test('messages to other people switched off while one he approved waits for its time: it is not sent, and he is told once, plainly', async () => {
  const dir = tmp()
  let now = Date.now()
  const a = await startBridge({ dir, now: () => now })
  const r = await a.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['see you at 8'] }], sendAt: new Date(now + 3 * 3600_000).toISOString() })
  a.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('OK2', 'yes', { ts: Math.floor(now / 1000) + 5 })] })
  await until(() => a.bridge.store.getDraft(r.body.code)?.status === 'scheduled', 2000)
  await a.bridge.stop()
  const b = await startBridge({ dir, now: () => now, deps: { features: off('sendChecks') } })
  try {
    await until(() => b.sock.toSelf().length > 0, 2000)
    assert.match(b.sock.toSelf().at(-1)!.content.text, /Not sent: the message to Lena Ortiz that was set for .*switched off on this Mac/)
    now += 4 * 3600_000
    await b.bridge.remindTick()
    assert.equal(b.sock.toOthers().length, 0)
  } finally { await b.bridge.stop() }
})

test('morning heads-up off: 9:00 passes and the assistant is handed nothing; its rules are gone', async () => {
  const s = off('headsUp')
  assert.doesNotMatch(renderRules(TEMPLATE, s), /morning heads-up/)
  let now = new Date(2026, 10, 28, 8, 59, 30).getTime()
  const b = await startBridge({ now: () => now, deps: { features: s, timings: FAST, turnRunning: async () => false, interrupt: async () => true, hardStop: async () => true, talk: async () => null } })
  try {
    await b.http('POST', '/reminders', { at: new Date(now + 30_000).toISOString(), text: 'Write his morning heads-up', kind: 'task', repeat: 'daily', label: HEADS_UP_LABEL })
    now += 60_000
    await b.bridge.remindTick()
    await until(() => false, 200)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'scheduled').length, 0)
    assert.equal(b.sock.toSelf().length, 0)
  } finally { await b.bridge.stop() }
})

test('chat history off: no history tools, the bridge never opens WhatsApp\'s data, and the parts that need it (send checks, heads-up) are off too', async () => {
  const s = off('history')
  for (const t of ['list_chats', 'read_chat', 'search_messages', 'get_media', 'waiting_on_me', 'send_check']) assert.ok(!names(s).includes(t), t)
  assert.ok(!isOn(s, 'sendChecks') && !isOn(s, 'headsUp'))
  assert.doesNotMatch(instructions(true, s), /history is readable|read_chat/)
  assert.doesNotMatch(renderRules(TEMPLATE, s), /read_chat|search_messages/)
  const b = await startBridge({ deps: { features: s } })
  try {
    assert.equal(b.bridge.d.history, null, 'no history reader at all')
    const r = await b.http('GET', '/history/read?chat=me')
    assert.equal(r.status, 403)
    assert.equal((await b.http('GET', '/health')).body.features.history, false)
  } finally { await b.bridge.stop() }
})

test('voice notes off: his voice note reaches the assistant without words and is never transcribed; the assistant is told to ask him to type', async () => {
  let transcribed = 0
  const b = await startBridge({ deps: { features: off('voice'), transcribe: undefined } })
  try {
    // the bridge's main() passes no transcriber when voice is off; a voice note then has no words
    b.bridge.d.transcribe = undefined
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('V1', '', { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } })] })
    await tick(80)
    const m = (await b.http('GET', '/events?after=0&wait=0')).body.events.find((e: any) => e.kind === 'message')
    assert.equal(m.payload.transcript, undefined)
    assert.equal(transcribed, 0)
    assert.match(instructions(true, off('voice')), /voice notes arrive without words[\s\S]*ask him to type it/)
  } finally { await b.bridge.stop() }
})

test('reactions off: no 👀, no picked emoji, and the assistant has no react tool; the quick talker\'s emoji is dropped too', async () => {
  const s = off('reactions')
  assert.ok(!names(s).includes('react'))
  assert.doesNotMatch(renderRules(TEMPLATE, s), /What the emoji mean/)
  const b = await startBridge({ pickReaction: async () => '🔍', deps: { features: s, timings: FAST, turnRunning: async () => true, interrupt: async () => true, hardStop: async () => true, talk: async () => ({ emoji: '👍', route: 'new' as const, say: 'Noted, right after this.' }) } })
  try {
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('R1', 'find the invoice')] })
    await until(() => b.sock.toSelf().length > 0, 2000)
    assert.equal(b.sock.sent.filter(x => x.content.react).length, 0, 'no reaction of any kind')
    assert.ok(b.sock.toSelf().some((m: any) => /Noted/.test(m.content.text)), 'the quick line still comes')
    assert.equal((await b.http('POST', '/self/react', { messageId: 'R1', emoji: '✅' })).status, 403)
  } finally { await b.bridge.stop() }
})

test('quick talker off: the session is told nobody else answers for it, so it says "on it" itself; the rules carry the long-work section instead', () => {
  const s = off('talker')
  assert.match(instructions(false, s), /quick talker is switched off/)
  const rules = renderRules(TEMPLATE, s)
  assert.match(rules, /## Long work[\s\S]*send one line first/)
  assert.doesNotMatch(rules, /a quick talker speaks while you work/)
})

test('fresh chat off: the watchdog never replaces a quiet session, and the notebook rules are gone', () => {
  const rules = renderRules(TEMPLATE, off('freshChat'))
  assert.doesNotMatch(rules, /topics\/INDEX\.md/)
  // scripts/watchdog.ts hands decideWatch no rollover when the part is off: nothing to roll
  const r = decideWatch({
    now: 10_000_000, health: { status: 'connected', statusSinceMs: 0 }, queue: { queued: 5, lastHisMessageAt: 1, lastReplyAt: 2, unanswered: [], oldestUndeliveredAt: null },
    channelCursor: 5, session: { running: true, startedAt: 0, busy: null, claudeArgs: null }, heartbeat: { pid: 1, at: 10_000_000 }, channelInSession: true,
    unansweredSeen: null, intended: null, rollover: null,
  }, emptyState())
  assert.equal(r.action.do, 'none')
})

test('a part switched on or off after the session started: the session is restarted once it is idle, never mid-work', () => {
  const was = sessionTag(DEFAULTS), now = sessionTag(off('reminders'))
  const args = `/x/claude --dangerously-skip-permissions --model sonnet --effort medium --dangerously-load-development-channels server:whatsapp -n WhatsApp-${was}`
  assert.equal(sessionModel(args).tag, was)
  const base = {
    now: 10_000_000, health: { status: 'connected', statusSinceMs: 0 }, queue: { queued: 5, lastHisMessageAt: 1, lastReplyAt: 2, unanswered: [], oldestUndeliveredAt: null },
    channelCursor: 5, session: { running: true, startedAt: 0, busy: null as string | null, claudeArgs: args }, heartbeat: { pid: 1, at: 10_000_000 }, channelInSession: true,
    unansweredSeen: null, intended: { model: 'sonnet', effort: 'medium', tag: now }, rollover: null,
  }
  const r = decideWatch(base, emptyState())
  assert.equal(r.action.do, 'restart_session')
  assert.equal((r.action as any).reason, 'the switched-on parts changed since this session started')
  assert.match((decideWatch({ ...base, session: { ...base.session, busy: 'a command is running' } }, emptyState()).action as any).note, /will restart once idle/)
  assert.equal(decideWatch({ ...base, intended: { ...base.intended, tag: was } }, emptyState()).action.do, 'none', 'same parts: nothing to do')
})

test('the reply prefix is his to choose: another emoji, or none at all (his own messages are still never mistaken for replies)', async () => {
  const b = await startBridge({ deps: { selfPrefix: '' } })
  try {
    await b.http('POST', '/self/send', { text: 'Done.' })
    const mine = b.sock.toSelf().at(-1)!
    assert.equal(mine.content.text, 'Done.', 'no prefix')
    // WhatsApp shows our own reply back to us: it is recognised by its id, not by a prefix
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(mine.id, 'Done.', { jid: SELF_JID })] })
    await tick(60)
    assert.equal((await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'message').length, 0)
  } finally { await b.bridge.stop() }
  const rules = renderRules(TEMPLATE, { ...DEFAULTS, replyPrefix: '' })
  assert.doesNotMatch(rules, /starts with the reply prefix/)
  assert.match(renderRules(TEMPLATE, { ...DEFAULTS, replyPrefix: '🤖 ' }), /reply prefix \(🤖\)/)
})

test('everything on: the rules have every section and no switch markers; every tool is offered', () => {
  const ALL: KitSettings = { ...DEFAULTS, features: Object.fromEntries(FEATURE_NAMES.map(f => [f, true])) as KitSettings['features'] }
  const rules = renderRules(TEMPLATE, ALL)
  for (const h of ['a quick talker speaks while you work', 'Messaging other people: send checks', 'Reminders and scheduled tasks', 'The morning heads-up', 'Fresh chats and the topic notebook', 'What the emoji mean', 'Opus helper at extra-high effort', 'Builds and code changes']) assert.ok(rules.includes(h), h)
  assert.doesNotMatch(rules, /<!--|switched off/)
  assert.deepEqual(names(ALL), TOOLS.map(t => t.name))
  for (const h of ['Talk for me: replying to one person', 'Build your own feature: add-ons']) assert.ok(rules.includes(h), h)
  assert.ok(renderRules(TEMPLATE, DEFAULTS).includes('Talk for me: replying to one person'), 'talk for me is on by default (0.6.0): its rules are in')
  assert.doesNotMatch(renderRules(TEMPLATE, { ...DEFAULTS, features: { ...DEFAULTS.features, talkForMe: false } }), /Talk for me/, 'switched off: not a word about it')
  assert.ok(renderRules(TEMPLATE, DEFAULTS).includes('Build your own feature: add-ons'), 'build your own feature is on by default: its rules are in')
  assert.doesNotMatch(renderRules(TEMPLATE, { ...DEFAULTS, features: { ...DEFAULTS.features, addons: false } }), /add-ons/, 'switched off: not a word about it')
  const addonBuilder = readFileSync(new URL('../home/.claude/agents/addon-builder.md', import.meta.url), 'utf8')
  assert.match(addonBuilder, /^model: opus$/m); assert.match(addonBuilder, /^effort: xhigh$/m)
  assert.match(rules, /`subagent_type: "builder"`/, 'builds go to the builder helper (Opus, extra-high effort)')
  assert.match(rules, /git worktree add|new git branch/)
  assert.match(rules, /however small, goes to the `builder` helper/)
  assert.match(instructions(true, ALL), /ANY ask to build something[\s\S]*subagent_type "builder"[\s\S]*model "opus", effort "xhigh"/, 'the system prompt says it too')
  const builder = readFileSync(new URL('../home/.claude/agents/builder.md', import.meta.url), 'utf8')
  assert.match(builder, /^model: opus$/m); assert.match(builder, /^effort: xhigh$/m)
  assert.match(builder, /worktree[\s\S]*Tests[\s\S]*fresh review/)
  assert.match(rules, /read_chat` with chat `"me"`/)
  void join
})
