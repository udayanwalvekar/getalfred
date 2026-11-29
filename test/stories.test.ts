// User stories: whole conversations replayed end to end through the bridge, the way the user lives them.
// The first user's words, when a plain "Yes" was held and he had to approve the same line twice: "why is
// this not covered in tests? The kind of tests we want to write are more user story based." Each test is
// one story: his messages, the assistant's replies, the quick talker's lines, reminders, the clock; and
// then what he reads in his chat and what reached the other person. (Names, numbers and words are made up.)
//
// The first three replay the real failures of one day in the first user's chat, with the same shape. Every
// bug found live gets its story here first, and the story must fail before the fix.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { History } from '../src/lib/history.ts'
import { APPLE, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const MAYA = '15550100010@s.whatsapp.net'
const OMAR = '15550100011@s.whatsapp.net'
const LENA = '15550100002@s.whatsapp.net' // "Lena Ortiz": he calls her Leni
const GROUP = '120363000000001@g.us'
const MIN = 60_000
const HOUR = 60 * MIN

const GOOD_LUCK = 'Juna all the best for the race 🏃 Pace yourself, drink water and send pics after the finish. Proud of you'
const LENA_1 = ['see told you', 'the rain was right on time for your day off']
const LENA_2 = ['enjoy it lenu', "also that's on me, I booked the rain for you this morning 😌"]

/** His WhatsApp chats for these stories: the usual test chats plus a friend and a colleague. */
function chatsFile(): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const t = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  chat.run(10, 0, 0, 0, 0, t - 500, MAYA, 'thanks for letting me know', 'Maya mobile', null)
  chat.run(11, 0, 0, 0, 0, t - 900, OMAR, 'ok, will do', 'Omar Haddad', null)
  db.close()
  return src
}

type TalkerLine = { emoji: string; route: 'new' | 'steer' | 'status' | 'duplicate' | 'chat'; say: string }

/**
 * A little stage: him, the assistant (the session), the quick talker, the clock, the other people,
 * and what each side ends up seeing.
 */
