// The link step when WhatsApp gives no code to scan (23 Dec 2026). Reports from 0.11.3 to 0.11.8 said NEVER_LINKED and
// nothing else; on such a Mac the screen could stay empty until Ctrl-C, and the setup then ended on "scan the code". Each
// story runs the real link step (its process, its screen in a real terminal, its page) against a stand-in WhatsApp that
// does what the story says, then the bridge as it starts on that Mac, and the setup's own last screen.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Bridge, realWhatsApp } from '../src/bridge.ts'
import { decideBreaks } from '../src/lib/break-report.ts'
import { problemShape } from '../src/lib/problem-report.ts'
import { onTerminal, shq, tick, tmp } from './helpers.ts'

const REPO = fileURLToPath(new URL('..', import.meta.url))

// ---- a WhatsApp that does what the story says ---------------------------------------------------------------------------

/** what WhatsApp does on one connection, in order, 40 ms apart: 'code' = a code to scan (it goes on once that is shown), 'scan' = the phone scanned it (the same),
 *  'open' = linked, a number = it closes the connection with that code */
type Conn = ('code' | 'scan' | 'late code' | 'open' | number)[]
/** NODE_OPTIONS that give a child `bridge.ts` this WhatsApp: one list per connection, the last one for every later one */
function whatsApp(...conns: Conn[]): string {
  const dir = tmp()
  writeFileSync(join(dir, 'baileys.mjs'), `import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
export const initAuthCreds = () => ({}), BufferJSON = { replacer: (_k, v) => v, reviver: (_k, v) => v }, proto = {}
export const makeCacheableSignalKeyStore = keys => keys, Browsers = { macOS: n => ['Mac OS', n, '14.0'] }
export const fetchLatestWaWebVersion = async () => ({ version: [2, 3000, 1], isLatest: true })
const conns = ${JSON.stringify(conns)}
let n = 0
export default cfg => {
  const ev = new EventEmitter(), todo = [...conns[Math.min(n++, conns.length - 1)]]
  setInterval(() => {}, 1e6)
  const next = () => {
    const what = todo.shift()
    if (what === undefined) return
    if (what === 'code' || what === 'late code') { ev.emit('creds.update', {}); ev.emit('connection.update', { qr: '2@' + 'A'.repeat(200) }) }
    else if (what === 'scan') ev.emit('connection.update', { isNewLogin: true, qr: undefined })
    else if (what === 'open') ev.emit('connection.update', { connection: 'open' })
    else ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: what } } } })
    what === 'code' ? shown('alt="The code to scan"', next) : what === 'scan' ? shown('<h1>Scanned', next) : setTimeout(next, 40)
  }
  const shown = (words, then, tries = 400) => {
    let on = false
    try { on = readFileSync(process.env.CLAUDE_WA_STATE + '/pair.html', 'utf8').includes(words) } catch {}
    setTimeout(on || !tries ? then : () => shown(words, then, tries - 1), on ? 60 : 25)
  }
  setTimeout(next, 40)
  return { ev, ws: null, end() {}, async logout() {} }
}
`)
  writeFileSync(join(dir, 'hook.mjs'), `import { registerHooks } from 'node:module'
registerHooks({ resolve: (s, c, next) => s === '@whiskeysockets/baileys' ? { url: ${JSON.stringify(pathToFileURL(join(dir, 'baileys.mjs')).href)}, shortCircuit: true } : next(s, c) })
`)
  return `--import=${pathToFileURL(join(dir, 'hook.mjs')).href}`
}
/** "no code yet" after 1 second, given up after 3 (15 and 120 in life) */
const QUICK = '1 3'
const env = (state: string, wa: string, wait = QUICK) => ({ ...process.env, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_STATE: state, CLAUDE_WA_LINK_WAIT: wait, NODE_OPTIONS: wa, NO_COLOR: '1' })

