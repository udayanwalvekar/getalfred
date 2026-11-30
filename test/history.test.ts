import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_CHATSTORAGE, History, HistoryError, MEDIA_NEEDS_HELPER, isIntro, type Msg } from '../src/lib/history.ts'
import { APPLE, chatStorageWithIntros, makeChatStorage, tmp } from './helpers.ts'

async function h() {
  const x = new History({ source: makeChatStorage(tmp()), workDir: join(tmp(), 'copy'), maxAgeMs: 0 })
  await x.refresh()
  return x
}

test('history: chats exclude status, removed; newest first; no phone numbers leak', async () => {
  const chats = (await h()).listChats()
  assert.deepEqual(chats.map(c => c.name), ['Lena Ortiz', 'Book Club', 'Felix', 'Felix', 'Hugo'])
  assert.equal(chats[1]!.kind, 'group')
  assert.ok(!JSON.stringify(chats).match(/\d{9,}@/), 'no JIDs in output')
  assert.deepEqual((await h()).listChats({ kind: 'group' }).map(c => c.ref), ['c4'])
  assert.deepEqual((await h()).listChats({ query: 'len' }).map(c => c.name), ['Lena Ortiz'])
  assert.deepEqual((await h()).listChats({ activeWithinDays: 1 }).map(c => c.name).includes('Hugo'), false)
})

/**
 * Like his real data (15 Nov 2026): WhatsApp for Mac keeps the chat row's preview text as an encoded
 * blob, and pinned chats carry a sort key thousands of years ahead as their "last message date". The
 * list showed "KgQIABgAQNH9..." for every chat and put pinned ones at "9026-11-10" on top.
 */
test('history: chat list previews and times come from the last message, not the chat row', async () => {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const now = Date.now() / 1000 - APPLE
  db.prepare('UPDATE ZWACHATSESSION SET ZLASTMESSAGETEXT = ?').run('KgQIABgAQNH9/////////wFiJEE3RURFOTZGLTA2')
  db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(8, 1, 0, 0, 0, now + 220_898_664_000, '120363000000002@g.us', 'GAAqBAgAGABA//7/////////AWIk', 'Notes', 9) // pinned
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(9, 1, 0, 8, null, null, now - 3600, null, null, 'N-1', 'pinned note')
  db.close()
  const x = new History({ source: src, workDir: join(tmp(), 'copy'), maxAgeMs: 0 })
  await x.refresh()
  const chats = x.listChats()
  assert.deepEqual(chats.map(c => c.name), ['Lena Ortiz', 'Book Club', 'Notes', 'Felix', 'Felix', 'Hugo'])
  const by = Object.fromEntries(chats.map(c => [c.ref, c]))
  assert.equal(by.c1!.lastText, 'Happy Diwali!!')
  assert.equal(by.c4!.lastText, '[document: Invoice.pdf]')
  assert.equal(by.c8!.lastText, 'pinned note')
  assert.ok(Math.abs(Date.parse(by.c8!.lastAt!) - (Date.now() - 3600e3)) < 5000, 'the pinned chat shows its real time')
  assert.ok(chats.every(c => !c.lastAt || Date.parse(c.lastAt) <= Date.now()), 'no time in the future')
  assert.equal(by.c3!.lastText, null, 'no last message: no preview, never the encoded blob')
  assert.deepEqual(x.listChats({ activeWithinDays: 1 }).map(c => c.name), ['Lena Ortiz', 'Book Club', 'Notes', 'Felix', 'Felix'])
  assert.equal(x.listChats({ query: 'notes' })[0]!.lastText, 'pinned note')
  x.close()
})

test('history: names must match exactly one chat; refs always work', async () => {
  const x = await h()
  assert.equal(x.resolveChat('lena ortiz').ref, 'c1', 'case-insensitive exact')
  assert.throws(() => x.resolveChat('Lena'), HistoryError, 'no fuzzy matching')
  assert.throws(() => x.resolveChat('Felix'), /matches 2 chats \(c2, c3\)/)
  assert.equal(x.resolveChat('c3').jid, '777000222@lid')
  assert.throws(() => x.resolveChat('Removed Person'), HistoryError)
  assert.throws(() => x.resolveChat('Status'), HistoryError)
  assert.throws(() => x.resolveChat('c5'), HistoryError)
})

