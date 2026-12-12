// The talker + thinker split (his ask, 12 Nov 2026). Stand-in WhatsApp, a fake talker and a fake
// "is the thinker mid-turn" switch: every rule of the split has a check that fails without it.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { MID_TASK_LINE, ON_IT_LINE } from '../src/bridge.ts'
import { lastActivity } from '../src/lib/idle.ts'
import { instructions } from '../src/channel.ts'
import { Board, renderBoard } from '../src/lib/board.ts'
import { Relay, bridgeContext, renderJobLost, renderStop } from '../src/channel.ts'
import { TALK_PROMPT, buildTalkInput, claimsSend, isStop, makeTalker, parseTalk, turnRunningFromPane, type TalkInput, type TalkOut } from '../src/lib/talker.ts'
import { queueState } from '../src/lib/watchdog.ts'
import { SELF_JID, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 5000, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 30, verdictWaitMs: 300, talkGapMs: 200 }

/** A thinker whose "mid-turn" state the test flips, a talker whose answers the test scripts. */
function rig(answers: (TalkOut | null | Error)[] = []) {
  const s = {
    turn: false as boolean | null, asked: [] as TalkInput[], interrupts: 0, hardStops: 0,
    interruptWorks: true, interruptMs: 0,
    deps: {
      timings: FAST,
      turnRunning: async () => s.turn,
      interrupt: async () => { s.interrupts++; if (s.interruptMs) await tick(s.interruptMs); if (s.interruptWorks) s.turn = false; return s.interruptWorks },
      hardStop: async () => { s.hardStops++; s.turn = false; return true },
      talk: async (i: TalkInput) => {
        s.asked.push(i)
        const a = answers.length ? answers.shift()! : { emoji: '👀', route: 'chat' as const, say: '' }
        if (a instanceof Error) throw a
        return a
      },
    },
  }
  return s
}
const say = (sock: any, id: string, text: string) => sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, text)] })
const texts = (sock: any) => sock.toSelf().map((m: any) => m.content.text as string)
const inbox = async (http: any, after = 0) => (await http('GET', `/events?after=${after}&wait=0`)).body.events as any[]
const messages = async (http: any) => (await inbox(http)).filter(e => e.kind === 'message')

test('gate: a message sent while the thinker is mid-turn waits, the talker answers, then it is handed over', async () => {
  const r = rig([{ emoji: '🔍', route: 'new', say: 'Noted, I will pick this up right after the Omar thread.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'M1', 'find the october invoice')
    await until(() => texts(sock).length === 1)
    assert.deepEqual(texts(sock), ['⚛️ Noted, I will pick this up right after the Omar thread.'])
    assert.equal((await messages(http)).length, 0, 'not handed to the thinker while it is mid-turn')
    assert.equal((await http('GET', '/health')).body.held, 1)
    assert.ok(sock.sent.some((m: any) => m.content.react?.text === '🔍'), 'the same call picked the reaction')
    r.turn = false // the turn ends
    await until(() => (bridge.store.lastSeq() ?? 0) > 0)
    const got = await messages(http)
    assert.equal(got.length, 1)
    assert.equal(got[0].payload.text, 'find the october invoice')
    assert.equal(got[0].payload.talkerSaid, 'Noted, I will pick this up right after the Omar thread.')
    assert.ok(got[0].payload.heldMs >= 0)
    assert.equal((await http('GET', '/health')).body.held, 0)
    // the talker's line is not the thinker's answer: the message still counts as unanswered
    const q = queueState(bridge.store.db, null)
    assert.equal(q.unanswered.length, 1)
    assert.equal(q.lastReplyAt, null)
  } finally { await bridge.stop() }
})

test('thinker free: an ask goes to the thinker as soon as the talker has seen it, with an "on it" right away', async () => {
  const r = rig([{ emoji: '🔍', route: 'new', say: 'On it, checking your train.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    say(sock, 'M1', 'what time is my train?')
    await until(() => bridge.store.lastSeq() > 0)
    const got = await messages(http)
    assert.equal(got.length, 1)
    assert.equal(got[0].payload.routed, true, 'the channel hands it over without its own long pause')
    await until(() => texts(sock).length === 1)
    assert.deepEqual(texts(sock), ['⚛️ On it, checking your train.'])
    await tick(250)
    assert.equal(texts(sock).length, 1, 'and no second line later')
    // his message still counts as unanswered: the thinker owes the real answer
    assert.equal(queueState(bridge.store.db, null).unanswered.length, 1)
  } finally { await bridge.stop() }
})

test('his "hey": the talker answers in one go and the thinker gets no turn for it (13 Nov 2026: "it takes 10 seconds for it to respond to a simple hey")', async () => {
  const r = rig([{ emoji: '👋', route: 'chat', say: "Hey! What's up?" }, { emoji: '🔍', route: 'new', say: 'On it.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    say(sock, 'H1', 'hey')
    await until(() => texts(sock).length === 1)
    assert.deepEqual(texts(sock), ["⚛️ Hey! What's up?"])
    await tick(400) // past the verdict wait
    assert.equal((await messages(http)).length, 0, 'no thinker turn for a greeting')
    assert.equal((await http('GET', '/health')).body.held, 0)
    // the thinker learns of it with his next real message
    say(sock, 'H2', 'find the october invoice')
    await until(() => bridge.store.lastSeq() > 0)
    const got = await messages(http)
    assert.equal(got.length, 1)
    assert.match(got[0].payload.notes[0], /he sent "hey"; the quick talker replied: "Hey! What's up\?"/)
  } finally { await bridge.stop() }
})

test('his "hey" when the talker is slow (its first call after a restart): still the talker\'s, never a thinker turn, one greeting (28 Nov 2026 stranger run: 7.6 s, then a second greeting)', async () => {
  const r = rig()
  let release!: (v: any) => void
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, talk: () => new Promise(res => { release = res }) } })
  try {
    say(sock, 'G1', 'hey')
    await tick(FAST.verdictWaitMs + 200) // past the verdict wait: before, the greeting went to the thinker here
    assert.equal((await messages(http)).length, 0, 'a plain greeting is never handed to the thinker')
    release({ emoji: '👋', route: 'chat', say: "Hey! What's up?" })
    await until(() => texts(sock).length === 1)
    await tick(200)
    assert.deepEqual(texts(sock), ["⚛️ Hey! What's up?"], 'exactly one greeting, from the talker')
    assert.equal((await messages(http)).length, 0)
    assert.equal((await http('GET', '/health')).body.held, 0, 'nothing left waiting')
  } finally { await bridge.stop() }
})

test('his "hey" when the talker fails: a fixed greeting at once, still no thinker turn', async () => {
  const r = rig([new Error('talker down')])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    say(sock, 'G2', 'hey')
    await until(() => texts(sock).length === 1)
    await tick(FAST.verdictWaitMs + 200)
    assert.deepEqual(texts(sock), ["⚛️ Hey! What's up?"])
    assert.equal((await messages(http)).length, 0)
  } finally { await bridge.stop() }
})

test('"hey" right after the thinker asked him something still reaches the thinker (it may be his way back into that question)', async () => {
  const r = rig([{ emoji: '👋', route: 'chat', say: 'Hey!' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    await http('POST', '/self/send', { text: 'Want me to draft a nudge to Omar?' })
    say(sock, 'G3', 'hey')
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http))[0].payload.text, 'hey')
  } finally { await bridge.stop() }
})

test('nothing twice: a second greeting from the session for the same "hey" is not sent, and the session is told why', async () => {
  const r = rig()
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true // mid-turn: the greeting waits for the thinker and reaches it
    say(sock, 'G4', 'hey')
    await tick(100)
    r.turn = false
    await until(() => bridge.store.lastSeq() > 0)
    const first = await http('POST', '/self/send', { text: 'Hey! What can I do for you?' })
    assert.equal(first.status, 200)
    const second = await http('POST', '/self/send', { text: "Hey! I'm here. What do you need?" })
    assert.equal(second.status, 200)
    assert.deepEqual(second.body.ids, [])
    assert.match(second.body.note, /already/)
    assert.deepEqual(texts(sock), ['⚛️ Hey! What can I do for you?'])
    // a real answer is never held back, and after his next message greetings are fine again
    await http('POST', '/self/send', { text: 'Your laptop has 273 GB free.' })
    assert.equal(texts(sock).length, 2)
    say(sock, 'G5', 'hi again')
    await tick(50)
    await http('POST', '/self/send', { text: 'Hi!' })
    assert.equal(texts(sock).at(-1), '⚛️ Hi!')
  } finally { await bridge.stop() }
})

