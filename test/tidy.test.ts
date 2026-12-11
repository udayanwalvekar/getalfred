// Chat tidy-up (his "yes build it", 27 Nov 2026): quote-replies and forwards reach other people, so each is a send
// check and his one yes; files go the same way. Archive, mute and pin change only his own chat list: done at once,
// and the line he gets says exactly what changed. Stand-in WhatsApp; a made-up chat history.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { History } from '../src/lib/history.ts'
import { DEFAULTS, parseSwitch } from '../src/lib/features.ts'
import { TOOLS, toolsFor } from '../src/channel.ts'
import { APPLE, SELF_JID, makeChatStorage, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const yes = (sock: any, id: string) => sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, 'yes', { ts: Math.floor(Date.now() / 1000) + 2 })] })
const texts = (sock: any) => sock.toSelf().map((m: any) => m.content.text as string)
const off = (f: string) => ({ ...DEFAULTS, features: { ...DEFAULTS.features, [f]: false } })

test('quote-reply: he sees which message it answers; on his one yes the first bubble quotes it', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['Happy Diwali to you too!', 'see you soon'], reply_to: 'm3' }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.match(d.body.preview, /\*To Lena Ortiz\* \(2 messages\)\n_replying to their message "Happy Diwali!!"_/)
    assert.equal(sock.toOthers().length, 0, 'nothing before his yes')
    yes(sock, 'Y1')
    await until(() => sock.toOthers().length === 2)
    const [a, b] = sock.toOthers()
    assert.equal(a.opts?.quoted?.key?.id, 'IN-2', 'the first bubble quotes her message')
    assert.equal(a.opts.quoted.message.conversation, 'Happy Diwali!!')
    assert.equal(b.opts, undefined, 'only the first one quotes')
    assert.match(texts(sock).at(-1), /Sent to Lena Ortiz ✓/)
    // a quote must be a message of that same chat
    const bad = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['x'], reply_to: 'm8' }] })
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /not in chat/)
  } finally { await bridge.stop() }
})

test('a quote-reply to a deleted message or a system notice is refused in plain words, nothing shown; a location or a file someone sent can be replied to (0.6.0, port)', async () => {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  // m20: a message Lena deleted (WhatsApp keeps the row, with no words)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(20, 0, 14, 1, null, null, Date.now() / 1000 - APPLE - 30, '15550100002@s.whatsapp.net', null, 'DEL-1', null)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(21, 0, 5, 1, null, null, Date.now() / 1000 - APPLE - 20, '15550100002@s.whatsapp.net', null, 'LOC-1', null)
  db.close()
  const dir = tmp()
  const { bridge, sock, http } = await startBridge({ dir, history: new History({ source: src, workDir: join(dir, 'hc'), maxAgeMs: 0 }) })
  try {
    const before = texts(sock).length
    const gone = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['x'], reply_to: 'm20' }] })
    assert.equal(gone.status, 400)
    assert.match(gone.body.error, /m20 is a deleted message: it cannot be replied to/)
    assert.equal(texts(sock).length, before, 'he is shown nothing')
    const notice = await http('POST', '/drafts', { items: [{ to: 'Book Club', messages: ['x'], reply_to: 'm7' }] })
    assert.equal(notice.status, 400, 'a system notice in the group: refused too')
    // m21: a location she shared (no words, not a file): it can be replied to
    const place = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['see you there'], reply_to: 'm21' }] })
    assert.equal(place.status, 200, JSON.stringify(place.body))
    // m6: a document someone sent in the group
    const toFile = await http('POST', '/drafts', { items: [{ to: 'Book Club', messages: ['thanks for this'], reply_to: 'm6' }] })
    assert.equal(toFile.status, 200, JSON.stringify(toFile.body))
  } finally { await bridge.stop() }
})

