// "You see it once, you say yes once" (his ask, 26 Nov 2026, after a double confirmation for a line to
// a friend): any clear yes to the words he was shown sends them, and a message with a send time is
// approved once and then sent by the bridge at that time, across restarts, with no second ask. Nothing
// goes without that yes. (Whole conversations are in stories.test.ts; these are the single rules.)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { classify } from '../src/lib/approval.ts'
import { Store } from '../src/lib/store.ts'
import { History } from '../src/lib/history.ts'
import { buildItems, createDraft, readAnswer, renderPreview, WAIT_MS, type Outcome } from '../src/lib/drafts.ts'
import { callTool } from '../src/channel.ts'
import { SELF_JID, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

// ---------------------------------------------------------------------------- the yes matcher
test('any clear yes approves', () => {
  for (const t of [
    'Approved. Send it today', 'approved', 'Approved 👍', 'yes', 'Yes!', 'yes send it', 'Yes please send', 'ok send', 'Okay, send it',
    'go', 'Go ahead!', 'send', 'send it now', 'yep send it', 'sure', 'yes sure', 'send that', 'perfect', 'perfect, send it',
    'looks good', 'Looks good, send', 'sounds good go ahead', 'lgtm', 'haan bhej do', 'haan send', 'bhej do', 'kar do', 'do it',
    'ship it', 'yes go ahead thanks', 'confirmed', '👍', '👍🏽', '✅', '👌', 'all good, send', 'yes send the message',
  ]) assert.equal(classify(t).kind, 'approve', t)
  assert.deepEqual(classify('Approved. Send it today'), { kind: 'approve', strength: 'send', when: 'today' })
  assert.deepEqual(classify('send it now'), { kind: 'approve', strength: 'send', when: 'now' })
  assert.deepEqual(classify('send now'), { kind: 'approve', strength: 'send', when: 'now' })
  assert.deepEqual(classify('yes send it right away'), { kind: 'approve', strength: 'send', when: 'now' })
  // the recipient's name is fine; anybody else's is not
  assert.equal(classify('send it to Maya', ['Maya Reyes']).kind, 'approve')
  assert.equal(classify('yes send to maya', ['Maya Reyes']).kind, 'approve')
  assert.equal(classify('send it to Hugo', ['Maya Reyes']).kind, 'other')
})

test('a yes that changes something, asks something, or is about something else never approves', () => {
  for (const t of [
    'yes but change the second line', 'yes, and make it warmer', 'go but shorter', 'send it tomorrow', 'send it at 9',
    'send it on friday', 'send it later', 'send it tonight', 'send it?', 'yes?', 'ok', 'okay', 'nice', 'thanks', 'great', 'cool',
    'no need', 'go k7p2', 'K7P2 send', 'send me the file', "don't send it yet", 'not yet', 'ha ha', 'haha', 'go team',
    'yes and also check Felix', 'send it to Hugo too', 'yes send it but remove the emoji', 'do', 'done', '',
    'yes send it yes send it yes send it yes send it ok', // too long to be a plain yes
  ]) assert.equal(classify(t).kind, 'other', t)
  for (const t of ['no', 'nope', 'drop it', 'cancel this', "don't send", 'mat bhejo', 'scrap it']) assert.equal(classify(t).kind, 'deny', t)
})

test('how strong a yes is: it names the act, it answers a question, or it only acknowledges', () => {
  const strength = (t: string) => { const v = classify(t); return v.kind === 'approve' ? v.strength : v.kind }
  for (const t of ['send it', 'Approved', 'approve', 'ok send', 'yes send it', 'haan bhej do', 'ship it', 'perfect, send it', 'send 2', 'send both']) assert.equal(strength(t), 'send', t)
  for (const t of ['yes', 'go', 'Go ahead!', 'yep', 'sure', 'do it', 'kar do', 'haan', 'confirmed', 'yes of course', 'sounds good go ahead', '2', 'the second one']) assert.equal(strength(t), 'yes', t)
  for (const t of ['👍', '👍🏽', '✅', '👌', 'perfect', 'lgtm', 'looks good', 'sounds good', 'all good']) assert.equal(strength(t), 'ack', t)
})

test('picking: a number, "the second one", "both"; never two numbers, never a number inside other talk', () => {
  const pick = (t: string) => { const v = classify(t); return v.kind === 'approve' ? [v.pick, !!v.bare] : v.kind }
  for (const [t, n] of [['1', 1], ['2', 2], ['the first one', 1], ['second', 2], ['2nd one', 2], ['option 3', 3], ['number 2', 2], ['one', 1], ['two', 2]] as const) assert.deepEqual(pick(t), [n, true], t)
  for (const [t, n] of [['go 2', 2], ['yes 2', 2], ['send the second one', 2], ['go with 2', 2], ['send 1 please', 1]] as const) assert.deepEqual(pick(t), [n, false], t)
  assert.deepEqual(pick('both'), ['all', true])
  assert.deepEqual(pick('all of them'), ['all', true])
  assert.deepEqual(pick('send both'), ['all', false])
  assert.deepEqual(pick('send all'), ['all', false])
  assert.deepEqual(pick('send that one'), [undefined, false], '"that one" is not "one"')
  assert.deepEqual(pick('all good, send'), [undefined, false], '"all good" is not "all"')
  for (const t of ['1 and 2', '1 work, 2 personal', '1234', '12', 'at 2', '2 pm', 'thanks all', 'this one', 'send it at 9']) assert.equal(pick(t), 'other', t)
})

// ---------------------------------------------------------------------------- a message with a send time
const T0 = 1_800_000_000_000
async function setup() {
  const store = new Store(join(tmp(), 's.sqlite3'))
  const history = new History({ source: makeChatStorage(tmp()), workDir: join(tmp(), 'c'), maxAgeMs: 0 })
  await history.refresh()
  return { store, history }
}
function shown(store: Store, history: History, sendAt: number | null = null, at = T0) {
  const d = createDraft(store, buildItems([{ to: 'Lena Ortiz', messages: ['Happy birthday!'] }], history), at - 1000, Math.random, sendAt)
  store.setPreview(d.code, at, `PREVIEW-${d.code}`)
  return store.getDraft(d.code)!
}
const says = (store: Store, text: string, o: { quotedId?: string; id?: string; now?: number } = {}): Outcome =>
  readAnswer(store, { id: o.id ?? 'Y1', ts: T0 / 1000 + 5, text, forwarded: false, quotedId: o.quotedId }, { now: o.now ?? T0 + 6000, lastSessionTag: 'msg', askedAt: 0 })

test('a message with a send time: one yes approves it for that time; it is never let go like an unanswered one; "send it now" or another day goes to the session', async () => {
  const { store, history } = await setup()
  const at = T0 + 24 * 3600_000
  assert.throws(() => createDraft(store, buildItems([{ to: 'c1', messages: ['x'] }], history), T0, Math.random, T0 + 30_000), /at least 2 minutes/)
  const d = shown(store, history, at)
  const preview = renderPreview(d, T0)
  assert.match(preview, /^📤 \*To Lena Ortiz\* · goes tomorrow \d+:\d\d [ap]m\n> Happy birthday!\n\nSay \*yes\* and it goes tomorrow \d+:\d\d [ap]m by itself\.$/)
  for (const t of ['send it now', 'send now', 'send it today']) {
    const r = says(store, t)
    assert.equal(r.kind, 'none', t)
    assert.match((r as any).note, /changes WHEN it goes/)
    assert.equal((r as any).unclaimed.when, t.includes('today') ? 'today' : 'now', 'kept, so the same words can go at the new time on this yes')
  }
  const r = says(store, 'yes')
  assert.ok(r.kind === 'go' && r.scheduled.length === 1 && !r.approved.length)
  assert.equal(store.getDraft(d.code)!.status, 'scheduled')
  assert.equal(store.getDraft(d.code)!.approvedByMsgId, 'Y1')
  // hours later, quoting it again with yes changes nothing; with "no" calls it off
  const later = T0 + WAIT_MS * 3
  const again = says(store, 'yes', { quotedId: `PREVIEW-${d.code}`, id: 'Y2', now: later })
  assert.equal(again.kind, 'told')
  assert.match((again as any).text, /^Already approved: it goes to Lena Ortiz /)
  assert.equal(store.getDraft(d.code)!.status, 'scheduled', 'an approved send is never let go like an unanswered one')
  // a newer one for the same person does not replace it, and says it is still set to go
  const e = shown(store, history)
  assert.equal(store.getDraft(d.code)!.status, 'scheduled')
  assert.match(renderPreview(e, T0, store.scheduledDrafts()), /_Already approved and still set to go: to Lena Ortiz tomorrow \d+:\d\d [ap]m\. Tell me if this one replaces it\._/)
  assert.equal(says(store, 'no', { quotedId: `PREVIEW-${d.code}`, id: 'N1', now: later }).kind, 'dropped')
  assert.equal(store.getDraft(d.code)!.status, 'cancelled')
})

// ---------------------------------------------------------------------------- in the bridge
const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const iso = (ms: number) => new Date(ms).toISOString()
const events = async (http: any) => (await http('GET', '/events?after=0&wait=0')).body.events as any[]
const toLena = (sock: any) => sock.toOthers().filter((s: any) => s.jid === '15550100002@s.whatsapp.net')

test('bridge: a talker line and a reminder between the words and his yes do not get in the way', async () => {
  const { bridge, sock, http } = await startBridge({ deps: { timings: FAST } })
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['Happy birthday!'] }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    await bridge.sendSelf('noted, right after this', undefined, 'msg', false, 'talk') // the quick talker
    await bridge.sendSelf('⏰ Stretch', undefined, 'reminder', false, 'reminder') // a reminder
    assert.match((await http('GET', '/drafts/pending')).body.hint, /still waiting for his yes, NOT sent: To Lena Ortiz: "Happy birthday!"/)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y', 'Approved. Send it today', { ts: Math.floor(Date.now() / 1000) + 2 })] })
    await until(() => toLena(sock).length > 0)
    assert.deepEqual(toLena(sock).map((s: any) => s.content.text), ['Happy birthday!'])
  } finally { await bridge.stop() }
})