test('"ok" after the thinker asked him something is an answer: it always reaches the thinker', async () => {
  const r = rig([{ emoji: '👍', route: 'chat', say: 'Cool.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    await http('POST', '/self/send', { text: 'Omar has not replied. Want me to draft a nudge?' })
    say(sock, 'A1', 'ok')
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http))[0].payload.text, 'ok')
    assert.equal(texts(sock).filter((t: string) => /Cool/.test(t)).length, 0, 'the talker did not swallow it with small talk')
  } finally { await bridge.stop() }
})

test('small talk with nothing to say ("ok", an emoji) goes to the thinker silently; a slow talker never holds a message back', async () => {
  // (a) chat with no line
  let r = rig([{ emoji: '👍', route: 'chat', say: '' }])
  let b = await startBridge({ deps: r.deps })
  try {
    say(b.sock, 'K1', 'cool')
    await until(() => b.bridge.store.lastSeq() > 0)
    assert.equal((await messages(b.http)).length, 1)
    await tick(200)
    assert.equal(texts(b.sock).length, 0)
  } finally { await b.bridge.stop() }
  // (b) the talker takes longer than the wait: handed over anyway, fixed line only if the thinker is silent later
  r = rig()
  let release!: (v: any) => void
  b = await startBridge({ deps: { ...r.deps, talk: () => new Promise(res => { release = res }) } })
  try {
    say(b.sock, 'K2', 'find the invoice')
    await tick(150)
    assert.equal((await messages(b.http)).length, 0, 'waits a moment for the talker')
    await until(() => b.bridge.store.lastSeq() > 0, 2000)
    assert.equal((await messages(b.http)).length, 1, 'then goes to the thinker without it')
    release({ emoji: '👋', route: 'chat', say: 'Hey!' }) // a late verdict cannot take the message back, and says nothing
    await tick(100)
    assert.equal(texts(b.sock).length, 0)
  } finally { await b.bridge.stop() }
})

test('two quick asks while the thinker is free reach it together, with one "on it"', async () => {
  const r = rig()
  const gates: ((v: any) => void)[] = []
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, talk: () => new Promise(res => gates.push(res)) } })
  try {
    say(sock, 'B1', 'check omar mail')
    say(sock, 'B2', 'and tell me the amount')
    await until(() => gates.length === 2)
    gates[0]!({ emoji: '🔍', route: 'new', say: 'On it, checking Omar.' })
    await tick(60)
    assert.equal((await messages(http)).length, 0, 'the first waits for the second, so both land in one turn')
    gates[1]!({ emoji: '👀', route: 'new', say: 'On it, getting the amount.' })
    await until(() => bridge.store.lastSeq() >= 2)
    assert.deepEqual((await messages(http)).map(m => m.payload.text), ['check omar mail', 'and tell me the amount'])
    await tick(100)
    assert.equal(texts(sock).length, 1, 'one line, not one per message')
  } finally { await bridge.stop() }
})

test('a draft preview waiting for his go: the talker stays out of it', async () => {
  const r = rig([{ emoji: '👋', route: 'chat', say: 'Hey!' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    assert.equal((await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['hi'] }] })).status, 200)
    await tick(1100)
    say(sock, 'P1', 'hey')
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http))[0].payload.text, 'hey')
    await tick(150)
    assert.equal(texts(sock).filter((t: string) => /Hey!/.test(t)).length, 0)
    say(sock, 'P2', 'go')
    await until(() => sock.toOthers().length === 1, 3000)
  } finally { await bridge.stop() }
})

