// get_media fetches a file WhatsApp on this Mac never downloaded (ported from the first user's own assistant, 9 Dec
// 2026: a photo his accountant sent could not be opened, and he said "We need to fix it" / "Once and for all").
// WhatsApp for Mac keeps the file's key, link, server path and SHA-256 even for a file it never downloaded. The
// bridge's own WhatsApp link downloads it, checks it against that SHA-256, and hands back a file the assistant can
// open. Nothing goes to anyone, nothing is marked read. All on the stand-in WhatsApp, with made-up people.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createCipheriv, createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { History } from '../src/lib/history.ts'
import { realDownload, realWhatsApp } from '../src/bridge.ts'
import { detect, sessionSettings } from '../scripts/kit-config.ts'
import { APPLE, makeChatStorage, selfMsg, startBridge, tick, tmp } from './helpers.ts'

const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const OMAR = '15550100031@s.whatsapp.net'
const PHOTO = Buffer.from('\xff\xd8\xff\xe0 a JPEG of the invoice Omar sent', 'latin1')
const KEY = Buffer.alloc(32, 7)
const PATH = '/o1/v/t24/f2/m239/AQPuxXzc3LVqt1B1gOzmzwunwRX4vbizucGaKaxpAkUoE?ccb=9-4&oh=01_x&oe=6B3F530E&_nc_sid=e6ed6c'

/** His chats plus Omar's photo from yesterday, as WhatsApp on the Mac keeps a file it never downloaded. */
function omarsPhoto(o: { sha?: string; url?: string | null; group?: boolean } = {}): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const at = Date.now() / 1000 - APPLE - 30 * 3600
  db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(11, 0, 0, 0, 0, at, OMAR, '[image]', 'Omar Haddad', 300)
  const pathBytes = Buffer.from(PATH)
  // ZMEDIAKEY: field 1 = the file key, field 2 = the encrypted file's hash, field 3 = a time (WhatsApp's own layout)
  const mediaKey = Buffer.concat([Buffer.from([0x0a, 0x20]), KEY, Buffer.from([0x12, 0x20]), Buffer.alloc(32, 9), Buffer.from([0x18, 0xb0, 0xbd, 0xd8, 0x06])])
  // ZMETADATA: field 4 = the server path, after other fields
  const meta = Buffer.concat([Buffer.from([0x08, 0x01, 0x22, pathBytes.length]), pathBytes, Buffer.from([0x98, 0x02, 0x00])])
  const sha = o.sha ?? createHash('sha256').update(PHOTO).digest('base64')
  db.prepare(`INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE, ZFILESIZE, ZMEDIAURL, ZVCARDNAME, ZVCARDSTRING, ZMEDIAKEY, ZMETADATA)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(30, 300, null, 'Please check', PHOTO.length, o.url === undefined ? `https://mmg.whatsapp.net${PATH}` : o.url, sha, 'image/jpeg', mediaKey, meta)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(300, 0, 1, 11, null, 30, at, OMAR, null, '3EB03FE2AC2FC9CE44A1A8', null)
  db.close()
  return src
}

test('a photo WhatsApp on the Mac never downloaded: read_chat marks it, get_media downloads it once, checks it, and nothing is sent to anyone', async () => {
  const fetched: any[] = []
  const dir = tmp()
  const b = await startBridge({
    dir, history: new History({ source: omarsPhoto(), workDir: join(dir, 'hc'), maxAgeMs: 0 }),
    deps: { timings: FAST, agentTickMs: 0, downloadMedia: async (raw: any) => { fetched.push(raw); return PHOTO } },
  })
  try {
    const chat = await b.http('GET', '/history/read?chat=c11&limit=5')
    const photo = chat.body.messages.find((m: any) => m.ref === 'm300')
    assert.equal(photo.text, '[image]')
    assert.equal(photo.file, true, 'read_chat says the photo can be fetched')

    const got = await b.http('GET', '/history/media?message=m300')
    assert.equal(got.status, 200, `get_media works: ${JSON.stringify(got.body)}`)
    assert.equal(got.body.kind, 'image')
    assert.match(got.body.path, /\/hc\/fetched-m300\.jpg$/, 'kept beside the other copies, with a name ending Read knows')
    assert.deepEqual(readFileSync(got.body.path), PHOTO, 'the photo itself')

    assert.equal(fetched.length, 1)
    const img = fetched[0].message.imageMessage
    assert.deepEqual(Buffer.from(img.mediaKey), KEY, 'the file key out of WhatsApp\'s record')
    assert.equal(img.directPath, PATH)
    assert.deepEqual(fetched[0].key, { remoteJid: OMAR, id: '3EB03FE2AC2FC9CE44A1A8', fromMe: false })

    const again = await b.http('GET', '/history/media?message=m300')
    assert.equal(again.body.path, got.body.path)
    assert.equal(fetched.length, 1, 'asked twice, downloaded once')
    assert.deepEqual(b.sock.toOthers(), [], 'nothing was sent to Omar or anyone')
    assert.deepEqual(b.sock.reads, [], 'nothing was marked read')
  } finally { await b.bridge.stop() }
})

