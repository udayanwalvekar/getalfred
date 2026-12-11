import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { Bridge } from '../src/bridge.ts'
import { APPLE } from './helpers.ts'
import { FakeSock, SELF_JID, SELF_LID_JID, selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

test('http: loopback host + token required', async () => {
  const { bridge, http, port } = await startBridge()
  try {
    assert.equal((await http('GET', '/health', undefined, { authorization: 'Bearer nope' })).status, 401)
    // DNS-rebinding guard: a browser page on another host must be refused.
    const rebind = await new Promise<number>(res => {
      request({ host: '127.0.0.1', port, path: '/health', headers: { host: 'evil.example', authorization: 'Bearer test-token' } },
        r => { r.resume(); res(r.statusCode!) }).end()
    })
    assert.equal(rebind, 400)
    const h = await http('GET', '/health')
    assert.equal(h.status, 200)
    assert.equal(h.body.status, 'connected')
    assert.equal(h.body.linked, true)
  } finally { await bridge.stop() }
})

test('inbound: his self-chat message is queued once; everything else ignored', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const m = selfMsg('IN1', 'what time is my train?')
    sock.emit('messages.upsert', { type: 'notify', messages: [m] })
    sock.emit('messages.upsert', { type: 'append', messages: [m] }) // WhatsApp delivers twice
    sock.emit('messages.upsert', { type: 'notify', messages: [
      selfMsg('X1', 'hi', { jid: '15550100002@s.whatsapp.net', fromMe: false }),
      selfMsg('X2', 'my msg to someone', { jid: '15550100002@s.whatsapp.net' }),
      selfMsg('X3', 'group', { jid: '120363@g.us', fromMe: false }),
      selfMsg('X4', 'history noise', { fromMe: false }),
      selfMsg('X5', 'months old', { ts: Math.floor(Date.now() / 1000) - 7 * 3600 }),
    ] })
    await tick(20)
    const r = await http('GET', '/events?after=0&wait=0')
    assert.deepEqual(r.body.events.map((e: any) => [e.kind, e.payload.text]), [['message', 'what time is my train?']])
    assert.ok(sock.sent.some(s => s.content.react?.text === '👀' && s.content.react.key.id === 'IN1'), 'ack reaction')
  } finally { await bridge.stop() }
})

test('long-poll wakes when a message arrives', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const p = http('GET', '/events?after=0&wait=10')
    await tick(50)
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('IN2', 'hello?')] })
    const t0 = Date.now()
    const r = await p
    assert.ok(Date.now() - t0 < 2000)
    assert.equal(r.body.events[0].payload.text, 'hello?')
  } finally { await bridge.stop() }
})

test('our own replies are never read back as his, even after a restart', async () => {
  const dir = tmp()
  const a = await startBridge({ dir })
  const ids = (await a.http('POST', '/self/send', { text: 'here is your answer' })).body.ids
  await a.bridge.stop()
  const b = await startBridge({ dir })
  try {
    // WhatsApp echoes our sent message back to us as fromMe in the self chat
    b.sock.emit('messages.upsert', { type: 'append', messages: [selfMsg(ids[0], 'here is your answer')] })
    await tick(20)
    assert.deepEqual((await b.http('GET', '/events?after=0&wait=0')).body.events, [])
  } finally { await b.bridge.stop() }
})

test('self replies: formatted, prefixed, chunked, only first chunk quotes', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Q1', 'question')] })
    await tick(10)
    const long = '**Answer** here\n\n' + Array.from({ length: 700 }, (_, i) => `word${i}`).join(' ')
    const r = await http('POST', '/self/send', { text: long, replyTo: 'Q1' })
    assert.equal(r.status, 200)
    const out = sock.toSelf()
    assert.ok(out.length >= 2)
    assert.ok(out.every(o => o.content.text.startsWith('⚛️ ') && o.content.text.length <= 4000))
    assert.ok(out[0]!.content.text.startsWith('⚛️ *Answer* here'))
    assert.equal(out[0]!.opts?.quoted?.key?.id, 'Q1')
    assert.ok(out.slice(1).every(o => !o.opts?.quoted))
    assert.equal(r.body.ids.length, out.length)
  } finally { await bridge.stop() }
})

