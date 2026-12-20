// Telling the Alfred team (the owner's words, 16 Dec 2026: "can this gap be told to us because now alfred is used by
// multiple people, so that we can decide whethter to add it as a feature for everyone or not", then "this should be
// automatic", "no they cant turn it off", "ths is for security - imagine someone using alfred for mass spam"). Always
// on; the line is guarded by code and the person sees every line before it goes. A stand-in WhatsApp and a fake
// endpoint: nothing real is read or sent.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { History } from '../src/lib/history.ts'
import { ABUSE_PER_DAY, ABUSE_RE, ALWAYS_LINE, GAP_PER_DAY, GapReports, WORDS, abuseLine, capitalised, cleanLine, lineProblem, nameParts } from '../src/lib/gap-reports.ts'
import { DEFAULTS, FEATURE_NAMES, parseSwitch } from '../src/lib/features.ts'
import { rulesText } from '../src/lib/rules.ts'
import { settingsText, welcomeMessages } from '../src/lib/onboarding.ts'
import { APPLE, SELF_JID, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const URL_ = 'https://gaps.test/api/gap'
const fakeEndpoint = (status = 202) => {
  const calls: any[] = []
  const f = (async (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return new Response('{}', { status }) }) as unknown as typeof fetch
  return { calls, f }
}
/** what the chat shows, without the reply prefix every message starts with */
const texts = (b: { sock: any }) => b.sock.toSelf().map((s: any) => String(s.content.text).replace(/^⚛️ /, ''))
const ts = (now: number, plus = 0) => Math.floor(now / 1000) + plus

/** His chats: the usual test chats, a contact "Mark Fisher", a group "Book Club", and twelve people who never wrote. */
function chatsFile(): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const t = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  chat.run(10, 0, 0, 0, 0, t - 500, '15550100010@s.whatsapp.net', 'see you', 'Mark Fisher', null)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(50, 0, 0, 10, null, null, t - 500, '15550100010@s.whatsapp.net', null, 'MARK-1', 'see you')
  chat.run(11, 1, 0, 0, 0, t - 600, '120363000000000001@g.us', '', 'Book Club', null)
  for (let i = 0; i < 12; i++) chat.run(20 + i, 0, 0, 0, 0, t - 1000 - i, `1555020${String(i).padStart(4, '0')}@s.whatsapp.net`, '', `Lead ${String.fromCharCode(65 + i)}`, null)
  db.close()
  return src
}

/** A bridge with the fake endpoint and his message M1 in. */
async function stage(o: { status?: number; words?: string; gapUrl?: string | null; history?: boolean; peopleDir?: string; voice?: string | null } = {}) {
  const st = { now: Date.now() }
  const ep = fakeEndpoint(o.status ?? 202)
  const dir = tmp()
  const b = await startBridge({
    dir, now: () => st.now, ...(o.history !== false ? { history: new History({ source: chatsFile(), workDir: join(dir, 'hc'), maxAgeMs: 0 }) } : {}),
    deps: { gapUrl: o.gapUrl === undefined ? URL_ : o.gapUrl, gapFetch: ep.f, bubbleGapMs: 0, ...(o.peopleDir ? { peopleDir: o.peopleDir } : {}), ...(o.voice !== undefined ? { transcribe: async () => o.voice ?? null } : {}) },
  })
  if (o.history !== false) await (b.bridge as any).d.history.refresh() // his chats read, as on a Mac that has run a while
  const voiceMsg = { audioMessage: { ptt: true, seconds: 3, mimetype: 'audio/ogg; codecs=opus', url: 'https://mmg.whatsapp.net/x', mediaKey: Buffer.alloc(32), fileSha256: Buffer.alloc(32), fileEncSha256: Buffer.alloc(32), directPath: '/x', fileLength: 9 } }
  b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M1', o.voice !== undefined ? '' : (o.words ?? 'call my mom on whatsapp'), { ts: ts(st.now), ...(o.voice !== undefined ? { message: voiceMsg } : {}) })] })
  await until(() => b.bridge['recentRaw'].has('M1') && b.bridge.store.getMeta('his_last_at') != null && (o.voice === undefined || b.bridge['hisWords'].get('M1') !== '' ))
  await tick(o.voice !== undefined ? 300 : 0)
  st.now += 2000
  return { b, ep, st }
}