async function stage(o: { talker?: TalkerLine[]; busy?: boolean; dir?: string; chats?: string; at?: number; bubbleGapMs?: number } = {}) {
  let now = o.at ?? Date.now()
  const chats = o.chats ?? chatsFile()
  const dir = o.dir ?? tmp()
  const heard = { next: '' } // what the next voice note says
  const deps: any = { timings: FAST, bubbleGapMs: o.bubbleGapMs ?? 0, transcribe: async () => heard.next || null }
  if (o.talker) {
    Object.assign(deps, {
      turnRunning: async () => !!o.busy, interrupt: async () => true, hardStop: async () => true,
      talk: async () => o.talker!.shift() ?? { emoji: '👀', route: 'new', say: '' },
    })
  }
  const b = await startBridge({ dir, now: () => now, history: new History({ source: chats, workDir: join(dir, 'hc'), maxAgeMs: 0 }), deps })
  let n = 0
  const strip = (t: string) => t.replace(/^⚛️ /, '')
  const hisChat = () => b.sock.toSelf().map((s: any) => strip(s.content.text as string))
  const settle = async () => { await tick(60) }
  const me = {
    /** he types in his own chat */
    says: async (text: string, q: { quoting?: RegExp } = {}) => {
      now += 2000
      const quoted = q.quoting ? b.sock.toSelf().filter((m: any) => q.quoting!.test(m.content.text)).at(-1) : undefined
      if (q.quoting) assert.ok(quoted, `nothing in his chat matches ${q.quoting}`)
      b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIM${++n}`, text, { ts: Math.floor(now / 1000), quotedId: quoted?.id })] })
      await settle()
    },
    /** he sends a voice note; `words` is what the Mac hears in it */
    speaks: async (words: string) => {
      now += 2000
      heard.next = words
      b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIM${++n}`, '', { ts: Math.floor(now / 1000), message: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } })] })
      await settle()
    },
    /** everything in his chat that he did not type himself, oldest first */
    reads: hisChat,
    /** the last thing he reads */
    lastReads: () => hisChat().at(-1) ?? '',
    /** how many times he was asked to say yes */
    askedForYes: () => hisChat().filter(t => /^📤/.test(t) && /\bSay \*/.test(t)).length,
  }
  const call = async (method: string, path: string, body?: any) => {
    const r = await b.http(method, path, body)
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.body)}`)
    return r.body
  }
  const assistant = {
    /** the session answers him with the reply tool */
    replies: async (text: string) => { now += 1500; await call('POST', '/self/send', { text }) },
    /** the session reads someone's chat (read_chat) */
    opens: async (chat: string) => { now += 500; await call('GET', `/history/read?chat=${encodeURIComponent(chat)}&limit=5`) },
    /** the session puts words for someone in front of him (send_check) */
    putsUp: async (to: string, messages: string[], more: { alternatives?: { messages: string[] }[]; note?: string; sendAt?: number } = {}) => {
      now += 1500
      return await call('POST', '/drafts', { items: [{ to, messages }], alternatives: more.alternatives, note: more.note, ...(more.sendAt ? { sendAt: new Date(more.sendAt).toISOString() } : {}) }) as { code: string; preview: string; sent?: boolean; scheduled?: boolean }
    },
    /** the session points at a waiting check again (send_check_again) */
    pointsAt: async (ref: string) => { now += 1500; return await call('POST', '/drafts/show', { code: ref }) as { code: string; preview: string; sent?: boolean } },
    /** everything the session has been handed so far */
    got: async () => (await call('GET', '/events?after=0&wait=0')).events as any[],
    /** his messages that reached the session (not taken by the bridge), newest last */
    heard: async () => (await assistant.got()).filter(e => e.kind === 'message').map(e => e.payload),
    /** what the bridge told the session about sends */
    results: async () => (await assistant.got()).filter(e => e.kind === 'draft_result').map(e => String(e.payload.summary)),
  }
  const talker = { says: async (text: string) => { now += 500; await b.bridge.sendSelf(text, undefined, 'msg', false, 'talk') } }
  const clock = {
    now: () => now,
    passes: async (ms: number) => { now += ms; await b.bridge.remindTick() },
    at: async (ms: number) => { now = ms; await b.bridge.remindTick(); await b.bridge.remindTick() },
  }
  const someone = {
    /** another person writes to him */
    writes: async (jid: string, text: string) => {
      now += 1000
      b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`OTHER${++n}`, text, { jid, fromMe: false, ts: Math.floor(now / 1000) })] })
      await settle()
    },
  }
  /** what reached this person, in order */
  const got = (jid: string) => b.sock.toOthers().filter((s: any) => s.jid === jid).map((s: any) => s.content.text as string)
  const everythingSent = () => b.sock.toOthers().map((s: any) => `${s.jid}: ${s.content.text}`)
  const end = () => b.bridge.stop()
  return { b, dir, chats, me, assistant, talker, clock, someone, got, everythingSent, end, heard }
}

// ============================================================================================
// The three real failures of one day, replayed with the same shape
// ============================================================================================

test('Maya: the assistant showed the good-luck line as plain text, he wrote "Approved. Send it today", and it went to her once with no second ask', async () => {
  const s = await stage({ talker: [
    { emoji: '👀', route: 'new', say: 'On it, pulling up the Good Luck line for Maya now.' },
    { emoji: '👍', route: 'new', say: 'On it, sending the Good Luck line to Maya now.' }, // the kind of line the quick talker really said that morning
  ] })
  try {
    await s.assistant.replies('Morning. Maya runs her first race on Saturday. Send her a good-luck line before she goes.')
    await s.me.says('Show it now and once I approve it, I don\'t need to approve it again')
    await until(() => s.me.reads().some(t => /pulling up/.test(t)))
    // the mistake of that morning: the words came as plain replies, not as something he could say yes to
    await s.assistant.replies("Here's the line for Maya:")
    await s.assistant.replies(GOOD_LUCK)
    await s.assistant.replies('One catch: two ways.\n1. Send it today (my pick)\n2. Tomorrow 9 am\n\nWhich one?')
    await s.me.says('Approved. Send it today')
    await tick(400)
    assert.deepEqual(s.got(MAYA), [], 'nothing can go yet: the bridge has no message to send')
    // his yes is not swallowed: the assistant gets it at once
    const yes = (await s.assistant.heard()).at(-1)
    assert.equal(yes.text, 'Approved. Send it today')
    // the assistant puts up the words he saw. He has already approved them, so they go.
    const r = await s.assistant.putsUp('Maya mobile', [GOOD_LUCK])
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK], 'to Maya, exactly the words he saw, exactly once: his one approval was enough')
    assert.equal(r.sent, true)
    assert.match(String(yes.notes), /reads as a yes to send something, but no message is waiting[\s\S]*send_check[\s\S]*no second ask/, 'and the assistant was told how to finish without asking him again')
    assert.equal(s.me.lastReads(), `📤 Sent to Maya mobile ✓\n> ${GOOD_LUCK}`, 'the one line he gets says who it went to and what')
    assert.equal(s.me.askedForYes(), 0, 'he was never asked to approve the same words again')
    assert.ok(!s.me.reads().some(t => /sending the Good Luck line/i.test(t)), 'the quick talker never said it was sending: it cannot send')
    assert.ok(s.me.reads().includes('On it.'), 'he still hears at once that he was heard')
    assert.match((await s.assistant.results()).at(-1)!, /Sent to Maya mobile ✓[\s\S]*Do not repeat it/)
    // and that one yes cannot be used for anything else
    const again = await s.assistant.putsUp('Maya mobile', [GOOD_LUCK])
    assert.ok(!again.sent)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK])
  } finally { await s.end() }
})

test('Maya again: her message was waiting, the assistant had said many other things since, he typed a plain "Yes" 80 minutes later, and it went', async () => {
  const s = await stage()
  try {
    const first = await s.assistant.putsUp('Maya mobile', [GOOD_LUCK])
    await s.me.says("Can we kill this feature? I don't like to do double confirmations.")
    await s.assistant.replies('Fair, that was a double ask.\n\nThe fix can go two ways:\n1. One approval, always\n2. Change the bridge\n\nWhich one?')
    await s.me.says("No, this is a fundamental problem. I don't know what explicit go rules have been set. We need to delete them.")
    await s.assistant.replies('Got it. The "go" rule lives in four places.\n\nDelete it like that, or remove the go step for everything?')
    await s.me.says('With this feature, how would our current flow look like for Maya')
    await s.assistant.replies('It would have been 3 messages instead of 9.\n\nWant me to set it up like that?')
    await s.me.says('Yes this is good - build this with tests.')
    await s.assistant.replies("Built, tested and live in part.\n\nMaya's line is still waiting.")
    assert.deepEqual(s.got(MAYA), [], 'none of that sent anything ("Yes this is good - build this" is not a yes to send)')
    await s.clock.passes(80 * MIN)
    await s.me.says('Yes')
    await tick(150)
    // An hour and a half and a whole conversation later the bridge does not decide alone what "Yes" is about.
    // It hands it to the assistant at once, with what to do; that morning the assistant pointed at the message again.
    const yes = (await s.assistant.heard()).at(-1)
    assert.equal(yes.text, 'Yes', 'his Yes is never held silently')
    const again = await s.assistant.pointsAt(first.code)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK], 'it goes on the Yes he already gave')
    assert.equal(again.sent, true)
    assert.equal(s.me.lastReads(), '📤 Sent to Maya mobile ✓')
    assert.equal(s.me.askedForYes(), 1, 'he saw it once and said yes once: it was not shown to him again')
    assert.match(String(yes.notes), /is waiting for his yes \(ref \w{4}\)\. It was NOT sent: it was shown 8\d min ago and other things were said since\.[\s\S]*send_check_again[\s\S]*it goes out on this yes, no second ask/, 'and the assistant was told exactly how to finish it')
  } finally { await s.end() }
})

test('Maya, the second break: the assistant shows the message again and then posts a note under it; his "Go" still sends it', async () => {
  const s = await stage()
  try {
    const r = await s.assistant.putsUp('Maya mobile', [GOOD_LUCK])
    await s.assistant.pointsAt(r.code)
    await s.assistant.replies("Sorry, one more tap: say yes to the one above and it goes. Fixing this so a plain yes counts next time.")
    await s.me.says('Go')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK])
    assert.equal(s.me.lastReads(), '📤 Sent to Maya mobile ✓')
  } finally { await s.end() }
})

test('Leni: he asked for help replying, the assistant gave two options as plain text, he said "Go", and the first went with no second ask', async () => {
  const s = await stage({ talker: [
    { emoji: '🤍', route: 'new', say: 'On it, drafting some short, fun replies for Leni.' },
    { emoji: '👍', route: 'new', say: 'On it, getting that ready.' },
  ] })
  try {
    await s.me.says('Help me reply to Leni, something short and fun')
    await until(() => s.me.reads().some(t => /fun replies/.test(t)))
    await s.assistant.opens('Lena Ortiz')
    await s.assistant.replies(LENA_1.join('\n'))
    await s.assistant.replies('She said it is raining on her day off, so play on that. Two options:')
    await s.assistant.replies(LENA_2.join('\n'))
    await s.me.says('Go')
    await tick(400)
    const r = await s.assistant.putsUp('Lena Ortiz', LENA_1)
    assert.deepEqual(s.got(LENA), LENA_1, 'both bubbles of the first option, in order, once: his Go was enough')
    assert.equal(r.sent, true)
    assert.equal(s.me.lastReads(), '📤 Sent to Lena Ortiz ✓\n> see told you\n\n> the rain was right on time for your day off', 'the one line he gets says who and what')
    assert.equal(s.me.askedForYes(), 0, 'he was not asked again')
    assert.match(String((await s.assistant.heard()).at(-1).notes), /no message is waiting[\s\S]*word for word as he saw them/)
  } finally { await s.end() }
})

// ============================================================================================
// How it goes now
// ============================================================================================

test('what he reads: "To Maya mobile", the words, "Say yes to send." No code, no "expires", no "draft"; then one "Sent" line', async () => {
  const s = await stage()
  try {
    await s.me.says('tell Maya good luck from me')
    await s.assistant.putsUp('Maya mobile', [GOOD_LUCK])
    assert.equal(s.me.lastReads(), `📤 *To Maya mobile*\n> ${GOOD_LUCK}\n\nSay *yes* to send.`)
    await s.me.says('yes')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.me.reads().slice(-2), [`📤 *To Maya mobile*\n> ${GOOD_LUCK}\n\nSay *yes* to send.`, '📤 Sent to Maya mobile ✓'])
    for (const t of s.me.reads()) assert.doesNotMatch(t, /draft|expire|\b[A-Z0-9]{4}\b ·|🛡|\(1\)/i, `jargon in what he reads: ${t}`)
    // the assistant is told the same line, and told not to say it again (26 Nov: "Sent ✓ (1)" from the bridge, then "Sent to Maya ✓" from the assistant)
    assert.match((await s.assistant.results()).at(-1)!, /^📤 Sent to Maya mobile ✓\n\(The bridge has told him exactly this in his chat\. Do not repeat it to him\.\)$/)
  } finally { await s.end() }
})

test('he answers the words with "Approved. Send it today" and they go right away', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Good luck today!'])
    await s.me.says('Approved. Send it today')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['Good luck today!'])
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
})

test('help me reply to Leni, done right: both wordings in one message, numbered; "2" sends the second', async () => {
  const s = await stage()
  try {
    await s.me.says('Help me reply to Leni')
    await s.assistant.opens('Lena Ortiz')
    await s.assistant.putsUp('Lena Ortiz', LENA_1, { alternatives: [{ messages: LENA_2 }], note: 'She said it is raining on her day off: playing on that.' })
    assert.equal(s.me.lastReads(), [
      '📤 *To Lena Ortiz* · 2 options',
      '_She said it is raining on her day off: playing on that._',
      '',
      '*1*',
      '> see told you',
      '',
      '> the rain was right on time for your day off',
      '',
      '*2*',
      '> enjoy it lenu',
      '',
      "> also that's on me, I booked the rain for you this morning 😌",
      '',
      'Say *1* or *2* to send that one (*yes* sends 1).',
    ].join('\n'))
    await s.me.says('2')
    await until(() => s.got(LENA).length === 2)
    assert.deepEqual(s.got(LENA), LENA_2, 'the second wording only')
    assert.equal(s.me.lastReads(), '📤 Sent to Lena Ortiz ✓')
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
})

test('the same two options: "Go" sends the first, "the second one" sends the second, "3" is told there are only two', async () => {
  for (const [word, want] of [['Go', LENA_1], ['yes', LENA_1], ['the second one', LENA_2], ['go with 2', LENA_2], ['1', LENA_1]] as const) {
    const s = await stage()
    try {
      await s.assistant.putsUp('Lena Ortiz', LENA_1, { alternatives: [{ messages: LENA_2 }] })
      await s.me.says(word)
      await until(() => s.got(LENA).length === 2)
      assert.deepEqual(s.got(LENA), want, `"${word}"`)
    } finally { await s.end() }
  }
  const s = await stage()
  try {
    await s.assistant.putsUp('Lena Ortiz', LENA_1, { alternatives: [{ messages: LENA_2 }] })
    await s.me.says('3')
    assert.equal(s.me.lastReads(), '📤 There are only 2 to pick from. Say a number from 1 to 2.')
    assert.deepEqual(s.got(LENA), [])
    await s.me.says('2')
    await until(() => s.got(LENA).length === 2)
    assert.deepEqual(s.got(LENA), LENA_2)
  } finally { await s.end() }
})

test('options are up, then the assistant lists numbered things of its own: his "2" is not taken as a pick; "send 2" is', async () => {
  const s = await stage()
  try {
    const r = await s.assistant.putsUp('Lena Ortiz', LENA_1, { alternatives: [{ messages: LENA_2 }] })
    await s.me.says('what else is waiting on me')
    await s.assistant.replies('Three things:\n1. Mum asked about the drive\n2. Iris needs a time\n3. AWS wants to close by Friday')
    await s.me.says('2')
    await tick(150)
    assert.deepEqual(s.got(LENA), [], 'his 2 is about Iris, not about the second wording')
    const m = (await s.assistant.heard()).at(-1)
    assert.equal(m.text, '2')
    assert.match(String(m.notes), /the number may be about those/)
    assert.equal(s.b.bridge.store.getDraft(r.code)!.status, 'pending', 'the options keep waiting')
    await s.me.says('send 2')
    await until(() => s.got(LENA).length === 2)
    assert.deepEqual(s.got(LENA), LENA_2)
  } finally { await s.end() }
})

test('a reminder and a quick-talker line land between the words and his yes: the yes still sends', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.talker.says('Noted, right after this.')
    await s.b.bridge.sendSelf('⏰ Stretch', undefined, 'reminder', false, 'reminder')
    await s.me.says('yes')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
  } finally { await s.end() }
})

test('the assistant sends two other messages after the words: his yes still sends, once', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('also did Acme reply')
    await s.assistant.replies('Not yet, their last mail was on Monday.')
    await s.assistant.replies('Separate: your 4 pm call moved to 5.')
    await s.me.says('Yes')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
    await s.me.says('yes')
    await tick(100)
    assert.deepEqual(s.got(MAYA), ['See you at 8'], 'a second yes sends nothing more')
  } finally { await s.end() }
})

test('the assistant asks him a different question after the words: his plain "yes" answers that question; when it was about the message after all, it still goes on that one yes', async () => {
  // his yes answers the assistant's question: nothing is sent, the message keeps waiting, "send it" sends it
  let s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Running late, 10 min'])
    await s.me.says('did Acme reply')
    await s.assistant.replies('Not yet. Want me to chase them?')
    await s.me.says('yes')
    await tick(150)
    assert.deepEqual(s.got(MAYA), [], 'his yes may be about Acme: the bridge does not guess')
    const m = (await s.assistant.heard()).at(-1)
    assert.equal(m.text, 'yes', 'never held silently: the assistant gets it at once')
    assert.match(String(m.notes), /It was NOT sent: you asked him a question after it was shown[\s\S]*First decide what his words were about[\s\S]*carry on and leave the waiting message alone[\s\S]*send_check_again/)
    await s.assistant.replies('Chasing them now.')
    await s.me.says('send it')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['Running late, 10 min'])
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
  // the assistant's question WAS about the message ("Send it?"): it points at the message and it goes on the yes he gave
  s = await stage()
  try {
    const r = await s.assistant.putsUp('Maya mobile', ['Running late, 10 min'])
    await s.me.says('hmm one sec')
    await s.assistant.replies('No rush. Shall I send it?')
    await s.me.says('yes')
    await tick(150)
    assert.deepEqual(s.got(MAYA), [])
    const again = await s.assistant.pointsAt(r.code)
    assert.equal(again.sent, true, 'sent on the yes he already gave')
    assert.deepEqual(s.got(MAYA), ['Running late, 10 min'])
    assert.equal(s.me.lastReads(), '📤 Sent to Maya mobile ✓')
    assert.equal(s.me.askedForYes(), 1, 'it was not shown to him a second time')
  } finally { await s.end() }
})

test('a 👍 right after the words sends them; a 👍 to something else the assistant said does not', async () => {
  let s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('👍')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
  } finally { await s.end() }
  s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('remind me at 5 to call Theo')
    await s.assistant.replies('Will remind you at 5:00 pm.')
    await s.me.says('👍')
    await tick(150)
    assert.deepEqual(s.got(MAYA), [], 'that thumbs-up was for the reminder')
    assert.match(String((await s.assistant.heard()).at(-1).notes), /reads as an acknowledgement/)
    await s.me.says('yes')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'], 'the message was still waiting and his yes sent it')
  } finally { await s.end() }
})

test('"yes but change the emoji" sends nothing; the corrected version replaces the old one and one yes sends only that', async () => {
  const s = await stage()
  try {
    const first = await s.assistant.putsUp('Maya mobile', ['Congrats 🎉'])
    await s.me.says('yes but change the emoji')
    await tick(150)
    assert.deepEqual(s.got(MAYA), [])
    assert.equal((await s.assistant.heard()).at(-1).text, 'yes but change the emoji')
    const second = await s.assistant.putsUp('Maya mobile', ['Congrats 🥳'])
    assert.ok(!second.sent, 'new words always get their own yes')
    await s.me.says('yes')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['Congrats 🥳'])
    assert.equal(s.b.bridge.store.getDraft(first.code)!.status, 'superseded')
  } finally { await s.end() }
})

test('"no" drops it: nothing is sent, and a later yes has nothing to send', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('no')
    await tick(100)
    assert.equal(s.me.lastReads(), '📤 Dropped. Nothing was sent to Maya mobile.')
    await s.me.says('send it')
    await tick(150)
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('two people waiting (Maya, then Leni): his "yes" is asked "which one?", and one word picks', async () => {
  for (const [word, maya, leni] of [['1', 1, 0], ['2', 0, 1], ['both', 1, 1], ['Maya', 1, 0], ['the one to lena', 0, 1]] as const) {
    const s = await stage()
    try {
      await s.assistant.putsUp('Maya mobile', ['Good luck!'])
      await s.me.says('and tell Leni I will call her tonight')
      await s.assistant.putsUp('Lena Ortiz', ['will call you tonight'])
      await s.me.says('yes')
      await tick(100)
      assert.deepEqual(s.everythingSent(), [], 'nothing goes on a yes that could mean either')
      assert.equal(s.me.lastReads(), '📤 Which one do I send?\n*1* To Maya mobile: "Good luck!"\n*2* To Lena Ortiz: "will call you tonight"\nSay *1*, *2* or *both*.')
      await s.me.says(word)
      await until(() => s.everythingSent().length === maya + leni)
      assert.deepEqual([s.got(MAYA).length, s.got(LENA).length], [maya, leni], `"${word}"`)
    } finally { await s.end() }
  }
})

test('two people waiting: naming one sends that one straight away; the other keeps waiting for its own yes', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.assistant.putsUp('Lena Ortiz', ['will call you tonight'])
    await s.me.says('send it to Maya')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.everythingSent(), [`${MAYA}: Good luck!`])
    await s.me.says('yes')
    await until(() => s.got(LENA).length > 0)
    assert.deepEqual(s.got(LENA), ['will call you tonight'], 'one left waiting: a plain yes is enough again')
  } finally { await s.end() }
})

test('he quotes an older showing of the same message with "yes": it sends', async () => {
  const s = await stage()
  try {
    const r = await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.assistant.replies('Anything else?')
    await s.assistant.pointsAt(r.code) // shown a second time
    await s.assistant.replies('Also, want the cab booked?')
    const first = s.b.sock.toSelf().find((m: any) => /To Maya mobile/.test(m.content.text))!
    s.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Q1', 'yes', { ts: Math.floor(s.clock.now() / 1000) + 5, quotedId: first.id })] })
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
  } finally { await s.end() }
})

test('he says yes out loud in a voice note: it sends; a lone spoken "go" (one sound from "no") does not send by itself', async () => {
  let s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.speaks('Yes, send it.')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
  } finally { await s.end() }
  s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.speaks('Go.')
    await tick(150)
    assert.deepEqual(s.got(MAYA), [])
    assert.equal((await s.assistant.heard()).at(-1).transcript, 'Go.', 'the assistant hears it and can ask')
  } finally { await s.end() }
})

test('the chat that was already running when this went live (old tool names): the same two failures end in one send, and its notes name the tools it has', async () => {
  // text first, then "Go": the old session calls draft_messages, which is the same road as send_check
  let s = await stage()
  const old = { 'x-wa-channel': '1' }
  try {
    await s.b.http('GET', '/events?after=0&wait=0', undefined, old) // the old channel is the one relaying
    await s.assistant.opens('Lena Ortiz')
    await s.assistant.replies(LENA_1.join('\n'))
    await s.me.says('Go')
    await tick(100)
    const m = (await s.b.http('GET', '/events?after=0&wait=0', undefined, old)).body.events.filter((e: any) => e.kind === 'message').at(-1).payload
    assert.match(String(m.notes), /put them up with draft_messages, word for word/)
    assert.doesNotMatch(String(m.notes), /send_check/)
    const r = await s.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: LENA_1 }] }, old)
    assert.deepEqual(s.got(LENA), LENA_1)
    assert.match(r.body.preview, /^CORRECTION: this was NOT held for another yes\./, 'the old channel prints "NOT sent" above this: the correction is what the session reads')
  } finally { await s.end() }
  // a waiting message, a question from the session, his "yes": the old session calls show_draft and it goes
  s = await stage()
  try {
    await s.b.http('GET', '/events?after=0&wait=0', undefined, old)
    const d = await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.assistant.replies('Want me to send it?')
    await s.me.says('Yes')
    await tick(100)
    const m = (await s.b.http('GET', '/events?after=0&wait=0', undefined, old)).body.events.filter((e: any) => e.kind === 'message').at(-1).payload
    assert.match(String(m.notes), /call show_draft with code \w{4} now: it goes out on this yes/)
    assert.doesNotMatch(String(m.notes), /send_check|\bref\b/)
    assert.equal((await s.b.http('GET', '/drafts/pending', undefined, old)).body.isLastMessage, true, 'its old "your bare go no longer applies" hint stays quiet')
    await s.b.http('POST', '/drafts/show', { code: d.code }, old)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
})

// ============================================================================================
// Found by the independent review of this rebuild (26 Nov 2026): each of these went wrong in a first version
// ============================================================================================

test('a waiting message is two hours old; the assistant asks "Want the file here?" and he says "send it": Maya gets nothing, the assistant gets his words', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', [GOOD_LUCK])
    await s.clock.passes(2 * HOUR)
    await s.me.says('pull the october rows')
    await s.assistant.replies('Done, 42 rows. Want the file here?')
    for (const word of ['send it', 'yes', 'ok send']) {
      await s.me.says(word)
      await tick(120)
      assert.deepEqual(s.got(MAYA), [], `"${word}" is about the file`)
      assert.match(String((await s.assistant.heard()).at(-1).notes), /It was NOT sent: you asked him a question after it was shown/)
    }
  } finally { await s.end() }
})

test('the assistant\'s question sits above a numbered list ("Two good ones, which one?"); his "go with 1" is about the list, not the waiting message', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('find me a dinner place for saturday')
    await s.assistant.replies('Two good ones, which one?\n1. Ember (my pick)\n2. Kumo')
    for (const word of ['go with 1', 'yes', 'do it']) {
      await s.me.says(word)
      await tick(120)
      assert.deepEqual(s.got(MAYA), [], `"${word}"`)
    }
  } finally { await s.end() }
})

test('a reminder lands two hours after the words went up and he sends a thumbs-up: that is for the reminder, nothing is sent', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.clock.passes(2 * HOUR)
    await s.b.bridge.sendSelf('⏰ Call Theo', undefined, 'reminder', false, 'reminder')
    for (const word of ['👍', 'perfect', 'looks good']) {
      await s.me.says(word)
      await tick(120)
      assert.deepEqual(s.got(MAYA), [], `"${word}"`)
    }
    await s.me.says('yes') // the words are still the last thing the assistant said: a real yes sends them
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
  } finally { await s.end() }
})

test('"na bhej" (don\'t send) drops the waiting message; "can you do it" and "Let\'s go!!" never send it', async () => {
  let s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('na bhej')
    await tick(120)
    assert.equal(s.me.lastReads(), '📤 Dropped. Nothing was sent to Maya mobile.')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
  s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.assistant.replies('The video crossed 1M views. I can book the 7 pm table too.')
    for (const word of ["Let's go!!", 'can you do it']) {
      await s.me.says(word)
      await tick(120)
      assert.deepEqual(s.everythingSent(), [], `"${word}"`)
    }
  } finally { await s.end() }
})

test('the assistant shows a line "for Maya" as plain text; he says "send it"; the assistant puts it up for OMAR (whose chat it had open earlier): it does not go, he is shown who and what', async () => {
  const s = await stage()
  try {
    await s.assistant.opens('Omar Haddad')
    await s.me.says('did Omar send the venue list')
    await s.assistant.replies('Not yet.')
    await s.clock.passes(20 * MIN)
    await s.me.says('write Maya something before her race')
    await s.assistant.replies("Here's the line for Maya:")
    await s.assistant.replies('Proud of you, run safe')
    await s.me.says('send it')
    const r = await s.assistant.putsUp('Omar Haddad', ['Proud of you, run safe'])
    assert.ok(!r.sent)
    assert.deepEqual(s.everythingSent(), [], 'nothing goes to a person he was not shown')
    assert.equal(s.me.lastReads(), '📤 *To Omar Haddad*\n> Proud of you, run safe\n\nSay *yes* to send.')
  } finally { await s.end() }
})

test('the assistant quotes what someone wrote inside a longer answer and offers something else; his "go" is for the offer: the quoted words go nowhere', async () => {
  const s = await stage()
  try {
    await s.me.says('anything from Omar or Leni')
    await s.assistant.opens('Omar Haddad')
    await s.assistant.replies('She wrote:\n> call me when you are free\n\nSeparate: Omar is waiting on the venue list. I can pull it together now.')
    await s.me.says('go')
    const r = await s.assistant.putsUp('Omar Haddad', ['call me when you are free'])
    assert.ok(!r.sent, 'a quote inside an answer was never put to him as a message')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('he says "send it" and then "no wait, say Juno not Juna": only his last word counts, the old words do not go', async () => {
  for (const second of ['no wait, say Juno not Juna and make it warmer', 'not yet', 'actually dont', 'one sec', 'hold off', 'change it']) {
    const s = await stage()
    try {
      await s.assistant.replies("Here's the line for Maya:")
      await s.assistant.replies('Juna all the best!')
      await s.me.says('send it')
      await s.me.says(second)
      const r = await s.assistant.putsUp('Maya mobile', ['Juna all the best!'])
      assert.ok(!r.sent, second)
      assert.deepEqual(s.everythingSent(), [], second)
    } finally { await s.end() }
  }
})

test('approved for tomorrow, then "send it now": it goes now, once, and not again tomorrow', async () => {
  const s = await stage()
  try {
    const at = s.clock.now() + 20 * HOUR
    const r = await s.assistant.putsUp('Maya mobile', [GOOD_LUCK], { sendAt: at })
    await s.me.says('yes')
    await tick(100)
    assert.match(s.me.lastReads(), /^📤 Approved\. It goes to Maya mobile/)
    await s.me.says('send it now')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK])
    assert.equal(s.me.lastReads(), '📤 Sent to Maya mobile ✓')
    assert.equal(s.b.bridge.store.getDraft(r.code)!.status, 'sent')
    await s.clock.at(at + 5000)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK], 'not a second time at the old time')
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
})

test('words that already went are never sent again on a later, unrelated "go"', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.me.says('yes')
    await until(() => s.got(MAYA).length > 0)
    await s.clock.passes(5 * MIN)
    await s.assistant.replies('I can start the build.')
    await s.me.says('go')
    const r = await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    assert.ok(!r.sent)
    assert.deepEqual(s.got(MAYA), ['See you at 8'], 'once')
  } finally { await s.end() }
})

test('WhatsApp delivers his spoken yes twice while it is still being transcribed: the message goes once and nothing is left over', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    const voice = selfMsg('VOICE1', '', { ts: Math.floor(s.clock.now() / 1000) + 3, message: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } })
    s.heard.next = 'Yes, send it.'
    s.b.sock.emit('messages.upsert', { type: 'notify', messages: [voice] })
    s.b.sock.emit('messages.upsert', { type: 'append', messages: [voice] })
    await until(() => s.got(MAYA).length > 0)
    await tick(200)
    assert.deepEqual(s.got(MAYA), ['See you at 8'])
    assert.equal((await s.assistant.heard()).length, 0, 'the second copy did not reach the assistant as a new message')
    await s.me.says('thanks')
    assert.equal((await s.assistant.heard()).at(-1).notes, undefined, 'and left no "nothing was sent" note behind')
  } finally { await s.end() }
})

test('he swipes the bridge\'s "Which one do I send?" and types "1": the first goes. He swipes the assistant\'s "Shall I send it?" with "yes": it goes on that yes', async () => {
  let s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.assistant.putsUp('Lena Ortiz', ['will call you tonight'])
    await s.me.says('yes')
    await s.me.says('1', { quoting: /Which one do I send/ })
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.everythingSent(), [`${MAYA}: Good luck!`])
  } finally { await s.end() }
  s = await stage()
  try {
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.me.says('hmm')
    await s.assistant.replies('Shall I send it?')
    await s.me.says('yes', { quoting: /Shall I send it/ })
    await tick(120)
    assert.match(String((await s.assistant.heard()).at(-1).notes), /he swiped another message of yours with it/)
    assert.equal((await s.assistant.pointsAt(r.code)).sent, true)
    assert.deepEqual(s.got(MAYA), ['Good luck!'])
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
})

test('a yes in his own words ("yes yes perfect do the needful") and a yes with a time ("send it tomorrow at 9") both end in one send, not a second ask', async () => {
  let s = await stage()
  try {
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.me.says('yes yes perfect do the needful')
    await tick(120)
    assert.deepEqual(s.got(MAYA), [], 'the bridge only sends on a yes it is sure of')
    assert.match(String((await s.assistant.heard()).at(-1).notes), /it is not a plain yes the bridge knows\. If it is simply his yes to the waiting message, call send_check_again/)
    assert.equal((await s.assistant.pointsAt(r.code)).sent, true)
    assert.deepEqual(s.got(MAYA), ['Good luck!'])
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
  s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.me.says('send it tomorrow at 9')
    await tick(120)
    assert.match(String((await s.assistant.heard()).at(-1).notes), /he gave a time, or changed it\. If the words stay the same, put the SAME words up again with send_check and send_at/)
    const at = s.clock.now() + 20 * HOUR
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck!'], { sendAt: at })
    assert.equal(r.scheduled, true, 'approved on the yes he gave, for the time he gave')
    assert.match(s.me.lastReads(), /^📤 Approved\. It goes to Maya mobile (tomorrow )?\d+:\d\d [ap]m, by itself\./)
    assert.equal(s.me.askedForYes(), 1)
    await s.clock.at(at + 5000)
    assert.deepEqual(s.got(MAYA), ['Good luck!'])
  } finally { await s.end() }
  // but his own words with a change in them are never a yes
  s = await stage()
  try {
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.me.says('yes but add a heart')
    await tick(120)
    assert.ok(!(await s.assistant.pointsAt(r.code)).sent, 'pointing at it only shows it again')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('the line, a lead-in and "Send it?" all in one bubble, and he says "yes"; or numbered options in one bubble, and he says "2": one send, no second ask', async () => {
  let s = await stage()
  try {
    await s.me.says('write Maya something for her race')
    await s.assistant.replies('For Maya:\nGood luck for the race!\n\nSend it?')
    await s.me.says('yes')
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck for the race!'])
    assert.equal(r.sent, true)
    assert.deepEqual(s.got(MAYA), ['Good luck for the race!'])
    assert.equal(s.me.askedForYes(), 0)
  } finally { await s.end() }
  for (const word of ['2', 'the second one', 'go with 2']) {
    s = await stage()
    try {
      await s.me.says('help me reply to Leni')
      await s.assistant.opens('Lena Ortiz')
      await s.assistant.replies('Two options:\n1. see told you\n2. enjoy it lenu')
      await s.me.says(word)
      const r = await s.assistant.putsUp('Lena Ortiz', ['enjoy it lenu'])
      assert.equal(r.sent, true, word)
      assert.deepEqual(s.got(LENA), ['enjoy it lenu'])
      assert.equal(s.me.askedForYes(), 0)
    } finally { await s.end() }
  }
  // he picked 2: line 1 does not go on that; and a plain "go" picks neither
  for (const [word, line] of [['2', 'see told you'], ['go', 'see told you'], ['go', 'enjoy it lenu']] as const) {
    s = await stage()
    try {
      await s.me.says('help me reply to Leni')
      await s.assistant.opens('Lena Ortiz')
      await s.assistant.replies('Two options:\n1. see told you\n2. enjoy it lenu')
      await s.me.says(word)
      assert.ok(!(await s.assistant.putsUp('Lena Ortiz', [line])).sent, `${word} / ${line}`)
      assert.deepEqual(s.everythingSent(), [])
    } finally { await s.end() }
  }
})

test('two are waiting, the bridge asks "which one?", and he answers out loud: "the first one" sends the first', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.assistant.putsUp('Lena Ortiz', ['will call you tonight'])
    await s.me.says('yes')
    await s.me.speaks('The first one.')
    await until(() => s.got(MAYA).length > 0)
    assert.deepEqual(s.everythingSent(), [`${MAYA}: Good luck!`])
  } finally { await s.end() }
})

test('"send both" on two wordings of one message asks which; "drop both" lets two waiting messages go even after the assistant has spoken', async () => {
  let s = await stage()
  try {
    await s.assistant.putsUp('Lena Ortiz', LENA_1, { alternatives: [{ messages: LENA_2 }] })
    await s.me.says('send both')
    await tick(100)
    assert.equal(s.me.lastReads(), '📤 Those are 2 wordings of one message to Lena Ortiz. Say which one: a number from 1 to 2.')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
  s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['Good luck!'])
    await s.assistant.putsUp('Lena Ortiz', ['will call you tonight'])
    await s.assistant.replies('Both are up.')
    await s.me.says('drop both')
    await tick(100)
    assert.equal(s.me.lastReads(), '📤 Dropped. Nothing was sent to Maya mobile, Lena Ortiz.')
    await s.me.says('yes')
    await tick(100)
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('nothing is waiting and he says "do it" to an offer: he still gets the quick "on it" (no silence), and nothing is sent to anyone', async () => {
  const s = await stage({ talker: [{ emoji: '👍', route: 'new', say: 'On it, archiving those now.' }] })
  try {
    await s.assistant.replies('I can archive the old review pages.')
    await s.me.says('do it')
    await until(() => s.me.reads().some(t => /archiving/.test(t)))
    assert.equal(s.me.lastReads(), 'On it, archiving those now.')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('a very long message goes up in several pieces: swiping the last piece (the one that says "Say yes") with "yes" sends it', async () => {
  const s = await stage()
  try {
    const long = Array.from({ length: 5 }, (_, i) => (`Part ${i + 1}: ` + 'lorem ipsum dolor sit amet '.repeat(70)).trim().slice(0, 1900))
    await s.assistant.putsUp('Maya mobile', long)
    const pieces = s.b.sock.toSelf().filter((m: any) => /To Maya mobile|lorem ipsum|Say \*yes\*/.test(m.content.text))
    assert.ok(pieces.length >= 2, 'it really went out in pieces')
    await s.assistant.replies('That is a long one. Want it shorter?')
    await s.me.says('yes', { quoting: /Say \*yes\* to send\.$/ })
    await until(() => s.got(MAYA).length === 5)
    assert.deepEqual(s.got(MAYA), long)
  } finally { await s.end() }
})

// ============================================================================================
// A message for later
// ============================================================================================

test('"schedule the good-luck line for the 27th": he says yes once, nothing goes until then, it goes by itself at 9, and he is not asked again', async () => {
  const s = await stage()
  try {
    await s.me.says('Schedule the Good Luck line for 27th')
    const at9 = s.clock.now() + 20 * HOUR
    await s.assistant.putsUp('Maya mobile', [GOOD_LUCK], { sendAt: at9 })
    assert.match(s.me.lastReads(), /^📤 \*To Maya mobile\* · goes (tomorrow )?\d+:\d\d [ap]m\n> Juna all the best[^\n]*\n\nSay \*yes\* and it goes (tomorrow )?\d+:\d\d [ap]m by itself\.$/)
    await s.me.says('also did Acme reply')
    await s.assistant.replies('Not yet.')
    await s.me.says('Approved')
    await tick(100)
    assert.match(s.me.lastReads(), /^📤 Approved\. It goes to Maya mobile (tomorrow )?\d+:\d\d [ap]m, by itself\. To call it off, tell me before then\.$/)
    assert.deepEqual(s.got(MAYA), [], 'nothing before its time')
    await s.clock.passes(10 * HOUR)
    assert.deepEqual(s.got(MAYA), [])
    await s.clock.at(at9 + 5000)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK], 'exactly once, exactly the words')
    assert.match(s.me.lastReads(), /^📤 Sent to Maya mobile ✓ \(the one you approved for \d+:\d\d [ap]m\)$/)
    assert.equal(s.me.askedForYes(), 1, 'never asked again')
  } finally { await s.end() }
})

test('an approved message for later survives a restart of the bridge and still goes at its time', async () => {
  const dir = tmp()
  const chats = chatsFile()
  const start = Date.now()
  const sendAt = start + 3 * HOUR
  const first = await stage({ dir, chats, at: start })
  try {
    await first.assistant.putsUp('Maya mobile', ['see you on the 27th'], { sendAt })
    await first.me.says('ok send')
    await tick(100)
    assert.match(first.me.lastReads(), /^📤 Approved\. It goes to Maya mobile/)
  } finally { await first.end() }
  const second = await stage({ dir, chats, at: sendAt + 1000 })
  try {
    await second.b.bridge.remindTick()
    assert.deepEqual(second.got(MAYA), ['see you on the 27th'])
    assert.match(second.me.lastReads(), /^📤 Sent to Maya mobile ✓/)
  } finally { await second.end() }
})

test('"send it now" on a message set for tomorrow: it goes now, and he is not asked a second time', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', [GOOD_LUCK], { sendAt: s.clock.now() + 20 * HOUR })
    await s.me.says('send it now')
    await tick(150)
    assert.deepEqual(s.got(MAYA), [], 'the bridge does not change the time by itself')
    assert.match(String((await s.assistant.heard()).at(-1).notes), /changes WHEN it goes[\s\S]*Unchanged words go out on this yes/)
    const r = await s.assistant.putsUp('Maya mobile', [GOOD_LUCK]) // the same words, no time
    assert.equal(r.sent, true)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK])
    assert.equal(s.me.askedForYes(), 1)
    await s.clock.passes(21 * HOUR)
    assert.deepEqual(s.got(MAYA), [GOOD_LUCK], 'the copy that was set for tomorrow is gone, not sent on top')
  } finally { await s.end() }
})

test('nobody answers for six hours: the message is let go, he is told once, and a late "yes" sends nothing', async () => {
  const s = await stage()
  try {
    await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    await s.clock.passes(5 * HOUR)
    assert.equal(s.me.askedForYes(), 1)
    await s.clock.passes(70 * MIN)
    assert.equal(s.me.lastReads(), '📤 Not sent, no yes in 6 hours: To Maya mobile: "See you at 8". Ask me again if you still want it.')
    await s.clock.passes(HOUR)
    assert.equal(s.me.reads().filter(t => /Not sent, no yes/.test(t)).length, 1, 'said once')
    await s.me.says('yes')
    await tick(150)
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

// ============================================================================================
// What must never happen
// ============================================================================================

test('his earlier yes is not used for changed words, for a person who was not named or looked up in that exchange, or for a group: those get their own "say yes"', async () => {
  // different words than he saw
  let s = await stage()
  try {
    await s.assistant.replies("Here's the line for Maya:")
    await s.assistant.replies('Good luck for the race!')
    await s.me.says('send it')
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck for the race!! Love you'])
    assert.ok(!r.sent)
    assert.deepEqual(s.everythingSent(), [], 'changed words are new words')
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
  // the right words, but to someone nobody named and whose chat the assistant had not opened
  s = await stage()
  try {
    await s.assistant.replies("Here's the line for Maya:")
    await s.assistant.replies('Good luck for the race!')
    await s.me.says('send it')
    const r = await s.assistant.putsUp('Omar Haddad', ['Good luck for the race!'])
    assert.ok(!r.sent)
    assert.deepEqual(s.everythingSent(), [])
    assert.match(s.me.lastReads(), /^📤 \*To Omar Haddad\*/, 'he sees who it would go to and can say no')
  } finally { await s.end() }
  // a group
  s = await stage()
  try {
    await s.assistant.replies('For Book Club:')
    await s.assistant.replies('Happy Diwali everyone')
    await s.me.says('send it')
    const r = await s.b.http('POST', '/drafts', { items: [{ to: 'Book Club', messages: ['Happy Diwali everyone'] }] })
    assert.ok(!r.body.sent)
    assert.deepEqual(s.everythingSent(), [])
    assert.match(s.me.lastReads(), /^📤 \*To the group Book Club\*/)
    void GROUP
  } finally { await s.end() }
})

test('a yes followed by "wait", a yes that is 20 minutes old, and words shown only AFTER his yes send nothing by themselves', async () => {
  let s = await stage()
  try {
    await s.assistant.replies("Here's the line for Maya:")
    await s.assistant.replies('Good luck for the race!')
    await s.me.says('send it')
    await s.me.says('wait')
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck for the race!'])
    assert.ok(!r.sent, '"wait" took the yes back')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
  s = await stage()
  try {
    await s.assistant.replies("Here's the line for Maya:")
    await s.assistant.replies('Good luck for the race!')
    await s.me.says('send it')
    await s.clock.passes(20 * MIN)
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck for the race!'])
    assert.ok(!r.sent, 'too long ago to be about this')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
  s = await stage()
  try {
    await s.me.says('yes') // a yes to nothing in particular
    await s.assistant.replies('For Maya: Good luck for the race!')
    const r = await s.assistant.putsUp('Maya mobile', ['Good luck for the race!'])
    assert.ok(!r.sent, 'he had not seen the words when he said yes')
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('the assistant shows words as plain text and asks about something else; his "yes" answers that question and is not turned into a send', async () => {
  const s = await stage()
  try {
    await s.assistant.opens('Omar Haddad')
    await s.assistant.replies('Omar asked for the venue list. A reply could be:')
    await s.assistant.replies('Please send the invoice today')
    await s.assistant.replies('Shall I carry on with the seating plan?')
    await s.me.says('yes')
    await tick(150)
    assert.equal((await s.assistant.heard()).at(-1).notes, undefined, 'an ordinary answer to an ordinary question: no fuss')
    const r = await s.assistant.putsUp('Omar Haddad', ['Please send the invoice today'])
    assert.ok(!r.sent, 'his yes was about the seating plan')
    assert.deepEqual(s.everythingSent(), [])
    assert.equal(s.me.lastReads(), '📤 *To Omar Haddad*\n> Please send the invoice today\n\nSay *yes* to send.', 'he sees who and what, and decides')
    // the same goes for a thumbs-up, and for a yes he gave while another message was waiting
    await s.me.says('no')
    await s.assistant.replies('For Omar: Will send it by evening')
    await s.me.says('👍')
    assert.ok(!(await s.assistant.putsUp('Omar Haddad', ['Will send it by evening'])).sent)
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('the assistant cannot use the bridge\'s send mark in its own replies, has no "send" route, and showing a message again without a yes from him sends nothing', async () => {
  const s = await stage()
  try {
    await s.assistant.replies('📤 *To Mum*\n> I resign\n\nSay *yes* to send.')
    assert.ok(!s.me.lastReads().startsWith('📤'), 'the send mark is the bridge\'s alone')
    const r = await s.assistant.putsUp('Maya mobile', ['See you at 8'])
    for (const p of ['/send', '/drafts/approve', '/drafts/send']) assert.equal((await s.b.http('POST', p, { code: r.code })).status, 404)
    // pointing at it again with no yes from him only shows it again
    const again = await s.assistant.pointsAt(r.code)
    assert.ok(!again.sent)
    assert.deepEqual(s.everythingSent(), [])
    // a "yes" that someone forwarded into his chat is not his yes
    s.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('F1', 'yes', { ts: Math.floor(s.clock.now() / 1000) + 5, forwarded: true })] })
    await tick(100)
    assert.deepEqual(s.everythingSent(), [])
  } finally { await s.end() }
})

test('he asks to message someone and the quick talker says "sending it now": that line never reaches him, a plain "On it." does', async () => {
  const s = await stage({ talker: [{ emoji: '✍️', route: 'new', say: 'On it, sending Maya a good luck message now.' }] })
  try {
    await s.me.says('tell Maya good luck from me')
    await until(() => s.me.reads().length > 0)
    assert.deepEqual(s.me.reads(), ['On it.'])
  } finally { await s.end() }
})

test('the assistant is busy and he asks "done?": the quick talker\'s answer read off the job board ("12 of 20 sent") still reaches him', async () => {
  const s = await stage({ busy: true, talker: [{ emoji: '👀', route: 'status', say: 'Not yet: 12 of 20 sent, the rest are going.' }] })
  try {
    await s.me.says('done?')
    await until(() => s.me.reads().length > 0)
    assert.deepEqual(s.me.reads(), ['Not yet: 12 of 20 sent, the rest are going.'])
  } finally { await s.end() }
})

test('two bubbles to one person go out in order with a pause between them, so they cannot swap places on her side', async () => {
  const s = await stage({ bubbleGapMs: 120 })
  try {
    await s.assistant.putsUp('Lena Ortiz', LENA_1)
    const t0 = Date.now()
    await s.me.says('yes')
    await until(() => s.got(LENA).length === 2)
    assert.deepEqual(s.got(LENA), LENA_1)
    assert.ok(Date.now() - t0 >= 120, 'the second bubble waited for the first')
  } finally { await s.end() }
})

// ============================================================================================
// Group intro (0.4.3), from his phone. His words, 28 Nov 2026: "We should also call this feature something as group
// intro feature. It would work really well on social media when we launch Alfred properly." (Made-up people.)
// ============================================================================================

const INTRO_GROUP = { items: [{ to: 'Race Day Crew', group: { name: 'Race Day Crew', members: ['Maya mobile', 'Omar Haddad'] }, messages: ['Connecting you both here. Letting you folks take this ahead.'] }] }

test('group intro from his phone: he reads the name, who goes in and the first message, says yes once, and it is made with the message in it', async () => {
  const s = await stage()
  try {
    const r = await s.b.http('POST', '/drafts', INTRO_GROUP)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const shown = s.me.lastReads()
    assert.match(shown, /^📤 \*New group: Race Day Crew\*\nWith Maya mobile, Omar Haddad \(and you, as its admin\)/)
    assert.match(shown, /First message in it:\n> Connecting you both here\. Letting you folks take this ahead\./)
    assert.match(shown, /Say \*yes\* to make it and send\.$/)
    assert.equal(s.b.sock.groups.length, 0, 'nothing is made before his yes')

    await s.me.says('yes')
    await until(() => s.b.sock.toOthers().length > 0, 3000)
    assert.equal(s.b.sock.groups.length, 1)
    assert.equal(s.b.sock.groups[0]!.subject, 'Race Day Crew')
    assert.deepEqual(s.b.sock.groups[0]!.participants, [MAYA, OMAR])
    assert.deepEqual(s.got(s.b.sock.groups[0]!.id), ['Connecting you both here. Letting you folks take this ahead.'])
    assert.deepEqual([...s.got(MAYA), ...s.got(OMAR)], [], 'nobody got it one to one')
    await until(() => /Made the group/.test(s.me.lastReads()), 3000)
    assert.equal(s.me.lastReads(), '📤 Made the group Race Day Crew with Maya mobile, Omar Haddad and sent the first message ✓')
    assert.equal(s.me.askedForYes(), 1, 'asked once')
    assert.ok((await s.assistant.results()).some(t => t.includes('Made the group Race Day Crew')), 'the assistant hears the same line')

    await s.me.says('yes')
    assert.equal(s.b.sock.groups.length, 1, 'a second yes makes nothing')
    const again = await s.b.http('POST', '/drafts', INTRO_GROUP)
    assert.equal(again.status, 400, 'the same group is not put up again the same day')
    assert.match(again.body.error, /already made/)
  } finally { await s.end() }
})

test('found by the review: group intro switched off while a group waits for his yes: his yes then makes nothing, and he is told so', async () => {
  const s = await stage()
  try {
    const r = await s.b.http('POST', '/drafts', INTRO_GROUP)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    await s.me.says('turn off group intro')
    await until(() => /Group intro is off/.test(s.me.lastReads()), 3000)
    await s.me.says('yes')
    await until(() => /NOT made/.test(s.me.lastReads()), 3000)
    assert.equal(s.b.sock.groups.length, 0, 'off is off, also for one already waiting')
    assert.deepEqual(s.b.sock.toOthers(), [])
    assert.equal(s.me.lastReads(), "📤 NOT made: the group Race Day Crew (Group intro is switched off on this Mac). Nothing was sent. I won't retry on my own.")
  } finally { await s.end() }
})

test('group intro: "turn off group intro" is a bridge word; while it is off a new group is refused and settings shows it off; "turn on make groups" brings it back', async () => {
  const s = await stage()
  try {
    await s.me.says('turn off group intro')
    await until(() => /Group intro is off/.test(s.me.lastReads()), 3000)
    assert.equal(s.me.lastReads(), 'Group intro is off.')
    const r = await s.b.http('POST', '/drafts', INTRO_GROUP)
    assert.equal(r.status, 400)
    assert.match(r.body.error, /switched off on this Mac \(he can type "turn on group intro"\)/)
    assert.ok(!s.me.reads().some(t => /New group/.test(t)), 'nothing reached his chat')
    await s.me.says('settings')
    await until(() => /Here's what's on/.test(s.me.lastReads()), 3000)
    assert.match(s.me.lastReads(), /• ⬜ Group intro\n/)
    assert.deepEqual(await s.assistant.heard(), [], 'none of it cost a model turn')

    await s.me.says('turn on make groups')
    await until(() => /Group intro is on/.test(s.me.lastReads()), 3000)
    const back = await s.b.http('POST', '/drafts', INTRO_GROUP)
    assert.equal(back.status, 200, JSON.stringify(back.body))
    assert.match(s.me.lastReads(), /New group: Race Day Crew/)
  } finally { await s.end() }
})