test('forward: a text message goes to another chat as forwarded, on his one yes; the check says where it is from', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'c2', forward: 'm5' }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.match(d.body.preview, /\*Forward to Felix\*\n_from Book Club; it shows as forwarded_\n> We used a review agency for ORM, recommend\n\nSay \*yes\* to forward it\./)
    yes(sock, 'Y2')
    await until(() => sock.toOthers().length === 1)
    const f = sock.toOthers()[0]
    assert.equal(f.jid, '777000111@lid')
    assert.equal(f.content.forward.message.conversation, 'We used a review agency for ORM, recommend')
    assert.equal(f.content.forward.key.id, 'G-2')
    assert.match(texts(sock).at(-1), /Forwarded to Felix ✓/)
    const same = await http('POST', '/drafts', { items: [{ to: 'Book Club', forward: 'm5' }] })
    assert.match(same.body.error, /another chat/)
    // a document whose file WhatsApp on this Mac does not have is not forwarded as its caption or as nothing
    const doc = await http('POST', '/drafts', { items: [{ to: 'c2', forward: 'm6' }] })
    assert.match(doc.body.error, /is a document, and WhatsApp on this Mac does not have its file/)
    // a quote-reply never goes on a yes given before it was shown as a check
    await http('POST', '/self/send', { text: 'For Lena:\nHappy Diwali to you too!' })
    yes(sock, 'Y9')
    await tick(80)
    const claimed = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['Happy Diwali to you too!'], reply_to: 'm3' }] })
    assert.equal(claimed.body.sent, undefined, 'shown as a check, not sent on the earlier yes')
    assert.match(claimed.body.preview, /replying to their message/)
  } finally { await bridge.stop() }
})

test('a file for someone: he sees its name and size, it goes on his one yes; a file changed after he saw it does not go', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const dir = tmp()
    const path = join(dir, 'Trip plan.pdf')
    writeFileSync(path, Buffer.alloc(3000, 1))
    const d = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['here is the plan'] }, { to: 'Lena Ortiz', file: path, caption: 'v2' }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.match(d.body.preview, /1 message \+ 1 file/)
    assert.match(d.body.preview, /\*To Lena Ortiz\*\n> here is the plan\n\n\*To Lena Ortiz\*\n📎 Trip plan\.pdf \(3 KB\) · from \S+\n> v2/)
    yes(sock, 'Y3')
    await until(() => sock.toOthers().length === 2)
    const [m, f] = sock.toOthers()
    assert.equal(m.content.text, 'here is the plan', 'the message first, then the file')
    assert.equal(f.content.fileName, 'Trip plan.pdf')
    assert.equal(f.content.caption, 'v2')
    assert.equal(f.content.document.length, 3000)
    // changed after the check was shown: not sent, and he is told why
    const p2 = join(dir, 'photo.jpg')
    writeFileSync(p2, Buffer.alloc(500, 2))
    const d2 = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: p2 }] })
    assert.match(d2.body.preview, /\*To Lena Ortiz\* · a file\n📎 photo\.jpg \(1 KB\) · from \S+\n\nSay \*yes\* to send it\./)
    // swapped after he saw it (same size and time, then a link to something else): what he saw is what goes
    writeFileSync(join(dir, 'other.bin'), Buffer.alloc(500, 9))
    rmSync(p2); symlinkSync(join(dir, 'other.bin'), p2)
    yes(sock, 'Y4')
    await until(() => sock.toOthers().length === 3)
    assert.equal(sock.toOthers()[2].content.image[0], 2, 'the bytes he was shown, not the swapped file')
    // a hard link (a second name for, say, a login file) is refused; so is a relative path
    linkSync(join(dir, 'other.bin'), join(dir, 'innocent.pdf'))
    const hard = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: join(dir, 'innocent.pdf') }] })
    assert.equal(hard.status, 403)
    assert.equal((await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: 'Trip plan.pdf' }] })).status, 400)
    // the copy of his chat history is never a file to send
    mkdirSync(join(bridge.d.stateDir, 'history-copy'), { recursive: true })
    writeFileSync(join(bridge.d.stateDir, 'history-copy', 'x.pdf'), 'x')
    assert.equal((await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: join(bridge.d.stateDir, 'history-copy', 'x.pdf') }] })).status, 403)
    // at most 7 days ahead (the copy is kept a week)
    const far = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: path }], sendAt: new Date(Date.now() + 9 * 24 * 3600_000).toISOString() })
    assert.match(far.body.error, /at most 7 days ahead/)
    // the bridge's own files never go
    const state = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: join(bridge.d.stateDir, 'bridge.sqlite3') }] })
    assert.equal(state.status, 403)
    const none = await http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', file: join(dir, 'nope.pdf') }] })
    assert.match(none.body.error, /file not found/)
  } finally { await bridge.stop() }
})