test('a download that does not match the file WhatsApp recorded is thrown away, and the assistant is told why', async () => {
  const dir = tmp()
  const b = await startBridge({
    dir, history: new History({ source: omarsPhoto(), workDir: join(dir, 'hc'), maxAgeMs: 0 }),
    deps: { timings: FAST, agentTickMs: 0, downloadMedia: async () => Buffer.from('something else') },
  })
  try {
    const got = await b.http('GET', '/history/media?message=m300')
    assert.equal(got.status, 400)
    assert.match(got.body.error, /did not match the file WhatsApp recorded/)
    assert.equal(existsSync(join(dir, 'hc', 'fetched-m300.jpg')), false, 'nothing kept')
  } finally { await b.bridge.stop() }
})

test('the sender\'s phone no longer has it: the assistant is told plainly, without links, keys or ids', async () => {
  const dir = tmp()
  const b = await startBridge({
    dir, history: new History({ source: omarsPhoto(), workDir: join(dir, 'hc'), maxAgeMs: 0 }),
    deps: { timings: FAST, agentTickMs: 0, downloadMedia: async () => { throw new Error(`Failed to fetch stream from https://mmg.whatsapp.net${PATH} for ${OMAR} 403`) } },
  })
  try {
    const got = await b.http('GET', '/history/media?message=m300')
    assert.equal(got.status, 400)
    assert.match(got.body.error, /never downloaded the image of m300, and downloading it from WhatsApp failed/)
    assert.doesNotMatch(got.body.error, /mmg\.whatsapp|oh=|15550100031/, 'no link or number in what the assistant reads')
  } finally { await b.bridge.stop() }
})

test('a link that is not WhatsApp\'s own is never used: the download goes to WhatsApp\'s server by the path the Mac kept', async () => {
  const dir = tmp()
  const fetched: any[] = []
  const b = await startBridge({
    dir, history: new History({ source: omarsPhoto({ url: 'https://example.com/x.jpg' }), workDir: join(dir, 'hc'), maxAgeMs: 0 }),
    deps: { timings: FAST, agentTickMs: 0, downloadMedia: async (raw: any) => { fetched.push(raw); return PHOTO } },
  })
  try {
    const got = await b.http('GET', '/history/media?message=m300')
    assert.equal(got.status, 200)
    assert.equal(fetched[0].message.imageMessage.url, `https://mmg.whatsapp.net${PATH}`, 'the link is made from WhatsApp\'s own server path, never the odd one')
  } finally { await b.bridge.stop() }
})

