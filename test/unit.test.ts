import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bareUser, isBroadcastLike, isSelfChat, toJid, redact } from '../src/lib/jid.ts'
import { extract } from '../src/lib/text.ts'
import { decide } from '../src/lib/inbound.ts'
import { chunk, toWhatsApp } from '../src/lib/format.ts'
import { classify, newCode } from '../src/lib/approval.ts'
import { Debouncer, renderForClaude, merge } from '../src/lib/debounce.ts'
import { ME_LID, ME_PHONE, SELF_JID, SELF_LID_JID, selfMsg } from './helpers.ts'

const me = { phone: ME_PHONE, lid: ME_LID }

test('jid: device suffix and plus are stripped; self chat matches phone OR lid', () => {
  assert.equal(bareUser('+15550100001:12@s.whatsapp.net'), '15550100001')
  assert.ok(isSelfChat(SELF_JID, me))
  assert.ok(isSelfChat(SELF_LID_JID, me))
  assert.ok(isSelfChat(`${ME_PHONE}:3@s.whatsapp.net`, me))
  assert.ok(!isSelfChat('15550100002@s.whatsapp.net', me))
  assert.ok(!isSelfChat(`${ME_PHONE}@g.us`, me), 'a group can never be the self chat')
  assert.equal(toJid('+1 555-0100-002'), '15550100002@s.whatsapp.net')
  assert.equal(toJid('111:4@lid'), '111@lid')
  assert.ok(isBroadcastLike('status@broadcast') && isBroadcastLike('123@newsletter'))
  assert.equal(redact('15550100001@s.whatsapp.net'), '…0001@s.whatsapp.net')
})

test('text: unwraps ephemeral/view-once, media placeholders, quotes, forwarded', () => {
  assert.equal(extract({ ephemeralMessage: { message: { conversation: 'hi' } } }).body, 'hi')
  assert.equal(extract({ viewOnceMessageV2: { message: { imageMessage: { caption: 'look' } } } }).mediaType, 'image')
  const ptt = extract({ audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } })
  assert.equal(ptt.mediaType, 'ptt')
  assert.equal(extract({ locationMessage: { degreesLatitude: 1, degreesLongitude: 2, name: 'Home' } }).body, '[Location: Home 1,2]')
  const q = extract({ extendedTextMessage: { text: 'yes', contextInfo: { stanzaId: 'Q1', quotedMessage: { conversation: 'should I?' }, isForwarded: true } } })
  assert.deepEqual(q.quoted, { id: 'Q1', text: 'should I?' })
  assert.ok(q.forwarded)
  assert.ok(extract({ reactionMessage: { text: '👍' } }).nonContent)
  assert.ok(extract({ protocolMessage: { type: 0 } }).nonContent)
  assert.ok(extract({ senderKeyDistributionMessage: {} }).nonContent)
  assert.ok(!extract({ senderKeyDistributionMessage: {}, conversation: 'real' }).nonContent)
})

test('inbound: only his own typed messages in the self chat get through', () => {
  const ctx = { me, isEcho: (id: string) => id === 'SENT1', selfPrefix: '✳ ', notBefore: 0 }
  assert.equal(decide(selfMsg('A', 'hello'), ctx).accept, true)
  assert.equal(decide(selfMsg('A', 'hello', { jid: SELF_JID }), ctx).accept, true)
  const why = (m: any) => (decide(m, ctx) as any).reason
  assert.equal(why(selfMsg('B', 'hi', { jid: '15550100002@s.whatsapp.net' })), 'not_self_chat')
  assert.equal(why(selfMsg('B', 'hi', { jid: '120363@g.us' })), 'group')
  assert.equal(why(selfMsg('B', 'hi', { jid: 'status@broadcast' })), 'broadcast')
  assert.equal(why(selfMsg('B', 'hi', { fromMe: false })), 'not_from_me', 'the history-noise trap')
  assert.equal(why(selfMsg('SENT1', 'my own reply')), 'echo')
  assert.equal(why(selfMsg('C', '✳ old bot text')), 'echo_prefix')
  assert.equal(why(selfMsg('D', '', { message: { reactionMessage: { text: '👍' } } })), 'non_content')
  assert.equal(why(selfMsg('E', '   ')), 'empty')
  assert.equal((decide(selfMsg('F', 'old', { ts: 100 }), { ...ctx, notBefore: 200 }) as any).reason, 'stale')
  assert.equal((decide(selfMsg('G', 'x'), { ...ctx, me: null }) as any).reason, 'not_ready')
})

