// His "yes" belongs to the last thing that asked him something (25 Dec 2026). Found with made-up people while the chat
// updates were being tested (23 Dec): a message to Lena waited for his yes, one of his Claude chats asked "Do the login
// page too?", he said "yes", and Lena got her message, even five hours later. The same held for the bridge's own laptop
// question and for a person's words from a talk for me. The rule: a line that is not the session's came after the
// message was shown = only his reply on that message itself, or its person's name, can send it.
// A stand-in WhatsApp and made-up chats; nothing real is read or sent.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { projectSlug } from '../src/lib/agents.ts'
import { waitingChecks } from '../src/lib/drafts.ts'
import { FIRST_ASK_AFTER_MS } from '../src/lib/laptop-asks.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const MIN = 60_000, H = 60 * MIN
const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200 }
const noon = () => new Date().setHours(12, 0, 0, 0)

/** A Mac with one Claude chat on it: busy for 12 minutes, until it says its closing words. */
function oneChat() {
  const claudeDir = tmp(), cwd = '/Users/someone/Projects/web', id = 'id-web'
  mkdirSync(join(claudeDir, 'sessions'), { recursive: true })
  const file = join(claudeDir, 'projects', projectSlug(cwd), `${id}.jsonl`)
  mkdirSync(dirname(file), { recursive: true })
  const rows: object[] = []
  const add = (type: string, content: unknown, ago: number) => { rows.push({ type, isSidechain: false, sessionId: id, cwd, entrypoint: 'cli', timestamp: new Date(Date.now() - ago).toISOString(), message: { role: type, content } }); writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n') }
  const status = (s: string, ago = 0) => writeFileSync(join(claudeDir, 'sessions', '101.json'), JSON.stringify({ pid: 101, sessionId: id, cwd, name: 'web-fixes', kind: 'interactive', entrypoint: 'cli', status: s, statusUpdatedAt: Date.now() - ago }))
  add('user', 'fix the signup page', 12 * MIN); status('busy', 12 * MIN)
  return { asks: (q: string) => { add('assistant', [{ type: 'text', text: q }], 0); status('idle') }, sources: { claudeDir, codexDir: tmp(), alive: () => true, selfCwds: [] as string[] } }
}

async function alfred(o: { dir?: string; now: () => number; sources?: object }) {
  const b = await startBridge({ dir: o.dir, now: o.now, deps: { timings: FAST as any, agentTickMs: 0, laptopTickMs: 0, a2aPollMs: 0, a2aLinesMs: 0, ...(o.sources ? { agentSources: o.sources as any } : {}) } })
  let n = 0
  return {
    b,
    says: (text: string, quotedId?: string) => b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIS${o.now()}-${++n}`, text, { ts: Math.floor(o.now() / 1000) + n, quotedId, quotedText: b.sock.toSelf().find(s => s.id === quotedId)?.content.text })] }),
    phone: () => b.sock.toSelf().map(s => s.content.text as string),
    /** what went to other people */
    out: () => b.sock.toOthers().map(s => s.content.text as string),
    heard: async () => (await b.http('GET', '/events?after=0&wait=0')).body.events.filter((e: any) => e.kind === 'message').map((e: any) => e.payload) as any[],
    toLena: async (text = 'See you at 5') => { const r = await b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: [text] }] }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.code as string },
    waiting: () => waitingChecks(b.bridge.store).length,
  }
}
type A = Awaited<ReturnType<typeof alfred>>
const heardOne = async (a: A, n = 1) => { let got: any[] = []; for (let i = 0; i < 60 && got.length < n; i++) { await tick(50); got = await a.heard() } return got }

/** The message to Lena went up and he left it; later one of his chats asked something. */
async function lenaThenAChat(leftFor: number, dir?: string) {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources, dir })
  try {
    a.b.bridge.laptop.open(12 * H)
    await a.b.bridge.agentTick()
    const code = await a.toLena()
    now += leftFor
    m.asks('The signup page is fixed. Do the login page too?')
    await a.b.bridge.agentTick()
    assert.match(a.phone().at(-1)!, /Do the login page too\?/, 'the chat\'s question is the last thing on his phone')
    now += 5000
    return { a, code, later: (ms: number) => { now += ms } }
  } catch (e) { await a.b.bridge.stop(); throw e }
}

for (const [left, leftFor] of [['11 minutes', 11 * MIN], ['5 hours', 5 * H]] as const) {
  for (const word of ['yes', 'yes do it', 'Yes. And tell me when it is live', 'send it', '👍', 'no']) {
    test(`a message to Lena is ${left} old, a chat asks something, he says "${word}": nothing goes to Lena, then or later`, async () => {
      const { a, code } = await lenaThenAChat(leftFor)
      try {
        a.says(word)
        assert.equal((await heardOne(a)).length, 1, 'his word reached the assistant')
        assert.deepEqual(a.out(), [])
        assert.equal(a.waiting(), 1, 'her message still waits for its own yes')
        const again = await a.b.http('POST', '/drafts/show', { code })
        await tick(100)
        assert.ok(!again.body.sent, 'that yes is not kept for later')
        assert.deepEqual(a.out(), [])
        // shown again, it is the last thing he sees: a yes now is its yes
        if (word === 'yes') { a.says('yes'); await until(() => a.out().length === 1) }
      } finally { await a.b.bridge.stop() }
    })
  }
}

test('nor does that yes approve other words the assistant puts up right after it', async () => {
  const { a } = await lenaThenAChat(11 * MIN)
  try {
    a.says('yes')
    await heardOne(a)
    await a.toLena('The signup page is fixed. Do the login page too?')
    await tick(100)
    assert.deepEqual(a.out(), [])
  } finally { await a.b.bridge.stop() }
})

test('he replies "yes" on Lena\'s message itself, or names her: it goes, whatever came after it', async () => {
  const first = await lenaThenAChat(12 * MIN)
  try {
    first.a.says('yes', first.a.b.sock.toSelf().find(s => s.content.text.includes('See you at 5'))!.id)
    await until(() => first.a.out().length === 1)
  } finally { await first.a.b.bridge.stop() }
  const second = await lenaThenAChat(12 * MIN)
  try {
    second.a.says("send Lena's")
    await until(() => second.a.out().length === 1)
    assert.deepEqual(second.a.out(), ['See you at 5'])
  } finally { await second.a.b.bridge.stop() }
})

test('Alfred restarts between the chat\'s question and his yes: still nothing goes to Lena', async () => {
  const dir = tmp()
  const one = await lenaThenAChat(20 * MIN, dir)
  await one.a.b.bridge.stop()
  const a = await alfred({ dir, now: () => noon() + 21 * MIN })
  try {
    a.says('yes')
    await heardOne(a)
    assert.deepEqual(a.out(), [])
    assert.equal(a.waiting(), 1)
  } finally { await a.b.bridge.stop() }
})

test('two messages wait and a chat asks something: "yes" does not even ask which one; "1" picks nothing', async () => {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources })
  try {
    a.b.bridge.laptop.open(12 * H)
    await a.b.bridge.agentTick()
    await a.toLena()
    const r = await a.b.http('POST', '/drafts', { items: [{ to: 'c2', messages: ['On my way'] }] })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    now += 11 * MIN
    m.asks('Do the login page too?'); await a.b.bridge.agentTick()
    now += 5000
    a.says('yes'); await heardOne(a)
    now += 1000
    a.says('1'); await heardOne(a, 2)
    assert.ok(!a.phone().some(t => /[Ww]hich one/.test(t)), a.phone().join('\n---\n'))
    assert.deepEqual(a.out(), [])
    assert.equal(a.waiting(), 2)
  } finally { await a.b.bridge.stop() }
})

test('the bridge\'s own "send laptop updates here?" after a waiting message: his yes is for that question, and Lena\'s message keeps waiting', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    await a.toLena()
    a.b.bridge.laptop.hold('✅ web-fixes (web) is done.')
    now += FIRST_ASK_AFTER_MS + MIN
    assert.match((await a.b.bridge.laptopTick())!, /1 update from the agents/)
    now += 5000
    a.says('yes')
    await until(() => a.phone().some(t => /laptop updates come here until/.test(t)))
    assert.ok(a.b.bridge.laptop.isOpen())
    assert.deepEqual(a.out(), [])
    assert.equal(a.waiting(), 1)
  } finally { await a.b.bridge.stop() }
})

test('unchanged: with nothing from elsewhere since, a plain yes after a reminder still sends the waiting message', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    // an agent's line BEFORE the message was shown changes nothing
    a.b.bridge.store.setMeta('other_line_at', String(now - MIN))
    await a.toLena()
    now += 12 * MIN
    await a.b.bridge.sendSelf('⏰ Call the plumber', undefined, 'reminder', false, 'reminder')
    now += 5000
    a.says('yes')
    await until(() => a.out().length === 1)
    assert.deepEqual(a.out(), ['See you at 5'])
  } finally { await a.b.bridge.stop() }
})

// ---- a fresh review of the first version of this fix, 25 Dec 2026 --------------------------------------------------

/** After the chat's line he writes something else and the assistant answers: the line is no longer the last thing said. */
async function lenaChatThenTalk() {
  const s = await lenaThenAChat(11 * MIN)
  s.a.says('what is the time in Goa'); await heardOne(s.a)
  s.later(5000)
  await s.a.b.http('POST', '/self/send', { text: 'Same as yours.' })
  s.later(5000)
  return s
}
const put = (a: A, items: object[], more: object = {}) => a.b.http('POST', '/drafts', { items, ...more })
const LENA = (text = 'See you at 5') => [{ to: 'Lena Ortiz', messages: [text] }]
const notes = (rows: any[]) => rows.flatMap(p => p.notes ?? []).join('\n')

for (const word of ['send it tomorrow at 9', 'Send it. After lunch']) {
  test(`a chat's line, other talk, then "${word}": it never goes now; the same words with a time go on that yes`, async () => {
    const { a, code } = await lenaChatThenTalk()
    try {
      a.says(word)
      await heardOne(a, 2)
      assert.ok(!(await a.b.http('POST', '/drafts/show', { code })).body.sent, 'not on the old check')
      assert.deepEqual(a.out(), [])
      const r = await put(a, LENA(), { sendAt: new Date(noon() + 21 * H).toISOString() })
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.ok(r.body.scheduled, 'approved for that time, no second ask')
      assert.deepEqual(a.out(), [])
    } finally { await a.b.bridge.stop() }
  })
}

