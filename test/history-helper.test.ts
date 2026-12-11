// The history helper (his "stop this popup bro", 11 Nov 2026).
//
// macOS's Allow for "… would like to access data from other apps" dies with the process that
// asked, and for anything the bridge starts that process is the bridge: every bridge restart
// brought the pop-up back (6 prompts in 3 days in the macOS privacy log, one per bridge pid).
// These tests run the real helper program (test build: paths from argv, stand-in database).
import { PRODUCT } from '../src/lib/product.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Copier, History, HISTORY_BLOCKED_HELPER, HISTORY_DENIED, HISTORY_HELPER_SLOW, HISTORY_NEEDS_FDA, askHelper } from '../src/lib/history.ts'
import { makeChatStorage, startBridge, tick, tmp, until } from './helpers.ts'

const SOURCE = new URL('../src/native/wa-history-copy.c', import.meta.url).pathname
// xcode-select first: on a Mac without Apple's command line tools, `cc` itself opens the "install developer tools" pop-up
const hasCc = spawnSync('/usr/bin/xcode-select', ['-p']).status === 0 && spawnSync('cc', ['--version']).status === 0
const opts = { skip: hasCc ? false : 'no C compiler on this machine' }

const SCRIPT = new URL('../scripts/history-helper.sh', import.meta.url).pathname
const builds = new Map<string, string>()
/** Test build: paths from argv. Extra flags (e.g. a short recheck time) get their own build. */
function build(extra: string[] = []): string {
  const key = extra.join(' ')
  if (!builds.has(key)) {
    const out = join(tmp(), 'wa-history-copy')
    execFileSync('cc', ['-O2', '-Wall', '-Wextra', '-Werror', '-DWA_TEST_PATHS', ...extra, '-o', out, SOURCE, '-lsqlite3'])
    builds.set(key, out)
  }
  return builds.get(key)!
}

/** A copier that must never run: once the helper is installed, nothing the bridge starts may open WhatsApp's folder. */
const bridgeMustNotCopy: Copier = async () => { throw new Error('the bridge opened WhatsApp\'s data itself') }

type Helper = { proc: ChildProcess; pid: number; sock: string; hc: string; src: string; probe: string; log: () => string; stop: () => Promise<void> }
async function startHelper(o: { src?: string; fda?: boolean; noPopup?: boolean; waitReady?: boolean; flags?: string[]; hc?: string } = {}): Promise<Helper> {
  const dir = tmp()
  const src = o.src ?? makeChatStorage(tmp())
  const sock = join(dir, 'h.sock')
  const hc = o.hc ?? join(dir, 'hc')
  const probe = join(dir, 'fda-probe')
  if (o.fda) writeFileSync(probe, 'x')
  const noPopup = join(dir, 'no-popup')
  if (o.noPopup) writeFileSync(noPopup, '')
  let err = ''
  const proc = spawn(build(o.flags), [src, sock, join(hc, 'ChatStorage.sqlite.new'), probe, noPopup], { stdio: ['ignore', 'ignore', 'pipe'] })
  proc.stderr!.on('data', d => { err += d })
  // A freshly compiled program can take seconds to start the first time (macOS checks a new binary on its
  // first run, slower still on a busy Mac): wait up to 15 s, not 3.
  await until(() => existsSync(sock), 15_000)
  // never leave a helper running behind a failed start: it would keep the test process alive for ever
  if (!existsSync(sock)) proc.kill('SIGKILL')
  assert.ok(existsSync(sock), `helper is listening (${err})`)
  if (o.waitReady !== false) await until(() => /is (not )?readable|stays untouched|Z ready/.test(err), 15_000)
  return {
    proc, pid: proc.pid!, sock, hc, src, probe, log: () => err,
    stop: () => new Promise<void>(r => { if (proc.exitCode != null) return r(); proc.on('exit', () => r()); proc.kill('SIGKILL') }),
  }
}

test('pop-up: across bridge restarts the same helper process opens WhatsApp\'s data, never the bridge', opts, async () => {
  const h = await startHelper()
  try {
    // Two bridge lifetimes (History is created once per bridge start).
    const pids: number[] = []
    for (let i = 0; i < 2; i++) {
      const x = new History({ source: h.src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy })
      await x.refresh()
      assert.ok(x.listChats().some(c => c.name === 'Lena Ortiz'), 'the copy the helper made is readable')
      pids.push(x.helper!.pid)
      x.close()
    }
    assert.deepEqual(pids, [h.pid, h.pid], 'one long-lived process, so one Allow covers every bridge restart')
    assert.notEqual(h.pid, process.pid)
  } finally { await h.stop() }
})