test('status: "done?" while busy is answered from the board and never becomes a turn', async () => {
  const r = rig([
    { emoji: '👀', route: 'status', say: 'Not yet: sorting the October photos, 41 of 60 done.' },
    { emoji: '👀', route: 'new', say: '' },
  ])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    const job = (await http('POST', '/jobs', { action: 'start', title: 'sort the October photos', etaMin: 15, ownerPid: process.pid })).body
    await http('POST', '/jobs', { action: 'note', id: job.id, note: '41 of 60 done' })
    r.turn = true
    say(sock, 'S1', 'done?')
    await until(() => texts(sock).length === 1)
    assert.match(texts(sock)[0], /41 of 60/)
    // what the talker was shown: the job, its note, and that the thinker is busy
    const shown = buildTalkInput(r.asked[0]!)
    assert.match(shown, /THINKER: BUSY/)
    assert.match(shown, /"sort the October photos"/)
    assert.match(shown, /41 of 60 done/)
    assert.match(shown, /HIS NEW MESSAGE: done\?/)
    r.turn = false
    await tick(100)
    assert.equal((await messages(http)).length, 0, '"done?" was answered by the talker; the thinker gets no turn for it')
    assert.equal((await http('GET', '/health')).body.held, 0)
    // the next real message tells the thinker what happened meanwhile
    say(sock, 'S2', 'also send me the sheet')
    await until(() => bridge.store.lastSeq() > 0)
    const got = await messages(http)
    assert.equal(got.length, 1)
    assert.match(got[0].payload.notes[0], /he sent "done\?"/)
    assert.match(got[0].payload.notes[0], /41 of 60/)
  } finally { await bridge.stop() }
})

test('duplicate: a repeated ask while busy does not start a second job', async () => {
  const r = rig([{ emoji: '👀', route: 'duplicate', say: 'Already on it: sorting the October photos, about 5 minutes left.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'D1', 'sort the october photos please')
    await until(() => texts(sock).length === 1)
    r.turn = false
    await tick(100)
    assert.equal((await messages(http)).length, 0)
  } finally { await bridge.stop() }
})

test('status with nothing told (talker empty, or the send failed) is never swallowed: the thinker gets it', async () => {
  const r = rig([{ emoji: '👀', route: 'status', say: '' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'S1', 'hello?')
    await until(() => texts(sock).length === 1)
    assert.equal(texts(sock)[0], `⚛️ ${MID_TASK_LINE}`, 'he is still told he was heard')
    r.turn = false
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http)).length, 1)
  } finally { await bridge.stop() }
})

test('talker down while the thinker is busy: fixed line, message still delivered', async () => {
  const r = rig([new Error('haiku down'), null])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'M1', 'book the cab for 6')
    await until(() => texts(sock).length === 1)
    assert.equal(texts(sock)[0], `⚛️ ${MID_TASK_LINE}`)
    r.turn = false
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http))[0].payload.text, 'book the cab for 6')
  } finally { await bridge.stop() }
})

test('no talker at all (CLAUDE_WA_HAIKU_REACT=0): messages are still held mid-turn and he gets the fixed line', async () => {
  const r = rig()
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, talk: null } })
  try {
    r.turn = true
    say(sock, 'M1', 'check the flight')
    await until(() => texts(sock).length === 1)
    assert.equal(texts(sock)[0], `⚛️ ${MID_TASK_LINE}`)
    assert.equal((await messages(http)).length, 0)
    r.turn = false
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http)).length, 1)
  } finally { await bridge.stop() }
})

test('burst: three quick messages while busy = one talker call and one line, delivered in order', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'Got all three, starting right after this.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'B1', 'one')
    say(sock, 'B2', 'two')
    say(sock, 'B3', 'three')
    await until(() => texts(sock).length === 1)
    await tick(120)
    assert.equal(r.asked.length, 1)
    assert.equal(r.asked[0]!.text, 'one\ntwo\nthree')
    assert.equal(texts(sock).length, 1)
    r.turn = false
    await until(() => bridge.store.lastSeq() >= 3)
    assert.deepEqual((await messages(http)).map(m => m.payload.text), ['one', 'two', 'three'])
  } finally { await bridge.stop() }
})

test('steer: a change to running work interrupts the turn after a short wait and arrives marked as a change', async () => {
  const r = rig([{ emoji: '✍️', route: 'steer', say: 'Got it, passing on: use the other card instead.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'C1', 'no, use the other card')
    await until(() => texts(sock).length === 1)
    assert.equal(r.interrupts, 0, 'the turn gets a moment to end by itself first')
    await until(() => r.interrupts === 1)
    await until(() => bridge.store.lastSeq() > 0)
    const got = await messages(http)
    assert.equal(got[0].payload.steer, 'interrupted')
    assert.match(bridgeContext(got[0].payload), /your turn was interrupted/)
  } finally { await bridge.stop() }
})

test('steer: if the turn ends by itself first, nothing is interrupted', async () => {
  const r = rig([{ emoji: '✍️', route: 'steer', say: 'Got it, passing that on.' }])
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, timings: { ...FAST, steerWaitMs: 400 } } })
  try {
    r.turn = true
    say(sock, 'C1', 'make it shorter')
    await until(() => texts(sock).length === 1)
    r.turn = false
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal(r.interrupts, 0)
    assert.equal((await messages(http))[0].payload.steer, 'waited')
  } finally { await bridge.stop() }
})

test('stop: ends the turn, marks jobs as stopping, drops what had not started, tells him and the thinker, with no model', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'Noted, right after this.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    const job = (await http('POST', '/jobs', { action: 'start', title: 'sort the October photos', ownerPid: process.pid })).body
    r.turn = true
    say(sock, 'Q1', 'book the cab')
    await until(() => texts(sock).length === 1)
    const talksBefore = r.asked.length
    say(sock, 'ST1', 'Stop!')
    await until(() => texts(sock).some((t: string) => t.includes('🛑')))
    assert.equal(r.asked.length, talksBefore, 'stop never goes through the talker')
    assert.equal(r.interrupts, 1)
    const notice = texts(sock).find((t: string) => t.includes('🛑'))!
    assert.match(notice, /Stopping: sort the October photos/)
    assert.match(notice, /dropped a message of yours that had not started: "book the cab"/)
    assert.match(notice, /already sent stays sent/)
    assert.ok(sock.sent.some((m: any) => m.content.react?.text === '🛑'))
    const ev = await inbox(http)
    assert.equal(ev.filter(e => e.kind === 'message').length, 0, 'the queued ask was dropped, not delivered')
    const stop = ev.find(e => e.kind === 'stop')!
    assert.deepEqual(stop.payload.jobs, [{ id: job.id, title: 'sort the October photos' }])
    assert.match(renderStop(stop.payload), /End every background helper/)
    assert.equal(bridge.board.get(job.id)!.state, 'stopping')
    // a helper that reports progress on a stopped job is told to end
    const note = await http('POST', '/jobs', { action: 'note', id: job.id, note: 'row 50' })
    assert.equal(note.status, 409)
    assert.match(note.body.error, /being stopped/)
    // the thinker closes it
    assert.equal((await http('POST', '/jobs', { action: 'done', id: job.id })).body.state, 'stopped')
    assert.equal(r.hardStops, 0)
  } finally { await bridge.stop() }
})

