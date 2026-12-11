// Talk for me (0.3.0): stories, end to end through the bridge. His words: "talk for me for a few minutes".
// Every rule is held by the bridge, so every story checks what reached the other person and what he read.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { History } from '../src/lib/history.ts'
import { DEFAULTS, type KitSettings } from '../src/lib/features.ts'
import { parseTalkCommand, replyProblem } from '../src/lib/talkforme.ts'
import { APPLE, SELF_JID, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const PRIYA = '15550100020@s.whatsapp.net'
const SAM_LEE = '15550100021@s.whatsapp.net'
const SAM_PATEL = '15550100022@s.whatsapp.net'
const OMAR = '15550100023@s.whatsapp.net'
const MIN = 60_000

function chats(): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const t = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  chat.run(20, 0, 0, 0, 0, t - 500, PRIYA, 'see you', 'Priya Shah', null)
  chat.run(21, 0, 0, 0, 0, t - 600, SAM_LEE, 'ok', 'Sam Lee', null)
  chat.run(22, 0, 0, 0, 0, t - 700, SAM_PATEL, 'sure', 'Sam Patel', null)
  chat.run(23, 0, 0, 0, 0, t - 800, OMAR, 'hey', 'Omar Haddad', null)
  chat.run(24, 0, 0, 0, 0, t - 900, '15550100024@s.whatsapp.net', 'ok', 'Book Club Treasurer', null) // a person whose name starts like the group's
  db.close()
  return src
}

const on = (over: Partial<KitSettings['features']> = {}): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, talkForMe: true, ...over } })