test('helper: fresh copy, then "unchanged" until WhatsApp writes; says whether Full Disk Access is on', opts, async () => {
  const h = await startHelper({ fda: true })
  const off = await startHelper()
  try {
    const first = await askHelper(h.sock, 'copy ', 3000)
    assert.ok(first.stamp && first.tmp === join(h.hc, 'ChatStorage.sqlite.new'))
    assert.equal(first.pid, h.pid)
    assert.equal(first.fda, true, 'probe file readable = Full Disk Access on')
    const copy = new DatabaseSync(first.tmp!, { readOnly: true })
    assert.equal((copy.prepare('SELECT count(*) n FROM ZWAMESSAGE').get() as any).n, 8)
    copy.close()
    assert.equal((await askHelper(h.sock, `copy ${first.stamp}`, 3000)).unchanged, true)

    await tick(20)
    const live = new DatabaseSync(h.src)
    live.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(99, 0, 0, 1, null, null, 1, null, null, 'IN-99', 'new one')
    live.close()
    const again = await askHelper(h.sock, `copy ${first.stamp}`, 3000)
    assert.ok(again.stamp && !again.unchanged && again.stamp !== first.stamp)

    const st = await askHelper(off.sock, 'status', 3000)
    assert.deepEqual([st.ok, st.fda, st.pid], [true, false, off.pid], 'no probe file = no Full Disk Access')
    assert.match((await askHelper(off.sock, 'delete everything', 3000)).error!, /unknown request/)
  } finally { await h.stop(); await off.stop() }
})

