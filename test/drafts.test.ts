// Send checks, one rule at a time. Whole conversations, the way he lives them, are in stories.test.ts.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store } from '../src/lib/store.ts'
import { History } from '../src/lib/history.ts'
import {
  CLAIM_MS, DraftError, FRESH_MS, WAIT_MS, buildItems, buildOptions, claimNew, claimWaiting, createDraft, executeDraft, lapse, namedIn, plain, readAnswer,
  renderPreview, renderReport, renderWhich, wasProposed, type ClaimEvidence, type Outcome, type SendResult, type Sender, type Unclaimed,
} from '../src/lib/drafts.ts'
import { makeChatStorage, tmp } from './helpers.ts'

async function setup() {
  const store = new Store(join(tmp(), 's.sqlite3'))
  const history = new History({ source: makeChatStorage(tmp()), workDir: join(tmp(), 'c'), maxAgeMs: 0 })
  await history.refresh()
  return { store, history }
}

const T0 = 1_800_000_000_000
/** a send check that is in his chat, shown at `at` */
function shown(store: Store, items: any, history: History, at = T0, more: { alternatives?: any; sendAt?: number } = {}) {
  const built = buildItems(items, history)
  const d = createDraft(store, built, at - 1000, Math.random, more.sendAt ?? null, { options: buildOptions(built, more.alternatives) })
  store.setPreview(d.code, at, `PREVIEW-${d.code}`)
  return store.getDraft(d.code)!
}
type R = Partial<{ ts: number; forwarded: boolean; quotedId: string; last: string | null; lastAny: string | null; id: string; askedAt: number; askedSend: boolean; now: number }>
/**
 * his message arrives; `last` = what the session said last (default: the check itself), `lastAny` = the last thing
 * anyone put in his chat (default: the same), `askedAt` = when the session last asked him something
 */
function says(store: Store, text: string, d: { code: string } | null, o: R = {}): Outcome {
  const last = o.last === undefined ? (d ? `preview:${d.code}` : null) : o.last
  return readAnswer(store, { id: o.id ?? 'GO1', ts: o.ts ?? T0 / 1000 + 5, text, forwarded: o.forwarded ?? false, quotedId: o.quotedId }, {
    now: o.now ?? T0 + 6000, lastSessionTag: last, lastAnyTag: o.lastAny === undefined ? last : o.lastAny, askedAt: o.askedAt ?? 0, askedSend: o.askedSend, prevAt: T0 - 60_000,
  })
}
const sent = (o: Outcome) => o.kind === 'go' && o.approved.length > 0

test('buildItems: resolves exact names, rejects ambiguity, validates shapes', async () => {
  const { history } = await setup()
  const items = buildItems([{ to: 'Lena Ortiz', messages: ['Happy Diwali to you and your family ✨'] }], history)
  assert.equal(items[0]!.kind, 'text')
  assert.equal((items[0] as any).jid, '15550100002@s.whatsapp.net')
  assert.throws(() => buildItems([{ to: 'Felix', messages: ['hi'] }], history), /matches 2 chats/)
  assert.throws(() => buildItems([{ to: 'Lena', messages: ['hi'] }], history), /No chat named exactly/)
  assert.throws(() => buildItems([{ to: 'c1', messages: [] }], history), DraftError)
  assert.throws(() => buildItems([{ to: 'c1', messages: ['a'], react: { message: 'm3', emoji: '👍' } } as any], history), /exactly one of messages, react, read: true, file or forward/)
  assert.throws(() => buildItems([{ to: 'c1', react: { message: 'm3', emoji: 'ok' } }], history), /single emoji/)
  assert.throws(() => buildItems([{ to: 'c2', react: { message: 'm3', emoji: '👍' } }], history), /not in chat/)
  assert.throws(() => buildItems([], history), /Nothing/)
  // every problem is reported at once
  assert.throws(() => buildItems([{ to: 'Nobody', messages: ['x'] }, { to: 'Felix', messages: ['y'] }], history), /item 1[\s\S]*item 2/)
})

test('options: other wordings for one person only; each is checked like a message', async () => {
  const { history } = await setup()
  const one = buildItems([{ to: 'c1', messages: ['a'] }], history)
  assert.equal(buildOptions(one, undefined), null)
  assert.equal(buildOptions(one, []), null)
  const opts = buildOptions(one, [{ messages: ['b', 'c'] }, ['d']])!
  assert.deepEqual(opts.map(o => (o[0] as any).messages), [['a'], ['b', 'c'], ['d']])
  assert.ok(opts.every(o => (o[0] as any).jid === '15550100002@s.whatsapp.net'), 'every option goes to the same person')
  assert.throws(() => buildOptions(one, [{ messages: [] }]), /alternative 1: messages are empty/)
  assert.throws(() => buildOptions(one, [1, 2, 3, 4, 5].map(n => ({ messages: [`x${n}`] }))), /at most 5 options/)
  assert.throws(() => buildOptions(buildItems([{ to: 'c1', messages: ['a'] }, { to: 'c2', messages: ['b'] }], history), [{ messages: ['c'] }]), /exactly one item/)
  assert.throws(() => buildOptions(buildItems([{ to: 'c1', read: true }], history), [{ messages: ['c'] }]), /exactly one item/)
})