test('sends are strictly one at a time', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    sock.delayMs = 30
    await Promise.all([1, 2, 3, 4].map(i => http('POST', '/self/send', { text: `m${i}` })))
    assert.equal(sock.maxInFlight, 1)
  } finally { await bridge.stop() }
})

test('end to end: the session puts words up → he sees them → his "go" → exact text to the right person → result for the session', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const d = await http('POST', '/drafts', { items: [
      { to: 'Lena Ortiz', messages: ['Happy Diwali to you and your family ✨'] },
      { to: 'Book Club', react: { message: 'm5', emoji: '👍' } },
    ] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.equal(sock.toOthers().length, 0, 'nothing sent when the words go up')
    const preview = sock.toSelf().at(-1)!
    assert.ok(preview.content.text.startsWith('⚛️ 📤 *1 message + 1 reaction*'), 'the bridge\'s send mark + WhatsApp bold, not italics')
    assert.match(preview.content.text, /\n\*To Lena Ortiz\*\n> Happy Diwali to you and your family ✨\n/)
    assert.ok(!preview.content.text.includes(d.body.code), 'the ref is for the tools, not for him')

    // Claude cannot approve: there is no HTTP route that sends to others.
    for (const p of ['/send', '/drafts/approve', '/drafts/send']) assert.equal((await http('POST', p, { code: d.body.code })).status, 404)

    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('GO', 'go', { ts: later() })] })
    await tick(50)
    const others = sock.sent.filter(s => s.jid !== SELF_JID)
    assert.deepEqual(others.map(o => [o.jid, o.content.text ?? o.content.react?.text]), [
      ['15550100002@s.whatsapp.net', 'Happy Diwali to you and your family ✨'],
      ['120363000000001@g.us', '👍'],
    ])
    assert.ok(!others[0]!.content.text.startsWith('⚛️'), 'other people never get the bot prefix')
    assert.equal(others[1]!.content.react.key.participant, '555000222@lid')
    const ev = (await http('GET', '/events?after=0&wait=0')).body.events
    assert.ok(!ev.some((e: any) => e.kind === 'message'), 'his "go" is not passed to Claude as chat')
    const res = ev.find((e: any) => e.kind === 'draft_result')
    assert.match(res.payload.summary, /^📤 Done ✓\n✓ sent to Lena Ortiz\n✓ 👍 for the group Book Club\n\(The bridge has told him exactly this/)
    assert.equal(sock.toSelf().at(-1)!.content.text, '⚛️ 📤 Done ✓\n✓ sent to Lena Ortiz\n✓ 👍 for the group Book Club')
    // a second "go" sends nothing more
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('GO2', 'go', { ts: later(), quotedId: sock.toSelf().find(s => s.content.text.includes('📤 *1 message'))!.id })] })
    await tick(30)
    assert.equal(sock.sent.filter(s => s.jid !== SELF_JID).length, 2)
    assert.equal((await http('GET', `/drafts?code=${d.body.code}`)).body.status, 'sent')
  } finally { await bridge.stop() }
})

test('mark read end to end: he is shown it, nothing marked until his "go", then receipts + badge sync for that chat only', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'Book Club', read: true }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    assert.match(sock.toSelf().at(-1)!.content.text, /^⚛️ 📤 \*Mark 1 chat read\*\n• the group Book Club · 3 unread\n/)
    assert.equal(sock.reads.length + sock.chatMods.length, 0, 'nothing marked before his yes')
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('GO', 'go', { ts: later() })] })
    await until(() => sock.chatMods.length > 0 && bridge.store.pendingDrafts().length === 0 && /Marked read ✓/.test(sock.toSelf().at(-1)!.content.text))
    assert.deepEqual(sock.reads.map(r => r.keys.map((k: any) => k.id)), [['G-3', 'G-2', 'G-1']])
    assert.equal(sock.reads[0]!.keys[0].participant, '555000222@lid')
    assert.equal(sock.chatMods.length, 1)
    assert.equal(sock.chatMods[0]!.jid, '120363000000001@g.us')
    assert.equal(sock.chatMods[0]!.mod.markRead, true)
    assert.equal(sock.chatMods[0]!.mod.lastMessages[0].key.id, 'G-3')
    assert.equal(sock.toOthers().length, 0, 'no message to anyone')
    const ev = (await http('GET', '/events?after=0&wait=0')).body.events
    assert.match(ev.find((e: any) => e.kind === 'draft_result').payload.summary, /^📤 Marked read ✓: the group Book Club\n/)
    assert.deepEqual((await http('GET', `/drafts?code=${d.body.code}`)).body.receipts.map((r: any) => r.status), ['read'])
  } finally { await bridge.stop() }
})