test('archive, mute, pin: his own chat list, done at once with no check; the line says exactly what changed', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const a = await http('POST', '/chats/tidy', { chats: ['Book Club', 'Lena Ortiz'], action: 'archive' })
    assert.equal(a.status, 200, JSON.stringify(a.body))
    assert.deepEqual(sock.chatMods.map((m: any) => [m.jid, m.mod.archive]), [['120363000000001@g.us', true], ['15550100002@s.whatsapp.net', true]])
    assert.equal(sock.chatMods[1].mod.lastMessages[0].key.id, 'IN-2', 'archiving names the newest message, like WhatsApp does')
    assert.deepEqual(texts(sock), ['⚛️ 🛡 Done ✓ Archived: the group Book Club, Lena Ortiz. Only your own chat list changed; nobody is told.'])
    assert.equal(sock.toOthers().length, 0, 'nothing reached anyone')
    const before = Date.now()
    await http('POST', '/chats/tidy', { chats: ['c1'], action: 'mute', for: '1w' })
    const mute = sock.chatMods.at(-1).mod.mute
    assert.ok(mute >= before + 7 * 24 * 3600_000 - 1000 && mute <= Date.now() + 7 * 24 * 3600_000, 'muted until a week from now')
    assert.match(texts(sock).at(-1), /Muted Lena Ortiz for a week\./)
    await http('POST', '/chats/tidy', { chats: ['c1'], action: 'mute', for: 'always' })
    assert.equal(sock.chatMods.at(-1).mod.mute, -1)
    await http('POST', '/chats/tidy', { chats: ['c1'], action: 'unmute' })
    assert.equal(sock.chatMods.at(-1).mod.mute, null)
    await http('POST', '/chats/tidy', { chats: ['c1'], action: 'pin' })
    assert.deepEqual(sock.chatMods.at(-1).mod, { pin: true })
    assert.match(texts(sock).at(-1), /Pinned: Lena Ortiz\./)
    // a name that fits two chats changes nothing
    const n = sock.chatMods.length
    const two = await http('POST', '/chats/tidy', { chats: ['Lena Ortiz', 'Felix'], action: 'pin' })
    assert.equal(two.status, 400)
    assert.match(two.body.error, /nothing was changed/)
    assert.equal(sock.chatMods.length, n)
    assert.equal((await http('POST', '/chats/tidy', { chats: ['c1'], action: 'mute', for: '3 days' })).status, 400, 'only WhatsApp\'s own mute choices')
  } finally { await bridge.stop() }
})

test('the tidy-up switch: on by default; off = no tool, no route, no quote-replies or forwards; files stay with messaging people', async () => {
  assert.deepEqual(parseSwitch('turn off tidy your chats'), { feature: 'tidy', on: false })
  assert.deepEqual(parseSwitch('turn on archive, mute and pin'), { feature: 'tidy', on: true })
  assert.ok(toolsFor(DEFAULTS).some(t => t.name === 'tidy_chats'))
  assert.ok(!toolsFor(off('tidy')).some(t => t.name === 'tidy_chats'))
  assert.ok(!toolsFor(off('history')).some(t => t.name === 'tidy_chats'), 'it needs his chats')
  assert.ok(TOOLS.find(t => t.name === 'send_check')!.description.includes('file:'))
  const { bridge, sock, http } = await startBridge({ deps: { features: off('tidy') } })
  try {
    assert.equal((await http('POST', '/chats/tidy', { chats: ['c1'], action: 'pin' })).status, 403)
    const q = await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['x'], reply_to: 'm3' }] })
    assert.match(q.body.error, /switched off/)
    const f = await http('POST', '/drafts', { items: [{ to: 'c2', forward: 'm5' }] })
    assert.match(f.body.error, /switched off/)
    const dir = tmp(); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'a.txt'), 'hello')
    const file = await http('POST', '/drafts', { items: [{ to: 'c1', file: join(dir, 'a.txt') }] })
    assert.equal(file.status, 200, 'files are part of messaging people')
    assert.equal(sock.chatMods.length, 0)
  } finally { await bridge.stop() }
  // messaging people off: no files either
  const b = await startBridge({ deps: { features: off('sendChecks') } })
  try {
    assert.equal((await b.http('POST', '/drafts', { items: [{ to: 'c1', file: '/etc/hosts' }] })).status, 403)
  } finally { await b.bridge.stop() }
})