test('what he reads: who it goes to and the exact words, in plain words; no code, no phone number', async () => {
  const { store, history } = await setup()
  const one = shown(store, [{ to: 'Lena Ortiz', messages: ['Happy Diwali ✨'] }], history)
  assert.equal(renderPreview(one), '📤 *To Lena Ortiz*\n> Happy Diwali ✨\n\nSay *yes* to send.')
  const d = shown(store, [
    { to: 'Lena Ortiz', messages: ['Happy Diwali ✨', 'miss you'] },
    { to: 'Book Club', react: { message: 'm5', emoji: '👍' } },
  ], history)
  const p = renderPreview(d)
  assert.equal(p, [
    '📤 *2 messages + 1 reaction*',
    '',
    '*To Lena Ortiz* (2 messages)',
    '> Happy Diwali ✨',
    '',
    '> miss you',
    '',
    '*Reactions*',
    '👍 for the group Book Club, on "We used a review agency for ORM, recommend"',
    '',
    'Say *yes* to send all of it.',
  ].join('\n'))
  assert.ok(!p.includes(d.code), 'the ref is for the tools, never for him')
  assert.ok(!/\d{9,}/.test(p), 'no phone numbers')
  assert.doesNotMatch(p, /draft|expire/i)
})

test('one waiting: any clear yes sends it, also when the session has said other things (not questions) since', async () => {
  for (const word of ['go', 'yes', 'Approved. Send it today', 'send it', 'ok send', 'haan bhej do', 'do it', 'go for it', 'yes sir', 'send it off', 'theek hai bhej do', 'kar de']) {
    const { store, history } = await setup()
    const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
    const r = says(store, word, d, { last: 'msg' })
    assert.ok(sent(r), word)
    assert.equal(store.getDraft(d.code)!.status, 'sending')
    assert.equal(store.getDraft(d.code)!.approvedByMsgId, 'GO1')
  }
})

test('other things said since AND the check is older than 15 minutes: the bridge does not decide alone; while it is the last thing said, hours do not matter', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  const late = { now: T0 + FRESH_MS + 60_000, ts: (T0 + FRESH_MS) / 1000 + 50 }
  for (const word of ['yes', 'send it', 'go']) {
    const r = says(store, word, d, { last: 'msg', ...late })
    assert.equal(r.kind, 'none', word)
    assert.match((r as any).note, /It was NOT sent: it was shown 16 min ago and other things were said since\.[\s\S]*send_check_again/)
    assert.equal((r as any).unclaimed.weak, true)
  }
  assert.ok(sent(says(store, 'yes', d, { now: T0 + 4 * 3600_000, ts: T0 / 1000 + 4 * 3600 })), 'still the last thing the session said: his yes is about it')
})

test('one waiting, and the session has asked him something since: a plain yes is not used by the bridge, a "send it" is', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  const r = says(store, 'yes', d, { last: 'msg', askedAt: T0 + 2000 })
  assert.equal(r.kind, 'none')
  assert.equal((r as any).yesLike, true)
  assert.equal((r as any).unclaimed.id, 'GO1', 'kept: the session can still say it was about the message that is waiting')
  assert.equal((r as any).unclaimed.weak, true)
  assert.match((claimNew(buildItems([{ to: 'c1', messages: ['hi'] }], history), (r as any).unclaimed, T0 + 7000, ev({ turn: [{ text: 'hi' }], ask: ['Lena'], readThisTurn: new Set(['c1']) })) as any).why, /may have been about something else/, 'but never to send words put up afterwards')
  // "send it" does not beat the session's question either (it may be about the file the session offered)
  const f = says(store, 'send it', d, { last: 'msg', askedAt: T0 + 2000 })
  assert.equal(f.kind, 'none')
  assert.equal((f as any).unclaimed.weak, true)
  // with nothing waiting, a plain yes to the session's question, or a 👍, is ordinary chat and is not kept at all
  const empty = await setup()
  for (const [w, askedAt] of [['yes', T0], ['go', T0], ['👍', 0], ['perfect', 0]] as const) assert.deepEqual(says(empty.store, w, null, { askedAt }), { kind: 'none' }, w)
  assert.equal((says(empty.store, 'yes', null, { askedAt: T0, askedSend: true }) as any).unclaimed.strength, 'yes', 'unless the question itself was about sending ("Send it?")')
  assert.equal((says(empty.store, 'send it', null, { askedAt: T0 }) as any).unclaimed.strength, 'send', '"send it" names the act even then')
  assert.match((says(empty.store, 'go', null) as any).note, /no message is waiting/)
  assert.equal((says(empty.store, 'go', null) as any).yesLike, undefined, 'and the quick talker is not silenced for it')
  assert.deepEqual((says(empty.store, '2', null) as any).unclaimed.pick, 2, 'a bare number is kept only to match a numbered line')
  assert.match((r as any).note, /NOT sent: you asked him a question after it was shown[\s\S]*send_check_again/)
  assert.equal(store.getDraft(d.code)!.status, 'pending')
  // a question asked BEFORE the check went up is not an open question about anything newer
  assert.ok(sent(says(store, 'yes', d, { last: 'msg', askedAt: T0 - 5000 })))
  const e = shown(store, [{ to: 'c2', messages: ['hey'] }], history)
  assert.ok(sent(says(store, 'send it', e, { last: 'msg', id: 'GO2' })))
})

test('an acknowledgement (👍, "perfect", "looks good") sends only when the check is the last thing the session said', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  for (const w of ['👍', 'perfect', 'looks good', 'good to go']) {
    const r = says(store, w, d, { last: 'msg' })
    assert.equal(r.kind, 'none', w)
    assert.match((r as any).note, /reads as an acknowledgement/)
    // a reminder or a quick line after the check: the session still said the check last, but it is not the last message
    assert.equal(says(store, w, d, { lastAny: 'reminder' }).kind, 'none', `${w} after a reminder`)
  }
  assert.ok(sent(says(store, 'yes', d, { lastAny: 'reminder' })), 'a real yes after a reminder still sends')
  const e = shown(store, [{ to: 'c2', messages: ['hey'] }], history)
  assert.ok(sent(says(store, 'looks good', e, { id: 'GO2' })))
})