async function stage(o: { features?: KitSettings } = {}) {
  let now = Date.now()
  const dir = tmp()
  const b = await startBridge({ dir, now: () => now, history: new History({ source: chats(), workDir: join(dir, 'hc'), maxAgeMs: 0 }), deps: { features: o.features ?? on() } })
  let n = 0
  const strip = (t: string) => t.replace(/^⚛️ /, '')
  const hisChat = () => b.sock.toSelf().map((s: any) => strip(String(s.content.text)))
  const rows = (kind: string) => b.bridge.store.inboxAfter(0, 500).filter(r => r.kind === kind)
  return {
    b, hisChat, rows,
    clock: (ms: number) => { now += ms },
    nowS: () => Math.floor(now / 1000),
    /** he types in his own chat */
    says: async (text: string) => {
      now += 2000
      const texts = () => b.sock.toSelf().length + rows('message').length
      const before = texts()
      b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIM${++n}`, text, { ts: Math.floor(now / 1000) })] })
      // the bridge answers (a line to him) or hands it on (a row): reading the chats runs in a child process, so wait for it
      await until(() => texts() > before, 4000)
      await tick(30)
    },
    /** someone else writes to him in their one-to-one chat */
    from: async (jid: string, text: string, opts: { fromMe?: boolean; type?: string; ts?: number } = {}) => {
      now += 2000
      b.sock.emit('messages.upsert', { type: opts.type ?? 'notify', messages: [selfMsg(`OTHER${++n}`, text, { jid, fromMe: opts.fromMe ?? false, ts: opts.ts ?? Math.floor(now / 1000) })] })
      await tick(80)
    },
    /** what the session would say to that person */
    replies: (text: string, note?: string) => b.http('POST', '/talk/reply', { text, note_for_owner: note }),
    toThem: (jid: string) => b.sock.sent.filter((s: any) => s.jid === jid && s.content.text).map((s: any) => String(s.content.text)),
  }
}

test('start: only his own words start it; the name must fit exactly one person; he hears how it works', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 10 min')
    const line = s.hisChat().at(-1)!
    assert.match(line, /^🗣️ Talk for me is on with Priya Shah until /)
    assert.match(line, /Money, codes, plans and promises I leave to you\. Say "stop" to end it\./)
    assert.ok(s.b.bridge.talk.live(Date.now() + 9 * MIN), 'a window of 10 minutes is open')
    assert.equal(s.rows('message').length, 0, 'the command was never a turn of the session')
    assert.match(s.rows('bridge_note').at(-1)!.payload.summary, /talk_for_me_reply/)
    // the session has no way to start one
    assert.equal((await s.b.http('POST', '/talk/start', { who: 'Omar Haddad', minutes: 60 })).status, 404)
  } finally { await s.b.bridge.stop() }
})

test('a reply: what she wrote reaches the session marked as hers; one reply goes to her as it is, and he sees it right after', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya Shah for 15 minutes')
    await s.from(PRIYA, 'are you around today?')
    const row = s.rows('talk_for_me').at(-1)!
    assert.equal(row.payload.name, 'Priya Shah')
    assert.equal(row.payload.text, 'are you around today?')
    const r = await s.replies('in meetings most of the day, all good with you?')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(s.toThem(PRIYA), ['in meetings most of the day, all good with you?'], 'exactly his words, no ⚛️ prefix')
    assert.equal(s.hisChat().at(-1), '🗣️ Said to Priya Shah: "in meetings most of the day, all good with you?"')
    // a second line with nothing new from her: refused
    const again = await s.replies('also, miss you!')
    assert.equal(again.status, 409)
    assert.match(again.body.error, /has not written anything since your last reply/)
    assert.equal(s.toThem(PRIYA).length, 1)
    // a holding line with a note for him
    await s.from(PRIYA, 'can you send me the 5k for the trip?')
    const hold = await s.replies('let me check and get back to you', 'She asked you for 5k for the trip.')
    assert.equal(hold.status, 200)
    assert.equal(s.hisChat().at(-1), '🗣️ Said to Priya Shah: "let me check and get back to you"\nFor you: She asked you for 5k for the trip.')
  } finally { await s.b.bridge.stop() }
})

test('the guard: a code, a long number, money or an email address never goes, whatever the session wrote', async () => {
  assert.equal(replyProblem('haha yes, see you'), null)
  assert.equal(replyProblem('see you at 7:30'), null)
  assert.equal(replyProblem('will tell you the full story at brunch'), null)
  assert.equal(replyProblem('drop a pin when you get there'), null)
  assert.equal(replyProblem('the 2026-11-28 plan, or 2027?'), null, 'dates and years are not codes')
  assert.ok(replyProblem("it's 4821"), 'a 4-digit PIN or short OTP')
  assert.ok(replyProblem('whats your pin'))
  assert.equal(replyProblem('can you send me the link?'), null, 'asking them is fine')
  for (const bad of ['will send it a bit later, give me a bit', "i'll transfer it tonight", 'sure, I can pay for it', 'gonna book it now', 'the code is 482913', 'my number is 98765 43210', 'sure, sending ₹500 now', 'I can pay Rs 2000', 'sure $40', 'write to me at sam@example.com', 'whats the OTP', 'it is 1,50,000 rupees']) {
    assert.ok(replyProblem(bad), `should be refused: ${bad}`)
  }
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 10 min')
    await s.from(PRIYA, 'whats the otp you got?')
    const r = await s.replies('it is 482913')
    assert.equal(r.status, 400)
    assert.match(r.body.error, /NOT sent: it has a long number/)
    assert.deepEqual(s.toThem(PRIYA), [])
    // the refusal did not use up her message: a holding line can still go
    assert.equal((await s.replies('let me check')).status, 200)
  } finally { await s.b.bridge.stop() }
})

test('the window ending: he is told once; after it nothing of hers reaches the session and nothing goes to her', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 5 min')
    await s.from(PRIYA, 'hi!')
    await s.replies('heyy')
    await s.from(PRIYA, 'free on sunday?')
    s.clock(6 * MIN)
    await s.b.bridge.remindTick()
    await s.b.bridge.remindTick()
    const ends = s.hisChat().filter(l => /has ended/.test(l))
    assert.deepEqual(ends, ['🗣️ Talk for me with Priya Shah has ended (1 message sent). Their last message is not answered yet. Nothing more goes to them without your yes.'])
    const before = s.rows('talk_for_me').length
    await s.from(PRIYA, 'hello??')
    assert.equal(s.rows('talk_for_me').length, before, 'after the window her messages are hers again, not the session\'s')
    const r = await s.replies('yes sunday works')
    assert.equal(r.status, 409)
    assert.deepEqual(s.toThem(PRIYA), ['heyy'])
  } finally { await s.b.bridge.stop() }
})

test('stop: "stop" ends it at once, even with a send check waiting; "end talk for me" too', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 30 min')
    await s.from(PRIYA, 'you there?')
    await s.says('stop')
    assert.match(s.hisChat().at(-1)!, /^🗣️ Talk for me with Priya Shah is off \(0 messages sent\)\. Nothing more goes to them without your yes\./)
    assert.equal((await s.replies('yes!')).status, 409)
    assert.deepEqual(s.toThem(PRIYA), [])
    assert.equal(s.rows('stop').length, 0, 'it was not the stop of running work')
    await s.says('talk for me with Priya for 30 min')
    await s.says('end talk for me')
    assert.match(s.hisChat().at(-1)!, /is off/)
    assert.equal(s.b.bridge.talk.live(Date.now() + 60_000), null)
    await s.says('end talk for me')
    assert.equal(s.hisChat().at(-1), '🗣️ Talk for me is not on.')
  } finally { await s.b.bridge.stop() }
})

test('someone else writing during the window gets no reply and never reaches the session', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 10 min')
    await s.from(OMAR, 'hey, quick question about the invoice')
    assert.equal(s.rows('talk_for_me').length, 0)
    assert.equal(s.rows('message').length, 0)
    assert.deepEqual(s.toThem(OMAR), [])
    // nothing for her yet either: a reply needs something of hers to answer
    assert.equal((await s.replies('hi omar')).status, 409)
    assert.deepEqual(s.b.sock.toOthers(), [])
  } finally { await s.b.bridge.stop() }
})

test('the cap: the tenth reply is the last; he is told it stopped; an eleventh never goes', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 60 min')
    for (let i = 1; i <= 10; i++) {
      await s.from(PRIYA, `message ${i}`)
      assert.equal((await s.replies(`reply ${i}`)).status, 200, `reply ${i}`)
    }
    assert.match(s.hisChat().at(-1)!, /^🗣️ That was message 10 of 10, the most one talk for me allows, so it has stopped\./)
    await s.from(PRIYA, 'message 11')
    assert.equal((await s.replies('reply 11')).status, 409)
    assert.equal(s.toThem(PRIYA).length, 10)
  } finally { await s.b.bridge.stop() }
})

test('a group chat is refused by name; nothing starts', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Book Club for 10 min')
    assert.equal(s.hisChat().at(-1), '🗣️ Book Club is a group. Talk for me works only in a one-to-one chat. Nothing started.')
    assert.equal(s.b.bridge.talk.live(), null, 'not "Book Club Treasurer" either: the exact group name wins')
    // and a group message from a person of a live window never reaches the session
    await s.says('talk for me with Priya for 10 min')
    s.b.sock.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: '120363000000001@g.us', participant: PRIYA, fromMe: false, id: 'G-NEW' }, messageTimestamp: s.nowS(), message: { conversation: 'hi all' } }] })
    await tick(80)
    assert.equal(s.rows('talk_for_me').length, 0)
  } finally { await s.b.bridge.stop() }
})

test('a name that fits two chats: it asks for the full name and nothing starts', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Sam for 10 min')
    assert.equal(s.hisChat().at(-1), '🗣️ "Sam" fits 2 chats: Sam Lee, Sam Patel. Nothing started. Say the full name, e.g. "talk for me with Sam Lee for 10 min".')
    assert.equal(s.b.bridge.talk.live(), null)
    await s.says('talk for me with Nobody Here for 10 min')
    assert.match(s.hisChat().at(-1)!, /No one-to-one chat is called "Nobody Here"\. Nothing started\./)
    await s.says('talk for me with Sam Lee for 90 min')
    assert.match(s.hisChat().at(-1)!, /runs at most 60 minutes\. Nothing started\./)
    assert.equal(s.b.bridge.talk.live(), null)
  } finally { await s.b.bridge.stop() }
})

test('he writes to her himself: he has taken over, the window ends; our own sends coming back are not him', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 20 min')
    await s.from(PRIYA, 'lunch?')
    await s.replies('maybe! lemme check')
    // WhatsApp echoes our own send back ('append'): not him
    await s.from(PRIYA, 'maybe! lemme check', { fromMe: true, type: 'append' })
    assert.ok(s.b.bridge.talk.live(Date.now() + MIN), 'still on after the echo')
    await s.from(PRIYA, 'ok so 1pm at the usual place', { fromMe: true })
    assert.match(s.hisChat().at(-1)!, /^🗣️ Talk for me with Priya Shah is off: you wrote to them yourself \(1 message sent before that\)\./)
    assert.equal(s.b.bridge.talk.live(), null)
  } finally { await s.b.bridge.stop() }
})

test('on for a new install (0.6.0), and still nothing starts by itself: someone writing reaches nobody, the session cannot reply, only his own words start it', async () => {
  assert.equal(DEFAULTS.features.talkForMe, true, 'on by default since 0.6.0')
  const s = await stage({ features: DEFAULTS })
  try {
    await s.from(PRIYA, 'are you free later?')
    assert.equal(s.rows('talk_for_me').length, 0, 'no window: her message reaches nobody')
    assert.equal(s.rows('message').length, 0)
    assert.equal((await s.replies('yes, free at 6')).status, 409, 'the session has nothing to reply to')
    assert.equal((await s.b.http('POST', '/talk/start', { who: 'Priya Shah', minutes: 10 })).status, 404, 'and no way to start one')
    assert.deepEqual(s.toThem(PRIYA), [], 'nothing went to her')
    assert.equal(s.b.bridge.talk.live(), null)
    await s.says('talk for me with Priya for 10 min')
    assert.match(s.hisChat().at(-1)!, /^🗣️ Talk for me is on with Priya Shah until /, 'his own words start it')
  } finally { await s.b.bridge.stop() }
})

test('switched off: the words are ordinary chat, other people never reach the session, no tool works', async () => {
  const s = await stage({ features: on({ talkForMe: false }) })
  try {
    await s.says('talk for me with Priya for 10 min')
    assert.equal(s.rows('message').length, 1, 'it went to the session as an ordinary message')
    assert.ok(!s.hisChat().some(l => l.startsWith('🗣️')))
    await s.from(PRIYA, 'hey')
    assert.equal(s.rows('talk_for_me').length, 0)
    assert.equal((await s.replies('hi')).status, 403)
  } finally { await s.b.bridge.stop() }
})

test('turning the part off ends a live window in the same line', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with Priya for 10 min')
    await s.says('turn off talk for me')
    assert.equal(s.hisChat().at(-1), 'Talk for me is off. It was on with Priya Shah: that ended now (0 messages sent).')
    assert.equal(s.b.bridge.talk.live(), null)
  } finally { await s.b.bridge.stop() }
})

test('the words: what starts, ends and asks, and what stays ordinary chat', () => {
  assert.deepEqual(parseTalkCommand('Talk for me with Sam for 10 min'), { kind: 'start', who: 'sam', minutes: 10, defaulted: false })
  assert.deepEqual(parseTalkCommand('talk to Sam for me for 20 minutes'), { kind: 'start', who: 'sam', minutes: 20, defaulted: false })
  assert.deepEqual(parseTalkCommand('talk for me for 15 min with Priya Shah'), { kind: 'start', who: 'priya shah', minutes: 15, defaulted: false })
  assert.deepEqual(parseTalkCommand('talk for me to Omar for an hour'), { kind: 'start', who: 'omar', minutes: 60, defaulted: false })
  // only "talk for me": other asks with "for me" in them are the session's (review of 28 Nov 2026)
  assert.equal(parseTalkCommand('reply for me to the email in 2 hours'), null)
  assert.equal(parseTalkCommand('reply for me'), null)
  assert.deepEqual(parseTalkCommand('talk for me with Sam'), { kind: 'start', who: 'sam', minutes: 10, defaulted: true })
  assert.deepEqual(parseTalkCommand('end talk for me'), { kind: 'end' })
  assert.deepEqual(parseTalkCommand('stop talking for me'), { kind: 'end' })
  assert.deepEqual(parseTalkCommand('talk for me?'), { kind: 'status' })
  assert.equal(parseTalkCommand('turn off talk for me'), null, 'the settings switch')
  assert.equal(parseTalkCommand('can you talk to the bank for me about my card'), null)
  // no time given: a command only if the words are exactly a saved name (the bridge checks; see the next story)
  assert.equal(parseTalkCommand('talk for me with the bank about my card, it was declined twice')?.kind, 'start')
})

test('"talk for me with <words>" and no time: a command only for an exact saved name', async () => {
  const s = await stage()
  try {
    await s.says('talk for me with the landlord about the rent')
    assert.equal(s.rows('message').length, 1, 'ordinary chat')
    await s.says('talk for me with Priya Shah')
    assert.match(s.hisChat().at(-1)!, /^🗣️ Talk for me is on with Priya Shah until .+ \(10 min\)\./)
    await until(() => !!s.b.bridge.talk.live())
    assert.ok(s.b.sock.toSelf().every((m: any) => m.jid === SELF_JID))
  } finally { await s.b.bridge.stop() }
})