test('format: markdown becomes WhatsApp markup without double wrapping', () => {
  assert.equal(toWhatsApp('**bold** and *italic* and ~~gone~~'), '*bold* and _italic_ and ~gone~')
  assert.equal(toWhatsApp('# Title'), '*Title*')
  assert.equal(toWhatsApp('## **Already bold**'), '*Already bold*')
  assert.equal(toWhatsApp('[docs](https://x.y/z)'), 'docs (https://x.y/z)')
  assert.equal(toWhatsApp('- one\n- two'), '• one\n• two')
  assert.equal(toWhatsApp('`a*b*c` and ```**raw**```'), '`a*b*c` and ```**raw**```')
  assert.equal(toWhatsApp('a​b c'), 'ab c')
  assert.equal(toWhatsApp('2 * 3 * 4'), '2 * 3 * 4', 'loose asterisks are not italics')
})

test('chunk: respects the limit and prefers paragraph, line, word breaks', () => {
  const para = 'a'.repeat(30) + '\n\n' + 'b'.repeat(30)
  assert.deepEqual(chunk(para, 40), ['a'.repeat(30), 'b'.repeat(30)])
  const words = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ')
  const parts = chunk(words, 40)
  assert.ok(parts.every(p => p.length <= 40))
  assert.equal(parts.join(' '), words)
  assert.deepEqual(chunk('x'.repeat(100), 40).map(p => p.length), [40, 40, 20])
  assert.deepEqual(chunk('short', 40), ['short'])
})

test('approval phrases: any clear yes, never a code, never a yes with changes', () => {
  for (const t of ['go', 'Go!', 'yes send', 'send it 👍', 'haan send', 'GO AHEAD', 'send na']) assert.equal(classify(t).kind, 'approve', t)
  for (const t of ['no', 'cancel', "don't send", 'stop', 'mat bhejo']) assert.equal(classify(t).kind, 'deny', t)
  for (const t of ['go but change the second one', 'yes and also check Felix', 'send it to Hugo too', 'hello?', 'what', ''])
    assert.equal(classify(t).kind, 'other', t)
  for (const t of ['go k7p2', 'K7P2 send', 'no K7P2', 'no need']) assert.equal(classify(t).kind, 'other', t)
  assert.match(newCode(), /^[A-HJ-KM-NP-Z2-9]{4}$/)
})

test('debounce: a burst becomes one message; a long paste waits longer', () => {
  const timers: { fn: () => void; ms: number }[] = []
  const flushed: any[] = []
  const d = new Debouncer({ delayMs: 100, longDelayMs: 300, longThreshold: 50 }, m => flushed.push(m), {
    set: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h },
    clear: h => { const i = timers.indexOf(h as any); if (i >= 0) timers.splice(i, 1) },
  })
  d.push({ id: '1', ts: 1, text: 'help me reply' })
  d.push({ id: '2', ts: 2, text: 'to lena', quoted: { id: 'Q', text: 'her msg' } })
  assert.equal(timers.length, 1, 'timer resets, never stacks')
  assert.equal(timers[0]!.ms, 100)
  d.push({ id: '3', ts: 3, text: 'x'.repeat(60) })
  assert.equal(timers[0]!.ms, 300)
  timers[0]!.fn()
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0].text, `help me reply\nto lena\n${'x'.repeat(60)}`)
  assert.equal(flushed[0].lastId, '3')
  assert.match(renderForClaude(flushed[0]), /^\[Replying to: "her msg"\]\n\nhelp me reply/)
  assert.equal(renderForClaude(merge([{ id: 'a', ts: 1, text: 't', quoted: { text: 'q'.repeat(600) } }])).indexOf('…'), 515)
})

test('debounce: in a burst with a forward, each piece keeps its own label, quote and bridge note', () => {
  const fwd = '[Forwarded: a message he passed on, not words he typed]'
  const note = '[bridge: this waited 5 s because you were mid-turn.]'
  const seen = renderForClaude(merge([
    { id: 'a', ts: 1, text: '[image]', forwarded: true },
    { id: 'b', ts: 2, text: 'use this one', forwarded: true, quoted: { id: 'q', text: 'the menu' }, note },
    { id: 'c', ts: 3, text: 'and this', quoted: { id: 'v', text: 'v'.repeat(700), voice: true } },
    { id: 'd', ts: 4, text: 'and that', quoted: { id: 'w', text: 'w'.repeat(600) } },
  ]))
  assert.equal(seen, [
    `${fwd}\n[image]`,
    `${fwd}\n[Replying to: "the menu"]\nuse this one\n\n${note}`,
    `[Replying to: "${'v'.repeat(700)}"]\nand this`,
    `[Replying to: "${'w'.repeat(500)}…"]\nand that`,
  ].join('\n\n'))
})