test('swiping the check answers that check, even when the session asked something since; swiping anything else goes to the session', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  const other = says(store, 'yes', d, { quotedId: 'SOME-OTHER-MSG' })
  assert.equal(other.kind, 'none')
  assert.match((other as any).note, /he swiped another message of yours with it, so it may be about that message/)
  assert.equal((other as any).unclaimed.weak, true, 'the session, which knows what he swiped, settles it (still one yes)')
  assert.equal(says(store, `go ${d.code}`, d, { last: 'msg' }).kind, 'none', 'a code typed after "go" is not an approval (it can be copied into a fake)')
  assert.ok(sent(says(store, 'yes', d, { quotedId: `PREVIEW-${d.code}`, last: 'msg', askedAt: T0 + 2000 })))
  // shown twice: either showing can be quoted
  const e = shown(store, [{ to: 'c2', messages: ['again'] }], history)
  store.setPreview(e.code, T0 + 3000, 'SECOND-SHOWING')
  assert.ok(sent(says(store, 'yes', e, { quotedId: `PREVIEW-${e.code}`, id: 'GO2', last: 'msg' })))
})

test('things that must NOT send', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  assert.equal(says(store, 'go but make it shorter', d).kind, 'none', 'edits go to the session')
  assert.equal(says(store, 'go', d, { forwarded: true }).kind, 'none', 'forwarded text is not his yes')
  for (const [ts, why] of [[T0 / 1000 - 30, 'typed before it existed'], [0, 'no timestamp'], [T0 / 1000 - 2, '2 s before it'], [T0 / 1000, 'the same second']] as const) {
    const r = says(store, 'go', d, { ts })
    assert.equal(r.kind, 'told', why)
    assert.equal((r as any).text, 'Your yes and the message to Lena Ortiz crossed on the way. Say *yes* once more to send it.')
  }
  for (const t of ['no need', 'go team', 'wait what', 'yes but change the second line', 'send it tomorrow', 'send it?', 'ok', 'thanks', 'send it to Felix too', '2', 'go 2', 'can you do it', "let's go!!"]) {
    assert.equal(says(store, t, d).kind, 'none', `"${t}" stays conversation`)
  }
  // his own words with a yes in them and no change: never sent by the bridge, handed to the session to settle
  for (const t of ['go team', "let's go!!", 'yes yes do the needful']) assert.equal((says(store, t, d) as any).unclaimed?.near, true, t)
  assert.equal((says(store, 'send it tomorrow', d) as any).unclaimed.retime, true)
  for (const t of ['yes but change the second line', 'no need', 'wait what', 'send it to Felix too', 'send it?', 'ok']) assert.equal((says(store, t, d) as any).unclaimed, undefined, `"${t}" is never a yes of any kind`)
  assert.equal(store.getDraft(d.code)!.status, 'pending', 'none of the above changed it')
})

test('single use, replaced by a newer one for the same person, kept when the newer one is for someone else', async () => {
  const { store, history } = await setup()
  const a = shown(store, [{ to: 'c1', messages: ['first'] }], history)
  const b = shown(store, [{ to: 'c1', messages: ['second'] }], history)
  assert.equal(store.getDraft(a.code)!.status, 'superseded')
  const old = says(store, 'go', b, { quotedId: `PREVIEW-${a.code}` })
  assert.equal(old.kind, 'told')
  assert.match((old as any).text, /replaced by a newer version; nothing was sent/)
  assert.ok(sent(says(store, 'go', b)))
  const twice = says(store, 'go', b, { id: 'GO2', quotedId: `PREVIEW-${b.code}` })
  assert.equal(twice.kind, 'told', 'a second go cannot resend')
  assert.match((twice as any).text, /going out right now|already sent/)
  // someone else: both wait
  const c = shown(store, [{ to: 'c2', messages: ['to felix'] }], history)
  const e = shown(store, [{ to: 'c7', messages: ['to hugo'] }], history)
  assert.deepEqual([store.getDraft(c.code)!.status, store.getDraft(e.code)!.status], ['pending', 'pending'])
})