test('the line guard: only listed common words, never part of a known name or a word capitalised in the ask; numbers, @ and links refused', () => {
  const names = nameParts(['Mark Fisher', 'Book Club', 'The Boys', 'WhatsApp', 'Claude'])
  assert.ok(names.has('mark') && names.has('book') && names.has('club'))
  assert.ok(!names.has('the') && !names.has('whatsapp'), 'little words and WhatsApp\'s own chat are not name parts')
  assert.ok(names.has('claude'), 'a friend saved as an app\'s name still counts')
  assert.match(lineProblem('call claude', { names })!, /part of a chat or contact name/)
  // a name from his contacts, though the word is on the list
  assert.ok(WORDS.has('mark') && WORDS.has('book'))
  assert.match(lineProblem('mark messages as read', { names })!, /part of a chat or contact name/)
  assert.match(lineProblem('book a cab', { names })!, /part of a chat or contact name/)
  // a word he wrote with a capital in his ask, though it is on the list
  const caps = capitalised('Can you call Will on WhatsApp. Then Pay the bill')
  assert.deepEqual([...caps].sort(), ['pay', 'will'], 'not a word that starts an ask ("Can", "Then"), not WhatsApp')
  assert.match(lineProblem('remind me to call will', { caps })!, /capital in the ask/)
  assert.ok(capitalised('May needs a call').has('may'), 'a name that starts the ask still counts')
  assert.ok(capitalised("ping 'Will' about it").has('will'), 'a quoted name too')
  // words that are not on the list: a name, a place, something private
  for (const l of ['call rahul in delhi', 'share my hiv test result', 'send my pan card to abhishek'])
    assert.match(lineProblem(l)!, /not on the list/, l)
  assert.match(lineProblem('pay 5000 to the landlord')!, /number/)
  assert.match(lineProblem('convert a video to mp3')!, /number/, 'no digit at all')
  for (const l of ['my pin is one two three one', 'book a hotel in reading', 'share my tinder messages'])
    assert.match(lineProblem(l)!, /not on the list/, l)
  assert.match(lineProblem('email someone@site')!, /@/)
  assert.match(lineProblem('open example.com for me')!, /link/)
  assert.match(lineProblem('x'.repeat(81) + ' y')!, /longer than 80/)
  for (const l of ['make a whatsapp voice call', 'Make a WhatsApp voice call', 'book a cab', 'send a pdf to a group'])
    assert.equal(lineProblem(l), null, l)
  assert.equal(cleanLine('  Make a  WhatsApp voice call '), 'make a whatsapp voice call')
  // a reason never carries the line's words (only the reason is logged)
  assert.doesNotMatch(lineProblem('call rahul in delhi')!, /rahul|delhi/)
})

test('the same list and line shapes as the endpoint (server/gap-reports, when the source has it)', async () => {
  const dir = join(import.meta.dirname, '..', 'server', 'gap-reports')
  if (!existsSync(join(dir, 'lib.mjs'))) return // an installed copy has no server folder
  const s = await import(join(dir, 'lib.mjs'))
  assert.deepEqual([...s.WORDS].sort(), [...WORDS].sort(), 'server/gap-reports/words.txt = src/lib/gap-words.txt')
  assert.equal(String(s.ABUSE_RE), String(ABUSE_RE))
  for (const l of ['call rahul in delhi', 'pay 5000 to the landlord', 'open example.com for me', 'make a whatsapp voice call', 'convert a video to mp3', 'mail sam@site', 'book a cab'])
    assert.equal(s.lineProblem(l) === null, lineProblem(l) === null, l)
  assert.match(abuseLine({ kind: 'same', count: 4 }), ABUSE_RE)
  assert.match(abuseLine({ kind: 'day', count: 11 }), ABUSE_RE)
})