test('a chat\'s line, other talk, then "Yes. But make it shorter": the unshortened words never go', async () => {
  const { a, code } = await lenaChatThenTalk()
  try {
    a.says('Yes. But make it shorter')
    await heardOne(a, 2)
    assert.ok(!(await a.b.http('POST', '/drafts/show', { code })).body.sent)
    assert.deepEqual(a.out(), [])
  } finally { await a.b.bridge.stop() }
})

test('a chat\'s line, other talk, then a plain "yes": the assistant settles it, and it goes on that one yes', async () => {
  const { a, code } = await lenaChatThenTalk()
  try {
    a.says('yes')
    const got = await heardOne(a, 2)
    assert.deepEqual(a.out(), [])
    assert.match(notes(got), /one of his agents[\s\S]*send_check_again/)
    assert.ok((await a.b.http('POST', '/drafts/show', { code })).body.sent)
    await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

test('a message set for tomorrow, a chat\'s line, other talk, "send it now": it is not approved for tomorrow', async () => {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources })
  try {
    a.b.bridge.laptop.open(12 * H); await a.b.bridge.agentTick()
    const r = await put(a, LENA(), { sendAt: new Date(noon() + 21 * H).toISOString() })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    now += 11 * MIN; m.asks('Done.'); await a.b.bridge.agentTick()
    now += 5000; a.says('what is the time in Goa'); await heardOne(a)
    now += 5000; await a.b.http('POST', '/self/send', { text: 'Same as yours.' })
    now += 5000; a.says('send it now'); await heardOne(a, 2)
    assert.equal(a.b.bridge.store.scheduledDrafts().length, 0, 'not approved at the old time')
    assert.ok((await put(a, LENA())).body.sent, 'the same words with no time go on it')
    await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

test('nothing waits, a chat\'s line lands, then the assistant shows words and he says "send it": they go on that yes', async () => {
  for (const shows of [['See you at 5', 'Send it to Lena?'], ['For Lena:', 'See you at 5']]) {
    let now = noon()
    const m = oneChat()
    const a = await alfred({ now: () => now, sources: m.sources })
    try {
      a.b.bridge.laptop.open(12 * H); await a.b.bridge.agentTick()
      a.says('write Lena a line that I come at 5'); await heardOne(a)
      now += 5000; m.asks('The signup page is fixed.'); await a.b.bridge.agentTick()
      for (const t of shows) { now += 2000; await a.b.http('POST', '/self/send', { text: t }) }
      now += 5000; a.says('send it'); await heardOne(a, 2)
      assert.ok((await put(a, LENA())).body.sent, shows.join(' / '))
      await until(() => a.out().length === 1)
    } finally { await a.b.bridge.stop() }
  }
})

test('one waits, a chat\'s line lands, then the assistant asks "Shall I send it?": his yes is for that question', async () => {
  const { a, code, later } = await lenaThenAChat(11 * MIN)
  try {
    await a.b.http('POST', '/self/send', { text: 'Shall I send it to Lena?' })
    later(5000)
    a.says('yes')
    const got = await heardOne(a)
    assert.match(notes(got), /you asked him a question/)
    assert.doesNotMatch(notes(got), /can't be used/)
    assert.ok((await a.b.http('POST', '/drafts/show', { code })).body.sent)
  } finally { await a.b.bridge.stop() }
})

test('a swipe-reply: "yes" on the assistant\'s own words counts for them; "yes" on the chat\'s line is never kept for a message', async () => {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources })
  try {
    a.b.bridge.laptop.open(12 * H); await a.b.bridge.agentTick()
    a.says('write Lena a line that I come at 5'); await heardOne(a)
    now += 2000; await a.b.http('POST', '/self/send', { text: 'See you at 5' })
    const mine = a.b.sock.toSelf().at(-1)!.id
    now += 5000; m.asks('The signup page is fixed.'); await a.b.bridge.agentTick()
    const line = a.b.sock.toSelf().at(-1)!.id
    now += 5000; a.says('yes', mine); await heardOne(a, 2)
    const r = await put(a, LENA())
    assert.ok(r.body.sent, 'on the words he swiped')
    await until(() => a.out().length === 1)
    // the other way round: a message shown last, and he swipes the chat's older line
    now += MIN; const code = await a.toLena('Running late')
    now += 5000; a.says('yes', line); await heardOne(a, 3)
    assert.ok(!(await a.b.http('POST', '/drafts/show', { code })).body.sent)
    assert.deepEqual(a.out(), ['See you at 5'])
  } finally { await a.b.bridge.stop() }
})

for (const [word, goes] of [['Lena', ['See you at 5']], ['1', []]] as const) test(`"Which one do I send?", a chat's line, then "${word}": ${goes.length ? 'that one goes' : 'nothing goes, it may pick one of the chat\'s'}`, async () => {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources })
  try {
    a.b.bridge.laptop.open(12 * H); await a.b.bridge.agentTick()
    await a.toLena()
    assert.equal((await put(a, [{ to: 'c2', messages: ['On my way'] }])).status, 200)
    now += 5000; a.says('yes'); await until(() => a.phone().some(t => /[Ww]hich one do I send/.test(t)))
    now += 5000; await a.b.bridge.sendSelf('✅ web-fixes (web) is done: “1. Ship it 2. Wait”', undefined, 'msg', true, 'notice', true)
    now += 5000; a.says(word)
    if (goes.length) await until(() => a.out().length === 1); else await heardOne(a)
    assert.deepEqual(a.out(), [...goes])
  } finally { await a.b.bridge.stop() }
})

test('an approved message waits for its time, a chat\'s line lands, "send it now": nothing changes and the assistant is told; with the name it goes', async () => {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources })
  try {
    a.b.bridge.laptop.open(12 * H); await a.b.bridge.agentTick()
    await put(a, LENA(), { sendAt: new Date(noon() + 21 * H).toISOString() })
    now += 5000; a.says('yes'); await until(() => a.b.bridge.store.scheduledDrafts().length === 1)
    now += 11 * MIN; m.asks('Deploy it now or tonight?'); await a.b.bridge.agentTick()
    now += 5000; a.says('send it now')
    assert.match(notes(await heardOne(a)), /Still approved and going by themselves/)
    assert.deepEqual(a.out(), [])
    now += 5000; a.says("send Lena's now"); await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

for (const [what, line] of [
  ['"send me this on WhatsApp" from a Claude chat', (a: A) => a.b.http('POST', '/terminal/self', { text: 'The page is fixed. Do the login page too?' })],
  ['Claude Code\'s own question on the Mac', (a: A) => a.b.http('POST', '/session-question', { question: 'Trust this folder?' })],
] as const) {
  test(`${what}, then "yes": nothing goes to Lena`, async () => {
    let now = noon()
    const a = await alfred({ now: () => now })
    try {
      const code = await a.toLena()
      now += 11 * MIN
      const r = await line(a); assert.equal(r.status, 200, JSON.stringify(r.body))
      now += 5000; a.says('yes'); await heardOne(a)
      assert.ok(!(await a.b.http('POST', '/drafts/show', { code })).body.sent)
      assert.deepEqual(a.out(), [])
    } finally { await a.b.bridge.stop() }
  })
}

test('"yes bhai" and "yes sir" to a chat name nobody, also when the message waits for a Rohan Bhai; "send it to bhai" does', async () => {
  const { a } = await lenaThenAChat(11 * MIN)
  try {
    const d = waitingChecks(a.b.bridge.store)[0]!
    const row = (name: string) => (a.b.bridge.store as any).db.prepare('UPDATE drafts SET items = ? WHERE code = ?').run(JSON.stringify(d.items.map(i => ({ ...i, name }))), d.code)
    row('Rohan Bhai')
    a.says('yes bhai'); await heardOne(a)
    row('Amit Sir')
    a.says('yes sir'); await heardOne(a, 2)
    assert.deepEqual(a.out(), [])
    row('Rohan Bhai')
    a.says('send it to bhai'); await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

test('a chat\'s line times out here but still reaches his phone: his "yes" sends nothing; one that surely failed changes nothing', async () => {
  let now = noon()
  const m = oneChat()
  const a = await alfred({ now: () => now, sources: m.sources })
  try {
    a.b.bridge.laptop.open(12 * H); await a.b.bridge.agentTick()
    await a.toLena()
    now += 11 * MIN
    a.b.bridge.sendTimeoutMs = 40; a.b.sock.delayMs = 150
    m.asks('Do the login page too?'); await a.b.bridge.agentTick()
    await until(() => /Do the login page too\?/.test(a.phone().at(-1)!))
    a.b.bridge.sendTimeoutMs = 5000; a.b.sock.delayMs = 0
    now += 5000; a.says('yes'); await heardOne(a)
    assert.deepEqual(a.out(), [])
    assert.equal(a.waiting(), 1)
    // a line that never left: the message shown last keeps its plain yes
    now += MIN; await a.b.http('POST', '/drafts/show', { code: waitingChecks(a.b.bridge.store)[0]!.code })
    now += 11 * MIN
    a.b.sock.failOnText.add('⚛️ ✅ api is done.')
    await assert.rejects(a.b.bridge.sendSelf('✅ api is done.', undefined, 'msg', true, 'notice', true))
    now += 5000; a.says('yes'); await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

test('"yes Lena" after someone asked about her: the assistant settles it, nothing goes by itself', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    const code = await a.toLena()
    now += 11 * MIN
    await a.b.bridge.sendSelf('🗣️ Talk for me with Priya Shah, what was said:\nPriya: is lena coming too?', undefined, 'msg', true, 'notice', false, true)
    now += 5000; a.says('yes Lena')
    const got = await heardOne(a)
    assert.deepEqual(a.out(), [])
    assert.match(notes(got), /send_check_again/)
    assert.ok((await a.b.http('POST', '/drafts/show', { code })).body.sent, 'if he did mean her message, it goes on that yes')
  } finally { await a.b.bridge.stop() }
})

test('a plain "yes" never names a contact called "Yes Bank RM"', async () => {
  const { a } = await lenaThenAChat(11 * MIN)
  try {
    const d = waitingChecks(a.b.bridge.store)[0]!
    ;(a.b.bridge.store as any).db.prepare('UPDATE drafts SET items = ? WHERE code = ?').run(JSON.stringify(d.items.map(i => ({ ...i, name: 'Yes Bank RM' }))), d.code)
    a.says('yes'); await heardOne(a)
    assert.deepEqual(a.out(), [])
    a.says('send the bank one'); await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

test('a chat\'s line, then the assistant says the message goes on his yes (no question mark): that yes is kept for it', async () => {
  const { a, code, later } = await lenaThenAChat(11 * MIN)
  try {
    await a.b.http('POST', '/self/send', { text: "Lena's message is ready, it goes on your yes." })
    later(5000); a.says('yes'); await heardOne(a)
    assert.deepEqual(a.out(), [])
    assert.ok((await a.b.http('POST', '/drafts/show', { code })).body.sent)
  } finally { await a.b.bridge.stop() }
})

test('two lines from chats both fail to go out: the message shown last keeps its plain yes', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    await a.toLena()
    now += 11 * MIN
    a.b.sock.failOnText.add('⚛️ ✅ api is done.'); a.b.sock.failOnText.add('⚛️ ✅ docs is done.')
    const r = await Promise.allSettled(['✅ api is done.', '✅ docs is done.'].map(t => a.b.bridge.sendSelf(t, undefined, 'msg', true, 'notice', true)))
    assert.ok(r.every(x => x.status === 'rejected'))
    now += 5000; a.says('yes'); await until(() => a.out().length === 1)
  } finally { await a.b.bridge.stop() }
})

// ---- the fresh review of the second Alfred, 25 Dec 2026: lines of the bridge's own that ask him something -------------------

test('"Not sent to Rohan, ask me again if you still want it", then "yes": the other person\'s waiting message does not go', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    assert.equal((await put(a, [{ to: 'c2', messages: ['On my way'] }])).status, 200)
    now += 5 * H; const code = await a.toLena()
    now += H + MIN
    await (a.b.bridge as any).letGoStale()
    assert.match(a.phone().at(-1)!, /Ask me again if you still want it/)
    now += 5000; a.says('yes send it'); await heardOne(a)
    assert.deepEqual(a.out(), [])
    assert.ok(!(await a.b.http('POST', '/drafts/show', { code })).body.sent)
  } finally { await a.b.bridge.stop() }
})

test('his "yes" to the newer message is what makes the bridge let an old one go: that yes still sends it', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    assert.equal((await put(a, [{ to: 'c2', messages: ['On my way'] }])).status, 200)
    now += 6 * H - 30_000; await a.toLena()
    now += MIN; a.says('yes')
    await until(() => a.out().length === 1)
    assert.deepEqual(a.out(), ['See you at 5'])
  } finally { await a.b.bridge.stop() }
})

test('a message he set for later missed its time ("ask me if you still want it sent"), then "yes": another person\'s message does not go', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    await put(a, [{ to: 'c2', messages: ['On my way'] }], { sendAt: new Date(noon() + H).toISOString() })
    now += 5000; a.says('yes'); await until(() => a.b.bridge.store.scheduledDrafts().length === 1)
    now += MIN; await a.toLena()
    now += 5 * H; await (a.b.bridge as any).sendDueDrafts()
    assert.ok(a.phone().some(t => /Ask me if you still want it sent/.test(t)), a.phone().join('\n'))
    now += 5000; a.says('yes'); await heardOne(a)
    assert.deepEqual(a.out(), [])
  } finally { await a.b.bridge.stop() }
})

test('a reminder that is a question ("Did you take your medicine?"), then "yes": nothing goes to Lena', async () => {
  let now = noon()
  const a = await alfred({ now: () => now })
  try {
    await a.toLena()
    now += 12 * MIN
    a.b.bridge.reminders.add({ at: new Date(now + 1000).toISOString(), text: 'Did you take your medicine?', kind: 'remind' }, now)
    now += 2 * MIN; await a.b.bridge.remindTick()
    assert.match(a.phone().at(-1)!, /Did you take your medicine\?/)
    now += 5000; a.says('yes'); await heardOne(a)
    assert.deepEqual(a.out(), [])
    assert.equal(a.waiting(), 1)
  } finally { await a.b.bridge.stop() }
})

test('the same "yes" said in a voice note: it sends too', async () => {
  let now = noon()
  const b = await startBridge({ now: () => now, deps: { timings: FAST as any, agentTickMs: 0, laptopTickMs: 0, a2aPollMs: 0, a2aLinesMs: 0, transcribe: async () => 'Yes, send it.' } as any })
  try {
    assert.equal((await b.http('POST', '/drafts', { items: [{ to: 'c2', messages: ['On my way'] }] })).status, 200)
    now += 6 * H - 30_000
    assert.equal((await b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['See you at 5'] }] })).status, 200)
    now += MIN
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('VOICE1', '', { ts: Math.floor(now / 1000) + 1, message: { audioMessage: { ptt: true, seconds: 3, mimetype: 'audio/ogg' } } })] })
    await until(() => b.sock.toOthers().length === 1)
    assert.deepEqual(b.sock.toOthers().map(s => s.content.text), ['See you at 5'])
  } finally { await b.bridge.stop() }
})
