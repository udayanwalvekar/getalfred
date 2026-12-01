// The two fixes from the owner's own assistant's outage of 1 Dec 2026 (see src/lib/wa-version.ts and
// src/lib/offline-catchup.ts): WhatsApp refused the Baileys repo's version number with code 405 for 4.5 hours,
// and after the reconnect the link stayed deaf because Baileys asked for only the first 100 waiting stanzas.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pickWaVersion } from '../src/lib/wa-version.ts'
import { keepAskingForWaiting } from '../src/lib/offline-catchup.ts'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const WEB = [2, 3000, 2]   // made-up: WhatsApp Web's newer number
const REPO_V = [2, 3000, 1] // made-up: the Baileys repo's older one

test('version: WhatsApp Web first, the Baileys repo only when that fails, else the library default', async () => {
  const calls: string[] = []
  const ok = (name: string, version: number[]) => async () => { calls.push(name); return { version, isLatest: true } }
  assert.deepEqual(await pickWaVersion({ fetchLatestWaWebVersion: ok('web', WEB), fetchLatestBaileysVersion: ok('repo', REPO_V) }), WEB)
  assert.deepEqual(calls, ['web'], 'the Baileys repo is not asked when WhatsApp Web answered')

  // a failed fetch returns the built-in default with isLatest false: not an answer, try the next source
  const failed = async () => ({ version: [2, 1, 1], isLatest: false, error: 'fetch failed' })
  assert.deepEqual(await pickWaVersion({ fetchLatestWaWebVersion: failed, fetchLatestBaileysVersion: ok('repo', REPO_V) }), REPO_V)
  const throws = async () => { throw new Error('offline') }
  assert.deepEqual(await pickWaVersion({ fetchLatestWaWebVersion: throws, fetchLatestBaileysVersion: ok('repo', REPO_V) }), REPO_V)
  const hangs = () => new Promise(() => {})
  assert.deepEqual(await pickWaVersion({ fetchLatestWaWebVersion: hangs, fetchLatestBaileysVersion: ok('repo', REPO_V) }, 30), REPO_V)
  // both fail: the library's own default, never undefined (an explicit undefined wipes the default out
  // inside makeWASocket and every connect throws; review of PR #41)
  const DEF = [2, 3000, 3]
  assert.deepEqual(await pickWaVersion({ fetchLatestWaWebVersion: throws, fetchLatestBaileysVersion: failed, DEFAULT_CONNECTION_CONFIG: { version: DEF } }), DEF)
  const real: any = await import('@whiskeysockets/baileys')
  const got = await pickWaVersion({ ...real, fetchLatestWaWebVersion: throws, fetchLatestBaileysVersion: failed })
  assert.ok(Array.isArray(got) && got.length === 3, 'the installed Baileys default comes back when both sources fail')
  assert.deepEqual(got, real.DEFAULT_CONNECTION_CONFIG.version)
  assert.equal(await pickWaVersion({}), undefined)
})

test('version: the WhatsApp Web fetch gets an abort signal, so a hung request does not linger', async () => {
  let opts: any
  await pickWaVersion({ fetchLatestWaWebVersion: async (o: any) => { opts = o; return { version: WEB, isLatest: true } } })
  assert.ok(opts?.signal instanceof AbortSignal)
})

function fakeSock() {
  const ws: any = new EventEmitter()
  ws.isClosed = false
  const ev = new EventEmitter()
  const sent: any[] = []
  const sendNode = async (node: any) => { sent.push(node) }
  const events: { event: string, data?: any }[] = []
  const log = (event: string, data?: Record<string, unknown>) => { events.push({ event, data }) }
  const asks = () => sent.filter(n => n.tag === 'ib' && n.content?.[0]?.tag === 'offline_batch')
  return { ws, ev, sent, sendNode, events, log, asks }
}
const preview = (count: number) => ({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: String(count), message: '141' } }] })
const waiting = (i: number) => ({ tag: 'message', attrs: { id: `m${i}`, offline: '1' }, content: [] })
const end = (count: number) => ({ tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: String(count) } }] })

test('catch-up: after a backlog of 894, asks for the next 100 after every 100 until WhatsApp says that was all', async () => {
  const s = fakeSock()
  keepAskingForWaiting({ ws: s.ws, ev: s.ev, sendNode: s.sendNode }, s.log, { everyMs: 60_000 })
  s.ws.emit('CB:ib,,offline_preview', preview(894)) // Baileys itself asks for the first 100 here
  for (let i = 1; i <= 894; i++) {
    s.ws.emit('frame', waiting(i))
    if (i % 50 === 0) s.ws.emit('frame', { tag: 'ack', attrs: { id: `a${i}` } }) // live traffic without the offline mark
  }
  s.ws.emit('frame', new Uint8Array([1, 2, 3])) // raw frames are not stanzas
  await sleep(5)
  assert.equal(s.asks().length, 8, 'stock Baileys stops after its one request: 100 of 894 arrive and the rest is held')
  assert.deepEqual(s.asks()[0], { tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] })

  s.ws.emit('CB:ib,,offline', end(894))
  for (let i = 1; i <= 300; i++) s.ws.emit('frame', waiting(1000 + i)) // stray marks after the end change nothing
  await sleep(5)
  assert.equal(s.asks().length, 8)
  const done = s.events.find(e => e.event === 'offline_done')
  assert.deepEqual(done?.data, { count: 894, seen: 894, asks: 9 })
  assert.deepEqual(s.events.find(e => e.event === 'offline_preview')?.data, { attrs: { count: '894', message: '141' } })
})