test('stop twice: the second stop ends the whole session', async () => {
  const r = rig()
  r.interruptWorks = false // a turn that will not end
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    await http('POST', '/jobs', { action: 'start', title: 'long research', ownerPid: process.pid })
    r.turn = true
    say(sock, 'ST1', 'stop')
    await until(() => texts(sock).some((t: string) => /Say stop again/.test(t)))
    assert.equal(r.hardStops, 0)
    say(sock, 'ST2', 'stop')
    await until(() => r.hardStops === 1)
    await until(() => texts(sock).some((t: string) => /Stopped everything/.test(t)))
    assert.equal(bridge.board.open().length, 0)
    await until(() => bridge.store.heldRows().length === 0)
    const stops = (await inbox(http)).filter(e => e.kind === 'stop')
    assert.equal(stops.length, 2)
    assert.equal(stops[0].payload.interrupted, false, 'the first stop could not end the turn, and said so')
    assert.match(texts(sock).find((t: string) => /Say stop again/.test(t))!, /has not stopped yet/)
    assert.equal(stops[1].payload.hard, true)
    assert.match(renderStop(stops[1].payload), /You are the fresh session/)
  } finally { await bridge.stop() }
})

test('stop with nothing running is an ordinary message; "stop using exclamation marks" is never a stop', async () => {
  const r = rig() // the talker has nothing to say to it
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    say(sock, 'N1', 'stop')
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http))[0].payload.text, 'stop')
    assert.equal(texts(sock).length, 0)
    assert.equal(isStop('Stop using exclamation marks everytime'), false)
    assert.equal(isStop('STOP.'), true)
    assert.equal(isStop('ruko'), true)
    assert.equal(isStop('stop it'), true)
    assert.equal(isStop('dont stop'), false)
  } finally { await bridge.stop() }
})

test('stop right after a draft preview still means "do not send" (the draft gate comes first)', async () => {
  const r = rig()
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['hi'] }] })
    assert.equal(d.status, 200)
    await tick(1100) // his reply must be in a later second than the preview
    r.turn = true
    say(sock, 'ST1', 'stop')
    await until(() => texts(sock).some((t: string) => /Dropped\. Nothing was sent to Lena Ortiz/.test(t)))
    assert.equal(r.interrupts, 0, 'the word cancelled the draft; it did not stop the thinker')
    assert.equal(sock.toOthers().length, 0)
  } finally { await bridge.stop() }
})

test('thinker free: no "on it" once the thinker has spoken; the talker being down falls back to the fixed line only after a silence', async () => {
  // (a) the thinker answered before the talker's verdict: nothing from the talker
  let r = rig()
  let release!: (v: any) => void
  let b = await startBridge({ deps: { ...r.deps, talk: () => new Promise(res => { release = res }), timings: { ...FAST, verdictWaitMs: 40 } } })
  try {
    say(b.sock, 'A1', 'find omar invoice')
    await until(() => b.bridge.store.lastSeq() > 0)
    await b.http('POST', '/self/send', { text: 'Here it is: 4,200.' })
    release({ emoji: '🔍', route: 'new', say: 'On it, pulling the Omar emails.' })
    await tick(200)
    assert.deepEqual(texts(b.sock), ['⚛️ Here it is: 4,200.'])
  } finally { await b.bridge.stop() }
  // (b) talker down, thinker still mid-turn and silent after slowMs: the fixed line
  r = rig([null])
  b = await startBridge({ deps: r.deps })
  try {
    say(b.sock, 'A1', 'find omar invoice')
    await until(() => b.bridge.store.lastSeq() > 0)
    r.turn = true
    await until(() => texts(b.sock).length === 1)
    assert.deepEqual(texts(b.sock), [`⚛️ ${ON_IT_LINE}`])
  } finally { await b.bridge.stop() }
})

test('never held forever, never handed over into a running turn: at the cap the turn is ended for it', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'Noted.' }])
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, timings: { ...FAST, holdMaxMs: 150 } } })
  try {
    r.turn = true
    say(sock, 'M1', 'check this')
    await tick(80)
    assert.equal(r.interrupts, 0)
    await until(() => bridge.store.lastSeq() > 0, 2000)
    assert.equal(r.interrupts, 1, 'the long turn was interrupted instead of being fed a message it would ignore')
    const got = await messages(http)
    assert.equal(got.length, 1)
    assert.equal(got[0].payload.capped, true)
    assert.match(bridgeContext(got[0].payload), /your turn was interrupted to hand it over/)
  } finally { await bridge.stop() }
})

test('a turn that will not end: the message is handed over blind only at twice the cap, and Escape is not hammered', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'Noted.' }])
  r.interruptWorks = false
  // wide gaps on purpose: this check must hold on a busy machine (it failed once at 150 ms / 220 ms)
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, timings: { ...FAST, holdMaxMs: 700, interruptRetryMs: 30_000 } } })
  try {
    r.turn = true
    say(sock, 'M1', 'check this')
    await tick(850)
    assert.equal((await messages(http)).length, 0, 'not yet: one more try before giving up')
    await until(() => bridge.store.lastSeq() > 0, 4000)
    assert.equal((await messages(http)).length, 1)
    assert.equal(r.interrupts, 1, 'one Escape, then back off')
  } finally { await bridge.stop() }
})

test('can\'t tell if the thinker is mid-turn (start-up, a stuck screen): no claim is made, and it reaches the queue soon so the watchdog sees it', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'Noted, right after the current work.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = null
    say(sock, 'M1', 'check this')
    await tick(40) // well inside the 150 ms cap (90 ms flaked under load, on main too)
    assert.equal((await messages(http)).length, 0)
    await until(() => bridge.store.lastSeq() > 0, 2000)
    assert.equal((await messages(http)).length, 1)
    assert.equal(texts(sock).length, 0, 'nothing is said about work nobody can see')
    assert.equal(queueState(bridge.store.db, null).unanswered.length, 1, 'now visible to the watchdog as unanswered')
  } finally { await bridge.stop() }
})