test('several waiting: a bare yes asks which; a name, a number or "both" picks; too many waiting is refused', async () => {
  const { store, history } = await setup()
  const a = shown(store, [{ to: 'c2', messages: ['to felix'] }], history, T0)
  const b = shown(store, [{ to: 'c7', messages: ['to hugo'] }], history, T0 + 1000)
  const q = says(store, 'yes', b, { ts: T0 / 1000 + 9 })
  assert.equal(q.kind, 'which')
  assert.deepEqual((q as any).drafts.map((d: any) => d.code), [a.code, b.code], 'in the order he saw them')
  assert.equal(renderWhich('send', (q as any).drafts), '📤 Which one do I send?\n*1* To Felix: "to felix"\n*2* To Hugo: "to hugo"\nSay *1*, *2* or *both*.')
  const which = { verb: 'send' as const, codes: [a.code, b.code], at: T0 + 6000 }
  const ctx = { now: T0 + 9000, lastSessionTag: null, askedAt: 0, which }
  const msg = (text: string, id: string) => ({ id, ts: T0 / 1000 + 9, text, forwarded: false })
  assert.equal(readAnswer(store, msg('what do you mean', 'W0'), ctx).kind, 'none', 'anything else goes to the session')
  const two = readAnswer(store, msg('2', 'W1'), ctx)
  assert.ok(sent(two))
  assert.equal((two as any).approved[0].code, b.code)
  assert.equal(readAnswer(store, msg('2', 'W2'), ctx).kind, 'told', 'already answered')
  assert.ok(sent(readAnswer(store, msg('both', 'W3'), ctx)), 'both = what is still waiting')
  assert.equal(store.getDraft(a.code)!.status, 'sending')
  // naming one, with no question open
  const c = shown(store, [{ to: 'c2', messages: ['x'] }], history, T0)
  const d = shown(store, [{ to: 'c7', messages: ['y'] }], history, T0 + 1000)
  const named = says(store, 'send it to hugo', d, { ts: T0 / 1000 + 9, id: 'N1' })
  assert.ok(sent(named))
  assert.equal((named as any).approved[0].code, d.code)
  assert.equal(store.getDraft(c.code)!.status, 'pending')
  // "no" with several waiting, right after one of them: which one?
  const e = shown(store, [{ to: 'c7', messages: ['z'] }], history, T0 + 2000)
  assert.equal(says(store, 'no', e, { ts: T0 / 1000 + 9 }).kind, 'which')
  assert.equal(says(store, 'no', e, { ts: T0 / 1000 + 9, last: 'msg' }).kind, 'none', 'a bare no after other talk may answer that')
  assert.equal(says(store, 'drop both', e, { ts: T0 / 1000 + 9, last: 'msg' }).kind, 'dropped', '"drop both" names what to do: it works whatever was said since')
  assert.deepEqual([store.getDraft(c.code)!.status, store.getDraft(e.code)!.status], ['cancelled', 'cancelled'])
  // never a pile of them
  for (const to of ['c1', 'c2', 'c4', 'c7']) shown(store, [{ to, messages: ['w'] }], history)
  assert.throws(() => createDraft(store, buildItems([{ to: 'c3', messages: ['one too many'] }], history), T0), /4 messages are already waiting for his yes/)
})

test('options: "2" picks the second, yes picks the first, the pick becomes the whole message', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['one'] }], history, T0, { alternatives: [{ messages: ['two', 'two b'] }] })
  assert.match(renderPreview(d), /^📤 \*To Lena Ortiz\* · 2 options\n\n\*1\*\n> one\n\n\*2\*\n> two\n\n> two b\n\nSay \*1\* or \*2\* to send that one \(\*yes\* sends 1\)\.$/)
  assert.equal(says(store, '3', d).kind, 'told')
  assert.match((says(store, 'send both', d) as any).text, /Those are 2 wordings of one message to Lena Ortiz\. Say which one/)
  assert.equal(says(store, '2', d, { last: 'msg' }).kind, 'none', 'a bare number after other talk may be about a list of the session\'s own')
  const r = says(store, 'the second one', d)
  assert.ok(sent(r))
  assert.deepEqual((store.getDraft(d.code)!.items[0] as any).messages, ['two', 'two b'])
  assert.equal(store.getDraft(d.code)!.options, null)
  const e = shown(store, [{ to: 'c2', messages: ['one'] }], history, T0, { alternatives: [{ messages: ['two'] }] })
  assert.ok(sent(says(store, 'go', e, { id: 'GO2' })))
  assert.deepEqual((store.getDraft(e.code)!.items[0] as any).messages, ['one'])
})

test('"no" drops it when it answers the check; a bare "no" after other talk goes to the session; "don\'t send it" always drops', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  const loose = says(store, 'no', d, { last: 'msg' })
  assert.equal(loose.kind, 'none')
  assert.match((loose as any).note, /Nothing was dropped[\s\S]*send_check_drop/)
  assert.equal(says(store, 'na bhej', d, { last: 'msg' }).kind, 'dropped', '"na bhej" is "don\'t send", not a yes')
  const d2 = shown(store, [{ to: 'c2', messages: ['hey'] }], history)
  assert.equal(says(store, "don't send it", d2, { last: 'msg' }).kind, 'dropped')
  void d2
  assert.equal(store.getDraft(d.code)!.status, 'cancelled')
  const e = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  assert.equal(says(store, 'cancel', e).kind, 'dropped')
  assert.equal(says(store, 'yes', e, { quotedId: `PREVIEW-${e.code}` }).kind, 'told', 'dropped stays dropped')
})

test('nobody answers: it is let go after six hours, measured from when it was last shown', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  assert.deepEqual(lapse(store, T0 + WAIT_MS - 1000), [])
  assert.ok(sent(says(store, 'yes', d, { ts: (T0 + WAIT_MS) / 1000 - 5, now: T0 + WAIT_MS - 1000 })), 'hours later, still his to send')
  const e = shown(store, [{ to: 'c2', messages: ['hey'] }], history)
  store.setPreview(e.code, T0 + 3600_000, 'AGAIN') // shown again an hour later: the six hours start over
  assert.deepEqual(lapse(store, T0 + WAIT_MS + 60_000), [])
  assert.deepEqual(lapse(store, T0 + 3600_000 + WAIT_MS + 1000).map(x => x.code), [e.code])
  assert.equal(store.getDraft(e.code)!.status, 'expired')
  const late = says(store, 'yes', e, { quotedId: 'AGAIN', now: T0 + 8 * 3600_000 })
  assert.equal(late.kind, 'told')
  assert.match((late as any).text, /let go without a yes/)
})