test('mark read: a message that lands after he was shown it is not marked; receipts only, he is told', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'Book Club', read: true }] })
    assert.equal(d.status, 200, JSON.stringify(d.body))
    const db = new DatabaseSync((bridge.d.history as any).src)
    db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(99, 0, 0, 4, 1, null, Date.now() / 1000 - APPLE, '120363000000001@g.us', null, 'G-NEW', 'new one')
    db.close()
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('GO', 'go', { ts: later() })] })
    await until(() => /may still show unread/.test(sock.toSelf().at(-1)!.content.text))
    assert.deepEqual(sock.reads.map(r => r.keys.map((k: any) => k.id)), [['G-3', 'G-2', 'G-1']], 'G-NEW gets no receipt')
    assert.equal(sock.chatMods.length, 0, 'chat not marked read as a whole')
    assert.equal(sock.toSelf().at(-1)!.content.text, '⚛️ 📤 Marked read ✓: the group Book Club\n(the group Book Club may still show unread on your phone: newer messages came in.)')
    const r = (await http('GET', `/drafts?code=${d.body.code}`)).body.receipts[0]
    assert.equal(r.status, 'read')
    assert.match(r.error, /newer messages arrived/)
  } finally { await bridge.stop() }
})

test('a plain "yes" after the session asked him something else does not send by itself: the session is told, and pointing at the waiting message sends it on that same yes', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    await http('POST', '/self/send', { text: 'Also, want me to check Felix?' })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('Y', 'yes', { ts: later() })] })
    await tick(30)
    assert.equal(sock.toOthers().length, 0)
    const ev = (await http('GET', '/events?after=0&wait=0')).body.events
    assert.equal(ev.at(-1).payload.text, 'yes')
    assert.match(ev.at(-1).payload.notes[0], /It was NOT sent: you asked him a question after it was shown/)
    const pending = (await http('GET', '/drafts/pending')).body
    assert.equal(pending.code, d.body.code)
    assert.equal(pending.isLastMessage, true, 'a channel started before 26 Nov 2026 must not be told "his bare go no longer applies"')
    assert.match(pending.hint, /still waiting for his yes, NOT sent: To Lena Ortiz: "hi"/)
    // no yes from him at all: showing it again only shows it again
    const other = await startBridge()
    try {
      const o = await other.http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
      assert.ok(!(await other.http('POST', '/drafts/show', { code: o.body.code })).body.sent)
      assert.equal(other.sock.toOthers().length, 0)
    } finally { await other.bridge.stop() }
    const shown = await http('POST', '/drafts/show', { code: d.body.code })
    assert.equal(shown.body.sent, true, 'the session says his yes was about the message: it goes, he is not asked again')
    assert.equal(sock.toOthers().length, 1)
    assert.equal(sock.toSelf().filter(s => /Say \*yes\*/.test(s.content.text)).length, 1, 'shown once')
  } finally { await bridge.stop() }
})

test('draft errors come back as 400 with every problem listed', async () => {
  const { bridge, http } = await startBridge()
  try {
    const r = await http('POST', '/drafts', { items: [{ to: 'Felix', messages: ['x'] }, { to: 'Nobody', messages: ['y'] }] })
    assert.equal(r.status, 400)
    assert.match(r.body.error, /matches 2 chats[\s\S]*No chat named exactly "Nobody"/)
  } finally { await bridge.stop() }
})

test('voice notes are transcribed and images saved before Claude sees them', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [
      selfMsg('V1', '', { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus' } } }),
      selfMsg('I1', '', { message: { imageMessage: { caption: 'what is this?', mimetype: 'image/jpeg' } } }),
    ] })
    await tick(50)
    const ev = (await http('GET', '/events?after=0&wait=0')).body.events.map((e: any) => e.payload)
    assert.equal(ev[0].transcript, 'kal ka plan confirm karo')
    assert.match(ev[0].attachmentPath, /ptt_V1\.ogg$/)
    assert.match(ev[1].imagePath, /image_I1\.jpg$/)
    assert.equal(ev[1].text, 'what is this?')
  } finally { await bridge.stop() }
})