test('a stuck copy never silences the helper: status answers at once, the copy is stopped at its deadline with a plain error, the next one works (14 Nov 2026)', opts, async () => {
  // 14 Nov, 17:01-17:08 IST: one copy hung inside the helper, the bridge gave up after 20 s on every
  // ask, and "status" got no answer either. A named pipe holds open() forever, standing in for the stuck read.
  const h = await startHelper({ fda: true, flags: ['-DJOB_DEADLINE_SECS=1'] })
  try {
    const real = join(dirname(h.src), 'real.sqlite')
    renameSync(h.src, real)
    execFileSync('mkfifo', [h.src])
    const t0 = Date.now()
    const stuck = askHelper(h.sock, 'copy ', 5000)
    await tick(200)
    const st = await askHelper(h.sock, 'status', 500)
    assert.equal(st.ok, true, 'status is answered while the copy is stuck')
    assert.match(String((st as any).busyWith), /copy: opening WhatsApp's database/)
    const r = await stuck
    assert.ok(!r.timedOut, 'the asker gets an answer, not silence')
    assert.equal((r as any).slow, true)
    assert.match(r.error!, /did not finish within 1 s \(stuck while: opening WhatsApp's database\)/)
    assert.ok(Date.now() - t0 < 2500, 'stopped at the deadline')
    await until(() => /job stuck: copy stopped after \d+ ms, stuck while: opening WhatsApp's database/.test(h.log()))
    assert.match(h.log(), /job stuck/, 'the log says where it was stuck')

    rmSync(h.src)
    renameSync(real, h.src)
    const ok = await askHelper(h.sock, 'copy ', 3000)
    assert.ok(ok.stamp && ok.tmp, 'the same helper copies again right away')
    assert.equal(ok.pid, h.pid)
  } finally { await h.stop() }
})

test('the bridge treats a copy the helper had to stop like a timeout: the slow-helper message, a short pause, then history works again', opts, async () => {
  const h = await startHelper({ fda: true, flags: ['-DJOB_DEADLINE_SECS=1'] })
  try {
    const history = new History({ source: h.src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy, copyTimeoutMs: 5000, blockedCooldownMs: 120_000 })
    await history.refresh() // learns the helper has Full Disk Access
    const real = join(dirname(h.src), 'real.sqlite')
    renameSync(h.src, real)
    execFileSync('mkfifo', [h.src])
    await assert.rejects(history.refresh(), (e: Error) => e.message === HISTORY_HELPER_SLOW)
    const t = Date.now()
    await assert.rejects(history.refresh(), (e: Error) => e.message === HISTORY_HELPER_SLOW)
    assert.ok(Date.now() - t < 200, 'paused: the helper is not asked again at once')
    rmSync(h.src)
    renameSync(real, h.src)
    ;(history as any).blockedUntil = 0 // skip the 15 s pause
    await history.refresh()
    assert.ok(history.listChats().length > 0)
    history.close()
  } finally { await h.stop() }
})

test('requests asked at the same moment are all answered, in turn', opts, async () => {
  const h = await startHelper({ fda: true })
  try {
    const all = await Promise.all([askHelper(h.sock, 'copy ', 5000), askHelper(h.sock, 'status', 5000), askHelper(h.sock, 'copy ', 5000), askHelper(h.sock, 'copy ', 5000)])
    assert.ok(all[0]!.stamp && all[2]!.stamp && all[3]!.stamp, JSON.stringify(all))
    assert.equal(all[1]!.ok, true)
  } finally { await h.stop() }
})

test('pop-up waiting on the Mac: a clear reason, the bridge keeps answering, and history works after Allow with no restart', opts, async () => {
  // A named pipe holds open() the way the macOS pop-up does, until "Allow" (a writer opens it).
  const dir = tmp()
  const src = join(dir, 'ChatStorage.sqlite')
  execFileSync('mkfifo', [src])
  const h = await startHelper({ src, waitReady: false })
  const history = new History({ source: src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy, copyTimeoutMs: 700, blockedCooldownMs: 300 })
  const { bridge, http } = await startBridge({ history })
  try {
    const [chats, reply] = await Promise.all([
      http('GET', '/history/chats'),
      (async () => { await tick(150); return http('POST', '/self/send', { text: 'on it' }) })(),
    ])
    assert.equal(reply.status, 200, 'replies still go out')
    assert.equal(chats.status, 503)
    assert.equal(chats.body.error, HISTORY_BLOCKED_HELPER)
    assert.match(chats.body.error, /wa-history-copy would like to access data from other apps/)
    const t = Date.now()
    assert.equal((await http('GET', '/history/chats')).status, 503)
    assert.ok(Date.now() - t < 250, 'cooldown: the helper is not asked again right away')

    // He clicks Allow: the held open() returns. (The real database takes the pipe's place.)
    const pipe = join(dir, 'held')
    renameSync(src, pipe)
    renameSync(makeChatStorage(tmp()), src)
    closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK))
    await until(() => /is readable/.test(h.log()))
    await tick(350) // past the cooldown
    assert.ok(!existsSync(join(h.hc, 'ChatStorage.sqlite.new')), 'the request that timed out was skipped, not copied for nobody')
    const ok = await http('GET', '/history/chats')
    assert.equal(ok.status, 200, 'the timed-out request was skipped; this one is answered by the same helper')
    assert.ok(ok.body.some((c: any) => c.name === 'Lena Ortiz'))
    const health = (await http('GET', '/health')).body
    assert.deepEqual(health.historyHelper, { pid: h.pid, fda: false }, '/health says who copies and whether a pop-up can still come')
  } finally { await bridge.stop(); await h.stop() }
})

test('helper installed but down: an error that says so, and the bridge still never opens WhatsApp\'s data (no second pop-up named node)', opts, async () => {
  // A socket file with nobody behind it, as after a helper crash (before launchd has it back).
  const h = await startHelper()
  await h.stop()
  assert.ok(existsSync(h.sock))
  const x = new History({ source: h.src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy })
  await assert.rejects(x.refresh(), /history helper is not answering \(ECONNREFUSED\)/)
})

test('helper not installed (no socket): the bridge copies with its own child, exactly as before', async () => {
  const dir = tmp()
  const x = new History({ source: makeChatStorage(tmp()), workDir: join(dir, 'hc'), maxAgeMs: 0, helperSocket: join(dir, 'absent.sock') })
  await x.refresh()
  assert.equal(x.listChats({ query: 'Lena' }).length, 1)
  assert.equal(x.helper, null)
  x.close()
})

test('macOS refused the file (Don\'t Allow): Claude is told the fix, the helper is not hammered', opts, async () => {
  const locked = join(tmp(), 'container')
  mkdirSync(locked)
  const src = makeChatStorage(locked)
  chmodSync(locked, 0o000)
  const h = await startHelper({ src })
  try {
    const x = new History({ source: src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy, blockedCooldownMs: 60_000 })
    await assert.rejects(x.refresh(), (e: Error) => e.message === HISTORY_DENIED)
    assert.match(HISTORY_DENIED, /Full Disk Access/)
    const t = Date.now()
    await assert.rejects(x.refresh(), (e: Error) => e.message === HISTORY_DENIED)
    assert.ok(Date.now() - t < 50, 'cooldown')
  } finally { chmodSync(locked, 0o700); await h.stop() }
})

test('no-pop-up mode: without Full Disk Access the helper never opens WhatsApp\'s data; with it, it copies', opts, async () => {
  // The source is a named pipe: ANY open of it would hang (as a pop-up would). In no-pop-up mode
  // nothing may hang, because nothing may be opened.
  const dir = tmp()
  const src = join(dir, 'ChatStorage.sqlite')
  execFileSync('mkfifo', [src])
  const h = await startHelper({ src, noPopup: true })
  try {
    assert.match(h.log(), /stays untouched until Full Disk Access is on/)
    const x = new History({ source: src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy, copyTimeoutMs: 1500, blockedCooldownMs: 0 })
    const t = Date.now()
    await assert.rejects(x.refresh(), (e: Error) => e.message === HISTORY_NEEDS_FDA)
    assert.ok(Date.now() - t < 500, 'answered at once: the helper did not touch the held file')
    assert.match(HISTORY_NEEDS_FDA, new RegExp(`${PRODUCT.name} history[\\s\\S]*Full Disk Access[\\s\\S]*wa-history-copy[\\s\\S]*drags that file`))

    // He turns Full Disk Access on (the probe becomes readable); the real database is in place.
    renameSync(src, join(dir, 'held'))
    renameSync(makeChatStorage(tmp()), src)
    writeFileSync(h.probe, 'x')
    await x.refresh()
    assert.ok(x.listChats().length > 0)
    assert.deepEqual(x.helper, { pid: h.pid, fda: true })
    x.close()
  } finally { await h.stop() }
})

test('copy folder swapped for a link: the helper refuses, nothing is written or deleted where the link points', opts, async () => {
  const elsewhere = tmp()
  writeFileSync(join(elsewhere, 'ChatStorage.sqlite.new'), 'someone else\'s file')
  const hc = join(tmp(), 'hc')
  symlinkSync(elsewhere, hc)
  const h = await startHelper({ hc })
  try {
    const r = await askHelper(h.sock, 'copy ', 3000)
    assert.match(r.error!, /not a real folder/)
    assert.equal(readFileSync(join(elsewhere, 'ChatStorage.sqlite.new'), 'utf8'), 'someone else\'s file')
    assert.deepEqual(readdirSync(elsewhere), ['ChatStorage.sqlite.new'])
  } finally { await h.stop() }

  // A link planted under the copy's own name is removed (the link, not its target), then a real file is written.
  const victim = join(tmp(), 'victim.sqlite')
  writeFileSync(victim, 'do not touch')
  const h2 = await startHelper()
  try {
    mkdirSync(h2.hc, { recursive: true })
    symlinkSync(victim, join(h2.hc, 'ChatStorage.sqlite.new'))
    const r = await askHelper(h2.sock, 'copy ', 3000)
    assert.ok(r.stamp, r.error)
    assert.equal(readFileSync(victim, 'utf8'), 'do not touch')
    assert.ok(!lstatSync(join(h2.hc, 'ChatStorage.sqlite.new')).isSymbolicLink())
  } finally { await h2.stop() }
})

test('bridge and helper disagree on the folder: an error, never a rename of some other file', opts, async () => {
  const h = await startHelper()
  try {
    const x = new History({ source: h.src, workDir: join(tmp(), 'another-folder'), maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy })
    await assert.rejects(x.refresh(), /different folder/)
  } finally { await h.stop() }
})

test('waiting for Full Disk Access: the helper steps aside by itself so a fresh start can see the switch (no manual restart)', opts, async () => {
  const src = makeChatStorage(tmp())
  const h = await startHelper({ src, noPopup: true, flags: ['-DFDA_RECHECK_SECS=0'] })
  const exited = new Promise<number | null>(r => h.proc.on('exit', code => r(code)))
  const r = await askHelper(h.sock, 'copy ', 3000)
  assert.equal(r.needsFda, true, 'answered first')
  assert.equal(await exited, 0, 'then exits cleanly; launchd (KeepAlive) starts it again')
  assert.match(h.log(), /restarting to look again/)
  assert.ok(existsSync(h.sock + '.lock'), 'the lock file stays, so the bridge still counts the helper as installed')
  // While it is away the bridge must not copy by itself.
  const x = new History({ source: src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy })
  await assert.rejects(x.refresh(), /history helper is not answering/)
})

test('helper: one instance only; its socket is private to him', opts, async () => {
  const h = await startHelper()
  try {
    const second = spawnSync(build(), [h.src, h.sock, join(h.hc, 'x.new'), join(h.hc, 'p'), join(h.hc, 'n')], { encoding: 'utf8', timeout: 5000 })
    assert.equal(second.status, 1)
    assert.match(second.stderr, /already running/)
    assert.equal((await askHelper(h.sock, 'status', 3000)).pid, h.pid, 'the first one still owns the socket')
    const mode = execFileSync('stat', ['-f', '%Lp', h.sock], { encoding: 'utf8' }).trim()
    assert.equal(mode, '600')
  } finally { await h.stop() }
})

test('installed build: paths are fixed inside the program; it refuses any argument (Full Disk Access can\'t be pointed elsewhere)', opts, () => {
  // Run WITH an argument only: the refusal comes before it touches anything. Never run it bare in a test
  // (that would be the real helper asking macOS for WhatsApp's data).
  const real = join(tmp(), 'wa-history-copy')
  const env = { ...process.env, CLAUDE_WA_STATE: '', CLAUDE_WA_NO_CONFIG: '1' } // the default state folder
  execFileSync('/bin/zsh', [SCRIPT, 'build-to', real], { env }) // the same recipe `build` and `install` use
  assert.match(spawnSync('codesign', ['-dv', real], { encoding: 'utf8' }).stderr, /flags=0x[0-9a-f]+\([^)]*runtime[^)]*\)/,
    'hardened runtime: no other program can load code into it and borrow its access')
  const r = spawnSync(real, ['/etc/hosts'], { encoding: 'utf8', timeout: 5000 })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /takes no arguments/)
  const text = execFileSync('strings', [real], { encoding: 'utf8' })
  assert.match(text, /Library\/Group Containers\/group\.net\.whatsapp\.WhatsApp\.shared\/ChatStorage\.sqlite/)
  assert.match(text, new RegExp(`/\\.${PRODUCT.name}/state`), 'the default state folder (the product\'s), compiled in')
  assert.match(text, /%s\/history-copy\/ChatStorage\.sqlite\.new/)
  assert.match(text, /%s\/history-helper\.no-popup/)
  assert.doesNotMatch(execFileSync('nm', ['-u', real], { encoding: 'utf8' }), /getenv/, 'no environment variable can move its paths')
})