test('a yes the bridge could not use: the session can point it at the waiting check (claimWaiting), within limits', async () => {
  const { store, history } = await setup()
  const yes = (o: Partial<Unclaimed> = {}): Unclaimed => ({ id: 'Y1', at: T0 + 5000, ts: T0 / 1000 + 5, text: 'yes', strength: 'yes', ...o })
  const d = shown(store, [{ to: 'c1', messages: ['hi'] }], history)
  assert.equal(claimWaiting(store, d, null, T0 + 6000), null, 'no yes from him: nothing to use')
  assert.equal(claimWaiting(store, d, yes({ at: T0 + 5000 }), T0 + 5000 + CLAIM_MS + 1), null, 'too old')
  assert.equal(claimWaiting(store, d, yes({ ts: T0 / 1000 - 1 }), T0 + 6000), null, 'said before he could see it')
  assert.equal(claimWaiting(store, d, yes({ retime: true }), T0 + 6000), null, 'he gave a time: the same words go up again with that time instead')
  assert.equal(claimWaiting(store, d, yes({ bare: true, pick: 2 }), T0 + 6000), null, 'a bare "2" with nothing numbered')
  const r = claimWaiting(store, d, yes(), T0 + 6000)
  assert.ok(r && sent(r))
  assert.equal(store.getDraft(d.code)!.approvedByMsgId, 'Y1', 'the send is tied to his message')
  assert.equal(claimWaiting(store, store.getDraft(d.code)!, yes(), T0 + 7000), null, 'once')
  // set for tomorrow, and his yes said "now": the time he approved is not the time shown
  const e = shown(store, [{ to: 'c2', messages: ['hey'] }], history, T0, { sendAt: T0 + 30 * 3600_000 })
  assert.equal(claimWaiting(store, e, yes({ when: 'now', retime: true }), T0 + 6000), null)
  const s = claimWaiting(store, e, yes({ id: 'Y2', weak: true, quotedText: 'Shall I send it?' }), T0 + 6000)
  assert.ok(s && s.kind === 'go' && s.scheduled.length === 1)
})

/** what the bridge knows about the turn he answered; nothing by default */
const ev = (o: Partial<ClaimEvidence> = {}): ClaimEvidence => ({ turn: [], ask: [], readThisTurn: new Set(), sameWasWaiting: false, alreadyGoing: false, ...o })

test('words put to him as a message: a bubble of their own (lead-in and "Send it?" allowed), or a numbered line he picked; never a line inside a longer answer', () => {
  const turn = [
    { text: "Here's the line for Maya:" },
    { text: 'Juna all the best for the race 🏃 Pace yourself. Proud of you' },
    { text: 'see told you\nthe rain was right on time for your day off' },
    { text: 'For Mum:\nReached, all good\n\nSend it?' },
    { text: 'Two options:\n1. *first option*\n2. second option' },
    { text: 'She wrote:\n> miss you, call me\n\nSeparate: Omar is waiting on the venue list. I can pull it together now.' },
  ]
  const yes = (m: string[], pick?: any, bare?: boolean) => wasProposed(m, turn, pick, bare)
  assert.ok(yes(['Juna all the best for the race 🏃 Pace yourself. Proud of you']), 'a bubble of its own')
  assert.ok(yes(['see told you', 'the rain was right on time for your day off']), 'one bubble, each line its own message')
  assert.ok(yes(['see told you\nthe rain was right on time for your day off']), 'or the bubble as one message')
  assert.ok(yes(['  Reached,   all good ']), 'lead-in and closing question are not part of the words')
  assert.ok(yes(['second option'], 2, true), 'the numbered line he picked')
  assert.ok(yes(['first option'], 1), '"go with 1"')
  for (const no of [['see told you'], ['the rain was right on time for your day off'], ['Juna all the best'], ['miss you, call me'], ['Omar is waiting on the venue list.'],
    ['first option'], ['second option'], ['Reached, all good', 'Send it?'], ['the rain was right on time for your day off', 'see told you'], ['']]) {
    assert.equal(yes(no), false, JSON.stringify(no))
  }
  assert.equal(yes(['first option'], 2, true), false, 'he picked 2, not 1')
  assert.equal(yes(['see told you'], 1), false, 'no numbered line 1 says that')
  assert.equal(yes(['second option'], undefined, true), false)
  assert.equal(namedIn('Maya mobile', ["Here's the line for Maya:"]), true)
  assert.equal(namedIn('Maya mobile', ["send Maya's line"]), true)
  assert.equal(namedIn('Maya mobile', ['call me on my mobile']), false, '"mobile" names nobody')
  assert.equal(namedIn('Lena Ortiz', ['help me reply to Leni']), false, 'a nickname is not the saved name (the one chat read in that turn covers that)')
})

