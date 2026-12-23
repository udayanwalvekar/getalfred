// WhatsApp's login on this Mac is written whole and never silently replaced (src/lib/auth-state.ts). 20 Dec 2026: linked
// Macs reported LOGGED_OUT; Baileys rc13's writer truncates then writes, reads a torn creds.json as "no login" and makes a
// new identity, and Alfred's stops (updates, restarts, launchd's kill 5 s after SIGTERM) can land mid-write.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AuthLost, openAuthState } from '../src/lib/auth-state.ts'
import { tmp } from './helpers.ts'

const baileys: any = await import('@whiskeysockets/baileys')
const LIB = { initAuthCreds: baileys.initAuthCreds, BufferJSON: baileys.BufferJSON, proto: baileys.proto }
const ME = { id: '15550100001:7@s.whatsapp.net', name: 'Sam' }
const linkedCreds = () => ({ ...baileys.initAuthCreds(), me: ME, registered: true })
const write = (dir: string, file: string, value: any) => writeFileSync(join(dir, file), JSON.stringify(value, baileys.BufferJSON.replacer))

test("Baileys' own writer: a torn creds.json comes back as a brand-new identity, silently (the bug this replaces)", async () => {
  const dir = tmp()
  const creds = linkedCreds()
  const text = JSON.stringify(creds, baileys.BufferJSON.replacer)
  writeFileSync(join(dir, 'creds.json'), text.slice(0, Math.floor(text.length / 2))) // cut off mid-write
  const { state } = await baileys.useMultiFileAuthState(dir)
  assert.equal(state.creds.me, undefined, 'the link is gone')
  assert.notDeepEqual(Buffer.from(state.creds.noiseKey.public), Buffer.from(creds.noiseKey.public), 'and a new identity took its place')
})

test('a torn creds.json is read from the copy kept before it, and put back whole', async () => {
  const dir = tmp()
  const a = await openAuthState(dir, LIB)
  Object.assign(a.state.creds, linkedCreds())
  await a.saveCreds()
  a.state.creds.accountSyncCounter = 5
  await a.saveCreds() // the first one is now creds.json.bak
  const text = readFileSync(join(dir, 'creds.json'), 'utf8')
  writeFileSync(join(dir, 'creds.json'), text.slice(0, 40)) // an older writer cut off mid-write
  const b = await openAuthState(dir, LIB)
  assert.equal(b.linked, true)
  assert.equal(b.fromBackup, true)
  assert.equal(b.state.creds.me.id, ME.id)
  assert.deepEqual(Buffer.from(b.state.creds.noiseKey.public), Buffer.from(a.state.creds.noiseKey.public), 'the same identity')
  assert.doesNotThrow(() => JSON.parse(readFileSync(join(dir, 'creds.json'), 'utf8')), 'creds.json is whole again')
})

test('a torn creds.json with no copy: AuthLost for the bridge, never a new identity; the link step may start over', async () => {
  const dir = tmp()
  writeFileSync(join(dir, 'creds.json'), '{"noiseKey":{"priv')
  await assert.rejects(openAuthState(dir, LIB), (e: any) => e instanceof AuthLost && e.why === 'unreadable')
  assert.equal(readFileSync(join(dir, 'creds.json'), 'utf8'), '{"noiseKey":{"priv', 'nothing was written over it')
  const fresh = await openAuthState(dir, LIB, { allowFresh: true })
  assert.equal(fresh.linked, false)
  // a creds.json that parses but holds no login object is just as unreadable
  const nul = tmp()
  writeFileSync(join(nul, 'creds.json'), 'null')
  await assert.rejects(openAuthState(nul, LIB), (e: any) => e instanceof AuthLost && e.why === 'unreadable')
  // no creds.json at all: a fresh login, as Baileys does (nothing linked yet)
  assert.equal((await openAuthState(tmp(), LIB)).linked, false)
})