test('setup builds the helper for his own state folder: it is compiled in, nothing at run time can move it', opts, () => {
  const real = join(tmp(), 'wa-history-copy')
  const state = join(tmp(), 'his state')
  execFileSync('/bin/zsh', [SCRIPT, 'build-to', real], { env: { ...process.env, CLAUDE_WA_STATE: state, CLAUDE_WA_NO_CONFIG: '1' } })
  const text = execFileSync('strings', [real], { encoding: 'utf8' })
  assert.ok(text.includes(state), 'his state folder is inside the program')
  assert.doesNotMatch(text, /\/Users\/[a-z]/, 'no one else\'s home folder is inside it')
  const r = spawnSync(real, ['x'], { encoding: 'utf8', timeout: 5000 })
  assert.match(r.stderr, /takes no arguments/)
})

/** WhatsApp's layout: media files under <its folder>/Message/Media, the database stores "Media/…". */
function withMedia(): { src: string; dir: string } {
  const src = makeChatStorage(tmp())
  const dir = dirname(src)
  mkdirSync(join(dir, 'Message/Media/chat1/a/b'), { recursive: true })
  writeFileSync(join(dir, 'Message/Media/chat1/a/b/photo-1.jpg'), 'JPEGBYTES')
  writeFileSync(join(dir, 'Message/Media/chat1/a/b/note-1.opus'), 'OPUSBYTES')
  writeFileSync(join(dir, 'secret.txt'), 'NOT FOR YOU')
  const db = new DatabaseSync(src)
  db.prepare('INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE) VALUES (?,?,?,?)').run(2, 20, 'Media/chat1/a/b/photo-1.jpg', null)
  db.prepare('INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE) VALUES (?,?,?,?)').run(3, 21, 'Media/chat1/a/b/note-1.opus', null)
  db.prepare('INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE) VALUES (?,?,?,?)').run(4, 22, null, null) // never downloaded on this Mac
  const m = db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  m.run(20, 0, 1, 2, null, 2, 1, null, null, 'P-1', null)
  m.run(21, 0, 3, 2, null, 3, 2, null, null, 'V-1', null)
  m.run(22, 0, 1, 2, null, 4, 3, null, null, 'P-2', null)
  db.close()
  return { src, dir }
}