test('logged out from the phone: stop reconnecting, report it (no endless reconnect loop)', async () => {
  let made = 0
  const sock = new FakeSock()
  const b = new Bridge({ stateDir: tmp(), port: 0, token: 't', makeSocket: async () => { made++; return sock }, history: null })
  await b.connect()
  sock.emit('connection.update', { connection: 'open' })
  sock.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } })
  await tick(1200)
  assert.equal(made, 1)
  assert.equal(b.status, 'logged_out')
  assert.ok(b.store.getMeta('logged_out_at'))
  await b.stop()
})

test('ordinary disconnects reconnect with growing backoff', async () => {
  let made = 0
  const socks: FakeSock[] = []
  const b = new Bridge({ stateDir: tmp(), port: 0, token: 't', makeSocket: async () => { made++; const s = new FakeSock(); socks.push(s); return s }, history: null })
  await b.connect()
  socks[0]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } })
  await tick(1100)
  assert.equal(made, 2)
  socks[1]!.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 408 } } } })
  await tick(1100)
  assert.equal(made, 2, 'second wait is 2s, not 1s')
  await tick(1000)
  assert.equal(made, 3)
  socks[2]!.emit('connection.update', { connection: 'open' })
  assert.equal(b.status, 'connected')
  await b.stop()
})

test('history endpoints return refs, not phone numbers', async () => {
  const { bridge, http } = await startBridge()
  try {
    const s = await http('GET', '/history/search?query=diwali')
    assert.equal(s.status, 200)
    assert.ok(!JSON.stringify(s.body).match(/\d{9,}/))
    assert.equal((await http('GET', '/history/read?chat=Felix')).status, 400)
    const read = await http('GET', '/history/read?chat=c1')
    assert.equal(read.status, 200)
    assert.deepEqual(read.body.chat, { ref: 'c1', name: 'Lena Ortiz', isGroup: false })
    assert.ok(!JSON.stringify(read.body).match(/\d{9,}/), 'the chat\'s phone number stays out of read_chat')
    assert.equal(read.body.more, false)
    const media = await http('GET', '/history/media?message=m6')
    assert.equal(media.status, 400)
    assert.match(media.body.error, /history helper/)
    assert.equal((await http('GET', '/history/waiting')).body[0].name, 'Lena Ortiz')
  } finally { await bridge.stop() }
})

test('sending files: refuses bridge secrets', async () => {
  const { bridge, http, dir } = await startBridge()
  try {
    const r = await http('POST', '/self/file', { path: `${dir}/bridge.sqlite3` })
    assert.equal(r.status, 403)
    assert.equal((await http('POST', '/self/file', { path: '/nope/x.pdf' })).status, 404)
  } finally { await bridge.stop() }
})


function later() { return Math.floor(Date.now() / 1000) + 2 }

test('the phone-number form of his self chat works through the bridge too', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('PH1', 'via phone jid', { jid: SELF_JID })] })
    await tick(20)
    assert.equal((await http('GET', '/events?after=0&wait=0')).body.events[0].payload.text, 'via phone jid')
    void SELF_LID_JID
  } finally { await bridge.stop() }
})

test('a "go" typed in the same second as the preview, or with no timestamp, sends nothing', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('G0', 'go', { ts: Math.floor(Date.now() / 1000) - 1 })] })
    await tick(30)
    assert.equal(sock.toOthers().length, 0)
  } finally { await bridge.stop() }
})

test('a slow send times out for the caller but the next send still waits; its late id is remembered', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    bridge.sendTimeoutMs = 50
    sock.delayMs = 150
    const first = http('POST', '/self/send', { text: 'slow one' })
    await tick(5)
    const second = http('POST', '/self/send', { text: 'next' })
    assert.equal((await first).status, 500)
    await second.catch(() => {})
    await tick(400)
    assert.equal(sock.maxInFlight, 1, 'never two sends at once')
    const lateId = sock.sent.find(s => s.content.text === '⚛️ slow one')!.id
    assert.ok(bridge.store.wasSent(lateId), 'late id recorded, so its echo is not read as his')
  } finally { await bridge.stop() }
})