test("the same files as Baileys' writer, both ways: a link made by any version is read by every other", async () => {
  const dir = tmp()
  const theirs = await baileys.useMultiFileAuthState(dir)
  Object.assign(theirs.state.creds, linkedCreds())
  await theirs.saveCreds()
  const sess = { 'session': { '15550100001.0': { _sessions: { a: 1 } } }, 'sender-key': { 'g1@g.us::15550100001::0': { k: 2 } } }
  await theirs.state.keys.set(sess)
  const appKey = { 'app-state-sync-key': { 'AAAA/BBB=': { keyData: Buffer.from([1, 2, 3]), fingerprint: { rawId: 1 }, timestamp: 5 } } }
  await theirs.state.keys.set(appKey)

  const ours = await openAuthState(dir, LIB)
  assert.equal(ours.linked, true)
  assert.deepEqual(Buffer.from(ours.state.creds.noiseKey.public), Buffer.from(theirs.state.creds.noiseKey.public))
  assert.deepEqual((await ours.state.keys.get('session', ['15550100001.0']))['15550100001.0'], { _sessions: { a: 1 } })
  assert.deepEqual((await ours.state.keys.get('sender-key', ['g1@g.us::15550100001::0']))['g1@g.us::15550100001::0'], { k: 2 })
  const k = (await ours.state.keys.get('app-state-sync-key', ['AAAA/BBB=']))['AAAA/BBB=']
  assert.deepEqual(Buffer.from(k.keyData), Buffer.from([1, 2, 3]), 'an app state key comes back as its proto, as from Baileys')

  await ours.state.keys.set({ 'pre-key': { '7': { public: Buffer.from([9]), private: Buffer.from([8]) } }, 'session': { '15550100001.0': null } })
  ours.state.creds.nextPreKeyId = 8
  await ours.saveCreds()
  const again = await baileys.useMultiFileAuthState(dir)
  assert.equal(again.state.creds.nextPreKeyId, 8)
  assert.deepEqual(Buffer.from((await again.state.keys.get('pre-key', ['7']))['7'].private), Buffer.from([8]))
  assert.equal((await again.state.keys.get('session', ['15550100001.0']))['15550100001.0'], null, 'a removed key is gone for both')
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.tmp')), [], 'no half-written files left behind')
})

test('flush waits for every write started so far (a stop finishes them before the process ends)', async () => {
  const dir = tmp()
  const a = await openAuthState(dir, LIB)
  Object.assign(a.state.creds, linkedCreds())
  const many: Record<string, any> = {}
  for (let i = 1; i <= 300; i++) many[String(i)] = { public: Buffer.alloc(32, i), private: Buffer.alloc(32, i) }
  void a.state.keys.set({ 'pre-key': many })
  void a.saveCreds()
  assert.ok(a.pending() > 0, 'writes are running')
  assert.equal(await a.flush(10_000), true)
  assert.equal(a.pending(), 0)
  assert.ok(existsSync(join(dir, 'pre-key-300.json')))
  assert.equal(JSON.parse(readFileSync(join(dir, 'creds.json'), 'utf8')).me.id, ME.id)
  assert.equal(await a.flush(10), true, 'nothing left: at once')
})

// A child writes the login over and over; it is killed at once (SIGKILL, as launchd does 5 s after asking) at a random
// moment, ten times. creds.json must always read back as one whole login.
const CHILD = `
import { openAuthState } from ${JSON.stringify(fileURLToPath(new URL('../src/lib/auth-state.ts', import.meta.url)))}
const baileys = await import(${JSON.stringify(import.meta.resolve('@whiskeysockets/baileys'))})
const LIB = { initAuthCreds: baileys.initAuthCreds, BufferJSON: baileys.BufferJSON, proto: baileys.proto }
const a = await openAuthState(process.argv[2], LIB, { allowFresh: true })
a.state.creds.me = { id: '15550100001:7@s.whatsapp.net', name: 'Sam' }
// big enough that a write takes a while (history ids pile up in creds.json in real use)
a.state.creds.processedHistoryMessages = Array.from({ length: 20000 }, (_, i) => ({ key: { id: 'H' + i, remoteJid: '15550100001@s.whatsapp.net' }, messageTimestamp: i }))
await a.saveCreds() // on the disk once, so a kill after "ready" always comes after a first login (a busy disk took longer than the wait below)
process.stdout.write('ready\\n')
for (let n = 1; ; n++) { a.state.creds.accountSyncCounter = n; await a.saveCreds() }
`

test('killed mid-write at any moment, ten times: creds.json is always a whole login', async () => {
  const dir = tmp()
  const script = join(dir, 'writer.mjs')
  writeFileSync(script, CHILD)
  const root = fileURLToPath(new URL('..', import.meta.url))
  for (let round = 0; round < 10; round++) {
    const child = spawn(process.execPath, [script, join(dir, 'session')], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] })
    await new Promise<void>(r => child.stdout.once('data', () => r()))
    await new Promise(r => setTimeout(r, 30 + Math.floor(Math.random() * 120)))
    child.kill('SIGKILL')
    await new Promise(r => child.once('exit', r))
    const b = await openAuthState(join(dir, 'session'), LIB)
    assert.equal(b.linked, true, `round ${round}: the login survived the kill`)
    assert.ok(Number.isInteger(b.state.creds.accountSyncCounter))
  }
})
