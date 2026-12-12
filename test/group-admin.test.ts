// Group admin (12 Dec 2026): changing a group he is in, from his own assistant ("make them all admin", 2 Dec 2026),
// ported to Alfred on his yes. Each story is a whole conversation through the bridge: what he reads, what he says,
// and what WhatsApp was asked to do. The rule under all of it: nothing changes in a group without his one yes to
// exactly the change he was shown. (Names, numbers and groups are made up.)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { History } from '../src/lib/history.ts'
import { Store } from '../src/lib/store.ts'
import { buildItems } from '../src/lib/drafts.ts'
import { DEFAULTS, type KitSettings } from '../src/lib/features.ts'
import { toolsFor } from '../src/channel.ts'
import { APPLE, SELF_JID, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const BOOK_CLUB = '120363000000001@g.us' // "Book Club" in the test chats
const TRIP = '120363000000002@g.us' // "Trip Crew"
const LENA = '15550100002@s.whatsapp.net' // "Lena Ortiz": a chat of her own
const HUGO = '15550100003@s.whatsapp.net' // "Hugo"
const MAYA = '15550100010@s.whatsapp.net' // "Maya mobile"
const JONAS = '555000111@lid' // in Book Club, no chat of his own: "Jonas" is his saved name there
const INES = '555000222@lid' // in Book Club, known only by the name she set: "Ines"
const MIN = 60_000
const HOUR = 60 * MIN

function chatsFile(): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const t = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  chat.run(10, 0, 0, 0, 0, t - 500, MAYA, 'thanks for letting me know', 'Maya mobile', null)
  chat.run(12, 1, 0, 0, 0, t - 800, TRIP, 'who has the tickets', 'Trip Crew', null)
  chat.run(13, 0, 0, 0, 0, t - 1000, '15550100020@s.whatsapp.net', 'see you', 'Sam Lee', null)
  chat.run(14, 0, 0, 0, 0, t - 1100, '15550100021@s.whatsapp.net', 'ok', 'Sam Patel', null)
  chat.run(15, 0, 0, 0, 0, t - 1200, '777000444@lid', 'from work', 'Lena work', null)
  db.close()
  return src
}