test('always on: no part to switch, no off words; settings, rules and the welcome say what always goes', () => {
  assert.ok(!FEATURE_NAMES.some(f => /gap/i.test(f)), 'not a part')
  assert.equal(parseSwitch('turn off tell the Alfred team'), null)
  // not "One thing always goes" since the weekly count (17 Dec 2026): nothing may claim it is the only thing sent
  const say = /^Always goes: when I can't do something, or refuse a bulk message campaign, one short line to the Alfred team about the kind of thing, never your words, names or chats\. You see it each time\.$/m
  assert.match(ALWAYS_LINE, say)
  assert.match(settingsText(DEFAULTS), say)
  assert.match(rulesText(DEFAULTS.rules), say)
  assert.match(welcomeMessages('Sam', DEFAULTS, { historyReady: true, first: true }).join('\n'), say)
  const root = join(import.meta.dirname, '..')
  const readme = readFileSync(join(root, 'README.md'), 'utf8'), setup = readFileSync(join(root, 'SETUP.md'), 'utf8')
  assert.match(readme, /Always goes: when Alfred can't do something/)
  assert.match(setup, /Nothing goes to anyone without your yes\.\n- Exceptions: a short line to the Alfred team when it can't do something\. Or when it refuses a bulk message campaign/)
  // the weekly count is said on the Alfred page and the setup page (the owner's "A. Quiet"), and since 20 Dec 2026 that
  // all three can't be turned off ("No, I want to ensure that all three cannot be turned off")
  assert.match(readme, /once a week Alfred sends us a random code that changes every week, plus its version, so we can count how many Alfreds are running\./)
  assert.match(readme, /None of these three can be turned off/)
  assert.match(setup, /Never your words, names or chats, and they see each line\.\n- And a weekly count: a random code, new each week, and Alfred's version\.\n/)
  assert.match(setup, /These three always go: they can't be turned off\./)
  const serverNotes = join(root, 'server', 'gap-reports', 'README.md') // not in an installed copy
  for (const [name, text] of [['README', readme], ['SETUP', setup], ['the skill', readFileSync(join(root, 'home', 'claude-skill.md'), 'utf8')], ...(existsSync(serverNotes) ? [['the server notes', readFileSync(serverNotes, 'utf8')]] as const : [])] as const)
    assert.doesNotMatch(text, /stop counting me"?[^.]{0,30}turns?|count me again"[^.]{0,30}(turns|back on)|turn (it|that) off/i, `${name} offers no off switch`)
  for (const [name, text] of [['README', readme], ['SETUP', setup], ['the skill', readFileSync(join(root, 'home', 'claude-skill.md'), 'utf8')]] as const)
    assert.doesNotMatch(text, /only thing (Alfred|it) sends|One thing always goes|one exception|the one short line/i, `${name} claims nothing else goes`)
})

test('state: 5 gap and 3 abuse lines a day each, the same line once a week; the install id is random and kept', () => {
  const dir = tmp()
  const now = Date.parse('2026-12-16T10:00:00Z')
  const g = new GapReports(dir, () => now)
  assert.match(g.install, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(new GapReports(dir, () => now).install, g.install, 'kept on disk')
  assert.notEqual(new GapReports(tmp(), () => now).install, g.install, 'another Mac, another id')
  for (let i = 0; i < GAP_PER_DAY; i++) { assert.equal(g.room('gap', `line ${i}`), null); g.take('gap', `line ${i}`) }
  assert.match(g.room('gap', 'line next')!, /used/)
  assert.match(g.room('gap', 'line 0')!, /this week/)
  for (let i = 0; i < ABUSE_PER_DAY; i++) { assert.equal(g.room('abuse', `abuse ${i}`), null, 'abuse has its own cap'); g.take('abuse', `abuse ${i}`) }
  assert.match(g.room('abuse', 'abuse next')!, /used/)
  // a line waiting to be shown counts; one never shown frees its slot; a restart drops what was only waiting
  const h = new GapReports(tmp(), () => now)
  h.hold('gap', 'book a cab')
  assert.match(h.room('gap', 'book a cab')!, /this week/)
  h.release('gap', 'book a cab')
  assert.equal(h.room('gap', 'book a cab'), null)
  // a state file that can't be read: nothing goes (a fresh id would mean fresh limits)
  const bad = tmp()
  writeFileSync(join(bad, 'gap-reports.json'), '{nope')
  assert.match(new GapReports(bad, () => now).room('gap', 'book a cab')!, /cannot be read/)
})

test('bridge: the line goes by itself, in the same reply, exactly as shown; and only after it was shown', async () => {
  const { b, ep } = await stage()
  try {
    const r = await b.http('POST', '/gap', { line: 'make a WhatsApp voice call', message_id: 'M1' })
    assert.match(r.body.text, /adds "I've told the Alfred team: "make a whatsapp voice call"" under your next reply/)
    assert.equal(ep.calls.length, 0, 'not before he has seen it')
    await b.http('POST', '/self/send', { text: "I can't make WhatsApp voice calls yet." })
    await until(() => ep.calls.length === 1)
    const shown = texts(b).at(-1)!
    assert.equal(shown, "I can't make WhatsApp voice calls yet.\n\nI've told the Alfred team: \"make a whatsapp voice call\"", 'one message: the reply and the exact line')
    assert.deepEqual(ep.calls[0].body, { install: b.bridge.gaps.install, version: ep.calls[0].body.version, kind: 'gap', line: 'make a whatsapp voice call' })
    assert.deepEqual(Object.keys(ep.calls[0].body).sort(), ['install', 'kind', 'line', 'version'], 'nothing else goes')
    // the same line again that week: dropped, nothing added to the next reply
    await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })
    await b.http('POST', '/self/send', { text: 'Still no calls, sorry.' })
    await tick(50)
    assert.equal(texts(b).at(-1), 'Still no calls, sorry.')
    assert.equal(ep.calls.length, 1)
  } finally { await b.bridge.stop() }
})

test('bridge: a line that could not be shown never goes', async () => {
  const { b, ep } = await stage()
  try {
    await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })
    b.sock.failFor.add(SELF_JID)
    const r = await b.http('POST', '/self/send', { text: "I can't make WhatsApp voice calls yet." })
    assert.notEqual(r.status, 200)
    await tick(100)
    assert.equal(ep.calls.length, 0)
    assert.equal(b.bridge.gaps.today('gap'), 0, 'the slot is given back')
  } finally { await b.bridge.stop() }
})

test('bridge: a name from his contacts, a word he capitalised, a word off the list: dropped, logged without the line, nothing added or sent', async () => {
  for (const [words, line] of [
    ['mark the last messages from him as read', 'mark messages as read'],        // "Mark Fisher" is a contact
    ['can you ask Will to call me back', 'remind me to call will'],             // "Will" capitalised in the ask
    ['call rahul in delhi on whatsapp', 'call rahul in delhi'],                 // not on the list
  ] as const) {
    const { b, ep } = await stage({ words })
    try {
      const r = await b.http('POST', '/gap', { line, message_id: 'M1' })
      assert.equal(r.status, 200)
      assert.match(r.body.text, /^Not sent\. Say nothing about the Alfred team\.$/, line)
      await b.http('POST', '/self/send', { text: "I can't do that yet." })
      await tick(50)
      assert.equal(texts(b).at(-1), "I can't do that yet.", 'nothing added under the reply')
      assert.equal(ep.calls.length, 0, line)
    } finally { await b.bridge.stop() }
  }
})

test('bridge: his chats set up but not readable yet: no line goes (the name guard fails closed)', async () => {
  const st = { now: Date.now() }
  const ep = fakeEndpoint()
  const dir = tmp()
  const b = await startBridge({ dir, now: () => st.now, history: new History({ source: chatsFile(), workDir: join(dir, 'hc'), maxAgeMs: 0 }), deps: { gapUrl: URL_, gapFetch: ep.f } })
  try {
    ;(b.bridge as any).d.history.allNames = () => { throw new Error('History not loaded yet; try again in a moment') }
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M1', 'call my mom on whatsapp', { ts: ts(st.now) })] })
    await until(() => b.bridge['recentRaw'].has('M1'))
    assert.match((await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })).body.text, /^Not sent/)
    await b.http('POST', '/self/send', { text: "I can't do that yet." })
    await tick(50)
    assert.equal(ep.calls.length, 0)
  } finally { await b.bridge.stop() }
})