test('a held message survives a bridge restart and is not queued twice', async () => {
  const dir = tmp()
  const r = rig([{ emoji: '👀', route: 'new', say: 'Noted.' }])
  const a = await startBridge({ dir, deps: r.deps })
  r.turn = true
  say(a.sock, 'M1', 'remember the milk')
  await until(() => texts(a.sock).length === 1)
  await a.bridge.stop()
  const r2 = rig()
  r2.turn = true
  const b = await startBridge({ dir, deps: r2.deps })
  try {
    assert.equal((await b.http('GET', '/health')).body.held, 1)
    say(b.sock, 'M1', 'remember the milk') // WhatsApp re-delivers it after the reconnect
    await tick(60)
    assert.equal((await b.http('GET', '/health')).body.held, 1)
    r2.turn = false
    await until(() => b.bridge.store.lastSeq() > 0)
    assert.deepEqual((await messages(b.http)).map(m => m.payload.text), ['remember the milk'])
  } finally { await b.bridge.stop() }
})

test('job board: start, note, done; a quiet long job gets one progress line; a job whose session died is reported', async () => {
  let now = Date.now()
  const alive = new Set([111])
  const r = rig()
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { ...r.deps, pidAlive: (p: number) => alive.has(p), timings: { ...FAST, progressMs: 30 * 60_000 } } })
  try {
    const j = (await http('POST', '/jobs', { action: 'start', title: 'IPO research', etaMin: 40, ownerPid: 111 })).body
    assert.equal(j.state, 'running')
    assert.equal((await http('POST', '/jobs', { action: 'start', title: '  ' })).status, 500)
    await http('POST', '/jobs', { action: 'note', id: j.id, note: 'read the S-1, 3 of 7 sections' })
    const board = (await http('GET', '/board')).body
    assert.match(board.text, /"IPO research"/)
    assert.match(board.text, /read the S-1, 3 of 7 sections/)
    now += 31 * 60_000
    await (bridge as any).boardTick()
    assert.match(texts(sock)[0], /Still on: IPO research \(31 min in\)\. Latest: read the S-1, 3 of 7 sections/)
    await (bridge as any).boardTick()
    assert.equal(texts(sock).length, 1, 'one line per 30 minutes, not one per tick')
    now += 31 * 60_000
    await (bridge as any).boardTick()
    assert.match(texts(sock)[1], /Nothing new to report/)
    // progress lines are the talker's, not the thinker's answer
    assert.equal(queueState(bridge.store.db, null).lastReplyAt, null)
    alive.clear() // the session that owned the job is gone
    await (bridge as any).boardTick()
    assert.equal(bridge.board.get(j.id)!.state, 'lost')
    const lost = (await inbox(http)).find(e => e.kind === 'job_lost')!
    assert.match(renderJobLost(lost.payload), /"IPO research", last note: read the S-1/)
    assert.equal((await http('POST', '/jobs', { action: 'done', id: j.id })).status, 409)
    assert.equal((await http('POST', '/jobs', { action: 'note', id: 9999, note: 'x' })).status, 404)
  } finally { await bridge.stop() }
})

test('relay: bridge context, stop and lost-job events reach the thinker as text', async () => {
  const out: any[] = []
  const relay = new Relay(async n => { out.push(n) }, { delayMs: 10 })
  relay.ingest({ seq: 1, kind: 'message', payload: { id: 'a', ts: 1, text: 'book the cab', heldMs: 42_000, talkerSaid: 'Noted, right after the Omar thread.', notes: ['while you were mid-turn he sent "done?"; the quick talker answered from the job board: "Not yet." No reply needed unless that was wrong.'] } })
  await tick(40)
  assert.match(out[0].params.content, /^book the cab\n\n\[bridge: this waited 42 s because you were mid-turn\.\]/)
  assert.match(out[0].params.content, /the quick talker already told him: "Noted, right after the Omar thread\."/)
  assert.match(out[0].params.content, /he sent "done\?"/)
  relay.ingest({ seq: 2, kind: 'stop', payload: { jobs: [{ id: 3, title: 'sort the October photos' }], dropped: ['book the cab'] } })
  assert.equal(out[1].params.meta.kind, 'stop')
  assert.match(out[1].params.content, /3 "sort the October photos"/)
  assert.match(out[1].params.content, /"book the cab"/)
  relay.ingest({ seq: 3, kind: 'job_lost', payload: { jobs: [{ id: 3, title: 'sort the October photos', note: null }] } })
  assert.equal(out[2].params.meta.kind, 'job_lost')
  relay.ingest({ seq: 4, kind: 'stop_event', payload: {} }) // only marks his "stop" as seen
  assert.equal(out.length, 3)
})

test('talker output: strict JSON, known route, one emoji, short line; anything else is no answer', () => {
  assert.deepEqual(parseTalk('{"emoji":"🔍","route":"new","say":"On it, pulling Omar\'s emails."}'), { emoji: '🔍', route: 'new', say: "On it, pulling Omar's emails." })
  assert.deepEqual(parseTalk('Sure!\n```json\n{"emoji":"👀","route":"status","say":"  \\"Not yet.\\"  "}\n```'), { emoji: '👀', route: 'status', say: 'Not yet.' })
  assert.equal(parseTalk('{"emoji":"👀","route":"delete_everything","say":"x"}'), null)
  assert.equal(parseTalk('on it'), null)
  assert.equal(parseTalk(''), null)
  assert.equal(parseTalk('{"emoji":"✅","route":"chat","say":""}')!.emoji, null, '✅ stays reserved for done/approved')
  assert.equal(parseTalk('{"emoji":"👍","route":"chat","say":"⚛️ sure"}')!.say, 'sure', 'the bridge adds the prefix itself')
  assert.ok(parseTalk(JSON.stringify({ emoji: '👀', route: 'new', say: 'x '.repeat(400) }))!.say.length <= 221)
  assert.match(TALK_PROMPT, /never invent progress/)
})