async function stage(o: { dir?: string; features?: KitSettings } = {}) {
  let now = Date.now()
  const dir = o.dir ?? tmp()
  const b = await startBridge({ dir, now: () => now, history: new History({ source: chatsFile(), workDir: join(dir, 'hc'), maxAgeMs: 0 }), deps: { timings: FAST, bubbleGapMs: 0, ...(o.features ? { features: o.features } : {}) } as any })
  let n = 0
  const hisChat = () => b.sock.toSelf().map((s: any) => String(s.content.text).replace(/^⚛️ /, ''))
  const me = {
    says: async (text: string, q: { quoting?: RegExp; ts?: number } = {}) => {
      now += 2000
      const quoted = q.quoting ? b.sock.toSelf().filter((m: any) => q.quoting!.test(m.content.text)).at(-1) : undefined
      if (q.quoting) assert.ok(quoted, `nothing in his chat matches ${q.quoting}`)
      b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIM${++n}`, text, { ts: q.ts ?? Math.floor(now / 1000), quotedId: quoted?.id })] })
      await tick(60)
    },
    reads: hisChat,
    lastReads: () => hisChat().at(-1) ?? '',
    askedForYes: () => hisChat().filter(t => /^📤/.test(t) && /\bSay \*/.test(t)).length,
  }
  const call = async (method: string, path: string, body?: any) => {
    const r = await b.http(method, path, body)
    assert.equal(r.status, 200, `${method} ${path}: ${JSON.stringify(r.body)}`)
    return r.body
  }
  const assistant = {
    /** the session puts a change up for his yes (send_check) */
    putsUp: async (items: any[], more: any = {}) => { now += 1500; return await call('POST', '/drafts', { items, ...more }) as { code: string; preview: string; sent?: boolean } },
    triesToPutUp: async (items: any[], more: any = {}) => { now += 1500; return await b.http('POST', '/drafts', { items, ...more }) },
    replies: async (text: string) => { now += 1500; await call('POST', '/self/send', { text }) },
    pointsAt: async (ref: string) => { now += 1500; return await b.http('POST', '/drafts/show', { code: ref }) },
    results: async () => ((await call('GET', '/events?after=0&wait=0')).events as any[]).filter(e => e.kind === 'draft_result').map(e => String(e.payload.summary)),
  }
  const clock = { now: () => now, passes: async (ms: number) => { now += ms; await b.bridge.remindTick() } }
  /** Book Club as WhatsApp lists it: him, Jonas and Ines by private id, Lena by phone number */
  const bookClub = (x: { heIsAdmin?: boolean; admins?: string[]; restrict?: boolean; lenaBy?: string } = {}) => {
    b.sock.groupInfo.set(BOOK_CLUB, {
      subject: 'Book Club', restrict: x.restrict,
      participants: [{ id: SELF_JID, admin: x.heIsAdmin === false ? null : 'superadmin' },
        ...[JONAS, INES, x.lenaBy ?? LENA].map(id => ({ id, admin: x.admins?.includes(id) ? 'admin' : null }))],
    })
  }
  const adminsOf = () => b.sock.groupInfo.get(BOOK_CLUB)!.participants.filter((p: any) => p.admin === 'admin').map((p: any) => p.id).sort()
  const membersOf = (jid = BOOK_CLUB) => b.sock.groupInfo.get(jid)!.participants.map((p: any) => p.id)
  const reported = (re: RegExp) => until(() => re.test(me.lastReads()), 3000)
  return { b, me, assistant, clock, call, bookClub, adminsOf, membersOf, reported, end: () => b.bridge.stop() }
}

// ============================================================================================
// The ask itself: "make them all admin". One check, one yes, and he is told who it worked for.
// ============================================================================================

test('make admins: he reads who becomes admin where, says yes once, and is told it is done; nothing else is touched', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Lena Ortiz', 'Jonas', 'Ines'] } }])
    assert.equal(s.me.lastReads(), '📤 *Make admin in Book Club:* Lena Ortiz, Jonas, ~Ines\n\nSay *yes* to do it.')
    assert.deepEqual(s.b.sock.participantCalls, [], 'putting it up changes nothing')

    await s.me.says('yes')
    await s.reported(/admins in Book Club/)
    assert.equal(s.me.lastReads(), '📤 Made Lena Ortiz, Jonas, ~Ines admins in Book Club ✓')
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [LENA, JONAS, INES], action: 'promote' }])
    assert.deepEqual(s.adminsOf(), [INES, JONAS, LENA].sort())
    assert.equal(s.me.askedForYes(), 1, 'asked once')
    assert.deepEqual(s.b.sock.toOthers(), [], 'no message went to anyone')
    assert.deepEqual(s.b.sock.groupChanges, [], 'no rename, description or leave')
    assert.ok((await s.assistant.results()).some(r => /Made Lena Ortiz, Jonas, ~Ines admins in Book Club/.test(r)), 'the session hears the same line')

    await s.me.says('yes')
    await tick(100)
    assert.equal(s.b.sock.participantCalls.length, 1, 'a second yes changes nothing')
  } finally { await s.end() }
})

test('make admin: someone already an admin and someone not in the group are named with why; only the rest are asked of WhatsApp', async () => {
  const s = await stage()
  try {
    s.bookClub({ admins: [JONAS] })
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas', 'Hugo', 'Lena Ortiz'] } }])
    await s.me.says('yes')
    await s.reported(/Not made admin/)
    assert.equal(s.me.lastReads(), [
      '📤 Made Lena Ortiz an admin in Book Club ✓',
      '• Jonas: already an admin',
      '✗ Not made admin: Hugo (not in the group)',
    ].join('\n'))
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [LENA], action: 'promote' }])
  } finally { await s.end() }
})

test('a group that lists someone by private id only: the link\'s own mapping finds them (no "not in the group" by mistake)', async () => {
  const s = await stage()
  try {
    s.bookClub({ lenaBy: '777000333@lid' })
    s.b.sock.phoneToLid.set(LENA, '777000333@lid')
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Lena Ortiz'] } }])
    await s.me.says('yes')
    await s.reported(/admin in Book Club/)
    assert.equal(s.me.lastReads(), '📤 Made Lena Ortiz an admin in Book Club ✓')
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: ['777000333@lid'], action: 'promote' }])
  } finally { await s.end() }
})

test('he is not an admin of the group (new-user story G3): refused before he sees anything, in one line the session passes on', async () => {
  const s = await stage()
  try {
    s.bookClub({ heIsAdmin: false })
    const r = await s.assistant.triesToPutUp([{ to: 'Book Club', members: { add: ['Hugo'] }, admins: { add: ['Jonas'] } }])
    assert.equal(r.status, 400)
    assert.match(String(r.body.error), /he is not an admin of Book Club, so WhatsApp won't let him add people, change its admins \(an admin of Book Club can\)\. Nothing was put up: tell him that in one line/)
    assert.equal(s.me.askedForYes(), 0, 'never asked to approve what cannot work')
    // a group where anyone may add people: adding is fine for him, admins still are not
    s.b.sock.groupInfo.get(BOOK_CLUB)!.memberAddMode = true
    const add = await s.assistant.triesToPutUp([{ to: 'Book Club', members: { add: ['Hugo'] } }])
    assert.equal(add.status, 200, JSON.stringify(add.body))
    // the name and description, when the group lets only admins edit them
    s.b.sock.groupInfo.get(BOOK_CLUB)!.restrict = true
    const ren = await s.assistant.triesToPutUp([{ to: 'Book Club', rename: 'Book Club 2027' }])
    assert.match(String(ren.body.error), /won't let him rename it/)
    // leaving is always his to do
    const leave = await s.assistant.triesToPutUp([{ to: 'Book Club', leave: true }])
    assert.equal(leave.status, 200, JSON.stringify(leave.body))
    // not in the group any more
    s.b.sock.groupInfo.get(BOOK_CLUB)!.participants = s.b.sock.groupInfo.get(BOOK_CLUB)!.participants.filter((p: any) => p.id !== SELF_JID)
    const gone = await s.assistant.triesToPutUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    assert.match(String(gone.body.error), /he is not in Book Club \(any more\)/)
    assert.deepEqual(s.b.sock.participantCalls, [])
  } finally { await s.end() }
})

test('the group cannot be read when the check goes up: it goes up anyway, and his yes checks again', async () => {
  const s = await stage()
  try {
    s.bookClub({ heIsAdmin: false })
    s.b.sock.infoFails = true
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    s.b.sock.infoFails = false
    await s.me.says('yes')
    await s.reported(/NOT done/)
    assert.equal(s.me.lastReads(), "📤 ✗ NOT done: Make admin in Book Club: Jonas (you are not an admin of this group, so WhatsApp won't let you). I won't retry on my own.")
    assert.deepEqual(s.b.sock.participantCalls, [])
  } finally { await s.end() }
})

// ============================================================================================
// When WhatsApp says no, or does not answer
// ============================================================================================

test('add and remove: someone WhatsApp will not add (their privacy settings) is named, with how to reach them; the rest is done', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.participantRefused.set(HUGO, '403')
    await s.assistant.putsUp([{ to: 'Book Club', members: { add: ['Maya mobile', 'Hugo'], remove: ['Ines'] } }])
    assert.equal(s.me.lastReads(), '📤 *Group changes*\n• Add to Book Club: Maya mobile, Hugo\n• Remove from Book Club: ~Ines\n\nSay *yes* to do all of it.')
    await s.me.says('yes')
    await s.reported(/Removed/)
    assert.equal(s.me.lastReads(), [
      '📤 Added Maya mobile to Book Club ✓',
      "✗ Not added: Hugo (WhatsApp did not let me add them, usually their privacy settings; the group's invite link would reach them)",
      'Removed ~Ines from Book Club ✓',
    ].join('\n'))
    const ids = s.membersOf()
    assert.ok(ids.includes(MAYA) && !ids.includes(HUGO) && !ids.includes(INES))
    assert.equal(s.me.askedForYes(), 1)
    assert.deepEqual(s.b.sock.toOthers(), [], 'nothing was sent to Hugo by itself: the invite is a send check of its own')
  } finally { await s.end() }
})

test('WhatsApp makes the change but its answer is lost: the bridge reads the group again and says what is true', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.participantAnswerLost = true
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.me.says('yes')
    await s.reported(/admin in Book Club/)
    assert.equal(s.me.lastReads(), '📤 Made Jonas an admin in Book Club ✓')
    assert.equal(s.b.sock.participantCalls.length, 1, 'never retried')
  } finally { await s.end() }
})

test('a lost answer that did NOT make the change: he is told it may not have gone through, never "done"', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.participantAnswerLost = true
    s.b.sock.participantRefused.set(JONAS, '500') // the change itself did not happen; the answer saying so was lost
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.me.says('yes')
    await s.reported(/Not sure/)
    assert.equal(s.me.lastReads(), "📤 ? Not sure about Jonas: WhatsApp did not answer for them. Look in the group's info.", 'never "Nothing changed" next to "Not sure"')
    assert.equal(s.b.sock.participantCalls.length, 1, 'never retried')
  } finally { await s.end() }
})

test('a clear no from WhatsApp for the whole change: NOT done, in plain words, never retried', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.changeRefused = 403
    await s.assistant.putsUp([{ to: 'Book Club', rename: 'Book Club 2027' }])
    await s.me.says('yes')
    await s.reported(/NOT done/)
    assert.equal(s.me.lastReads(), "📤 ✗ NOT done: Rename Book Club to: Book Club 2027 (WhatsApp said no: you are not allowed to do that in this group). I won't retry on my own.")
    assert.deepEqual(s.b.sock.groupChanges, [])
  } finally { await s.end() }
})

test('the group cannot be read at all: nothing is changed, and he is told', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.infoFails = true
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.me.says('yes')
    await s.reported(/NOT done/)
    assert.match(s.me.lastReads(), /could not read the group, so nothing was changed/)
    assert.deepEqual(s.b.sock.participantCalls, [])
  } finally { await s.end() }
})

test('a rename whose answer is lost: the group is read again, and it says done only because the group has the new name', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.changeAnswerLost = true
    await s.assistant.putsUp([{ to: 'Book Club', rename: 'Book Club 2027' }])
    await s.me.says('yes')
    await s.reported(/Renamed/)
    assert.equal(s.me.lastReads(), '📤 Renamed Book Club ✓ New name:\n> Book Club 2027')
    assert.equal(s.b.sock.groupChanges.length, 1, 'never retried')
  } finally { await s.end() }
})

// ============================================================================================
// The other changes
// ============================================================================================

test('take admin away, rename and a new description: one check, one yes, each done once, in the order shown', async () => {
  const s = await stage()
  try {
    s.bookClub({ admins: [JONAS] })
    await s.assistant.putsUp([{ to: 'Book Club', admins: { remove: ['Jonas'] }, rename: 'Book Club 2027', description: 'One book a month.\nBe kind.' }])
    assert.equal(s.me.lastReads(), [
      '📤 *Group changes*',
      '• Remove admin in Book Club: Jonas (stays in the group)',
      '• Rename Book Club to:',
      '> Book Club 2027',
      '• New description for Book Club:',
      '> One book a month.',
      '> Be kind.',
      '',
      'Say *yes* to do all of it.',
    ].join('\n'))
    await s.me.says('yes')
    await s.reported(/description/)
    assert.equal(s.me.lastReads(), [
      '📤 Jonas is no longer an admin in Book Club ✓',
      'Renamed Book Club ✓ New name:',
      '> Book Club 2027',
      'Changed the description of Book Club ✓',
    ].join('\n'))
    assert.deepEqual(s.adminsOf(), [])
    assert.ok(s.membersOf().includes(JONAS), 'he stays in the group')
    assert.deepEqual(s.b.sock.groupChanges, [
      { jid: BOOK_CLUB, what: 'subject', value: 'Book Club 2027' },
      { jid: BOOK_CLUB, what: 'description', value: 'One book a month.\nBe kind.' },
    ])
  } finally { await s.end() }
})

test('leave a group: he is told what leaving means before his yes; "no" leaves nothing; "yes" leaves it once', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', leave: true }])
    assert.equal(s.me.lastReads(), '📤 *Leave the group Book Club*\n_You stop getting its messages. To come back, someone in it has to add you again._\n\nSay *yes* to leave it.')
    await s.me.says('no')
    await s.reported(/Dropped/)
    assert.equal(s.me.lastReads(), '📤 Dropped. Nothing was changed in Book Club.')
    assert.deepEqual(s.b.sock.groupChanges, [], 'no = nothing')
    await s.assistant.putsUp([{ to: 'Book Club', leave: true }])
    await s.me.says('yes')
    await s.reported(/Left/)
    assert.equal(s.me.lastReads(), '📤 Left the group Book Club ✓')
    assert.deepEqual(s.b.sock.groupChanges, [{ jid: BOOK_CLUB, what: 'leave' }])
  } finally { await s.end() }
})

test('a change nobody answers for six hours is let go, he is told once that it was not done, and a late yes does nothing', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.clock.passes(6 * HOUR + 10 * MIN)
    assert.equal(s.me.lastReads(), '📤 Not done, no yes in 6 hours: Make admin in Book Club: Jonas. Ask me again if you still want it.')
    await s.me.says('yes')
    await tick(150)
    assert.deepEqual(s.b.sock.participantCalls, [])
  } finally { await s.end() }
})

test('a change cut off by a restart: he is told it may or may not have been done, and it is never done again by itself', async () => {
  const dir = tmp()
  const st = new Store(join(dir, 'bridge.sqlite3'))
  st.insertDraft({ code: 'MCUT', status: 'sending', createdAt: Date.now(), previewAt: Date.now(), previewMsgId: 'P', approvedByMsgId: 'G',
    items: [{ kind: 'manage', to: 'Book Club', chatRef: 'c4', jid: BOOK_CLUB, name: 'Book Club', isGroup: true, action: 'promote', people: [{ name: 'Jonas', chatRef: `member:${JONAS}`, jid: JONAS }] }] })
  st.close()
  const s = await stage({ dir })
  try {
    assert.equal(s.b.bridge.store.getDraft('MCUT')!.status, 'partial')
    await until(() => s.me.reads().some(t => /cut off/.test(t)))
    assert.ok(s.me.reads().includes("📤 A change to Book Club was cut off by a restart, so I can't tell whether it was done. Look in the group's info before asking again. I won't retry on my own."))
    assert.deepEqual(s.b.sock.participantCalls, [])
  } finally { await s.end() }
})

// ============================================================================================
// His yes binds to exactly the change he was shown
// ============================================================================================

test('a corrected change replaces the waiting one: his yes does the one on his screen, and the one it replaced never happens', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const first = await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    const second = await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Ines'] } }])
    assert.equal(s.b.bridge.store.getDraft(first.code)!.status, 'superseded')
    await s.me.says('yes')
    await s.reported(/admin in Book Club/)
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [INES], action: 'promote' }], 'only the change on his screen')
    assert.equal(s.b.bridge.store.getDraft(second.code)!.status, 'sent')
    // the replaced one can't be brought back on that yes
    const again = await s.assistant.pointsAt(first.code)
    assert.equal(again.status, 409)
    assert.equal(s.b.sock.participantCalls.length, 1)
  } finally { await s.end() }
})

test('a yes typed before the corrected change reached him crosses it: nothing is done, and he is asked once more', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    const before = Math.floor(s.clock.now() / 1000) // he says yes to the first one...
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Ines'] } }]) // ...as a corrected one replaces it
    await s.me.says('yes', { ts: before })
    await s.reported(/crossed/)
    assert.equal(s.me.lastReads(), '📤 Your yes and the change to Book Club crossed on the way. Say *yes* once more to do it.')
    assert.deepEqual(s.b.sock.participantCalls, [], 'neither change was made')
  } finally { await s.end() }
})

test('a yes the bridge held (a question came after the check) is never used for a different change the session puts up next', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.assistant.replies('Should I rename it too?')
    await s.me.says('yes')
    await tick(100)
    assert.deepEqual(s.b.sock.participantCalls, [], 'held: it may answer the question')
    // the session reads his yes as "rename it too" and puts that up: a different change, so it waits for its own yes
    const r = await s.assistant.putsUp([{ to: 'Book Club', rename: 'Book Club 2027' }])
    assert.ok(!r.sent, 'not done on the held yes')
    assert.deepEqual(s.b.sock.participantCalls, [])
    assert.deepEqual(s.b.sock.groupChanges, [])
    assert.equal(s.me.lastReads(), '📤 *Rename Book Club to:*\n> Book Club 2027\n\nSay *yes* to do it.')
    // both wait now (a rename does not correct an admin change): a plain yes asks which, and his pick does only that
    await s.me.says('yes')
    await s.reported(/Which one/)
    assert.deepEqual(s.b.sock.participantCalls, [])
    await s.me.says('2')
    await s.reported(/Renamed/)
    assert.deepEqual(s.b.sock.groupChanges, [{ jid: BOOK_CLUB, what: 'subject', value: 'Book Club 2027' }])
    assert.deepEqual(s.b.sock.participantCalls, [], 'the admin change he never picked did not happen')
  } finally { await s.end() }
})

test('the held yes is used only for the very change he saw: the same change put up again goes on it, once', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.assistant.replies('Should I rename it too?')
    await s.me.says('yes')
    await tick(100)
    const r = await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    assert.equal(r.sent, true, 'the change he saw, on the yes he gave: no second ask')
    await s.reported(/admin in Book Club/)
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [JONAS], action: 'promote' }])
    assert.equal(s.me.askedForYes(), 1)
  } finally { await s.end() }
})

test('two groups waiting: a swipe-reply yes on one changes that group only', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.groupInfo.set(TRIP, { subject: 'Trip Crew', participants: [{ id: SELF_JID, admin: 'superadmin' }, { id: MAYA, admin: null }] })
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.assistant.putsUp([{ to: 'Trip Crew', admins: { add: ['Maya mobile'] } }])
    await s.me.says('yes', { quoting: /Make admin in Book Club/ })
    await s.reported(/admin in Book Club/)
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [JONAS], action: 'promote' }])
  } finally { await s.end() }
})

test('a group change and a message for the same group wait side by side: neither replaces the other', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const msg = await s.assistant.putsUp([{ to: 'Book Club', messages: ['welcome everyone'] }])
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    assert.equal(s.b.bridge.store.getDraft(msg.code)!.status, 'pending')
  } finally { await s.end() }
})

test('group changes that cannot work are refused before he sees anything, each with why', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const bad = async (items: any[], more: any = {}) => {
      const r = await s.assistant.triesToPutUp(items, more)
      assert.equal(r.status, 400, JSON.stringify(r.body))
      return String(r.body.error)
    }
    assert.match(await bad([{ to: 'Lena Ortiz', admins: { add: ['Hugo'] } }]), /is not a group/)
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['Nobody Here'] } }]), /nobody in Book Club is shown as "Nobody Here"/)
    // group changes from a Claude chat on the Mac (Terminal or the Claude app) never get this far: buildItems without manage
    assert.throws(() => buildItems([{ to: 'Book Club', leave: true }], new History({ source: chatsFile(), workDir: join(tmp(), 'hc'), maxAgeMs: 0 })), /put up only from his WhatsApp/)
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['Trip Crew'] } }]), /is a group, not a person/)
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['me'] } }]), /his own chat/)
    assert.match(await bad([{ to: 'Book Club', members: { add: ['Jonas'] } }]), /No chat named exactly "Jonas"/, 'someone added must have a chat of their own')
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['Jonas'] }, messages: ['hi'] }]), /an item of its own/)
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['Jonas'] } }], { sendAt: new Date(s.clock.now() + HOUR).toISOString() }), /on his yes, not at a set time/)
    assert.match(await bad([{ to: 'Book Club', rename: 'Book Club' }]), /already called/)
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['Jonas'], remove: ['Jonas'] } }]), /add and remove the same person/)
    assert.match(await bad([{ to: 'Book Club', leave: false }]), /leave must be true/)
    assert.match(await bad([{ to: 'Book Club', admins: ['Jonas'] }]), /must look like \{add/)
    assert.match(await bad([{ to: 'X', group: { name: 'X', members: ['Hugo'] }, admins: { add: ['Hugo'] } }]), /a group that already exists/)
    // mixed with a message, it would leave before the "bye" he read first
    assert.match(await bad([{ to: 'Book Club', leave: true }, { to: 'Book Club', messages: ['Bye all'] }]), /group changes go in a send check of their own/)
    assert.equal(s.me.askedForYes(), 0, 'nothing was put in front of him')
    assert.deepEqual(s.b.sock.participantCalls, [])
  } finally { await s.end() }
})

test('a group change from one of his Claude chats is refused: it is put up only from his WhatsApp', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const r = await s.b.http('POST', '/terminal/phone', { items: [{ to: 'Book Club', admins: { add: ['Jonas'] } }], session: 'test' })
    assert.equal(r.status, 400, JSON.stringify(r.body))
    assert.match(String(r.body.error), /put up only from his WhatsApp/)
    assert.equal(s.me.askedForYes(), 0)
  } finally { await s.end() }
})

// ============================================================================================
// The invite link: read only. Giving it to anyone is a send check like any other words.
// ============================================================================================

test('the invite link of a group: read only, nothing changes and nobody is told; not an admin = said plainly', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const r = await s.b.http('GET', '/groups/invite?chat=Book%20Club')
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.deepEqual(r.body, { group: 'Book Club', link: 'https://chat.whatsapp.com/AbCdEf123456' })
    assert.deepEqual(s.b.sock.sent, [], 'nothing sent anywhere, not even to him')
    const person = await s.b.http('GET', '/groups/invite?chat=Lena%20Ortiz')
    assert.equal(person.status, 400)
    assert.match(String(person.body.error), /is not a group/)
    s.b.sock.inviteCode = null
    const no = await s.b.http('GET', '/groups/invite?chat=Book%20Club')
    assert.match(String(no.body.error), /only an admin of Book Club/)
    // giving it to someone is an ordinary check: the link goes on his yes, to exactly that person
    s.b.sock.inviteCode = 'AbCdEf123456'
    await s.assistant.putsUp([{ to: 'Hugo', messages: ['Join us in Book Club: https://chat.whatsapp.com/AbCdEf123456'] }])
    assert.deepEqual(s.b.sock.toOthers(), [])
    await s.me.says('yes')
    await s.reported(/Sent to Hugo/)
    assert.deepEqual(s.b.sock.toOthers().map((m: any) => [m.jid, m.content.text]), [[HUGO, 'Join us in Book Club: https://chat.whatsapp.com/AbCdEf123456']])
  } finally { await s.end() }
})

test('message people switched off: no invite link route and no tool for it; on, the session has it and send_check describes group changes', async () => {
  const s = await stage({ features: { ...DEFAULTS, features: { ...DEFAULTS.features, sendChecks: false } } })
  try {
    s.bookClub()
    const r = await s.b.http('GET', '/groups/invite?chat=Book%20Club')
    assert.equal(r.status, 403)
    assert.match(String(r.body.error), /group admin is switched off/)
  } finally { await s.end() }
  const off = toolsFor({ ...DEFAULTS, features: { ...DEFAULTS.features, sendChecks: false } }).map(t => t.name)
  assert.ok(!off.includes('group_invite_link') && !off.includes('send_check'))
  const on = toolsFor(DEFAULTS)
  assert.ok(on.some(t => t.name === 'group_invite_link'))
  const check = on.find(t => t.name === 'send_check')!
  assert.match(check.description, /A CHANGE TO A GROUP that exists/)
  for (const k of ['admins', 'members', 'rename', 'description', 'leave']) assert.ok(k in (check.inputSchema as any).properties.items.items.properties, k)
  // with group intro off, the group-change part stays (it is not group intro)
  const noIntro = toolsFor({ ...DEFAULTS, features: { ...DEFAULTS.features, groupIntro: false } }).find(t => t.name === 'send_check')!
  assert.match(noIntro.description, /A CHANGE TO A GROUP that exists/)
  assert.ok('admins' in (noIntro.inputSchema as any).properties.items.items.properties)
})

// ============================================================================================
// Found by the fresh review (12 Dec 2026), and the new-user stories (G3, G4, G6)
// ============================================================================================

test('a new name is shown and set exactly as written: nothing stripped, nothing cut', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const name = 'Book_Club *2027* ~old~'
    await s.assistant.putsUp([{ to: 'Book Club', rename: name }])
    assert.equal(s.me.lastReads(), `📤 *Rename Book Club to:*\n> ${name}\n\nSay *yes* to do it.`)
    await s.me.says('yes')
    await s.reported(/Renamed/)
    assert.equal(s.me.lastReads(), `📤 Renamed Book Club ✓ New name:\n> ${name}`)
    assert.deepEqual(s.b.sock.groupChanges, [{ jid: BOOK_CLUB, what: 'subject', value: name }])
  } finally { await s.end() }
})

test('two different changes to one group wait side by side (they add up): a plain yes asks which one, and "2" does only the second', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const first = await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.assistant.putsUp([{ to: 'Book Club', members: { remove: ['Ines'] } }])
    assert.equal(s.b.bridge.store.getDraft(first.code)!.status, 'pending', 'the first one was not silently dropped')
    await s.me.says('yes')
    await s.reported(/Which one/)
    assert.match(s.me.lastReads(), /^📤 Which one do I do\?\n\*1\* Make admin in Book Club: Jonas\n\*2\* Remove from Book Club: ~Ines\n/)
    assert.deepEqual(s.b.sock.participantCalls, [])
    await s.me.says('2')
    await s.reported(/Removed/)
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [INES], action: 'remove' }])
  } finally { await s.end() }
})

test('leaving is always done last, also when it comes first in the check', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', leave: true }, { to: 'Book Club', rename: 'Book Club 2027' }])
    assert.match(s.me.lastReads(), /• Rename Book Club to:\n> Book Club 2027\n• Leave the group Book Club\n/)
    await s.me.says('yes')
    await s.reported(/Left/)
    assert.deepEqual(s.b.sock.groupChanges.map((c: any) => c.what), ['subject', 'leave'])
  } finally { await s.end() }
})

test('the same person under two chats (phone and private id) is changed once', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.lidToPhone.set('777000444@lid', LENA) // "Lena work": her private-id chat
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Lena Ortiz', 'Lena work'] } }])
    await s.me.says('yes')
    await s.reported(/admin in Book Club/)
    assert.deepEqual(s.b.sock.participantCalls, [{ jid: BOOK_CLUB, participants: [LENA], action: 'promote' }])
    assert.equal(s.me.lastReads(), '📤 Made Lena Ortiz an admin in Book Club ✓')
  } finally { await s.end() }
})

test('WhatsApp answers under another id than the one asked: a privacy refusal is still named, with why', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.participantRefused.set(HUGO, '403')
    s.b.sock.answerAs.set(HUGO, '999000111@lid')
    await s.assistant.putsUp([{ to: 'Book Club', members: { add: ['Hugo'] } }])
    await s.me.says('yes')
    await s.reported(/Not added/)
    assert.match(s.me.lastReads(), /✗ Not added: Hugo \(WhatsApp did not let me add them, usually their privacy settings; the group's invite link would reach them\)/)
  } finally { await s.end() }
})

test('"already in the group" from WhatsApp (409) is a neutral line, not a failure', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.sock.participantRefused.set(HUGO, '409')
    await s.assistant.putsUp([{ to: 'Book Club', members: { add: ['Hugo'] } }])
    await s.me.says('yes')
    await s.reported(/Hugo/)
    assert.equal(s.me.lastReads(), '📤 Nothing changed in Book Club.\n• Hugo: already in the group')
  } finally { await s.end() }
})

test('a group that approves new members (story G6): an add by someone who is not its admin is a request, never "added"', async () => {
  const s = await stage()
  try {
    s.bookClub({ heIsAdmin: false })
    const g = s.b.sock.groupInfo.get(BOOK_CLUB)!
    g.memberAddMode = true
    g.joinApprovalMode = true
    await s.assistant.putsUp([{ to: 'Book Club', members: { add: ['Hugo'] } }])
    await s.me.says('yes')
    await s.reported(/Hugo/)
    assert.equal(s.me.lastReads(), '📤 Nothing changed in Book Club.\n• Hugo: the group approves new members, so WhatsApp asked its admins to let them in')
    assert.ok(!s.membersOf().includes(HUGO))
  } finally { await s.end() }
})

test('WhatsApp takes longer than the bridge waits and the change still lands later: "not sure", never "nothing changed", never retried', async () => {
  const s = await stage()
  try {
    s.bookClub()
    s.b.bridge.sendTimeoutMs = 40
    s.b.sock.participantDelayMs = 300
    await s.assistant.putsUp([{ to: 'Book Club', admins: { add: ['Jonas'] } }])
    await s.me.says('yes')
    await s.reported(/Not sure/)
    assert.equal(s.me.lastReads(), "📤 ? Not sure about Jonas: WhatsApp did not answer for them. Look in the group's info.")
    await until(() => s.adminsOf().includes(JONAS), 2000)
    assert.deepEqual(s.adminsOf(), [JONAS], 'it did land later: so "nothing changed" would have been false')
    assert.equal(s.b.sock.participantCalls.length, 1, 'never retried')
  } finally { await s.end() }
})

test('leaving when the answer is lost and the group can no longer be read: "not sure", never "left"', async () => {
  const s = await stage()
  try {
    s.bookClub()
    await s.assistant.putsUp([{ to: 'Book Club', leave: true }])
    s.b.sock.changeAnswerLost = true
    s.b.sock.afterChange = () => { s.b.sock.infoFails = true }
    await s.me.says('yes')
    await s.reported(/Not sure/)
    assert.equal(s.me.lastReads(), '📤 ? Not sure this went through: Leave the group Book Club. WhatsApp did not answer clearly; look in the group before asking again.')
  } finally { await s.end() }
})

test('a yes the bridge held (it may answer a question) never leaves a group: the leave is shown again for its own yes', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const r = await s.assistant.putsUp([{ to: 'Book Club', leave: true }])
    await s.assistant.replies('Should I mute it instead?')
    await s.me.says('yes')
    await tick(100)
    const again = await s.assistant.pointsAt(r.code) // the session reads his yes as about the leave
    assert.equal(again.status, 200)
    assert.ok(!again.body.sent, 'not done on the held yes')
    assert.deepEqual(s.b.sock.groupChanges, [])
    assert.equal(s.me.askedForYes(), 2, 'shown again')
    await s.me.says('yes')
    await s.reported(/Left/)
    assert.deepEqual(s.b.sock.groupChanges, [{ jid: BOOK_CLUB, what: 'leave' }])
  } finally { await s.end() }
})

test('a name that is two people or nobody exactly (story G4): the closest names, numbered, and nothing is put up', async () => {
  const s = await stage()
  try {
    s.bookClub()
    const bad = async (items: any[]) => {
      const r = await s.assistant.triesToPutUp(items)
      assert.equal(r.status, 400, JSON.stringify(r.body))
      return String(r.body.error)
    }
    assert.match(await bad([{ to: 'Book Club', members: { add: ['Felix'] } }]), /"Felix" is more than one person: the closest are 1\. Felix \(c2\), 2\. Felix \(c3\)\. Ask him which one in one line, numbered/)
    assert.match(await bad([{ to: 'Book Club', members: { add: ['Sam'] } }]), /nobody is called exactly "Sam": the closest are 1\. Sam Lee \(c13\), 2\. Sam Patel \(c14\)\./)
    assert.match(await bad([{ to: 'Book Club', admins: { add: ['Jo'] } }]), /nobody is called exactly "Jo", and nobody in Book Club is shown as "Jo": the closest are 1\. Jonas\./)
    assert.equal(s.me.askedForYes(), 0)
  } finally { await s.end() }
})