test('get_media: the helper copies one photo or voice note into the bridge\'s folder; voice notes are transcribed once, on this Mac', opts, async () => {
  const { src } = withMedia()
  const h = await startHelper({ src })
  const heard: string[] = []
  const x = new History({
    source: src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy,
    transcribe: async p => { heard.push(p); return 'kal ka plan confirm karo' },
  })
  try {
    await x.refresh()
    const msgs = x.readChat('c2').messages
    assert.ok(msgs.find(m => m.ref === 'm20')!.file && msgs.find(m => m.ref === 'm21')!.file)
    assert.equal(msgs.find(m => m.ref === 'm22')!.file, undefined, 'not downloaded = no file')

    const photo = await x.media('m20')
    assert.equal(photo.kind, 'image')
    assert.equal(dirname(photo.path), h.hc)
    assert.match(photo.path, /\/media-[0-9a-f]{16}-photo-1\.jpg$/)
    assert.equal(readFileSync(photo.path, 'utf8'), 'JPEGBYTES')
    assert.equal(photo.transcript, undefined)

    const note = await x.media('m21')
    assert.equal(note.kind, 'voice note')
    assert.equal(note.transcript, 'kal ka plan confirm karo')
    assert.equal((await x.media('m21')).transcript, 'kal ka plan confirm karo')
    assert.equal(heard.length, 1, 'the transcript is kept, whisper runs once per file')

    await assert.rejects(x.media('m22'), /never downloaded/)
    rmSync(join(dirname(src), 'Message/Media/chat1/a/b/photo-1.jpg'))
    await assert.rejects(x.media('m20'), /no longer on this Mac/)
  } finally { x.close(); await h.stop() }
})