test('history: read a chat oldest-first with sender names; type 10 is a system notice', async () => {
  const { messages } = (await h()).readChat('Book Club')
  assert.deepEqual(messages.map(m => [m.from, m.text]), [
    ['Jonas', 'anyone used an ORM agency for reddit?'],
    ['Ines', 'We used a review agency for ORM, recommend'],
    ['Ines', '[document: Invoice.pdf]'],
    ['someone', '[system notice]'],
  ])
  const dm = (await h()).readChat('c1').messages
  assert.deepEqual(dm.map(m => m.from), ['Lena Ortiz', 'me', 'Lena Ortiz'])
  assert.ok(new Date(dm[0]!.at).getTime() > Date.now() - 3600_000, 'Apple epoch converted')
  assert.deepEqual((await h()).readChat('c1', { beforeRef: 'm3', limit: 1 }).messages.map(m => m.ref), ['m2'])
})

test('history: search needs every word; filters by chat/kind/age', async () => {
  const x = await h()
  assert.deepEqual(x.search({ query: 'orm reddit' }).map(m => m.ref), ['m4'])
  assert.deepEqual(x.search({ query: 'ORM' }).map(m => m.ref), ['m5', 'm4'])
  assert.deepEqual(x.search({ query: 'diwali', kind: 'group' }), [])
  assert.deepEqual(x.search({ query: 'diwali', chat: 'Lena Ortiz' }).map(m => m.ref), ['m3', 'm1'])
  assert.deepEqual(x.search({ query: '100%' }), [], 'LIKE wildcards are escaped')
  assert.throws(() => x.search({ query: '  ' }), HistoryError)
})

test('history: waiting_on_me = someone else spoke last, recently', async () => {
  const w = (await h()).waitingOnMe({ withinHours: 48 })
  assert.deepEqual(w.map(c => [c.name, c.lastFrom]), [['Lena Ortiz', 'Lena Ortiz'], ['Felix', 'Felix']])
  assert.deepEqual((await h()).waitingOnMe({ kind: 'group' }).map(c => c.name), ['Book Club'], 'system rows are skipped')
})

test('history: reaction keys carry the group participant', async () => {
  const x = await h()
  const g = x.messageKey('m5')
  assert.deepEqual(g.key, { remoteJid: '120363000000001@g.us', id: 'G-2', fromMe: false, participant: '555000222@lid' })
  assert.deepEqual(x.messageKey('m3').key, { remoteJid: '15550100002@s.whatsapp.net', id: 'IN-2', fromMe: false })
  assert.throws(() => x.messageKey('m999'), HistoryError)
})

test('history: reads a copy, never the original file', async () => {
  const src = makeChatStorage(tmp())
  const work = join(tmp(), 'copy')
  const x = new History({ source: src, workDir: work, maxAgeMs: 0 })
  assert.throws(() => x.listChats(), /not loaded/)
  await x.refresh()
  x.listChats()
  assert.ok(existsSync(join(work, 'ChatStorage.sqlite')))
  assert.throws(() => (x as any).open().exec('DELETE FROM ZWAMESSAGE'), /readonly|query_only|attempt to write/i)
})

// Opt-in smoke test against his real WhatsApp Desktop data. Prints counts only.
test('history: real ChatStorage smoke (CWA_REAL=1)', { skip: process.env.CWA_REAL !== '1' || !existsSync(DEFAULT_CHATSTORAGE) }, async () => {
  const x = new History({ workDir: join(tmp(), 'real') })
  await x.refresh()
  const chats = x.listChats({ limit: 50 })
  assert.ok(chats.length > 10)
  assert.ok(x.search({ query: 'the', sinceDays: 30, limit: 5 }).length > 0)
  const w = x.waitingOnMe({ withinHours: 72 })
  console.log(`real: ${chats.length} chats listed, ${w.length} waiting in 72h`)
  x.close()
})