test('bridge: scheduled send end to end: one yes, nothing until the time, then sent once, he and Claude are told', async () => {
  let now = Date.now()
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  try {
    const sendAt = now + 3 * 3600_000
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['Happy birthday Maya!'] }], sendAt: iso(sendAt) })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.match(sock.toSelf().at(-1)!.content.text, /Say \*yes\* and it goes (tomorrow )?\d+:\d\d [ap]m by itself\./)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y', 'yes', { ts: Math.floor(now / 1000) + 2 })] })
    await until(() => /Approved\./.test(sock.toSelf().at(-1)!.content.text))
    assert.match(sock.toSelf().at(-1)!.content.text, /^⚛️ 📤 Approved\. It goes to Lena Ortiz (tomorrow )?\d+:\d\d [ap]m, by itself\. To call it off, tell me before then\.$/)
    assert.equal(sock.toOthers().length, 0, 'nothing sent on approval')
    assert.equal((await http('GET', `/drafts?code=${d.body.code}`)).body.status, 'scheduled')
    now += 90 * 60_000 // an approved send just waits
    await bridge.remindTick()
    assert.equal(sock.toOthers().length, 0, 'not before its time')
    now = sendAt + 5000
    await bridge.remindTick()
    await bridge.remindTick()
    assert.deepEqual(toLena(sock).map((s: any) => s.content.text), ['Happy birthday Maya!'], 'once, exactly as approved')
    assert.match(sock.toSelf().at(-1)!.content.text, /^⚛️ 📤 Sent to Lena Ortiz ✓ \(the one you approved for \d+:\d\d [ap]m\)$/)
    const results = (await events(http)).filter(e => e.kind === 'draft_result')
    assert.equal(results.length, 2) // approved-and-waiting, then sent
    assert.equal(results[0].payload.scheduled, true)
    assert.match(results[0].payload.summary, new RegExp(`cancel_reminder with send_check "${d.body.code}"`), 'the session is told how to call it off for him')
    assert.match(results[1].payload.summary, /Sent to Lena Ortiz ✓[\s\S]*Do not repeat it/)
    assert.equal((await http('GET', `/drafts?code=${d.body.code}`)).body.status, 'sent')
  } finally { await bridge.stop() }
})