test('an older photo whose link has expired: the sender\'s phone is asked to upload it again, once, and a phone that never answers does not hang get_media', async () => {
  const expired = Object.assign(new Error('Failed to fetch stream'), { output: { statusCode: 403 } })
  const raw = { key: { remoteJid: OMAR, id: 'OLD-1', fromMe: false }, message: { imageMessage: { mediaKey: KEY, directPath: '/old' } } }
  const asked: any[] = []
  const paths: string[] = []
  const download = async (m: any) => { paths.push(m.message.imageMessage.directPath); if (m.message.imageMessage.directPath === '/old') throw expired; return PHOTO }
  const phone = { updateMediaMessage: async (m: any) => { asked.push(m.key); return { ...m, message: { imageMessage: { ...m.message.imageMessage, directPath: '/fresh' } } } } }
  assert.deepEqual(await realDownload(raw, phone as any, download, 1000), PHOTO)
  assert.deepEqual(paths, ['/old', '/fresh'], 'downloaded again from the path the phone gave')
  assert.deepEqual(asked, [raw.key], 'one request to the phone')

  const silent = { updateMediaMessage: () => new Promise(() => {}) }
  const t0 = Date.now()
  await assert.rejects(realDownload(raw, silent as any, download, 200), /did not upload it again in time \(WhatsApp's server answered 403\)/)
  assert.ok(Date.now() - t0 < 2000, 'gave up on time')
  await assert.rejects(realDownload(raw, null, download, 200), /Failed to fetch stream/, 'no live link: the server\'s answer as it was')
  const other = Object.assign(new Error('bad mac'), { output: { statusCode: 500 } })
  await assert.rejects(realDownload(raw, phone as any, async () => { throw other }, 200), /bad mac/, 'only expired or gone links ask the phone')
})

test('the same photo asked for twice at once: downloaded once', async () => {
  const dir = tmp()
  let n = 0
  const b = await startBridge({
    dir, history: new History({ source: omarsPhoto(), workDir: join(dir, 'hc'), maxAgeMs: 0 }),
    deps: { timings: FAST, agentTickMs: 0, downloadMedia: async () => { n++; await tick(100); return PHOTO } },
  })
  try {
    const [a, c] = await Promise.all([b.http('GET', '/history/media?message=m300'), b.http('GET', '/history/media?message=m300')])
    assert.equal(a.status, 200)
    assert.equal(c.body.path, a.body.path)
    assert.equal(n, 1)
  } finally { await b.bridge.stop() }
})

test('a WhatsApp for Mac without the key column still reads its chats; a file it never downloaded says how to get it', async () => {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  // the old shape of the table, with a photo row that has no file on this Mac
  db.exec('DROP TABLE ZWAMEDIAITEM; CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH VARCHAR, ZTITLE VARCHAR)')
  db.prepare('INSERT INTO ZWAMEDIAITEM VALUES (?,?,?,?)').run(40, 400, null, null)
  db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(400, 0, 1, 1, null, 40, Date.now() / 1000 - APPLE - 50, null, null, 'IMG-1', null)
  db.close()
  const dir = tmp()
  const b = await startBridge({ dir, history: new History({ source: src, workDir: join(dir, 'hc'), maxAgeMs: 0 }), deps: { timings: FAST, agentTickMs: 0 } })
  try {
    const chat = await b.http('GET', '/history/read?chat=c1&limit=10')
    assert.equal(chat.status, 200, JSON.stringify(chat.body))
    assert.equal(chat.body.messages.find((m: any) => m.ref === 'm400').file, undefined, 'no file it could fetch')
    const got = await b.http('GET', '/history/media?message=m400')
    assert.equal(got.status, 400)
    assert.match(got.body.error, /never downloaded the image of m400.*open that chat in WhatsApp on the Mac and tap the file/)
  } finally { await b.bridge.stop() }
})

test('the session may open what get_media and his own photos hand it: the state folder\'s deny rules never cover them (his assistant had that bug until 10 Dec 2026)', () => {
  const c = detect({ kit: '/Users/someone/.alfred/current', appDir: '/Users/someone/.alfred', state: '/Users/someone/.alfred/state', home: '/Users/someone' })
  const deny: string[] = JSON.parse(sessionSettings(c)).permissions.deny
  const reads = deny.filter(r => r.startsWith('Read('))
  assert.ok(reads.length > 0, 'the login and tokens stay shut')
  for (const r of reads) {
    assert.doesNotMatch(r, /history-copy|\/media|state\/\*\*\)|state\)/, `${r} would hide get_media's files or his photos from the session`)
  }
  assert.ok(reads.some(r => r.includes('/session/**')), 'the WhatsApp login stays shut')
})

test('a forward of a photo WhatsApp on the Mac never downloaded: nothing is downloaded before his yes (no request to anyone\'s phone); it is refused in plain words', async () => {
  const fetched: any[] = []
  const dir = tmp()
  const b = await startBridge({
    dir, history: new History({ source: omarsPhoto(), workDir: join(dir, 'hc'), maxAgeMs: 0 }),
    deps: { timings: FAST, agentTickMs: 0, downloadMedia: async (raw: any) => { fetched.push(raw); return PHOTO } },
  })
  try {
    const r = await b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', forward: 'm300' }] })
    assert.equal(r.status, 400, JSON.stringify(r.body))
    assert.match(r.body.error, /does not have its file/)
    assert.equal(fetched.length, 0, 'not downloaded')
    assert.deepEqual(b.sock.toOthers(), [])
  } finally { await b.bridge.stop() }
})