/** The link step with its page, until it ends by itself or `stop` is sent once `until` holds. */
async function pairRun(state: string, wa: string, o: { until?: (out: string) => boolean; stop?: NodeJS.Signals; wait?: string } = {}) {
  const p = spawn(process.execPath, [join(REPO, 'src', 'bridge.ts'), '--pair'], { env: env(state, wa, o.wait), stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', err = '', stopped = false
  const pages: string[] = []
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  let done = false
  const ended = new Promise<number | null>(r => p.on('exit', c => { done = true; r(c) }))
  for (let i = 0; i < 600 && !done; i++) {
    const now = page(state)
    if (now && now !== pages.at(-1)) pages.push(now)
    if (o.until && !stopped && o.until(out)) { stopped = true; p.kill(o.stop ?? 'SIGTERM') }
    await tick(25)
  }
  if (!done) p.kill('SIGKILL')
  const code = await ended
  return { code: done ? code : 'still running', out, err, pages: [...pages, page(state)] }
}
/** the page's words, without its pictures and styles */
const page = (state: string) => {
  try { return readFileSync(join(state, 'pair.html'), 'utf8').replace(/data:image\/png;base64,[A-Za-z0-9+/=]+/g, '').replace(/<style>[\s\S]*?<\/style>/, '') } catch { return '' }
}
const HAS_CODE = /alt="The code to scan"/, KEEPS_UP = /http-equiv="refresh"/

/** what this Mac's bridge then reports, started on that state as main() does */
async function reports(state: string): Promise<string> {
  const lib = { default: () => { throw new Error('never connects') }, initAuthCreds: () => ({}), BufferJSON: { replacer: (_k: string, v: unknown) => v, reviver: (_k: string, v: unknown) => v }, proto: {}, makeCacheableSignalKeyStore: (k: unknown) => k }
  const wa = await realWhatsApp(join(state, 'session'), { requireLinked: true, lib })
  const b = new Bridge({ stateDir: state, port: 0, token: 't', history: null, linkedAt: () => null, makeSocket: wa.make })
  if (existsSync(join(state, 'session', 'creds.json'))) await b.connect(); else b.noLogin()
  const health = { status: b.status, logoutCode: b.logoutCode }
  await b.stop()
  const [r] = decideBreaks({}, { now: Date.now(), bridgeLog: null, root: REPO, health, network: () => true, note: null, blocked: null, oldestUnanswered: null }).breaks
  assert.equal(problemShape({ version: '0.11.9', from: '0.11.9', macos: '15.6.1', chip: 'arm64', node: '24.22.3', ...r! }), null, 'the shape the server takes')
  return `${r!.step} ${r!.code}`
}

const CHECK = "Check this Mac's internet: a VPN or an office network can block WhatsApp."

test('no code from WhatsApp: the page says it is getting one, then that none has come and what to check, then that it stopped trying; the report says no code', async () => {
  for (const [why, wa] of [['refused every time', whatsApp([405])], ['nothing answers', whatsApp([])]] as const) {
    const state = tmp()
    const r = await pairRun(state, wa)
    assert.equal(r.code, 4, `${why}; before: it went on for ever, and the page said "Getting a code" for ever. ${r.err}`)
    const heads = r.pages.map(p => /<h1>(.*?)<\/h1>/.exec(p)?.[1])
    assert.deepEqual(heads.filter((h, i) => h !== heads[i - 1]), ['Getting a code from WhatsApp…', 'No code from WhatsApp yet', 'WhatsApp sent no code'], why)
    assert.ok(r.pages.slice(1).filter(p => /No code|sent no code/.test(p)).every(p => p.includes(CHECK) && KEEPS_UP.test(p)), 'what to check; and it keeps refreshing, so a new link shows its code there')
    assert.match(r.pages.at(-1)!, /Then ask Claude to link WhatsApp again, or run ~\/\.alfred\/current\/bin\/cli link in Terminal\. The code shows here\./)
    assert.match(r.out, /^PAIR_PAGE .*\nNO_CODE_YET\nNO_CODE\n$/, 'for bin/cli, which waits on these')
    assert.equal(await reports(state), 'whatsapp NEVER_LINKED_NO_CODE', 'before: NEVER_LINKED, the same as a code nobody scanned')
  }
})

test('the report never says "shown, not scanned" of a code followed by refusals, or of a scan WhatsApp turned down', async () => {
  // a code, its connection lost, then WhatsApp refuses every retry (the fault an earlier attempt at this had)
  let state = tmp()
  let r = await pairRun(state, whatsApp(['code', 408], [405]))
  assert.equal(r.code, 4)
  assert.match(r.out, /QR_READY\nNO_CODE_YET\nNO_CODE\n$/)
  assert.doesNotMatch(r.pages.at(-1)!, HAS_CODE, 'the dead code is gone from the page')
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED_NO_CODE')
  // the same, stopped by the person or the setup in the middle of the refusals
  state = tmp()
  r = await pairRun(state, whatsApp(['code', 408], [405]), { until: out => out.includes('NO_CODE_YET'), stop: 'SIGINT', wait: '1 60' })
  assert.equal(r.code, 4, 'Ctrl-C with no code there: that is how it ended')
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED_NO_CODE')
  // scanned, turned down, a new code shown, nobody scans that one
  state = tmp()
  r = await pairRun(state, whatsApp(['code', 'scan', 515], [401], ['code']), { until: out => (out.match(/QR_READY/g) ?? []).length === 2 })
  assert.equal(r.code, 143)
  assert.ok(r.pages.some(p => p.includes('<h1>Scanned. Finishing the link…</h1>')), 'between the scan and the answer the page says so')
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED', 'not known')
  // the same, with one more code made after the scan, before WhatsApp closed that connection (its library's timer goes on)
  state = tmp()
  r = await pairRun(state, whatsApp(['code', 'scan', 'late code', 515], [401], ['code']), { until: out => (out.match(/QR_READY/g) ?? []).length === 2 })
  assert.equal(r.code, 143)
  assert.equal(r.pages.filter(p => HAS_CODE.test(p)).length, 2, 'the late one never shows: it is dead')
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED', 'before the fresh review: NEVER_LINKED_NOT_SCANNED')
  // scanned and turned down twice: a failed link, as before
  state = tmp()
  r = await pairRun(state, whatsApp(['code', 'scan', 515], [401], ['code', 'scan', 515], [401]))
  assert.equal(r.code, 2)
  assert.match(r.out, /PAIR_FAILED logged out\n$/)
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED')
})

test('a code nobody scanned is reported as that; skipped at once keeps what an earlier link step found; linked clears it', async () => {
  const state = tmp()
  const wait = '15 120'
  let r = await pairRun(state, whatsApp(['code']), { until: out => out.includes('QR_READY'), wait })
  assert.equal(r.code, 143)
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED_NOT_SCANNED')
  // `link` again, no code this time
  r = await pairRun(state, whatsApp([405]))
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED_NO_CODE', 'the last link step that got anywhere is the one it tells of')
  // and again, Ctrl-C in its first second: nothing new is known
  r = await pairRun(state, whatsApp([]), { until: out => out.includes('PAIR_PAGE'), stop: 'SIGINT', wait })
  assert.equal(r.code, 130)
  assert.match(r.pages.at(-1)!, /<h1>Not linked<\/h1>/)
  assert.equal(await reports(state), 'whatsapp NEVER_LINKED_NO_CODE')
  // set up by a version before this one, or never tried: not known
  assert.equal(await reports(tmp()), 'whatsapp NEVER_LINKED')
  const linked = tmp()
  await pairRun(linked, whatsApp([405]))
  assert.ok(existsSync(join(linked, 'link-end')))
  r = await pairRun(linked, whatsApp(['code', 'scan', 515], ['open']), { until: out => out.includes('LINKED') })
  assert.equal(r.code, 0)
  assert.ok(!existsSync(join(linked, 'link-end')), 'nothing left of the link that failed')
})

// ---- in Terminal, with the setup's last screen --------------------------------------------------------------------------

const cli = readFileSync(join(REPO, 'bin', 'cli'), 'utf8')
const fn = (name: string) => { const f = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?\\n\\}`, 'm').exec(cli)?.[0]; assert.ok(f, `${name} is in bin/cli`); return f }
/** the setup's own WhatsApp step and last screen, as they are in bin/cli, around the real link step (which finds no login) */
function setupScript(state: string, fancy: boolean): string {
  const app = tmp()
  symlinkSync(REPO, join(app, 'current'))
  const step = /^  # 3\. WhatsApp\n[\s\S]*?\n  fi\n/m.exec(cli)?.[0]
  const last = /^  # 7\. What to do now\n(  finish_screen.*\n)/m.exec(cli)?.[1]
  const check = /^NO_CODE_CHECK=.*$/m.exec(cli)?.[0] ?? ''
  assert.ok(step && last)
  return `RUN='curl -fsSL https://udayan.co/alfred/install | bash' ME='~/.alfred/current/bin/cli' TITLE=Alfred NAME=alfred FANCY=${fancy ? 1 : 0} DOMAIN=gui/0 LABEL_PREFIX=test.alfred STANDIN_VAR=NO_BROWSER NO_BROWSER=1 DONE=()\n` +
    `NODE=${shq(process.execPath)} STATE=${shq(state)} APP=${shq(app)} LOG=${shq(join(app, 'log'))} CONF=/dev/null\nLINK_WHY=\n` +
    `wa_linked() { return 1 }\nlaunchctl() { : }\ngone() { : }\nload_conf() { : }\nload_service() { : }\nsetup_report() { print -r -- $1 >> ${shq(join(app, 'report'))} }\n` +
    `clear_screen() { (( FANCY )) && print -n "\\e[2J\\e[H" }\nrule() { : }\nhooked() { return 1 }\nskilled() { return 1 }\nsetup_asks() { : }\nsay() { print -r -- "$*" }\n` +
    `okline() { print -r -- "ok: $1 ($2)" }\nskipline() { print -r -- "skipped: $1 ($2)" }\nwarn() { print -r -- "note: $1\${2:+ ($2)}" }\nok() { print -r -- "ok: $1" }\ndone_add() { print -r -- "$1" }\nheader() { : }\n` +
    `${check}\n${fn('end_pair')}\n${fn('link_whatsapp')}\n${fn('finish_screen')}\n${fn('cmd_link')}\nsetup() {\n${step}${last}}\n`
}
const flat = (s: string) => s.replace(/\s+/g, ' ')
/** what a person sees, one entry per screen (each starts with the clear) */
const screens = (out: string) => out.replace(/\r/g, '').split('\x1b[2J\x1b[H').map(s => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')).filter(s => s.trim())

test('in Terminal: never an empty screen; no code is said while it waits, and the last screen says there was no code to scan', () => {
  const state = tmp()
  const r = onTerminal(`${setupScript(state, true)}setup\n`, env(state, whatsApp([405])))
  const seen = screens(r.out)
  assert.match(seen[0]!, /^  Link WhatsApp\n\n  Getting a code from WhatsApp…\n/, 'before: nothing at all until a code came')
  assert.match(seen[1]!, /^  Link WhatsApp\n\n  No code from WhatsApp yet\. Still trying…\n/)
  assert.ok(seen[1]!.includes(CHECK) && seen[1]!.includes('(Ctrl-C to skip; later: ~/.alfred/current/bin/cli link)'))
  const last = flat(seen.at(-1)!)
  assert.ok(last.includes(`Almost there. WhatsApp sent no code to scan, so Alfred can't answer you. ${CHECK} Then run ~/.alfred/current/bin/cli link and scan the code.`), last)
  assert.doesNotMatch(last, /When you have your phone|You're set up|Say hi/, 'before: "When you have your phone, run ~\/\.alfred\/current\/bin\/cli link and scan the code"')
  assert.match(seen.at(-2)!, /WhatsApp not linked: it sent no code \(~\/\.alfred\/current\/bin\/cli link tries again\)/)
  assert.deepEqual(seen.flatMap(s => s.split('\n')).filter(l => l.length > 80 && !/^(ok|skipped):/.test(l)), [], 'each line fits an 80-column window')
  // `link`, the same
  const again = onTerminal(`${setupScript(state, true)}cmd_link\n`, env(state, whatsApp([405])))
  assert.ok(flat(screens(again.out).at(-1)!).includes(`note: WhatsApp is not linked: it sent no code to scan ${CHECK} Then: ~/.alfred/current/bin/cli link`), again.out)
})

test('in Terminal: a code that comes replaces the waiting screen; a dead one leaves it; Ctrl-C and a link turned down each end on their own words', () => {
  // a code, lost, a new one: the dead one is not left on the screen in between. Then Ctrl-C
  let state = tmp()
  const wait = '15 120'
  let r = onTerminal(`${setupScript(state, true)}setup\n`, env(state, whatsApp(['code', 408], ['code']), wait), { after: /Waiting for the scan[\s\S]*Getting a code[\s\S]*Waiting for the scan/, press: '\x03' })
  let seen = screens(r.out)
  assert.deepEqual(seen.slice(0, 4).map(s => (/Point it at this code/.test(s) ? 'code' : /Getting a code/.test(s) ? 'getting one' : s)), ['getting one', 'code', 'getting one', 'code'])
  assert.match(flat(seen.at(-1)!), /Almost there\. WhatsApp isn't linked yet, so Alfred can't answer you\. When you have your phone, run this and scan the code: ~\/\.alfred\/current\/bin\/cli link/, 'a code was there: as before')
  // scanned, turned down, scanned again, turned down
  state = tmp()
  r = onTerminal(`${setupScript(state, true)}setup\n`, env(state, whatsApp(['code', 'scan', 515], [401], ['code', 'scan', 515], [401]), wait))
  seen = screens(r.out)
  assert.ok(seen.some(s => s.includes('Scanned. Finishing the link with WhatsApp…')))
  assert.match(flat(seen.at(-1)!), /Almost there\. WhatsApp turned the link down, so Alfred can't answer you\. Run ~\/\.alfred\/current\/bin\/cli link and scan the new code\./)
})

test('set up from the Claude app: the log says none has come yet, and ends on what really happened, with "Done" still its first word', () => {
  for (const [wa, last, link] of [
    [whatsApp([405]), `Done, except WhatsApp isn't linked: it sent no code to scan, so Alfred can't answer. ${CHECK} Then ask Claude to link Alfred's WhatsApp.`, 'note: WhatsApp is not linked: it sent no code to scan'],
    [whatsApp(['code', 'scan', 515], [401], ['code', 'scan', 515], [401]), "Done, except WhatsApp isn't linked: it turned the link down, so Alfred can't answer. Ask Claude to link Alfred's WhatsApp: that shows a new code.", 'note: WhatsApp is not linked: it turned the link down (~/.alfred/current/bin/cli link shows a new code)'],
  ] as const) {
    const run = (what: string) => { const state = tmp(); return spawnSync('/bin/zsh', ['-c', `${setupScript(state, false)}${what}\n`], { env: env(state, wa), encoding: 'utf8', timeout: 60_000 }).stdout }
    const log = run('setup')
    assert.ok(log.split('\n').includes(last), log)
    if (last.includes('no code')) assert.ok(log.includes(`\n  No code from WhatsApp yet. Still trying.\n  ${CHECK}\n`), log)
    assert.ok(run('cmd_link').split('\n').includes(link))
    // the chat's wait ends on it, and SETUP.md says what to do then
    const setup = flat(readFileSync(join(REPO, 'SETUP.md'), 'utf8'))
    assert.match(last, /^Done[.,]/)
    assert.ok(setup.includes(`The setup ended with "${last.split(',').slice(0, 2).join(',').replace(' to scan', '')}`), 'SETUP.md step 7 knows this ending')
  }
})