/**
 * Like his real data (12 Nov 2026): refs are not in date order. WhatsApp numbers the history it
 * syncs later (older messages from the phone) above newer ones, so on 26 Jun the refs were ~2000-5000
 * while January's were ~100000. Paging by "ref < before" stopped dead at 26 Jun.
 */
function outOfOrderChat(): { x: Promise<History>; total: number } {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const now = Date.now() / 1000 - APPLE
  const ins = db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  // chat c7: 60 recent messages with LOW refs, 290 older ones with HIGH refs, two sharing one timestamp.
  for (let i = 0; i < 60; i++) ins.run(1000 + i, i % 2, 0, 7, null, null, now - 86400 * 10 + i * 60, null, null, `R-${i}`, `recent ${i} plan`)
  for (let i = 0; i < 290; i++) ins.run(90000 - i * 7, i % 2, 0, 7, null, null, now - 86400 * 200 - i * 600, null, null, `O-${i}`, `older ${i} plan`)
  ins.run(50, 0, 0, 7, null, null, now - 86400 * 200, null, null, 'TIE', 'same second plan') // same time as ref 90000
  db.close()
  const x = new History({ source: src, workDir: join(tmp(), 'copy'), maxAgeMs: 0 })
  return { x: x.refresh().then(() => x), total: 351 }
}

test('history: read_chat pages back through the whole chat even when refs are not in date order', async () => {
  const { x: p, total } = outOfOrderChat()
  const x = await p
  const seen: Msg[] = []
  let before: string | undefined
  for (let pages = 0; pages < 50; pages++) {
    const r = x.readChat('c7', { limit: 40, beforeRef: before })
    seen.unshift(...r.messages)
    if (!r.more) { assert.equal(r.before, undefined); break }
    assert.equal(r.before, r.messages[0]!.ref, 'before = the oldest ref of this page')
    before = r.before
  }
  assert.equal(seen.length, total, 'every stored message, none skipped')
  assert.equal(new Set(seen.map(m => m.ref)).size, total, 'none twice')
  const times = seen.map(m => Date.parse(m.at))
  assert.deepEqual(times, [...times].sort((a, b) => a - b), 'oldest first across pages')
  assert.equal(seen[0]!.text, 'older 289 plan', 'reached the very first message')
  // The old rule ("ref < before") would have stopped after the recent block:
  assert.equal(x.readChat('c7', { limit: 60 }).messages[0]!.ref, 'm1000')
  assert.ok(x.readChat('c7', { limit: 60, beforeRef: 'm1000' }).messages.length > 0)
  assert.throws(() => x.readChat('c7', { beforeRef: 'm3' }), /not a message of that chat/)
  assert.throws(() => x.readChat('c7', { beforeRef: 'm424242' }), /No message/)
})

test('history: search pages past 300 with before', async () => {
  const { x: p, total } = outOfOrderChat()
  const x = await p
  const refs: string[] = []
  let before: string | undefined
  for (let pages = 0; pages < 20; pages++) {
    const page = x.search({ query: 'plan', limit: 100, beforeRef: before })
    refs.push(...page.map(m => m.ref))
    if (page.length < 100) break
    before = page.at(-1)!.ref
  }
  assert.equal(refs.length, total)
  assert.equal(new Set(refs).size, total)
  assert.equal(x.search({ query: "plan", limit: 5000 }).length, 300, 'still at most 300 per call')
})

test('history: messages with a file on this Mac say so; get_media needs the history helper and a downloaded file', async () => {
  const x = await h()
  const doc = x.readChat('Book Club').messages.find(m => m.ref === 'm6')!
  assert.equal(doc.file, true)
  assert.equal(x.readChat('Book Club').messages.find(m => m.ref === 'm4')!.file, undefined)
  await assert.rejects(x.media('m6'), (e: Error) => e instanceof HistoryError && e.message === MEDIA_NEEDS_HELPER, 'no helper: WhatsApp\'s folder is never opened by the bridge')
  await assert.rejects(x.media('m4'), /has no photo, video, voice note or document/)
  await assert.rejects(x.media('m999'), /No message/)
})