test('bridge: an approved send survives a restart and goes out from the new process', async () => {
  const dir = tmp()
  let now = Date.now()
  const sendAt = now + 3600_000
  const first = await startBridge({ dir, now: () => now, deps: { timings: FAST } })
  let code = ''
  try {
    const d = await first.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['see you on the 27th'] }], sendAt: iso(sendAt) })
    code = d.body.code
    first.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y', 'ok send', { ts: Math.floor(now / 1000) + 2 })] })
    await until(() => first.bridge.store.getDraft(code)?.status === 'scheduled')
    assert.equal(first.bridge.store.getDraft(code)!.status, 'scheduled')
  } finally { await first.bridge.stop() }
  now = sendAt + 1000
  const second = await startBridge({ dir, now: () => now, deps: { timings: FAST } })
  try {
    await second.bridge.remindTick()
    assert.deepEqual(toLena(second.sock).map((s: any) => s.content.text), ['see you on the 27th'])
    assert.equal(second.bridge.store.getDraft(code)!.status, 'sent')
  } finally { await second.bridge.stop() }
})

test('bridge: list and cancel an approved send; nothing goes once cancelled', async () => {
  let now = Date.now()
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  const b = {
    get: async (p: string) => { const r = await http('GET', p); if (r.status !== 200) throw new Error(r.body.error); return r.body },
    post: async (p: string, body: any) => { const r = await http('POST', p, body); if (r.status !== 200) throw new Error(r.body.error); return r.body },
  }
  try {
    const sendAt = now + 2 * 3600_000
    const out = await callTool(b, 'send_check', { items: [{ to: 'Lena Ortiz', messages: ['hi'] }], send_at: iso(sendAt) })
    assert.match(out, /NOT sent\. It goes .*, once he says yes/)
    const code = /\(ref (\w{4})/.exec(out)![1]!
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y', 'yes', { ts: Math.floor(now / 1000) + 2 })] })
    await until(() => bridge.store.getDraft(code)?.status === 'scheduled')
    const list = await callTool(b, 'reminders', {})
    assert.match(list, new RegExp(`Approved messages waiting for their time[\\s\\S]*ref ${code} .* \\| approved message to Lena Ortiz \\| "hi"`))
    await assert.rejects(callTool(b, 'cancel_reminder', { send_check: 'ZZZZ' }), /no approved message waiting as ref ZZZZ/)
    assert.match(await callTool(b, 'cancel_reminder', { send_check: code.toLowerCase() }), new RegExp(`cancelled the approved message to Lena Ortiz that was set for .* \\(ref ${code}\\); nothing was sent`))
    assert.doesNotMatch(await callTool(b, 'reminders', {}), new RegExp(code))
    now = sendAt + 1000
    await bridge.remindTick()
    assert.equal(sock.toOthers().length, 0)
    assert.equal(bridge.store.getDraft(code)!.status, 'cancelled')
  } finally { await bridge.stop() }
})

test('bridge: a message with a send time that he never approved never goes; one missed by hours is not sent late', async () => {
  let now = Date.now()
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  try {
    const sendAt = now + 3600_000
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['unapproved'] }], sendAt: iso(sendAt) })
    now = sendAt + 1000
    await bridge.remindTick()
    assert.equal(sock.toOthers().length, 0, 'no yes, no send')
    assert.equal(bridge.store.getDraft(d.body.code)!.status, 'pending')
    // approved, but the Mac was off from before its time until 3 h after
    const e = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['late'] }], sendAt: iso(now + 3600_000) })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y', 'yes', { ts: Math.floor(now / 1000) + 2 })] })
    await until(() => bridge.store.getDraft(e.body.code)?.status === 'scheduled')
    now += 4 * 3600_000
    await bridge.remindTick()
    assert.equal(sock.toOthers().length, 0)
    assert.equal(bridge.store.getDraft(e.body.code)!.status, 'expired')
    assert.match(sock.toSelf().at(-1)!.content.text, /^⚛️ 📤 Not sent: the message to Lena Ortiz was set for .*, but the Mac was off or WhatsApp was down then\. Ask me if you still want it sent\.$/)
    // bad times come back in words
    const bad = await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['x'] }], sendAt: '27th at 9' })
    assert.equal(bad.status, 400); assert.match(bad.body.error, /offset/)
    assert.ok(!sock.sent.some((s: any) => s.jid !== SELF_JID && !s.content.react))
    await tick(10)
  } finally { await bridge.stop() }
})