test('get_media: the helper reads nothing outside WhatsApp\'s Message/Media folder, whatever it is asked', opts, async () => {
  const { src, dir } = withMedia()
  symlinkSync(join(dir, 'secret.txt'), join(dir, 'Message/Media/chat1/link.jpg'))
  const outside = tmp()
  writeFileSync(join(outside, 'x.jpg'), 'ELSEWHERE')
  symlinkSync(outside, join(dir, 'Message/Media/away'))
  const h = await startHelper({ src })
  try {
    for (const bad of ['../secret.txt', 'Media/../../secret.txt', '/etc/hosts', 'secret.txt', 'Message/../secret.txt', 'ChatStorage.sqlite',
      'Media/chat1/link.jpg', 'Media/away/x.jpg', 'Media/chat1/a/b/photo-1.jpg;rm', 'Media/chat1\na']) {
      const r = await askHelper(h.sock, `media ${bad}`, 3000)
      assert.equal(r.path, undefined, `refused: ${bad}`)
    }
    assert.deepEqual((existsSync(h.hc) ? readdirSync(h.hc) : []).filter(f => f.startsWith('media-')), [], 'nothing was copied')
    const a = (await askHelper(h.sock, 'media Message/Media/chat1/a/b/photo-1.jpg', 3000)).path
    assert.ok(a, 'the "Message/Media/…" spelling works too')
    mkdirSync(join(dir, 'Message/Media/chat2'), { recursive: true })
    writeFileSync(join(dir, 'Message/Media/chat2/photo-1.jpg'), 'OTHER')
    const b = (await askHelper(h.sock, 'media Media/chat2/photo-1.jpg', 3000)).path
    assert.notEqual(a, b, 'same file name in two places: two copies, never one overwriting the other')
    assert.equal(readFileSync(a!, 'utf8'), 'JPEGBYTES')
    assert.equal((await askHelper(h.sock, 'media Media/chat1/a/b/photo-1.jpg', 3000)).path, a, 'both spellings of one file share its copy')
  } finally { await h.stop() }
})

test('get_media in no-pop-up mode without Full Disk Access: WhatsApp\'s folder stays untouched', opts, async () => {
  const { src } = withMedia()
  const h = await startHelper({ src, noPopup: true })
  const x = new History({ source: src, workDir: h.hc, maxAgeMs: 0, helperSocket: h.sock, copier: bridgeMustNotCopy })
  try {
    const r = await askHelper(h.sock, 'media Media/chat1/a/b/photo-1.jpg', 3000)
    assert.equal(r.needsFda, true)
    assert.deepEqual((existsSync(h.hc) ? readdirSync(h.hc) : []).filter(f => f.startsWith('media-')), [])
  } finally { x.close(); await h.stop() }
})