test('talker call: one bare Haiku run, token only in the child environment, timeout and garbage = no answer', async () => {
  const calls: any[] = []
  const fails: string[] = []
  const board = { now: Date.now(), turn: true, workingOn: [], jobs: [], closed: [], queued: [], chat: [] }
  const mk = (res: any) => makeTalker({
    token: () => 'TOKEN-123', onFailure: w => fails.push(w),
    spawn: async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return res },
  })
  const ok = await mk({ code: 0, stdout: '{"emoji":"👀","route":"new","say":"Noted."}', timedOut: false })({ text: 'hi', board })
  assert.deepEqual(ok, { emoji: '👀', route: 'new', say: 'Noted.' })
  const c = calls[0]
  assert.ok(c.args.includes('haiku') && c.args.includes('-p'))
  assert.equal(c.args.join(' ').includes('TOKEN-123'), false, 'never on the command line')
  assert.equal(c.opts.env.CLAUDE_CODE_OAUTH_TOKEN, 'TOKEN-123')
  assert.equal(c.opts.env.ANTHROPIC_API_KEY, undefined)
  assert.match(c.opts.stdin, /THINKER: BUSY/)
  assert.equal(await mk({ code: 0, stdout: 'hello there', timedOut: false })({ text: 'hi', board }), null)
  assert.equal(await mk({ code: null, stdout: '', timedOut: true })({ text: 'hi', board }), null)
  assert.equal(await mk({ code: 1, stdout: '', timedOut: false })({ text: 'hi', board }), null)
  assert.deepEqual(fails, ['garbage', 'timeout', 'exit'])
  // no token saved: still one call, on his Claude Code login
  await mk({ code: 0, stdout: '{"emoji":"👍","route":"chat","say":"Hey!"}', timedOut: false })({ text: 'hi', board })
  const login = makeTalker({ token: () => null, spawn: async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { code: 0, stdout: '{"emoji":"👍","route":"chat","say":"Hey!"}', timedOut: false } } })
  assert.equal((await login({ text: 'hi', board }))!.say, 'Hey!')
  assert.equal(calls.at(-1).opts.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
})

test('screen: "esc to interrupt" under the prompt = mid-turn; helpers alone = free; no prompt = can\'t tell', () => {
  const idle = 'reply text\n────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'
  const turn = 'reply text\n────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt'
  const helper = '────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ↓ to manage\n  ⏺ main\n  ◯ general-purpose  Run 150s python sleep   20s'
  const both = '────\n❯ \n────\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ↓ to manage\n  ⏺ main'
  const said = 'I told him to press esc to interrupt it\n────\n❯ \n────\n  ⏵⏵ bypass permissions on'
  assert.equal(turnRunningFromPane(idle), false)
  assert.equal(turnRunningFromPane(turn), true)
  assert.equal(turnRunningFromPane(helper), false)
  assert.equal(turnRunningFromPane(both), true)
  assert.equal(turnRunningFromPane(said), false, 'words in a reply above the prompt do not count')
  assert.equal(turnRunningFromPane(' Do you trust this folder?\n Enter to confirm · Esc to cancel'), null)
})

test('board text: only what is written on the board', () => {
  const db = new DatabaseSync(':memory:')
  const b = new Board(db)
  const now = 1_800_000_000_000
  const j = b.start('sort the October photos', { etaMin: 15, now: now - 12 * 60_000 })
  b.note(j.id, '41 of 60 done', { now: now - 2 * 60_000 })
  b.say('him', 'sort the october photos', now - 12 * 60_000)
  const text = renderBoard({ now, turn: true, workingOn: [{ at: now - 40_000, text: 'check omar mail' }], jobs: b.open(), closed: [], queued: [{ at: now - 5000, text: 'book the cab' }], chat: b.recent() })
  assert.match(text, /THINKER: BUSY, in the middle of a step on his message "check omar mail" \(sent 40 s ago\)/)
  assert.match(text, /- "sort the October photos", 12 min in, about 3 min left by its own estimate\. Latest note \(2 min ago\): 41 of 60 done/)
  assert.match(text, /STILL WAITING FOR THE THINKER:\n- "book the cab"/)
  const free = renderBoard({ now, turn: false, workingOn: [], jobs: [], closed: [], queued: [], chat: [] })
  assert.match(free, /THINKER: FREE\.\nLONG WORK RUNNING:\n\(none\)/)
})

// ---- fixes from the fresh review (12 Nov 2026), each with the scenario that failed ----

test('review 3a: a second stop whose hard stop fails does not claim "stopped everything"', async () => {
  const r = rig()
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, hardStop: async () => { r.hardStops++; return false } } })
  try {
    const job = (await http('POST', '/jobs', { action: 'start', title: 'long research', ownerPid: process.pid })).body
    r.turn = true
    say(sock, 'ST1', 'stop')
    await until(() => texts(sock).length === 1)
    r.turn = true // a helper's result woke the thinker again
    say(sock, 'ST2', 'stop')
    await until(() => texts(sock).length === 2)
    assert.equal(r.hardStops, 1)
    assert.doesNotMatch(texts(sock)[1], /Stopped everything/)
    assert.match(texts(sock)[1], /Stopping: long research/)
    assert.equal(r.interrupts, 2, 'the running turn was still interrupted')
    assert.equal(bridge.board.get(job.id)!.state, 'stopping', 'not closed as stopped while its helper may still run')
    await until(() => bridge.store.heldRows().length === 0)
    const stops = (await inbox(http)).filter(e => e.kind === 'stop')
    assert.equal(stops[1].payload.hard, false)
    assert.doesNotMatch(renderStop(stops[1].payload), /fresh session/)
  } finally { await bridge.stop() }
})

test('review 3b: if the stop notice cannot be sent, the thinker is told to tell him (and which messages were dropped)', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'Noted.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'Q1', 'book the cab')
    await until(() => texts(sock).length === 1)
    sock.failFor.add(SELF_JID) // WhatsApp refuses sends to his chat
    say(sock, 'ST1', 'stop')
    await until(() => bridge.store.lastSeq() > 0 && bridge.store.heldRows().length === 0, 3000)
    const stop = (await inbox(http)).find(e => e.kind === 'stop')!
    assert.equal(stop.payload.told, false)
    const text = renderStop(stop.payload)
    assert.match(text, /could NOT tell him/)
    assert.match(text, /"book the cab"/)
    assert.doesNotMatch(text, /he was told which/)
    assert.doesNotMatch(text, /already been told/)
  } finally { await bridge.stop() }
})

test('review 4: work he stopped never comes back as a "lost job" for the next session to restart', async () => {
  const alive = new Set([222])
  const r = rig()
  const { bridge, sock, http } = await startBridge({ deps: { ...r.deps, pidAlive: (p: number) => alive.has(p) } })
  try {
    const job = (await http('POST', '/jobs', { action: 'start', title: 'sort the October photos', ownerPid: 222 })).body
    say(sock, 'ST1', 'stop')
    await until(() => texts(sock).length === 1)
    assert.equal(bridge.board.get(job.id)!.state, 'stopping')
    alive.clear() // the session ends before the thinker closed the job
    await (bridge as any).boardTick()
    assert.equal(bridge.board.get(job.id)!.state, 'stopped')
    await tick(60)
    assert.equal((await inbox(http)).filter(e => e.kind === 'job_lost').length, 0)
  } finally { await bridge.stop() }
})