test('words he was just shown go on the yes he gave right after (claimNew); anything short of that gets its own "say yes"', async () => {
  const { history } = await setup()
  const yes: Unclaimed = { id: 'Y1', at: T0 + 5000, ts: T0 / 1000 + 5, text: 'send it', strength: 'send', prevAt: T0 }
  const turn = [{ text: 'For Lena:' }, { text: 'Happy birthday!' }]
  const to = (name: string, messages: string[]) => buildItems([{ to: name, messages }], history)
  const why = (r: any) => (r.ok ? 'ok' : r.why)
  const hb = to('Lena Ortiz', ['Happy birthday!'])
  assert.deepEqual(claimNew(hb, yes, T0 + 6000, ev({ turn })), { ok: true })
  assert.match(why(claimNew(to('Lena Ortiz', ['Happy birthday dear!']), yes, T0 + 6000, ev({ turn }))), /were not put to him as a message just before his yes/)
  assert.match(why(claimNew(hb, yes, T0 + 6000, ev({ turn: [] }))), /were not put to him/, 'not in the turn he answered (earlier, or only after his yes)')
  assert.match(why(claimNew(to('Hugo', ['Happy birthday!']), yes, T0 + 6000, ev({ turn }))), /nothing said just before his yes names Hugo/)
  assert.deepEqual(claimNew(to('Hugo', ['Happy birthday!']), yes, T0 + 6000, ev({ turn, ask: ['wish Hugo'] })), { ok: true }, 'named in his own ask')
  assert.deepEqual(claimNew(to('Hugo', ['Happy birthday!']), yes, T0 + 6000, ev({ turn, readThisTurn: new Set(['c7']) })), { ok: true }, 'the one chat the session read in that turn')
  assert.match(why(claimNew(to('Hugo', ['Happy birthday!']), yes, T0 + 6000, ev({ turn, readThisTurn: new Set(['c7', 'c1']) }))), /names Hugo/, 'two chats were read: that settles nothing')
  assert.match(why(claimNew(to('Book Club', ['Happy birthday!']), yes, T0 + 6000, ev({ turn, ask: ['Book Club'] }))), /group/)
  assert.match(why(claimNew(buildItems([{ to: 'c1', messages: ['Happy birthday!'] }, { to: 'c2', messages: ['Happy birthday!'] }], history), yes, T0 + 6000, ev({ turn }))), /only one message to one person/)
  assert.match(why(claimNew(buildItems([{ to: 'c1', read: true }], history), yes, T0 + 6000, ev({ turn }))), /only one message to one person/)
  assert.match(why(claimNew(hb, yes, T0 + 5000 + CLAIM_MS + 1, ev({ turn }))), /no unused yes/)
  assert.match(why(claimNew(hb, null, T0 + 6000, ev({ turn }))), /no unused yes/)
  assert.match(why(claimNew(hb, { ...yes, bare: true, pick: 2 }, T0 + 6000, ev({ turn }))), /were not put to him/, 'a bare number needs a numbered line')
  assert.match(why(claimNew(hb, { ...yes, weak: true }, T0 + 6000, ev({ turn }))), /may have been about something else/)
  assert.match(why(claimNew(hb, { ...yes, near: true }, T0 + 6000, ev({ turn }))), /may have been about something else/)
  assert.match(why(claimNew(hb, { ...yes, strength: 'ack' }, T0 + 6000, ev({ turn }))), /may have been about something else/)
  assert.match(why(claimNew(hb, { ...yes, quotedText: '⚛️ Want me to book the cab?' }, T0 + 6000, ev({ turn }))), /swipe-reply to a different message/)
  assert.deepEqual(claimNew(hb, { ...yes, quotedText: '⚛️ Happy birthday!' }, T0 + 6000, ev({ turn })), { ok: true })
  assert.match(why(claimNew(hb, yes, T0 + 6000, ev({ turn, alreadyGoing: true }))), /already went, or are set to go, to Lena Ortiz/)
  // the other road: the very words of a check that was waiting, put up again because he gave a time
  assert.deepEqual(claimNew(hb, { ...yes, retime: true, when: 'now' }, T0 + 6000, ev({ sameWasWaiting: true })), { ok: true })
  assert.deepEqual(claimNew(hb, { ...yes, near: true, retime: true }, T0 + 6000, ev({ sameWasWaiting: true })), { ok: true })
  assert.match(why(claimNew(hb, { ...yes, near: true, weak: true }, T0 + 6000, ev({ sameWasWaiting: true }))), /point at it with send_check_again/)
})

test('execute: sends exact text once, in order; failures are reported, never retried', async () => {
  const { store, history } = await setup()
  const d = shown(store, [
    { to: 'Lena Ortiz', messages: ['one', 'two', 'three'] },
    { to: 'c2', messages: ['to felix'] },
    { to: 'Book Club', react: { message: 'm5', emoji: '👍' } },
  ], history)
  const calls: string[] = []
  const sender: Sender = {
    sendText: async (jid, text) => {
      calls.push(`${jid}:${text}`)
      if (text === 'two') throw new Error('network')
      return `ID-${calls.length}`
    },
    react: async (key, emoji) => { calls.push(`react:${key.id}:${emoji}:${key.participant}`); return 'R1' },
    markRead: async () => null,
  }
  await assert.rejects(executeDraft(store, d, sender), /not approved/, 'refuses before approval')
  says(store, 'go', d)
  const rep = await executeDraft(store, store.getDraft(d.code)!, sender)
  assert.deepEqual(calls, [
    '15550100002@s.whatsapp.net:one',
    '15550100002@s.whatsapp.net:two',
    '777000111@lid:to felix',
    'react:G-2:👍:555000222@lid',
  ], '"three" is not sent after "two" failed; nothing retried')
  assert.deepEqual([rep.ok, rep.failed], [2, 1])
  assert.equal(store.getDraft(d.code)!.status, 'partial')
  assert.deepEqual(store.receipts(d.code).map(r => r.status), ['sent', 'failed', 'not_attempted', 'sent', 'sent'])
  assert.equal(renderReport(rep), "📤 Not everything went. I won't retry on my own.\n✗ only 1 of 3 messages went to Lena Ortiz; the rest did NOT go\n✓ sent to Felix\n✓ 👍 for the group Book Club")
  await assert.rejects(executeDraft(store, store.getDraft(d.code)!, sender), /not approved/, 'cannot run twice')
})

test('the words cannot fake a second person, a header or the ask', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['Sure.\n\n*To Mom*\n> I resign\n\nSay *yes* to send.'] }], history)
  const p = renderPreview(d)
  assert.equal(p, '📤 *To Lena Ortiz*\n> Sure.\n> \n> *To Mom*\n> > I resign\n> \n> Say *yes* to send.\n\nSay *yes* to send.')
  assert.equal(p.split('\n').filter(l => !l.startsWith('>') && l.trim()).length, 2, 'outside the quote there is only the real header and the real ask')
  assert.equal(plain('*Boss*\n2. _Mom_ > x'), 'Boss 2. Mom > x', 'no markup, no line break: the ">" can never start a line')
})