test('history: his own past intros (group intro, 30 Nov 2026): newest first, one per group, his follow-up within 3 minutes, never a plan, a one-to-one chat or someone else\'s', async () => {
  const x = new History({ source: chatStorageWithIntros(), workDir: join(tmp(), 'copy'), maxAgeMs: 0 })
  await x.refresh()
  const sent = (id: string) => id === 'I-511' // the assistant's own "Kai, please meet Lu" (its stanza id)
  assert.deepEqual(x.myIntros(5).map(i => i.chat)[0], 'Kai <> Lu', 'without the sent list it would look like his')
  const got = x.myIntros(5, 700, sent)
  assert.deepEqual(got.map(i => i.chat), ['Rhea <> Omar', 'Tom / Priya', 'Old one'], 'not the assistant\'s own, not a question asking for an intro')
  assert.equal(got[2]!.text, 'Hey Gus, connecting you with Ana. Her number is [number], mail [email]', 'no phone number, no email address')
  assert.equal(got[0]!.text, 'yo both! rhea meet omar, omar meet rhea\n\nrhea runs growth at Pebble. @someone over to you two 🙌', 'both messages, the mention number hidden, not the later "thanks folks"')
  assert.match(got[1]!.text, /^Hey folks,\n\nVery happy to make this intro\.\n\nTom, please meet Priya\.\n\nTom, please meet Priya again$/)
  assert.ok(!JSON.stringify(got).match(/\d{9,}/), 'no numbers')
  assert.equal(x.myIntros(1).length, 1, 'at most as many as asked')
  const long = x.myIntros(3, 30, sent)[1]!.text
  assert.ok(long.length <= 32 && long.endsWith(' …'), `cut to the limit at a word: ${long}`)
})

test('history: what reads as an intro', () => {
  for (const t of ['Jo, please meet Nia.', 'Hey Sam, connecting you with Lena', 'Very happy to make this intro.', 'really happy to be making this intro', 'I want to make this introduction.', 'yo both! rhea meet omar, omar meet rhea', 'Rhea meet Omar. Omar meet Rhea'])
    assert.ok(isIntro(t), t)
  for (const t of ["let's meet at 5", 'meet me at the gym', 'nice to meet you', 'intro call tomorrow?', 'Rhea, meet me at 5. Omar meet us there', 'can we meet sam tomorrow', 'can someone make an intro to Stripe?', 'connecting you to the call now'])
    assert.ok(!isIntro(t), t)
})