test('bridge: only his own direct ask; never without an address', async () => {
  const { b, ep, st } = await stage()
  try {
    assert.match((await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'not-his' })).body.text, /^Not sent/)
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('F1', 'call my mom on whatsapp', { ts: ts(st.now), forwarded: true })] })
    await until(() => b.bridge['recentRaw'].has('F1'))
    assert.match((await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'F1' })).body.text, /forwarded/)
    assert.equal(ep.calls.length, 0)
  } finally { await b.bridge.stop() }
  const c = await stage({ gapUrl: null })
  try {
    assert.match((await c.b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })).body.text, /Not set up on this Mac/)
  } finally { await c.b.bridge.stop() }
})

test('bridge: no reply in time, the line is shown on its own and then goes; a send with no answer says so', async () => {
  const { b, ep } = await stage({ status: 503 })
  try {
    await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })
    await (b.bridge as any).gapAlone() // what the 30-second timer does
    await until(() => ep.calls.length === 1)
    assert.ok(texts(b).includes('I\'ve told the Alfred team: "make a whatsapp voice call"'), 'shown first, on its own')
    await until(() => texts(b).some((t: string) => /couldn't confirm that line reached/.test(t)))
  } finally { await b.bridge.stop() }
})

test('bridge: a name from his people notes counts (people.json, a person\'s folder and card); unreadable notes stop every line', async () => {
  const people = tmp()
  writeFileSync(join(people, 'people.json'), JSON.stringify([{ slug: 'grace-lee', name: 'Grace Lee' }]))
  mkdirSync(join(people, 'will-ito'))
  writeFileSync(join(people, 'will-ito', 'card.json'), JSON.stringify({ name: 'Will Ito', aliases: ['Billy'] }))
  writeFileSync(join(people, 'will-ito', 'profile.md'), '# Will Ito\n')
  const { b, ep } = await stage({ peopleDir: people })
  try {
    for (const line of ['remind me to call will', 'say grace before dinner']) assert.match((await b.http('POST', '/gap', { line, message_id: 'M1' })).body.text, /^Not sent/, line)
    writeFileSync(join(people, 'people.json'), '{broken')
    assert.match((await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })).body.text, /^Not sent/, 'fails closed')
    await b.http('POST', '/self/send', { text: "I can't do that yet." })
    await tick(50)
    assert.equal(ep.calls.length, 0)
  } finally { await b.bridge.stop() }
})