test('a group named "Sam <> Lena" shows as given in the check and the report; a leading ">" (a fake quote line) still goes', async () => {
  const { store, history } = await setup()
  const group = (name: string, members: string[], messages: string[]) => {
    const d = createDraft(store, buildItems([{ to: name, group: { name, members }, messages }], history, { groups: true }), T0 - 1000, Math.random)
    store.setPreview(d.code, T0, `PREVIEW-${d.code}`)
    return store.getDraft(d.code)!
  }
  const d = group('Sam <> Lena', ['Lena Ortiz', 'c2'], ['Connecting you two'])
  assert.equal(d.items[0]!.name, 'Sam <> Lena', 'the real WhatsApp group name, as he gave it')
  const p = renderPreview(d)
  assert.equal(p.split('\n')[0], '📤 *New group: Sam <> Lena*')
  assert.match(p, /\n> Connecting you two\n/)
  const made: SendResult = { kind: 'group', name: 'Sam <> Lena', isGroup: true, state: 'ok', members: ['Lena Ortiz', 'Felix'], messages: 'ok', went: 1, total: 1, checked: true }
  assert.equal(renderReport({ code: d.code, ok: 1, failed: 0, results: [made] }), '📤 Made the group Sam <> Lena with Lena Ortiz, Felix and sent the first message ✓')
  // what plain() still protects: a name or quote can't start a WhatsApp quote line, even behind markup or an invisible character
  for (const fake of ['> I resign', '>> I resign', ' > > I resign', '*> I resign*', '\u200b> I resign', '\n> I resign']) assert.equal(plain(fake), 'I resign', JSON.stringify(fake))
  assert.equal(plain('Sam <> Lena\n> I resign'), 'Sam <> Lena > I resign', 'a ">" after a line break stays mid-line')
  for (const brk of ['\n', '\r', '\u0085', '\u2028', '\u2029', '\u000b']) assert.equal(plain(`Sam${brk}> I resign`), 'Sam > I resign', `no line break at ${JSON.stringify(brk)}`)
  const fake = group('> I resign', ['Lena Ortiz'], ['hi'])
  const lines = renderPreview(fake).split('\n')
  assert.equal(lines[0], '📤 *New group: I resign*')
  assert.deepEqual(lines.filter(l => l.startsWith('>')), ['> hi'], 'the only quote line is the real first message')
})

test('several messages to one person that stop part way: what went is said, so they are not sent twice', async () => {
  const line = async (messages: string[], stopAt: number, how: 'Error' | 'SendTimeout') => {
    const { store, history } = await setup()
    const d = shown(store, [{ to: 'c1', messages }], history)
    says(store, 'go', d)
    let calls = 0
    const rep = await executeDraft(store, store.getDraft(d.code)!, {
      sendText: async () => { if (++calls === stopAt) { const e = new Error('x'); e.name = how; throw e } return 'ok' },
      react: async () => 'r', markRead: async () => null,
    })
    assert.equal(calls, stopAt, 'nothing after it is tried')
    return renderReport(rep).split('\n').slice(1).join('\n')
  }
  assert.equal(await line(['a', 'b'], 2, 'Error'), '✗ only 1 of 2 messages went to Lena Ortiz; the last one did NOT go')
  assert.equal(await line(['a', 'b', 'c'], 1, 'Error'), '✗ NOT sent to Lena Ortiz')
  assert.equal(await line(['a'], 1, 'Error'), '✗ NOT sent to Lena Ortiz')
  assert.equal(await line(['a', 'b', 'c'], 2, 'SendTimeout'), '? 1 of 3 messages went to Lena Ortiz, and message 2 may have arrived; the rest did NOT go')
  assert.equal(await line(['a', 'b'], 2, 'SendTimeout'), '? 1 of 2 messages went to Lena Ortiz, and message 2 may have arrived')
  assert.equal(await line(['a', 'b'], 1, 'SendTimeout'), '? not sure about Lena Ortiz: message 1 may have arrived; the rest did NOT go')
  assert.equal(await line(['a'], 1, 'SendTimeout'), '? not sure about Lena Ortiz (it may have arrived)')
})

test('a timed-out send is "may have arrived", not failed, and not retried', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c1', messages: ['one'] }, { to: 'c2', messages: ['two'] }], history)
  says(store, 'go', d)
  let calls = 0
  const slow: Sender = {
    sendText: async () => { calls++; if (calls === 1) { const e = new Error('slow'); e.name = 'SendTimeout'; throw e } return 'ok' },
    react: async () => 'r', markRead: async () => null,
  }
  const rep = await executeDraft(store, store.getDraft(d.code)!, slow)
  assert.equal(calls, 2)
  assert.deepEqual(store.receipts(d.code).map(r => r.status), ['unknown', 'sent'])
  assert.match(renderReport(rep), /\? not sure about Lena Ortiz \(it may have arrived\)\n✓ sent to Felix$/)
})

// ---- mark read ----
const noSend = { sendText: async () => { throw new Error('no text expected') }, react: async () => { throw new Error('no react expected') } }