test('review 5: a job nobody closes gets two quiet progress lines, not one every 30 min forever; talker lines are not "activity"', async () => {
  let now = Date.now()
  const r = rig()
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { ...r.deps, pidAlive: () => true, timings: { ...FAST, progressMs: 30 * 60_000 } } })
  try {
    const j = (await http('POST', '/jobs', { action: 'start', title: 'IPO research', ownerPid: 1 })).body
    const before = lastActivity(bridge.store.db).lastOutboundAt
    for (let i = 0; i < 8; i++) { now += 31 * 60_000; await (bridge as any).boardTick() }
    assert.equal(texts(sock).length, 2)
    assert.equal(lastActivity(bridge.store.db).lastOutboundAt, before, 'progress lines do not keep the chat "active" (the fresh chat after 2 h quiet still happens)')
    await http('POST', '/jobs', { action: 'note', id: j.id, note: 'section 5 of 7' }) // news resets it
    now += 31 * 60_000
    await (bridge as any).boardTick()
    assert.match(texts(sock)[2], /Latest: section 5 of 7/)
  } finally { await bridge.stop() }
})

test('review 6: no "on it" after the thinker has asked to say something; a bare go on the preview still sends', async () => {
  const r = rig([{ emoji: '✍️', route: 'new', say: 'On it, drafting the reply to Lena.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    say(sock, 'A1', 'reply to lena: happy diwali')
    await until(() => bridge.store.lastSeq() > 0)
    r.turn = true
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['Happy Diwali!'] }] })
    assert.equal(d.status, 200)
    await tick(300) // well past slowMs, the thinker still mid-turn
    const all = texts(sock)
    assert.equal(all.filter((t: string) => /On it/.test(t)).length, 1)
    assert.ok(all.findIndex((t: string) => /On it/.test(t)) < all.findIndex((t: string) => /To Lena Ortiz/.test(t)), 'the "on it" comes before the words, never after them')
    await tick(900)
    r.turn = false
    say(sock, 'A2', 'go')
    await until(() => sock.toOthers().length === 1, 3000)
    assert.equal(sock.toOthers()[0].content.text, 'Happy Diwali!')
  } finally { await bridge.stop() }
})

test('review 8: one "status" verdict never swallows a burst ("done?" + "also include September")', async () => {
  const r = rig([{ emoji: '👀', route: 'status', say: 'Not yet, 41 of 60 done.' }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'B1', 'done?')
    say(sock, 'B2', 'also include September')
    await until(() => texts(sock).length === 1)
    r.turn = false
    await until(() => bridge.store.lastSeq() >= 2)
    assert.deepEqual((await messages(http)).map(m => m.payload.text), ['done?', 'also include September'])
  } finally { await bridge.stop() }
})

test('review 9: talker off or failing while the thinker is free still gets him a line on a long job; instructions follow the switch', async () => {
  // talker fails, thinker free and still working after slowMs
  let r = rig([null])
  let b = await startBridge({ deps: r.deps })
  try {
    say(b.sock, 'A1', 'research the anthropic ipo')
    await until(() => b.bridge.store.lastSeq() > 0)
    r.turn = true
    await until(() => texts(b.sock).length === 1)
    assert.deepEqual(texts(b.sock), [`⚛️ ${ON_IT_LINE}`])
  } finally { await b.bridge.stop() }
  // no talker at all, gate on
  r = rig()
  b = await startBridge({ deps: { ...r.deps, talk: null } })
  try {
    say(b.sock, 'A1', 'research the anthropic ipo')
    await until(() => b.bridge.store.lastSeq() > 0)
    r.turn = true
    await until(() => texts(b.sock).length === 1)
    assert.deepEqual(texts(b.sock), [`⚛️ ${ON_IT_LINE}`])
    assert.equal((await b.http('GET', '/health')).body.gate, true)
  } finally { await b.bridge.stop() }
  assert.match(instructions(true), /never send "on it"/)
  assert.doesNotMatch(instructions(true), /send a one-line "on it" first/)
  assert.match(instructions(false), /send a one-line "on it" first/)
  assert.match(instructions(false), /quick talker is switched off/)
  assert.doesNotMatch(instructions(false), /You are the thinker/)
})

test('review 9: with the split off (no deps) "stop" is an ordinary message even with a job on the board', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    await http('POST', '/jobs', { action: 'start', title: 'x', ownerPid: process.pid })
    say(sock, 'N1', 'stop')
    await until(() => bridge.store.lastSeq() > 0)
    assert.equal((await messages(http))[0].payload.text, 'stop')
    assert.equal(texts(sock).length, 0)
    assert.equal((await http('GET', '/health')).body.gate, false)
  } finally { await bridge.stop() }
})

test('review 10: a stop that arrives while a change is interrupting the turn shares that one Escape', async () => {
  const r = rig([{ emoji: '✍️', route: 'steer', say: 'Got it, passing that on.' }])
  r.interruptMs = 150
  const { bridge, sock } = await startBridge({ deps: r.deps })
  try {
    r.turn = true
    say(sock, 'C1', 'no, the other card')
    await until(() => r.interrupts === 1, 2000) // the steer interrupt is in flight (150 ms)
    say(sock, 'ST1', 'stop')
    await until(() => texts(sock).some((t: string) => t.includes('🛑')), 2000)
    assert.equal(r.interrupts, 1, 'no second Escape onto a prompt that is about to be idle')
  } finally { await bridge.stop() }
})

test('review 7: the channel waits for a running turn to end before handing anything over, in order, and not forever', async () => {
  const out: string[] = []
  let running: boolean | null = true
  const relay = new Relay(async n => { out.push(n.params.content) }, { delayMs: 10, turnRunning: async () => running, gatePollMs: 15, gateMaxMs: 400 })
  relay.ingest({ seq: 1, kind: 'message', payload: { id: 'a', ts: 1, text: 'first' } })
  await tick(40) // past the burst gap: the message is now waiting for the turn to end
  relay.ingest({ seq: 2, kind: 'draft_result', payload: { code: 'K7P2', ok: 1, failed: 0, summary: 'Draft K7P2 sent' } })
  await tick(100)
  assert.equal(out.length, 0, 'a turn is running: nothing lands in it')
  running = false
  await until(() => out.length === 2)
  assert.match(out[0]!, /^first/)
  assert.match(out[1]!, /K7P2/)
  running = true
  relay.ingest({ seq: 3, kind: 'stop', payload: { jobs: [] } })
  await until(() => out.length === 3, 2000)
  assert.equal(out.length, 3, 'bounded: after the wait it is handed over anyway')
})