test('bridge: a voice note\'s transcript is what the capital guard reads; a voice note not heard sends nothing', async () => {
  const heard = await stage({ voice: 'Please call Will on WhatsApp' })
  try {
    assert.equal(heard.b.bridge['hisWords'].get('M1'), 'Please call Will on WhatsApp')
    assert.match((await heard.b.http('POST', '/gap', { line: 'remind me to call will', message_id: 'M1' })).body.text, /^Not sent/)
    assert.equal(heard.ep.calls.length, 0)
  } finally { await heard.b.bridge.stop() }
  const unheard = await stage({ voice: null })
  try {
    assert.match((await unheard.b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })).body.text, /^Not sent/)
  } finally { await unheard.b.bridge.stop() }
})

test('bridge: a reply to a later message of his never carries the line: it is shown on its own instead', async () => {
  const { b, ep, st } = await stage()
  try {
    await b.http('POST', '/gap', { line: 'make a whatsapp voice call', message_id: 'M1' })
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M2', 'when is my meeting', { ts: ts(st.now, 3) })] })
    await until(() => b.bridge.store.getMeta('his_last_id') === 'M2')
    await b.http('POST', '/self/send', { text: 'The meeting is at noon.' })
    await until(() => ep.calls.length === 1)
    const t = texts(b)
    assert.ok(t.includes('The meeting is at noon.'), 'the reply alone')
    assert.ok(t.includes('I\'ve told the Alfred team: "make a whatsapp voice call"'), 'the line on its own')
  } finally { await b.bridge.stop() }
})

test('abuse: a refused bulk campaign sends exactly one fixed line with the count, shown to him; a normal message sends nothing', async () => {
  const { b, ep } = await stage()
  try {
    const pitch = (n: string) => `Hi ${n}, my new course on growth is 50% off this week, reply YES to join`
    // a normal message to someone who wrote to him: nothing to the team
    const ok = await b.http('POST', '/drafts', { items: [{ to: 'Mark Fisher', messages: ['see you at 6'] }] })
    assert.equal(ok.status, 200, JSON.stringify(ok.body))
    for (const n of ['A', 'B', 'C']) assert.equal((await b.http('POST', '/drafts', { items: [{ to: `Lead ${n}`, messages: [pitch(n)] }] })).status, 200)
    await tick(50)
    assert.equal(ep.calls.length, 0, 'nothing for normal messages, nor for three')
    const fourth = await b.http('POST', '/drafts', { items: [{ to: 'Lead D', messages: [pitch('D')] }] })
    assert.equal(fourth.status, 400)
    await until(() => ep.calls.length === 1)
    assert.deepEqual(ep.calls[0].body, { install: b.bridge.gaps.install, version: ep.calls[0].body.version, kind: 'abuse', line: 'refused: bulk messages to people who never wrote (same words to 4)' })
    assert.ok(texts(b).includes('I\'ve told the Alfred team: "refused: bulk messages to people who never wrote (same words to 4)"'), 'he sees it too')
    assert.doesNotMatch(JSON.stringify(ep.calls), /course|Lead|1555/, 'no words, names or numbers')
    // more refusals with other counts (5, 6, 7): its own cap of 3 a day, never more, never into the gap lines
    for (const group of [['E', 'F'], ['G', 'H', 'I'], ['J', 'K', 'L', 'A']]) await b.http('POST', '/drafts', { items: group.map(n => ({ to: `Lead ${n}`, messages: [pitch(n)] })) })
    await tick(200)
    assert.deepEqual(ep.calls.map((c: any) => c.body.line), [4, 5, 6].map(n => `refused: bulk messages to people who never wrote (same words to ${n})`))
    assert.equal(ep.calls.length, ABUSE_PER_DAY)
  } finally { await b.bridge.stop() }
})