test('groups he already has with these people (group intro, 30 Nov 2026: a live run on his real chats made a second group with two people who already had one): small groups only, a private id found from his other chat of that name; the bridge refuses a new one unless he said so', async () => {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const now = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  const gm = db.prepare('INSERT INTO ZWAGROUPMEMBER VALUES (?,?,?,?,?)')
  chat.run(50, 1, 0, 0, 0, now - 100, '120363000000000501@g.us', 'x', 'Lena & Hugo', null)
  chat.run(51, 3, 0, 0, 0, now - 100, '888000333' + '@lid.status', 'x', 'Hugo', null) // how WhatsApp for Mac knows Hugo's private id
  chat.run(52, 1, 0, 0, 0, now - 50, '120363000000000502@g.us', 'x', 'Everyone', null)
  chat.run(53, 1, 0, 0, 0, now - 200, '120363000000000503@g.us', 'x', 'Lena + Ivy', null)
  let pk = 60
  gm.run(pk++, 50, null, null, '15550100002@s.whatsapp.net'); gm.run(pk++, 50, null, null, '888000333@lid')
  for (const j of ['15550100002@s.whatsapp.net', '888000333@lid', ...[1, 2, 3, 4, 5].map(n => `99900000${n}@lid`)]) gm.run(pk++, 52, null, null, j)
  gm.run(pk++, 53, null, null, '15550100002@s.whatsapp.net'); gm.run(pk++, 53, null, null, '999000009@lid')
  db.close()
  const x = new History({ source: src, workDir: join(tmp(), 'copy'), maxAgeMs: 0 })
  await x.refresh()
  assert.deepEqual(x.groupsWith(['c1', 'c7']), ['Lena & Hugo'], 'Hugo by his private id; not the big group, not the one with only Lena')
  assert.deepEqual(x.groupsWith(['c1', 'c2']), [], 'Felix is in none of them')
  assert.deepEqual(x.groupsWith(['c99']), [], 'an unknown chat: none')
  // a person his chats know only by phone, whom the group lists by private id: the linked phone's id finds it
  assert.deepEqual(x.groupsWith(['c1', 'c2']), [], 'Felix is in none of them')
  const db2 = new DatabaseSync(src)
  db2.exec('ALTER TABLE ZWAGROUPMEMBER ADD COLUMN ZISACTIVE INTEGER DEFAULT 1')
  db2.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(54, 1, 0, 0, 0, now - 20, '120363000000000504@g.us', 'x', 'Lena, Theo and me', null)
  db2.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(55, 0, 0, 0, 0, now - 20, '15550100070@s.whatsapp.net', 'x', 'Theo', null)
  db2.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(56, 1, 0, 0, 0, now - 10, '120363000000000505@g.us', 'x', 'Old trip', null)
  let pk2 = 90
  const add = (g: number, j: string, active = 1) => db2.prepare('INSERT INTO ZWAGROUPMEMBER (Z_PK, ZCHATSESSION, ZCONTACTNAME, ZFIRSTNAME, ZMEMBERJID, ZISACTIVE) VALUES (?,?,?,?,?,?)').run(pk2++, g, null, null, j, active)
  // his own rows (phone and private id) never count as one of the others: two people + him + two more still fits
  add(54, '15550100002@s.whatsapp.net'); add(54, '777000070@lid'); add(54, '15550100001@s.whatsapp.net'); add(54, '5550100999@lid'); add(54, '999000001@lid'); add(54, '999000002@lid')
  // a group he has left: never "write there"
  add(56, '15550100002@s.whatsapp.net'); add(56, '777000070@lid'); add(56, '15550100001@s.whatsapp.net', 0)
  // someone who left a group does not count as in it
  add(53, '777000070@lid', 0)
  db2.close()
  const y = new History({ source: src, workDir: join(tmp(), 'copy2'), maxAgeMs: 0 })
  await y.refresh()
  y.setSelf(() => ['15550100001@s.whatsapp.net', '5550100999@lid'])
  assert.deepEqual(y.groupsWith(['c1', 'c55']), [], 'Theo is known here only by phone; the group lists his private id')
  assert.deepEqual(y.groupsWith(['c1', 'c55'], new Map([['c55', ['777000070@lid']]])), ['Lena, Theo and me'], 'with his private id from the linked phone: found; not the group he left, not one Theo left')
  const { buildItems, renderPreview } = await import('../src/lib/drafts.ts')
  const item = (extra = {}) => [{ to: 'Lena <> Hugo', group: { name: 'Lena <> Hugo', members: ['Lena Ortiz', 'Hugo'], ...extra }, messages: ['hi both'] }]
  assert.throws(() => buildItems(item(), x, { groups: true }), /he already has a group with Lena Ortiz and Hugo: "Lena & Hugo"\. Tell him in one line and ask whether to write there or make a new group anyway; only on his "new group" put this up again with group\.new_anyway: true/)
  const anyway = buildItems(item({ new_anyway: true }), x, { groups: true })
  assert.equal(anyway[0]!.kind, 'group', 'his "new group": it goes up')
  // and his check says the other exists, so his yes knows (the session alone can't hide it by setting new_anyway)
  const p = renderPreview({ code: 'AB12', items: anyway, createdAt: 0 } as any)
  assert.match(p, /\nYou already have Lena & Hugo with them\. This makes another one\.\n/)
})