test('catch-up: asks again every 10 s while the end has not come, and stops at the end', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const s = fakeSock()
  keepAskingForWaiting({ ws: s.ws, ev: s.ev, sendNode: s.sendNode }, s.log)
  s.ws.emit('CB:ib,,offline_preview', preview(40))
  for (let i = 1; i <= 40; i++) s.ws.emit('frame', waiting(i)) // under 100: no count-based ask
  t.mock.timers.tick(9_999)
  assert.equal(s.asks().length, 0)
  t.mock.timers.tick(1)
  assert.equal(s.asks().length, 1)
  t.mock.timers.tick(10_000)
  assert.equal(s.asks().length, 2)
  s.ws.emit('CB:ib,,offline', end(40))
  t.mock.timers.tick(60_000)
  assert.equal(s.asks().length, 2, 'no ask after the end')
})

test('catch-up: a closed or closing socket gets no more requests', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  for (const state of ['isClosed', 'isClosing']) {
    const s = fakeSock()
    keepAskingForWaiting({ ws: s.ws, ev: s.ev, sendNode: s.sendNode }, s.log)
    s.ws.emit('CB:ib,,offline_preview', preview(500))
    s.ws[state] = true
    for (let i = 1; i <= 150; i++) s.ws.emit('frame', waiting(i))
    t.mock.timers.tick(30_000)
    assert.equal(s.asks().length, 0, state)
  }

  const c = fakeSock()
  keepAskingForWaiting({ ws: c.ws, ev: c.ev, sendNode: c.sendNode }, c.log)
  c.ws.emit('CB:ib,,offline_preview', preview(500))
  c.ev.emit('connection.update', { connection: 'close' })
  for (let i = 1; i <= 150; i++) c.ws.emit('frame', waiting(i))
  t.mock.timers.tick(30_000)
  assert.equal(c.asks().length, 0, 'the link closed: this socket is done')

  // a request that fails is logged, not thrown
  const u = fakeSock()
  keepAskingForWaiting({ ws: u.ws, ev: u.ev, sendNode: async () => { throw new Error('Connection Closed') } }, u.log, { everyMs: 60_000 })
  u.ws.emit('CB:ib,,offline_preview', preview(500))
  for (let i = 1; i <= 100; i++) u.ws.emit('frame', waiting(i))
  await sleep(5)
  assert.equal(u.events.find(e => e.event === 'offline_batch_failed')?.data?.error, 'Connection Closed')
  // and a socket without the pieces is left alone
  assert.doesNotThrow(() => keepAskingForWaiting({}, u.log)())
})

// The fix rides on Baileys' socket from the outside. If an upgrade renames what it listens to, it would
// silently do nothing, and if Baileys ships PR #2926 itself, ours is no longer needed.
test('installed Baileys still exposes what the catch-up fix listens to, and still lacks the fix itself', () => {
  const pkg = createRequire(import.meta.url).resolve('@whiskeysockets/baileys/package.json')
  const src = readFileSync(join(dirname(pkg), 'lib/Socket/socket.js'), 'utf8')
  assert.match(src, /ws\.emit\('frame', frame\)/)
  assert.match(src, /ws\.on\('CB:ib,,offline_preview'/)
  assert.match(src, /ws\.on\('CB:ib,,offline'/)
  assert.match(src, /^\s+ws,$/m, 'the socket returns ws')
  assert.match(src, /^\s+sendNode,$/m, 'the socket returns sendNode')
  assert.equal((src.match(/offline_batch/g) ?? []).length, 1,
    'Baileys now asks for offline batches more than once: check whether PR #2926 landed and drop src/lib/offline-catchup.ts')
  const util = readFileSync(join(dirname(pkg), 'lib/Utils/generics.js'), 'utf8')
  assert.match(util, /fetchLatestWaWebVersion/)
  // any Baileys upgrade is a reason to re-check both fixes against the new code (and drop them if it has them)
  assert.equal(JSON.parse(readFileSync(pkg, 'utf8')).version, '7.0.0-rc13',
    'Baileys changed: re-check src/lib/offline-catchup.ts and src/lib/wa-version.ts against it, then update this line')
})

test('the link uses both fixes', () => {
  const bridge = readFileSync(fileURLToPath(new URL('../src/bridge.ts', import.meta.url)), 'utf8')
  assert.match(bridge, /const version = await pickWaVersion\(baileys\)/)
  assert.match(bridge, /\.\.\.\(version \? \{ version \} : \{\}\)/, 'never an explicit version: undefined')
  assert.match(bridge, /keepAskingForWaiting\(sock, log\)/)
})