test('talker call: the warm process is used first; a miss falls back to a one-shot call', async () => {
  const board = { now: Date.now(), turn: true, workingOn: [], jobs: [], closed: [], queued: [], chat: [] }
  let spawns = 0
  const hits: boolean[] = []
  const mk = (warmAnswer: string | null) => makeTalker({
    token: () => 'T', onWarm: h => hits.push(h),
    warm: { ask: async () => warmAnswer },
    spawn: async () => { spawns++; return { code: 0, stdout: '{"emoji":"👀","route":"new","say":"cold"}', timedOut: false } },
  })
  assert.equal((await mk('{"emoji":"👀","route":"status","say":"warm"}')({ text: 'done?', board }))!.say, 'warm')
  assert.equal(spawns, 0)
  assert.equal((await mk(null)({ text: 'done?', board }))!.say, 'cold')
  assert.equal((await mk('not json')({ text: 'done?', board }))!.say, 'cold')
  assert.equal(spawns, 2)
  assert.deepEqual(hits, [true, false, false])
})

test('the quick talker never sounds as if a message to someone went out: such a line is caught before it reaches him (26 Nov 2026)', () => {
  for (const line of [
    'On it, sending the Good Luck line to Maya now.', 'Sent to Maya.', 'On it, scheduling the Good Luck line for the 27th.', 'Got it, approved.',
    'Sending that to Leni now.', 'On it, messaging Omar.', 'Done, it is scheduled for 9.', 'On it, replying to Leni now.', 'Forwarding it to Mum.', 'Texting her now.',
    'On it, telling Maya good luck now.', 'On it, letting Maya know.', "It's on its way to Maya.", 'Done, Maya has it.',
  ]) assert.equal(claimsSend(line), true, line)
  for (const line of [
    'On it.', 'On it, writing that for Maya.', 'On it, drafting the reply to Lena.', 'On it, sending you the venue list.', 'Will send you the file in a minute.',
    'On it, pulling Omar\'s emails.', 'Still on the October photos: 41 of 60 done.', "Hey! What's up?", 'On it, setting that reminder.', 'Sending it here when done.',
    'Will let you know the moment it is done.', 'On it, telling you what is waiting.',
  ]) assert.equal(claimsSend(line), false, line)
  assert.match(TALK_PROMPT, /never say or hint that a message to someone is being sent, has been sent, is scheduled or is approved/)
  assert.match(TALK_PROMPT, /say nothing at all \(empty say\) and use 👀/)
})

test('nor as if a change to one of his groups was made: it waits for his yes too (group admin, live run of 12 Dec 2026)', () => {
  for (const line of [
    'On it, leaving the Trip Crew group.', 'On it, leaving Trip Crew now.', 'On it, adding Sam to the Book Club group.', 'Adding Hugo to Book Club.',
    'On it, removing Ines from Book Club.', 'On it, renaming Book Club to Book Club 2027.', 'On it, making Lena and Jonas admins in Book Club.',
    'Done, Sam is now an admin. Made him admin.', 'On it, changing the Book Club description.', 'Left the group.', 'Kicked Ines out.',
    // found by the review: the plain verbs and other word orders
    "I'll leave Trip Crew.", "I'll add Hugo to Book Club.", 'Added Maya.', 'Removed Sam.', 'Description updated.', 'Maya is an admin now.', 'On it, adding Maya.',
    'Name changed to Book Club 2027.', 'Exited the group.', 'Sam is out of the group.',
  ]) assert.equal(claimsSend(line), true, line)
  for (const line of [
    'On it, getting that ready.', 'On it, looking up the Book Club invite link.', 'On it, checking who is in Book Club.', 'On it, setting that reminder.',
    'Still on the October photos: 19 left.', 'On it, making the slides.', 'On it, writing that for Maya.', 'On it, pulling the address list.',
  ]) assert.equal(claimsSend(line), false, line)
  assert.match(TALK_PROMPT, /Changes to his WhatsApp groups .* wait for his yes/)
})

test('review of the greeting fix: a real line that starts with "hi" is never held back; only a second pure greeting is', async () => {
  const r = rig([{ emoji: '👋', route: 'chat', say: "Hey! What's up?" }])
  const { bridge, sock, http } = await startBridge({ deps: r.deps })
  try {
    say(sock, 'R1', 'hey')
    await until(() => texts(sock).length === 1)
    const a = await http('POST', '/self/send', { text: 'Hi, reminder: call Maya before she leaves.' })
    assert.equal(a.body.ids.length, 1, 'a reminder that starts with "Hi" still goes')
    const b = await http('POST', '/self/send', { text: 'Hey, sent the draft to Maya. She has it now.' })
    assert.equal(b.body.ids.length, 1, 'a report that starts with "Hey" still goes')
    const c = await http('POST', '/self/send', { text: 'Hey! What can I do for you?' })
    assert.deepEqual(c.body.ids, [], 'a second pure greeting does not')
    const d = await http('POST', '/self/send', { text: 'Hey! What can I do for you?', withFiles: true })
    assert.equal(d.body.ids.length, 1, 'never when files go with it')
  } finally { await bridge.stop() }
})

test('review of the greeting fix: a later "hi" never turns an earlier ask into a greeting (two of his messages handled at once)', async () => {
  const r = rig([{ emoji: '👀', route: 'new', say: 'On it, sending the deck.' }, { emoji: '👋', route: 'chat', say: 'Hey!' }])
  let slow = true
  const deps = {
    ...r.deps,
    turnRunning: async () => { if (slow) { slow = false; await tick(60) } return false },
    // the talker sorts each message by its own words
    talk: async (i: TalkInput) => /deck/.test(i.text ?? '') ? { emoji: '👀', route: 'new' as const, say: 'On it, sending the deck.' } : { emoji: '👋', route: 'chat' as const, say: 'Hey!' },
  }
  const { bridge, sock, http } = await startBridge({ deps })
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('A1', 'send Maya the deck')] })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('A2', 'hi')] })
    await tick(600)
    const got = (await messages(http)).map((e: any) => e.payload.text)
    assert.ok(got.includes('send Maya the deck'), `the ask reached the thinker (got: ${JSON.stringify(got)})`)
  } finally { await bridge.stop() }
})