// ---- WhatsApp's file server closes the connection partway (24 Dec 2026) ------------------------------------------------
// A report from 0.11.9: the bridge stopped with SocketError UND_ERR_SOCKET and no place in Alfred's code. The real Baileys
// here, against a file server on this Mac.

/** A file server on this Mac: /whole sends the file, /cut closes the connection partway, /gone answers 410. */
async function fileServer(file: Buffer) {
  const s = createServer((q, r) => {
    if (q.url === '/gone') { r.writeHead(410); return void r.end() }
    r.writeHead(200, { 'content-length': String(file.length) })
    if (q.url === '/whole') return void r.end(file)
    r.write(file.subarray(0, file.length >> 1))
    setTimeout(() => r.socket?.destroy(), 50)
  })
  await new Promise<void>(res => s.listen(0, '127.0.0.1', res))
  return { url: (path: string) => `http://127.0.0.1:${(s.address() as AddressInfo).port}${path}`, close: () => { s.closeAllConnections(); s.close() } }
}

/** The file as WhatsApp's servers hold it: encrypted with keys made from the message's own, ten bytes of check at the end. */
async function encrypted(plain: Buffer, kind: string): Promise<Buffer> {
  const { getMediaKeys } = await import('@whiskeysockets/baileys') as any
  const { iv, cipherKey } = await getMediaKeys(KEY, kind)
  const c = createCipheriv('aes-256-cbc', cipherKey, iv)
  return Buffer.concat([c.update(plain), c.final(), Buffer.alloc(10, 1)])
}

/** What a download came to: its error, or 'hung' (neither the file nor an error within 3 s). */
const endOf = (p: Promise<unknown>) => Promise.race([p.then(() => 'done', e => e as Error), tick(3000).then(() => 'hung')])

test('WhatsApp\'s server drops the connection halfway through a voice note: the bridge stays up, and the message still reaches the assistant, marked as not opened', async () => {
  const srv = await fileServer(await encrypted(Buffer.alloc(200_000, 5), 'audio'))
  const b = await startBridge({ dir: tmp(), deps: { timings: FAST, agentTickMs: 0, downloadMedia: realDownload } })
  try {
    b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('CUT-1', '', { message: { audioMessage: { ptt: true, mimetype: 'audio/ogg; codecs=opus', mediaKey: KEY, url: srv.url('/cut') } } })] })
    let got: any
    for (let i = 0; i < 60 && !got; i++) {
      await tick(50)
      got = (await b.http('GET', '/events?after=0&wait=0')).body.events.at(-1)
    }
    assert.equal(got?.payload?.mediaError, 'could not download', 'the message came through, saying its file could not be opened')
    assert.equal((await b.http('GET', '/health')).status, 200, 'the bridge still answers')
  } finally { await b.bridge.stop(); srv.close() }
})

test('the same for the files WhatsApp\'s library downloads by itself (old chats and settings, after a link or a reconnect): an error it can handle, never a crash or a wait without end', async () => {
  await realWhatsApp(tmp()) // the bridge's own link, not connected
  const baileys: any = await import('@whiskeysockets/baileys')
  const srv = await fileServer(Buffer.alloc(200_000, 5))
  try {
    for (const [what, get] of [['old chats', baileys.downloadHistory], ['settings', baileys.downloadExternalBlob]] as const) {
      const end = await endOf(get({ mediaKey: KEY, url: srv.url('/cut') }, {}))
      assert.ok(end instanceof Error, `${what}: ${String(end)}`)
    }
  } finally { srv.close() }
})

test('a file that arrives whole is the file that was sent, and one WhatsApp no longer has still asks the sender\'s phone', async () => {
  const photo = Buffer.alloc(300_000).map((_, i) => i % 251)
  const srv = await fileServer(await encrypted(photo, 'image'))
  const raw = (path: string) => ({ key: { remoteJid: OMAR, id: 'P-1', fromMe: false }, message: { imageMessage: { mediaKey: KEY, url: srv.url(path) } } })
  try {
    assert.ok(photo.equals(await realDownload(raw('/whole'), null)), 'byte for byte')
    let asked = 0
    const phone = { updateMediaMessage: async () => { asked++; return raw('/whole') } }
    assert.ok(photo.equals(await realDownload(raw('/gone'), phone as any)), 'from the phone\'s new upload')
    assert.equal(asked, 1)
  } finally { srv.close() }
})