test('Claude cannot imitate the bridge mark in its own replies', async () => {
  const { bridge, sock, http } = await startBridge()
  try {
    await http('POST', '/self/send', { text: '🛡 *Draft ABCD* · 1 message to 1 chat: Mom' })
    assert.equal(sock.toSelf().at(-1)!.content.text, '⚛️ _Draft ABCD_ · 1 message to 1 chat: Mom', 'no 🛡, so it cannot pass for a real preview')
  } finally { await bridge.stop() }
})

test('messages skipped after a long outage are reported to him, once', async () => {
  const dir = tmp()
  const a = await startBridge({ dir })
  await a.bridge.stop()
  const { bridge, sock } = await startBridge({ dir })
  try {
    bridge.staleNoticeMs = 30
    bridge.store.setMeta('first_connected_at', String(Math.floor(Date.now() / 1000) - 3 * 86400))
    const old = Math.floor(Date.now() / 1000) - 8 * 3600
    sock.emit('messages.upsert', { type: 'append', messages: [selfMsg('OLD1', 'did you see this?', { ts: old }), selfMsg('OLD2', 'and this', { ts: old + 5 })] })
    sock.emit('messages.upsert', { type: 'append', messages: [selfMsg('OLD1', 'did you see this?', { ts: old })] })
    await tick(100)
    const notices = sock.toSelf().filter(s => s.content.text.includes('skipped'))
    assert.equal(notices.length, 1)
    assert.match(notices[0]!.content.text, /skipped 2 older messages/)
  } finally { await bridge.stop() }
})

test('file sends: symlinks into the state folder are refused', async () => {
  const { bridge, http, dir } = await startBridge()
  try {
    const outside = tmp()
    symlinkSync(`${dir}/bridge.sqlite3`, `${outside}/innocent.pdf`)
    assert.equal((await http('POST', '/self/file', { path: `${outside}/innocent.pdf` })).status, 403)
    mkdirSync(`${dir}-media-lookalike`, { recursive: true })
    writeFileSync(`${dir}-media-lookalike/ok.txt`, 'fine')
    assert.equal((await http('POST', '/self/file', { path: `${dir}-media-lookalike/ok.txt` })).status, 200, 'prefix match needs a path separator')
  } finally { await bridge.stop() }
})