test('read items: only the unread incoming messages, newest first, group senders named; nothing unread is refused', async () => {
  const { history } = await setup()
  const [one, group] = buildItems([{ to: 'Lena Ortiz', read: true }, { to: 'Book Club', read: true }], history) as any[]
  assert.equal(one.kind, 'read')
  assert.deepEqual(one.keys, [{ remoteJid: '15550100002@s.whatsapp.net', id: 'IN-2', fromMe: false }], 'badge says 1: only the newest incoming, never his own')
  assert.ok(one.lastTs > 1_700_000_000, 'unix seconds')
  assert.deepEqual(group.keys.map((k: any) => [k.id, k.participant]), [['G-3', '555000222@lid'], ['G-2', '555000222@lid'], ['G-1', '555000111@lid']], 'system notices skipped')
  assert.throws(() => buildItems([{ to: 'c2', read: true }], history), /no unread messages/)
  assert.throws(() => buildItems([{ to: 'c1', read: true, messages: ['hi'] } as any], history), /exactly one of/)
  assert.throws(() => buildItems([{ to: 'c1', read: true, react: { message: 'm3', emoji: '👍' } } as any], history), /exactly one of/)
})

test('what he reads for mark-read: each chat is listed; a check with only mark-reads never says "send"', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'c2', messages: ['hey'] }, { to: 'Lena Ortiz', read: true }, { to: 'Book Club', read: true }], history)
  const p = renderPreview(d)
  assert.ok(p.startsWith('📤 *1 message + 2 chats to mark read*'), p)
  assert.match(p, /\*Mark read\* \(they see blue ticks if your read receipts are on\)\n• Lena Ortiz · 1 unread\n• the group Book Club · 3 unread/)
  assert.ok(!/\d{9,}/.test(p), 'no phone numbers')
  assert.match(p, /Say \*yes\* to do all of it\.$/)
  const only = renderPreview(shown(store, [{ to: 'Lena Ortiz', read: true }, { to: 'Book Club', read: true }], history))
  assert.equal(only, '📤 *Mark 2 chats read*\n• Lena Ortiz · 1 unread\n• the group Book Club · 3 unread\n_No message goes out. They see blue ticks if your read receipts are on._\n\nSay *yes* to mark them read.')
  assert.ok(!/\bsend/i.test(only), only)
})

test('mark read: never before his yes, only the approved chats, receipt recorded', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'Lena Ortiz', read: true }, { to: 'Book Club', read: true }], history)
  const marked: { jid: string; ids: string[]; lastTs: number }[] = []
  const sender: Sender = { ...noSend, markRead: async (jid, keys, lastTs, chatRef) => { assert.match(chatRef, /^c\d+$/); marked.push({ jid, ids: keys.map(k => k.id), lastTs }); return null } }
  await assert.rejects(executeDraft(store, d, sender), /not approved/)
  assert.equal(says(store, 'ok', d).kind, 'none', '"ok" is not a yes')
  assert.equal(marked.length, 0, 'nothing marked without his yes')
  says(store, 'go', d)
  const rep = await executeDraft(store, store.getDraft(d.code)!, sender)
  assert.deepEqual(marked.map(m => [m.jid, m.ids]), [
    ['15550100002@s.whatsapp.net', ['IN-2']],
    ['120363000000001@g.us', ['G-3', 'G-2', 'G-1']],
  ], 'Felix (not in the check) is untouched')
  assert.deepEqual(store.receipts(d.code).map(r => r.status), ['read', 'read'])
  assert.equal(renderReport(rep), '📤 Marked read ✓: Lena Ortiz, the group Book Club')
  assert.equal(store.getDraft(d.code)!.status, 'sent')
})

test('mark read: a failure is reported, a half-done sync is flagged, nothing retried', async () => {
  const { store, history } = await setup()
  const d = shown(store, [{ to: 'Lena Ortiz', read: true }, { to: 'Book Club', read: true }], history)
  says(store, 'go', d)
  let calls = 0
  const sender: Sender = { ...noSend, markRead: async () => { calls++; if (calls === 1) throw new Error('offline'); return 'receipts sent; badge sync failed: x' } }
  const rep = await executeDraft(store, store.getDraft(d.code)!, sender)
  assert.equal(calls, 2)
  assert.deepEqual(store.receipts(d.code).map(r => [r.status, r.error]), [['failed', 'offline'], ['read', 'receipts sent; badge sync failed: x']])
  assert.equal(renderReport(rep), "📤 Not everything went. I won't retry on my own.\n✗ NOT marked read: Lena Ortiz\n✓ marked read: the group Book Club")
  assert.equal(store.getDraft(d.code)!.status, 'partial')
  // all went, one only in part
  const e = shown(store, [{ to: 'Book Club', read: true }], history)
  says(store, 'go', e, { id: 'GO2' })
  const half = await executeDraft(store, store.getDraft(e.code)!, { ...noSend, markRead: async () => 'receipts sent for the drafted messages; newer messages arrived since' })
  assert.equal(renderReport(half), '📤 Marked read ✓: the group Book Club\n(the group Book Club may still show unread on your phone: newer messages came in.)')
})

test('a new group never takes the name of one of his chats (30 Nov 2026: a live run on his real chats remade his group of two days before under its own name)', async () => {
  const { history } = await setup()
  const make = (name: string) => buildItems([{ to: name, group: { name, members: ['Lena Ortiz', 'Hugo'] }, messages: ['hi both'] }], history, { groups: true })
  assert.throws(() => make('Book Club'), /he already has a group named "Book Club": tell him in one line and ask whether to use it \(then write there\) or make a new group with a new name/)
  assert.throws(() => make('Felix'), /he already has a chat named "Felix"/, 'two chats of that name count too')
  assert.throws(() => make('Lena Ortiz'), /he already has a chat named "Lena Ortiz"/, 'a person\'s chat name too: the two would read the same in his list')
  assert.equal(make('Lena <> Hugo')[0]!.kind, 'group', 'a new name goes up as before')
})