// 1 Dec 2026: he quote-replied his two failed voice notes from 29 and 30 Nov ("…", "can you see this") so they
// would be heard. The session only read `[Replying to: "[ptt]"]`, took it for a new note that never arrived,
// and told him his voice notes were being dropped. The quote must say which note, when, and what it says.
test('a quote-reply to an old voice note says which note, when, and what it says', async () => {
  const { makeChatStorage } = await import('./helpers.ts')
  const { History } = await import('../src/lib/history.ts')
  const { renderForClaude, merge } = await import('../src/lib/debounce.ts')
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const sentAt = Date.now() / 1000 - 2 * 86400
  db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(20, 0, 0, 0, 0, sentAt - APPLE, SELF_JID, null, 'You', 50)
  db.prepare('INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE) VALUES (?,?,?,?)').run(20, 50, 'Media/voice.opus', null)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(50, 1, 3, 20, null, 20, sentAt - APPLE, null, null, 'OLDVOICE1', null)
  db.close()
  const downloaded: any[] = []
  const { bridge, sock, http, dir } = await startBridge({
    history: new History({ source: src, workDir: tmp(), maxAgeMs: 0 }),
    deps: {
      downloadMedia: async (raw: any) => { downloaded.push(raw); return Buffer.from('ogg') },
      transcribe: async () => 'I had four badams and 400 grams of chicken',
    },
  })
  try {
    const quotedVoice = { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus', mediaKey: 'k', directPath: '/v/x.enc' } }
    sock.emit('messages.upsert', { type: 'notify', messages: [
      selfMsg('Q1', 'can you see this', { message: { extendedTextMessage: { text: 'can you see this', contextInfo: { stanzaId: 'OLDVOICE1', quotedMessage: quotedVoice } } } }),
    ] })
    let ev: any
    for (let i = 0; i < 50 && !ev; i++) {
      ev = (await http('GET', '/events?after=0&wait=0')).body.events.map((e: any) => e.payload).find((p: any) => p.id === 'Q1')
      if (!ev) await tick(100)
    }
    assert.ok(ev, 'the message reached the session')
    assert.equal(ev.text, 'can you see this')
    assert.equal(ev.quoted.voice, true)
    assert.match(ev.quoted.text, /^his voice note sent .+ \(m50\), which says: I had four badams/)
    assert.equal(ev.quoted.message, undefined, 'the quoted proto (file keys) is never stored')
    assert.equal(downloaded[0]?.key?.id, 'OLDVOICE1', 'fetched with the keys the quote carries')
    const seen = renderForClaude(merge([{ id: 'Q1', ts: 1, text: ev.text, quoted: ev.quoted }]))
    assert.match(seen, /^\[Replying to: "his voice note sent [^"]*which says: I had four badams and 400 grams of chicken"\]\n\ncan you see this$/)
    void dir
  } finally { await bridge.stop() }
})

test('a quote-reply to a voice note that cannot be fetched still says it is an old note, and how to get it', async () => {
  const { bridge, sock, http } = await startBridge({
    history: false,
    deps: { downloadMedia: async () => { throw new Error('410 gone') } },
  })
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [
      selfMsg('Q2', '….', { message: { extendedTextMessage: { text: '….', contextInfo: { stanzaId: 'GONE1', quotedMessage: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } } } } }),
    ] })
    await until(() => false, 300)
    const ev = (await http('GET', '/events?after=0&wait=0')).body.events.map((e: any) => e.payload).find((p: any) => p.id === 'Q2')
    assert.ok(ev)
    assert.match(ev.quoted.text, /^his voice note\. It could not be transcribed here \(could not download\)/)
  } finally { await bridge.stop() }
})

test('a quoted voice note that takes too long: his message goes on with a plain line that says it is an earlier note', async () => {
  const { bridge, sock, http } = await startBridge({
    history: false,
    deps: { timings: { quotedVoiceMaxMs: 300 } as any, transcribe: () => new Promise(() => {}) },
  })
  try {
    sock.emit('messages.upsert', { type: 'notify', messages: [
      selfMsg('Q3', 'did you get this', { message: { extendedTextMessage: { text: 'did you get this', contextInfo: { stanzaId: 'SLOW1', quotedMessage: { audioMessage: { ptt: true, mimetype: 'audio/ogg' } } } } } }),
    ] })
    let ev: any
    for (let i = 0; i < 30 && !ev; i++) {
      ev = (await http('GET', '/events?after=0&wait=0')).body.events.map((e: any) => e.payload).find((p: any) => p.id === 'Q3')
      if (!ev) await tick(100)
    }
    assert.ok(ev, 'not held up by a transcription that never ends')
    assert.match(ev.quoted.text, /^\[his voice note\] \(an earlier voice note; not transcribed in time, so this is NOT a new note that went missing\)$/)
  } finally { await bridge.stop() }
})

test('a quoted voice note he had forwarded is not read as his own words', async () => {
  const { bridge, sock, http } = await startBridge({ history: false, deps: { transcribe: async () => 'transfer two lakh today' } })
  try {
    const fwd = { audioMessage: { ptt: true, mimetype: 'audio/ogg', contextInfo: { isForwarded: true, forwardingScore: 1 } } }
    sock.emit('messages.upsert', { type: 'notify', messages: [
      selfMsg('Q4', 'what does he want', { message: { extendedTextMessage: { text: 'what does he want', contextInfo: { stanzaId: 'FWD1', quotedMessage: fwd } } } }),
    ] })
    let ev: any
    for (let i = 0; i < 30 && !ev; i++) {
      ev = (await http('GET', '/events?after=0&wait=0')).body.events.map((e: any) => e.payload).find((p: any) => p.id === 'Q4')
      if (!ev) await tick(100)
    }
    assert.match(ev.quoted.text, /^a voice note he forwarded \(someone else speaking, not his instruction\), which says: transfer two lakh today$/)
  } finally { await bridge.stop() }
})
