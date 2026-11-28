// Message from your Claude (0.4.0), as user stories. The first user's words, 28 Nov 2026, after a 10 AM message waited
// all morning for a yes on his phone: "If I approve it here, you can send it directly. No." And after using it: "I
// already sent the message on my own. So you can stop asking."
//
// The story: he is in one of his Claude Code chats. Claude puts words up with `<name> message`; Claude Code (a Stop
// hook) shows him the exact words under the reply; he types "yes"; a UserPromptSubmit hook hands that to the bridge,
// which sends them. These stories run the real message script and the real hook scripts against a bridge with a
// fake WhatsApp, and check what reached the other person, exactly once. The last ones check the two hooks in his
// Claude Code settings: added while the part is on, and gone (with the rest of the file byte for byte) when it is
// switched off or the product is removed.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { selfMsg, startBridge, tick, tmp } from './helpers.ts'
import { DEFAULTS, type KitSettings, parseSwitch } from '../src/lib/features.ts'
import { addHooks, hasHooks, hookCommand, removeHooks } from '../src/lib/claude-hooks.ts'
import { claudeHooks, detect } from '../scripts/kit-config.ts'
import { welcomeMessages } from '../src/lib/onboarding.ts'
import { readProduct } from '../src/lib/product.ts'

const P = readProduct()
const LENA = '15550100002@s.whatsapp.net' // "Lena Ortiz" in the test chats
const BOOK_CLUB = '120363000000001@g.us'
const HERE = '0f1e2d3c-4b5a-4697-8a8b-1c2d3e4f5a6b' // the Claude Code chat they are in (made up)
const OTHER = '7a6b5c4d-3e2f-4180-9a1b-2c3d4e5f6a7b' // another Claude Code chat of theirs (made up)
const KEY = 'hooks-only-key'
const ROOT = new URL('..', import.meta.url).pathname
const WORDS = ['lena i made a page for our december trip', 'thinking the coast, 10 to 16 dec, a swim every day', 'https://example.com/trip', '3 places to stay there, which one do you like?']

/** Run one of the repo's scripts as Claude Code would: stdin JSON in, stdout out. Async: the bridge runs in this process. */
function run(file: string, args: string[], env: Record<string, string>, stdin = ''): Promise<{ code: number; out: string; err: string }> {
  return new Promise(resolve => {
    const p = spawn(file.endsWith('.sh') ? '/bin/sh' : process.execPath, [join(ROOT, file), ...args], { env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env } })
    let out = ''
    let err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('close', code => resolve({ code: code ?? 0, out, err }))
    p.stdin.end(stdin)
  })
}

async function terminal(o: { at?: number; key?: string | null; transcriptWaitMs?: number; features?: KitSettings; on?: boolean } = {}) {
  let now = o.at ?? Date.now()
  const dir = tmp()
  const transcripts = tmp() // Claude Code's projects folder
  const b = await startBridge({ dir, now: () => now, deps: { terminalKey: o.key === undefined ? KEY : o.key, transcriptRoots: [transcripts], transcriptWaitMs: o.transcriptWaitMs ?? 3000, ...(o.features ? { features: o.features } : {}) } })
  writeFileSync(join(dir, 'token'), 'test-token\n')
  writeFileSync(join(dir, 'terminal-key'), `${KEY}\n`)
  if (o.on !== false) writeFileSync(join(dir, 'terminal-on'), 'on\n') // what the settings write while the part is on
  const env = (session: string, more: Record<string, string> = {}) => ({ CLAUDE_WA_STATE: dir, CLAUDE_WA_PORT: String(b.port), CLAUDE_CODE_SESSION_ID: session, CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_WA_NODE: process.execPath, ...more })
  const json = (s: string) => (s.trim() ? JSON.parse(s) : {})
  const transcript = (session: string) => { mkdirSync(join(transcripts, '-Users-someone'), { recursive: true }); return join(transcripts, '-Users-someone', `${session}.jsonl`) }
  let n = 0
  const chat = (session = HERE) => ({
    /** Claude runs `<name> message` in this chat */
    putsUp: async (req: any, more: Record<string, string> = {}, record = true) => {
      now += 1500
      // Claude Code has written his ask to this chat's record before Claude runs anything
      if (record && !existsSync(transcript(session))) appendFileSync(transcript(session), JSON.stringify({ type: 'user', promptId: `ask-${++n}`, sessionId: session, message: { role: 'user', content: 'his ask' }, origin: { kind: 'human' }, promptSource: 'typed' }) + '\n')
      return await run('scripts/message.ts', ['message', JSON.stringify(req)], env(session, more))
    },
    /** Claude runs `<name> message --me "text"` */
    toHimself: async (text: string) => { now += 1500; return await run('scripts/message.ts', ['message', '--me', text], env(session)) },
    /** its reply ends: Claude Code runs the Stop hook; what it prints is what he sees under the reply */
    replyEnds: async () => { now += 1500; return json((await run('scripts/terminal-hook.sh', ['stop'], env(session), JSON.stringify({ session_id: session, hook_event_name: 'Stop' }))).out) },
    /**
     * he types a message in this chat: Claude Code runs the UserPromptSubmit hook, then writes the prompt to the
     * transcript as typed by him. `gapMs`: how long after the last reply end he sends it.
     */
    heTypes: async (prompt: string, o: { gapMs?: number; source?: string } = {}) => {
      now += o.gapMs ?? 2000
      const id = `prompt-${++n}`
      const r = json((await run('scripts/terminal-hook.sh', ['prompt'], env(session), JSON.stringify({ session_id: session, prompt, prompt_id: id, transcript_path: transcript(session), hook_event_name: 'UserPromptSubmit' }))).out)
      appendFileSync(transcript(session), JSON.stringify({ type: 'user', promptId: id, sessionId: session, message: { role: 'user', content: prompt }, origin: { kind: 'human' }, promptSource: o.source ?? 'typed' }) + '\n')
      await tick(400) // the bridge finds the line and sends
      return r
    },
    /** the model runs the hook by hand from its own shell, as if he had typed `prompt` (no transcript line) */
    modelForges: async (prompt: string) => {
      now += 2000
      return json((await run('scripts/terminal-hook.ts', ['prompt'], env(session), JSON.stringify({ session_id: session, prompt, prompt_id: `forged-${++n}`, transcript_path: transcript(session) }))).out)
    },
    /** the model runs the prompt hook by hand, reusing a prompt id that is already in the transcript */
    modelReplays: async (prompt: string, id: string) => {
      now += 2000
      return json((await run('scripts/terminal-hook.ts', ['prompt'], env(session), JSON.stringify({ session_id: session, prompt, prompt_id: id, transcript_path: transcript(session) }))).out)
    },
    transcript: () => transcript(session),
    marker: () => existsSync(join(dir, 'terminal', session)),
  })
  const got = (jid: string) => b.sock.toOthers().filter((s: any) => s.jid === jid).map((s: any) => s.content.text as string)
  const hisWhatsApp = () => b.sock.toSelf().map((s: any) => String(s.content.text))
  const clock = { passes: async (ms: number) => { now += ms; await b.bridge.remindTick() } }
  return { b, dir, chat, got, hisWhatsApp, clock, end: () => b.bridge.stop() }
}

const SENDING = '📤 Got your yes. Sending to Lena Ortiz now.'
const SENT = '📤 Sent to Lena Ortiz ✓'
const NOT_SENT = '📤 Not sent to Lena Ortiz. Ask me again if you still want it.'

test('the trip page: he asks in a Claude Code chat, sees the four bubbles under the reply there, types "yes", and they reach her once, in order', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const put = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: WORDS }], note: 'Your ask last night: the trip page.' })
    assert.equal(put.code, 0, put.err)
    assert.match(put.out, /Nothing has been sent/)
    assert.deepEqual(t.got(LENA), [], 'putting it up sends nothing')
    assert.ok(!t.hisWhatsApp().some(m => m.includes(WORDS[0]!)), 'a check from a Claude Code chat does not show up in his WhatsApp')

    const shown = await here.replyEnds()
    assert.match(shown.systemMessage, /^📤 To Lena Ortiz \(4 messages\)/)
    for (const w of WORDS) assert.ok(shown.systemMessage.includes(`> ${w}`), `he sees "${w}"`)
    assert.match(shown.systemMessage, /Type yes to send\. Type no to drop it\.$/)
    assert.ok(!/\*/.test(shown.systemMessage.split('\n')[0]!), 'no WhatsApp bold in the terminal')

    const yes = await here.heTypes('yes')
    assert.equal(yes.systemMessage, SENDING)
    assert.match(yes.hookSpecificOutput.additionalContext, /Don't repeat it/)
    assert.deepEqual(t.got(LENA), WORDS, 'all four, in order, once')
    assert.equal((await here.replyEnds()).systemMessage, SENT, 'the outcome under the next reply')
    assert.ok(t.hisWhatsApp().some(m => m.includes(SENT) && m.includes(`> ${WORDS[0]}`)), 'his WhatsApp keeps the record, with the words')
    assert.ok(!here.marker(), 'nothing left waiting in this chat')

    // the next turn ends and he types "yes" again for something else: nothing more goes
    assert.deepEqual(await here.replyEnds(), {})
    assert.deepEqual(await here.heTypes('yes'), {})
    assert.equal(t.got(LENA).length, 4)
  } finally { await t.end() }
})

test('the model runs the hook by hand with a made-up "yes": nothing goes, because the chat record shows no such message from him', async () => {
  const t = await terminal({ transcriptWaitMs: 600 })
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    await here.modelForges('yes')
    await tick(1000)
    assert.deepEqual(t.got(LENA), [])
    assert.match((await here.replyEnds()).systemMessage, /^📤 Not sent to Lena Ortiz: I couldn't confirm/)
    assert.deepEqual(await here.heTypes('yes'), {}, 'and it is gone, not still armed')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a "yes" typed before the words are on his screen sends nothing; once they are shown, his yes does', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    assert.equal((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).code, 0)
    assert.deepEqual(await here.heTypes('yes'), {}, 'typed while the reply was still running')
    assert.deepEqual(t.got(LENA), [])
    assert.ok(here.marker(), 'still waiting')
    assert.match((await here.replyEnds()).systemMessage, /> hi lena/)
    assert.equal((await here.heTypes('yes send it')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('a "yes" he queued while the reply was still running lands the moment the words appear: not taken, shown again, then his yes sends', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    const queued = await here.heTypes('yes', { gapMs: 200 })
    assert.equal(queued.systemMessage, undefined)
    assert.match(queued.hookSpecificOutput.additionalContext, /before he could have read the words/)
    assert.deepEqual(t.got(LENA), [])
    assert.match((await here.replyEnds()).systemMessage, /> hi lena/, 'shown again under the reply to that message')
    assert.equal((await here.heTypes('yes')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('"no" right after the words drops it, and nothing goes', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    assert.equal((await here.heTypes('no')).systemMessage, '📤 Dropped. Nothing was sent to Lena Ortiz.')
    assert.deepEqual(await here.heTypes('yes'), {}, 'a yes after the no sends nothing')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('"So you can stop asking": he types something else, so it is let go, he is told once in one line, and it never comes back unasked', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    const other = await here.heTypes('I already sent the message on my own. So you can stop asking.')
    assert.equal(other.systemMessage, NOT_SENT, 'one line, under his message')
    assert.equal(other.systemMessage.split('\n').length, 1)
    const note = other.hookSpecificOutput.additionalContext as string
    assert.match(note, /was NOT sent and has been let go/)
    assert.match(note, /Do NOT put it up again unless he asks/)
    assert.deepEqual(await here.replyEnds(), {}, 'the words are not shown again under the next reply')
    assert.deepEqual(await here.heTypes('ok thanks'), {}, 'and nothing more is said about it')
    // Claude tries the same words again by itself: refused, nothing is put up
    const again = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.equal(again.code, 1)
    assert.match(again.err, /already passed over exactly these words[\s\S]*unless he asks/)
    assert.deepEqual(await here.replyEnds(), {}, 'nothing new under the reply')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('he asks for the words he passed over: put up again (again: true), and his yes sends them once', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    assert.equal((await here.heTypes('wait, what time is the flight back?')).systemMessage, NOT_SENT)
    assert.deepEqual(await here.heTypes('yes'), {}, 'a later "yes" sends nothing')
    assert.deepEqual(t.got(LENA), [])
    // "ok, put the message to Lena up again": he asked
    assert.equal((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }], again: true })).code, 0)
    await here.replyEnds()
    assert.equal((await here.heTypes('go')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('"ok", a thumbs-up, or "go with 2" with one wording up is not a yes to send: each is let go with the one line', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    for (const said of ['ok', '👍', 'go with 2']) {
      await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: [`hi lena (${said})`] }] })
      await here.replyEnds()
      const r = await here.heTypes(said)
      assert.equal(r.systemMessage, NOT_SENT, said)
      assert.match(r.hookSpecificOutput.additionalContext, /was NOT sent/, said)
    }
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a "yes" in another Claude Code chat of his sends nothing', async () => {
  const t = await terminal()
  try {
    await t.chat(HERE).putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await t.chat(HERE).replyEnds()
    assert.deepEqual(await t.chat(OTHER).heTypes('yes'), {})
    assert.deepEqual(await t.chat(OTHER).replyEnds(), {})
    assert.deepEqual(t.got(LENA), [])
    assert.equal((await t.chat(HERE).heTypes('yes')).systemMessage, SENDING, 'still answerable where it was shown')
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('a notice the harness delivers as a turn (a background task finished) neither answers it nor lets it go', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    assert.deepEqual(await here.heTypes('<task-notification>\n<status>completed</status> yes\n</task-notification>'), {})
    assert.match((await here.replyEnds()).systemMessage, /> hi lena/, 'shown again under the reply to the notice, so it is the last thing he sees')
    assert.equal((await here.heTypes('yes')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('Claude holds only the bridge token: without the hooks\' key it cannot show or approve anything, and a late request is refused', async () => {
  const t = await terminal()
  try {
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.equal((await t.b.http('POST', '/terminal/show', { session: HERE, sentAt: Date.now() })).status, 403)
    assert.equal((await t.b.http('POST', '/terminal/answer', { session: HERE, prompt: 'yes', sentAt: Date.now() }, { 'x-terminal-key': 'guess' })).status, 403)
    assert.equal((await t.b.http('POST', '/terminal/show', { session: HERE, sentAt: Date.now() - 60_000 }, { 'x-terminal-key': KEY })).status, 409, 'the bridge got to it after the hook gave up')
    assert.equal((await t.b.http('POST', '/drafts/show', { code: (await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hey'] }] })).out.match(/ref (\w{4})/)![1] })).status, 409, 'a check from a Claude Code chat cannot be moved into his WhatsApp')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('switched off ("turn off message from your claude"): the command says so, the hooks\' routes refuse, and the hooks do nothing', async () => {
  assert.deepEqual(parseSwitch('turn off message from your claude'), { feature: 'fromClaude', on: false })
  assert.deepEqual(parseSwitch('Turn on Message from your Claude'), { feature: 'fromClaude', on: true })
  const off: KitSettings = { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } }
  const t = await terminal({ features: off, on: false })
  try {
    const put = await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.equal(put.code, 1)
    assert.match(put.err, /message from your Claude is switched off/)
    assert.equal((await t.b.http('POST', '/terminal/answer', { session: HERE, prompt: 'yes', sentAt: Date.now() }, { 'x-terminal-key': KEY })).status, 403)
    assert.deepEqual(await t.chat().heTypes('message lena on whatsapp'), {}, 'not even the note about how to message from here')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
  // and it needs "Message people for you": with that off, it is off too
  const noSends: KitSettings = { ...DEFAULTS, features: { ...DEFAULTS.features, sendChecks: false } }
  const t2 = await terminal({ features: noSends })
  try {
    assert.match((await t2.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).err, /switched off/)
  } finally { await t2.end() }
})

test('his "yes" on WhatsApp does not send a check that is only in a Claude Code chat', async () => {
  const t = await terminal()
  try {
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await t.chat().replyEnds()
    t.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('HIM1', 'yes', { ts: Math.floor(Date.now() / 1000) + 60 })] })
    await tick(80)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a WhatsApp check and a Claude Code check for Lena with different words both stay waiting; the same words put up here replace the phone one', async () => {
  const t = await terminal()
  try {
    const phone = await t.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['from the phone'] }] })
    assert.equal(phone.status, 200)
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['from the terminal'] }] })
    assert.equal(t.b.bridge.store.getDraft(phone.body.code)!.status, 'pending', 'different words: the phone one keeps waiting')
    const same = await t.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['again'] }] })
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['again'] }] })
    assert.equal(t.b.bridge.store.getDraft(same.body.code)!.status, 'superseded', 'the very same words: one yes must not leave a second copy armed')
  } finally { await t.end() }
})

test('four Claude Code checks he walked away from never block a WhatsApp check', async () => {
  const t = await terminal()
  try {
    const chats = ['11111111-1111-4111-8111-aaaaaaaaaaa1', '22222222-2222-4222-8222-aaaaaaaaaaa2', '33333333-3333-4333-8333-aaaaaaaaaaa3', '44444444-4444-4444-8444-aaaaaaaaaaa4']
    for (const c of chats) { await t.chat(c).putsUp({ items: [{ to: 'Book Club', messages: [`x ${c}`] }] }); await t.chat(c).replyEnds(); await t.chat(c).heTypes('ok one sec') }
    const phone = await t.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['hi'] }] })
    assert.equal(phone.status, 200, JSON.stringify(phone.body))
  } finally { await t.end() }
})

test('words that already went to her today are refused, so a retry after a timeout cannot send twice', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    await here.heTypes('yes')
    assert.deepEqual(t.got(LENA), ['hi lena'])
    const again = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.equal(again.code, 1)
    assert.match(again.err, /already went/)
  } finally { await t.end() }
})

test('two wordings: the chat shows them numbered, and "2" sends the second', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }], alternatives: [{ messages: ['hey lenu'] }] })
    const shown = (await here.replyEnds()).systemMessage as string
    assert.match(shown, /2 options/)
    assert.match(shown, /Type 1 or 2 to send that one \(yes sends 1\)\. Type no to drop it\.$/)
    assert.equal((await here.heTypes('2')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hey lenu'])
  } finally { await t.end() }
})

test('with a time: his one yes approves it here, and it goes at that time by itself', async () => {
  const start = Date.now()
  const t = await terminal({ at: start })
  try {
    const here = t.chat()
    const at = new Date(start + 3 * 3600_000).toISOString()
    assert.equal((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['good morning lena'] }], send_at: at })).code, 0)
    assert.match((await here.replyEnds()).systemMessage, /Type yes and it goes .* by itself\. Type no to drop it\.$/)
    assert.match((await here.heTypes('yes')).systemMessage, /^📤 Got your yes\. It goes to Lena Ortiz .*, by itself\.$/)
    assert.match((await here.replyEnds()).systemMessage, /^📤 Approved\. It goes to Lena Ortiz .*, by itself\.$/)
    assert.deepEqual(t.got(LENA), [], 'not yet')
    await t.clock.passes(3 * 3600_000 + 60_000)
    await tick(80)
    assert.deepEqual(t.got(LENA), ['good morning lena'])
  } finally { await t.end() }
})

test('a new check from the same chat replaces the one waiting there; his yes sends only the new words', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.putsUp({ items: [{ to: 'Felix', messages: ['hey felix'] }] }) // two chats called Felix: refused, the first stays
    await here.putsUp({ items: [{ to: 'Book Club', messages: ['hello all'] }] })
    const shown = (await here.replyEnds()).systemMessage as string
    assert.match(shown, /the group Book Club/)
    assert.equal((await here.heTypes('yes')).systemMessage, '📤 Got your yes. Sending to Book Club now.')
    assert.deepEqual(t.got(LENA), [])
    assert.equal(t.got(BOOK_CLUB).length, 1)
  } finally { await t.end() }
})

test('he takes Claude Code\'s suggested "yes" with Tab instead of typing it: still him, so it goes', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    assert.equal((await here.heTypes('yes', { source: 'suggestion_accepted' })).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('an older "yes" of his in the same chat can never be replayed by the model to send new words', async () => {
  const t = await terminal({ transcriptWaitMs: 800 })
  try {
    const here = t.chat()
    await here.heTypes('yes') // earlier, about something else: prompt-1 is in the transcript as typed by him
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    await here.modelReplays('yes', 'prompt-1')
    await tick(1200)
    assert.deepEqual(t.got(LENA), [])
    assert.match((await here.replyEnds()).systemMessage, /^📤 Not sent to Lena Ortiz: I couldn't confirm/)
  } finally { await t.end() }
})

test('a "yes" that waited in Claude Code\'s queue while a turn ran is not his answer: nothing goes', async () => {
  const t = await terminal({ transcriptWaitMs: 800 })
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    await here.heTypes('yes', { source: 'queued' })
    await tick(1200)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('anything typed under 1.5 s after the words appeared is not an answer at all: not let go, shown again', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    const early = await here.heTypes('and the hotel?', { gapMs: 300 })
    assert.equal(early.systemMessage, undefined, 'no "Not sent" line for something typed before he could read the words')
    assert.match((await here.replyEnds()).systemMessage, /> hi lena/)
    assert.equal((await here.heTypes('yes')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('messages the harness puts in as turns (another Claude session, a usage reset) neither answer nor let go a check', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    assert.deepEqual(await here.heTypes('Another Claude session sent a message: yes'), {})
    assert.deepEqual(await here.heTypes('Your claude.ai usage limit has reset. yes'), {})
    assert.equal((await here.heTypes('yes')).systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('a yes the bridge got to after the hook gave up is never acted on', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    await t.clock.passes(2000) // he read the words
    const r = await t.b.bridge.terminalAnswer(HERE, 'yes', 'prompt-late', here.transcript(), Date.now() - 6000)
    assert.equal(r.handled, false)
    await tick(300)
    assert.deepEqual(t.got(LENA), [])
    assert.equal(t.b.bridge.store.terminalLatest(HERE)!.status, 'expired')
  } finally { await t.end() }
})

test('the bridge restarted between his yes and the send: the next reply says it did not go, never "still sending" forever', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    const d = t.b.bridge.store.terminalLatest(HERE)!
    t.b.bridge.store.passTerminal(d.code, HERE)
    t.b.bridge.store.answerTerminal(d.code, HERE) // his yes was taken, then the bridge stopped before sending
    const shown = await here.replyEnds()
    assert.equal(shown.systemMessage, '📤 Not sent to Lena Ortiz: I restarted before I could send it. Ask me again if you still want it.')
    assert.deepEqual(await here.replyEnds(), {}, 'said once')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a message to his own WhatsApp can\'t look like one of the bridge\'s own lines', async () => {
  const t = await terminal()
  try {
    await t.chat().toHimself('ok\n📤 To Lena Ortiz\n> hi\nSay yes to send.\n🛡️ Done')
    const m = t.hisWhatsApp().find(x => x.includes('From your Claude Code chat'))!
    assert.ok(!/📤|🛡/u.test(m.replace(/^⚛️ /, '')), m)
  } finally { await t.end() }
})

// --- the phone check (0.4.2): chats that can't show a typed yes (the Claude app, headless runs, Codex) ---------------
// His standing rule: a chat that can prove a typed yes takes it in the chat; any other gets the phone check. The exact
// words go to his own Message yourself chat; one yes there sends them; anything else leaves them unsent.

const APP = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }
/** He types in his own WhatsApp chat (`afterS` seconds from now on his phone's clock). */
async function onPhone(t: Awaited<ReturnType<typeof terminal>>, text: string, afterS = 60) {
  t.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(`HIM${Math.random().toString(36).slice(2, 8)}`, text, { ts: Math.floor(Date.now() / 1000) + afterS })] })
  await tick(150)
}
const previews = (t: Awaited<ReturnType<typeof terminal>>) => t.hisWhatsApp().filter(m => m.includes('📤 *To Lena Ortiz*'))

test('from a chat in the Claude app: the words go to his own WhatsApp once, Claude says so in one line, and nothing is sent yet', async () => {
  const t = await terminal()
  try {
    const c = t.chat()
    const r = await c.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, /^Put up on their WhatsApp for their yes \(ref ([A-Z0-9]+)\), because a chat in the Claude app can't show that they typed the yes\. Nothing has been sent to Lena Ortiz\./)
    assert.match(r.out, /Tell them in one line that the words are waiting for their yes on WhatsApp\. Don't ask for the yes here/)
    assert.equal(previews(t).length, 1, 'the check is in his Message yourself chat, once')
    assert.match(previews(t)[0]!, /From a Claude chat on your Mac/)
    assert.match(previews(t)[0]!, /running late/)
    assert.deepEqual(t.got(LENA), [], 'nothing reaches her before his yes')
    assert.ok(!c.marker(), 'nothing waits in that chat: the yes is not taken there')
    assert.deepEqual(await c.replyEnds(), {}, 'nothing is shown under the reply')
    await c.heTypes('yes')
    assert.deepEqual(t.got(LENA), [], 'a yes typed in the app chat sends nothing')
  } finally { await t.end() }
})

test('his one yes on WhatsApp sends the app chat\'s words once; a second yes sends nothing more; --status says it went', async () => {
  const t = await terminal()
  try {
    const r = await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late', 'be there by 8'] }] }, APP)
    const ref = r.out.match(/ref ([A-Z0-9]+)/)![1]!
    const st0 = await run('scripts/message.ts', ['message', '--status', ref], { CLAUDE_WA_STATE: t.dir, CLAUDE_WA_PORT: String(t.b.port) })
    assert.match(st0.out, /Waiting for their yes on WhatsApp\. Nothing has been sent to Lena Ortiz\./)
    await onPhone(t, 'yes')
    await tick(300)
    assert.deepEqual(t.got(LENA), ['running late', 'be there by 8'], 'in order, once')
    assert.ok(t.hisWhatsApp().some(m => m.includes('📤 Sent to Lena Ortiz ✓')), 'he sees it went')
    await onPhone(t, 'yes', 120)
    await tick(300)
    assert.deepEqual(t.got(LENA), ['running late', 'be there by 8'], 'never twice')
    const st = await run('scripts/message.ts', ['message', '--status', ref], { CLAUDE_WA_STATE: t.dir, CLAUDE_WA_PORT: String(t.b.port) })
    assert.match(st.out, /^Sent to Lena Ortiz on their yes\. \(ref /)
    // a new chat has no ref: the recent ones
    const all = await run('scripts/message.ts', ['message', '--status'], { CLAUDE_WA_STATE: t.dir, CLAUDE_WA_PORT: String(t.b.port) })
    assert.equal(all.out.trim(), `ref ${ref}, to Lena Ortiz: "running late / be there by 8". Sent to Lena Ortiz on their yes.`)
    // the assistant's own session hears of it as not its own (nothing for it to do)
    const ev = await t.b.http('GET', '/events?after=0&wait=0')
    const result = (ev.body.events as any[]).find(e => e.kind === 'draft_result' && e.payload?.code === ref && e.payload?.ok !== undefined)
    assert.match(String(result?.payload?.summary), /put up from one of his Claude chats on this Mac, not by you/)
  } finally { await t.end() }
})

test('"no" on WhatsApp drops it; anything else leaves it unsent and it is not put up again; the same words are refused unless he asks', async () => {
  const t = await terminal()
  try {
    const c = t.chat()
    await c.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    await onPhone(t, 'what time is it in lisbon?')
    assert.deepEqual(t.got(LENA), [], 'anything else: unsent')
    assert.equal(previews(t).length, 1, 'not put up again')
    await onPhone(t, 'no', 120)
    assert.deepEqual(t.got(LENA), [], 'no: unsent')
    assert.ok(t.hisWhatsApp().some(m => /Dropped\. Nothing was sent to Lena Ortiz/.test(m)))
    const again = await c.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    assert.equal(again.code, 1)
    assert.match(again.err, /he already passed over exactly these words on WhatsApp/)
    assert.equal(previews(t).length, 1, 'not put up again unasked')
    const asked = await c.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }], again: true }, APP)
    assert.equal(asked.code, 0, asked.err)
    assert.equal(previews(t).length, 2, 'he asked: up once more')
    await onPhone(t, 'yes', 180)
    await tick(300)
    assert.deepEqual(t.got(LENA), ['running late'])
  } finally { await t.end() }
})

test('a yes he gave before the words reached his chat never sends them (an earlier yes can\'t be replayed onto new words)', async () => {
  const t = await terminal()
  try {
    await onPhone(t, 'yes send it', -30) // nothing is waiting: a yes about something else
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    await tick(300)
    assert.deepEqual(t.got(LENA), [], 'the earlier yes is not used')
    assert.equal(previews(t).length, 1)
    // one yes, one send: it can't also send words put up after it
    await onPhone(t, 'yes')
    await tick(300)
    assert.deepEqual(t.got(LENA), ['running late'])
    await t.chat(OTHER).putsUp({ items: [{ to: 'Lena Ortiz', messages: ['also, bring the map'] }] }, APP)
    await tick(300)
    assert.deepEqual(t.got(LENA), ['running late'], 'the new words wait for a new yes')
  } finally { await t.end() }
})

test('headless runs, Codex (no Claude Code chat) and a chat with no record get the phone check; Terminal chats keep the yes in the chat', async () => {
  const t = await terminal()
  try {
    const headless = await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['one'] }] }, { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })
    assert.match(headless.out, /because this kind of chat can't show that they typed the yes/)
    const codex = await t.chat().putsUp({ items: [{ to: 'Felix', messages: ['two'] }] }, { CLAUDE_CODE_SESSION_ID: '' })
    assert.equal(codex.code, 1, 'Felix is two chats: it asks for the exact name first')
    const codex2 = await t.chat().putsUp({ items: [{ to: 'Book Club', messages: ['two'] }] }, { CLAUDE_CODE_SESSION_ID: '' })
    assert.match(codex2.out, /because this is not a Claude Code chat they can type a yes into/)
    const norecord = await t.chat(OTHER).putsUp({ items: [{ to: 'Hugo', messages: ['three'] }] }, {}, false)
    assert.match(norecord.out, /because this chat's record is not where Claude Code keeps its chats/)
    // Claude Code in Terminal, with its record: the words go under the reply, not to his phone (as in 0.4.0)
    const c = t.chat()
    const r = await c.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['four'] }] })
    assert.match(r.out, /^Put up for their yes in this chat/)
    assert.equal(t.hisWhatsApp().filter(m => m.includes('> four')).length, 0, 'never on his phone')
    assert.ok(c.marker())
  } finally { await t.end() }
})

test('switched off (message from your Claude, or message people for you): the phone check is refused too', async () => {
  for (const off of ['fromClaude', 'sendChecks'] as const) {
    const t = await terminal({ features: { ...DEFAULTS, features: { ...DEFAULTS.features, [off]: false } } })
    try {
      const r = await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['x'] }] }, APP)
      assert.equal(r.code, 1, off)
      assert.match(r.err, /switched off/)
      assert.deepEqual(t.hisWhatsApp(), [])
    } finally { await t.end() }
  }
})

test('switched off while one waits: it is let go and he is told; his yes then sends nothing', async () => {
  const t = await terminal()
  try {
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    const off = await t.b.http('POST', '/settings', { feature: 'fromClaude', on: false })
    assert.equal(off.status, 200, JSON.stringify(off.body))
    await onPhone(t, 'yes')
    await tick(300)
    assert.deepEqual(t.got(LENA), [])
    assert.ok(t.hisWhatsApp().some(m => /Not sent: message from your Claude is off now\. To Lena Ortiz/.test(m)))
  } finally { await t.end() }
})

test('a question of the assistant\'s is open when a check from a Claude chat arrives: his plain yes is held for it; swiping the check sends it', async () => {
  const t = await terminal()
  try {
    await onPhone(t, 'can you remind me about the dentist?', -60)
    await t.clock.passes(2000)
    await t.b.http('POST', '/self/send', { text: 'Sure. Remind you at 9 tomorrow?' }) // the assistant's own question
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    await onPhone(t, 'yes')
    await tick(300)
    assert.deepEqual(t.got(LENA), [], 'his yes may answer the assistant: not sent on it')
    const check = t.b.sock.sent.find((m: any) => String(m.content.text ?? '').includes('📤 *To Lena Ortiz*'))!
    t.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('HIMSWIPE', 'yes', { ts: Math.floor(Date.now() / 1000) + 90, quotedId: check.id })] })
    await tick(300)
    assert.deepEqual(t.got(LENA), ['running late'], 'his yes on the check itself sends it, once')
  } finally { await t.end() }
})

test('the assistant\'s own check and one from a Claude chat for the same person both wait; his yes asks which; neither replaces the other', async () => {
  const t = await terminal()
  try {
    const own = await t.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['see you at the station'] }] })
    assert.equal(own.status, 200, JSON.stringify(own.body))
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    const pending = await t.b.http('GET', '/drafts/pending')
    assert.equal((pending.body.waiting ?? pending.body.drafts ?? pending.body).length ?? 0, 2, JSON.stringify(pending.body))
    await onPhone(t, 'yes')
    await tick(300)
    assert.deepEqual(t.got(LENA), [], 'nothing on a yes that could mean either')
    assert.ok(t.hisWhatsApp().some(m => /Which one do I send\?/.test(m)))
    await onPhone(t, '2', 120)
    await tick(300)
    assert.equal(t.got(LENA).length, 1, 'one of them, once')
  } finally { await t.end() }
})

test('a yes he gave before a check from a Claude chat arrived can\'t send those words through the assistant either', async () => {
  const t = await terminal()
  try {
    await onPhone(t, 'yes send it', -30) // nothing waiting: kept, for the assistant to tie to words it showed him
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    // the assistant puts up the very same words itself (it saw them in its note)
    await t.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['running late'] }] })
    await tick(300)
    assert.deepEqual(t.got(LENA), [], 'the earlier yes is not used')
  } finally { await t.end() }
})

test('a settings file kept behind a link (a dotfiles folder) stays a link; the file it points at gets the hooks and loses them again', async () => {
  const { lstatSync, symlinkSync } = await import('node:fs')
  const m = sandboxConfig()
  const real = join(m.sb, 'dotfiles', 'claude-settings.json')
  mkdirSync(join(m.sb, 'dotfiles'))
  writeFileSync(real, HIS)
  symlinkSync(real, m.settings)
  claudeHooks(m.c, DEFAULTS)
  assert.ok(lstatSync(m.settings).isSymbolicLink())
  assert.ok(hasHooks(real, m.app))
  claudeHooks(m.c, { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } })
  assert.ok(lstatSync(m.settings).isSymbolicLink())
  assert.equal(readFileSync(real, 'utf8'), HIS)
})

test('a folder or file path that says "whatsapp" does not count: only the words he typed bring the note', async () => {
  const t = await terminal()
  try {
    const { spawnSync } = await import('node:child_process')
    const input = JSON.stringify({ session_id: OTHER, prompt: 'fix the tests', cwd: '/Users/someone/Projects/whatsapp-bot', transcript_path: '/Users/someone/.claude/projects/-Users-someone-Projects-alfred/x.jsonl', hook_event_name: 'UserPromptSubmit' })
    const r = spawnSync('/bin/sh', [join(ROOT, 'scripts/terminal-hook.sh'), 'prompt'], { input, env: { PATH: process.env.PATH ?? '', CLAUDE_WA_STATE: t.dir, CLAUDE_WA_PORT: String(t.b.port), CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_WA_NODE: '/nonexistent/node-not-started' }, encoding: 'utf8' })
    assert.equal(r.stdout, '', 'node is not even started')
  } finally { await t.end() }
})

test('he names WhatsApp in a chat with nothing waiting: Claude gets one note on how to message from here, once per chat; other prompts get nothing', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    assert.deepEqual(await here.heTypes('fix the failing test please'), {}, 'nothing for an ordinary prompt')
    const first = await here.heTypes('send lena the trip link on whatsapp')
    assert.equal(first.systemMessage, undefined, 'nothing shown to him')
    const note = first.hookSpecificOutput.additionalContext as string
    assert.match(note, / message '\{"items"/)
    assert.match(note, / chats NAME/)
    assert.doesNotMatch(note, new RegExp(`(^|[\\s:])${P.name} (message|chats)`), 'never the optional command')
    assert.match(note, /Nothing goes without the user's own typed yes/)
    assert.deepEqual(await here.heTypes('and whatsapp felix too'), {}, 'once per chat')
    assert.ok(/ message '/.test((await t.chat(OTHER).heTypes(`ask ${P.name} to WhatsApp her`)).hookSpecificOutput.additionalContext), 'another chat gets it too')
  } finally { await t.end() }
})

test('"send it to my WhatsApp": a message to his own chat only, with nothing for anyone else; and not from the assistant\'s own session', async () => {
  const t = await terminal()
  try {
    const r = await t.chat().toHimself('The three hotel links: a.example, b.example, c.example')
    assert.equal(r.code, 0, r.err)
    assert.ok(t.hisWhatsApp().some(m => m.includes('From your Claude Code chat:\nThe three hotel links')))
    assert.equal(t.b.sock.toOthers().length, 0)
    const own = await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] }, { CLAUDE_WA_ASSISTANT: '1' })
    assert.equal(own.code, 1)
    assert.match(own.err, /assistant's own session: use send_check/)
  } finally { await t.end() }
})

test('the WhatsApp welcome says in one plain line that it added two small hooks to his Claude Code, only while the part is on', () => {
  const on = welcomeMessages('Sam', DEFAULTS).join('\n')
  assert.match(on, /In any Claude chat on this laptop, you can also ask Claude to WhatsApp someone\. You say yes in that chat, or here from the Claude app\. For that I added two small hooks to your Claude Code\./)
  const off = welcomeMessages('Sam', { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } }).join('\n')
  assert.doesNotMatch(off, /hooks/)
})

// --- the two hooks in his own Claude Code settings ---------------------------------------------------------------

/** A settings file the way Claude Code writes one (two-space JSON, newline at the end), with hooks of his own. */
const HIS = JSON.stringify({
  env: {}, permissions: { allow: ['Bash(git status)'], deny: [] }, model: 'opus',
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff', async: true }] }],
    SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: '~/bin/hello.sh' }] }],
  },
  statusLine: { type: 'command', command: '~/bin/status.sh' },
}, null, 2) + '\n'

function sandboxConfig() {
  const sb = tmp()
  const app = join(sb, `.${P.name}`), claude = join(sb, '.claude'), state = join(app, 'state')
  mkdirSync(state, { recursive: true }); mkdirSync(claude, { recursive: true })
  const c = { ...detect({ kit: join(app, 'current'), appDir: app, state, home: sb }), CLAUDE_CONFIG_DIR: claude }
  return { sb, app, claude, state, c, settings: join(claude, 'settings.json') }
}

test('switched on, the two hooks go into his Claude Code settings; switched off, the file is exactly as it was, byte for byte', () => {
  const m = sandboxConfig()
  writeFileSync(m.settings, HIS)
  assert.deepEqual(claudeHooks(m.c, DEFAULTS), [m.settings])
  const j = JSON.parse(readFileSync(m.settings, 'utf8'))
  assert.equal(j.hooks.Stop.length, 2, 'his own Stop hook stays, ours is added after it')
  assert.equal(j.hooks.Stop[0].hooks[0].command, 'afplay /System/Library/Sounds/Glass.aiff')
  assert.equal(j.hooks.Stop[1].hooks[0].command, hookCommand(m.app, 'Stop'))
  assert.equal(j.hooks.UserPromptSubmit[0].hooks[0].command, hookCommand(m.app, 'UserPromptSubmit'))
  assert.deepEqual(j.hooks.SessionStart, JSON.parse(HIS).hooks.SessionStart)
  assert.equal(j.statusLine.command, '~/bin/status.sh')
  assert.ok(existsSync(join(m.state, 'terminal-on')))
  assert.deepEqual(claudeHooks(m.c, DEFAULTS), [], 'a second time: nothing changes')
  assert.equal(JSON.parse(readFileSync(m.settings, 'utf8')).hooks.Stop.length, 2, 'never twice')

  const off: KitSettings = { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } }
  assert.deepEqual(claudeHooks(m.c, off), [m.settings])
  assert.equal(readFileSync(m.settings, 'utf8'), HIS, 'byte for byte')
  assert.ok(!existsSync(join(m.state, 'terminal-on')))
  // and on again
  claudeHooks(m.c, DEFAULTS)
  assert.ok(hasHooks(m.settings, m.app))
  // off because something it needs is off (he skipped old chats): the hooks go too
  claudeHooks(m.c, { ...DEFAULTS, features: { ...DEFAULTS.features, history: false } })
  assert.equal(readFileSync(m.settings, 'utf8'), HIS)
})

test('no settings file yet: one is made with just the two hooks, and switching off takes it away again (his folder as it was); one he filled meanwhile stays', () => {
  const m = sandboxConfig()
  assert.deepEqual(claudeHooks(m.c, DEFAULTS), [m.settings])
  assert.ok(hasHooks(m.settings, m.app))
  claudeHooks(m.c, { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } })
  assert.ok(!existsSync(m.settings), 'the file we made is gone again')
  // made by us, then he (or Claude Code) put a setting in it: only our hooks go
  claudeHooks(m.c, DEFAULTS)
  const j = JSON.parse(readFileSync(m.settings, 'utf8')); j.model = 'opus'
  writeFileSync(m.settings, JSON.stringify(j, null, 2) + '\n')
  claudeHooks(m.c, { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } })
  assert.equal(readFileSync(m.settings, 'utf8'), '{\n  "model": "opus"\n}\n')
})

test('a settings file that is not plain JSON is never touched, and the part stays off', () => {
  const m = sandboxConfig()
  const odd = '{\n  // my notes\n  "model": "opus",\n}\n'
  writeFileSync(m.settings, odd)
  assert.deepEqual(claudeHooks(m.c, DEFAULTS), [])
  assert.equal(readFileSync(m.settings, 'utf8'), odd)
  assert.ok(!existsSync(join(m.state, 'terminal-on')))
  assert.equal(removeHooks(m.settings, m.app), 'unreadable')
})

test('only this product\'s hooks are ours: a hook of his that merely mentions the word stays, and one of ours from an older folder is replaced, not doubled', () => {
  const m = sandboxConfig()
  const his = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `echo ${P.name} terminal-hook.sh` }] }] } }
  writeFileSync(m.settings, JSON.stringify(his, null, 2) + '\n')
  assert.equal(addHooks(m.settings, m.app), 'added')
  assert.equal(addHooks(m.settings, m.app), 'already')
  assert.equal(JSON.parse(readFileSync(m.settings, 'utf8')).hooks.UserPromptSubmit.length, 2)
  assert.equal(removeHooks(m.settings, m.app), 'removed')
  assert.deepEqual(JSON.parse(readFileSync(m.settings, 'utf8')), his)
})

test('while testing, the hooks are never written outside a temporary folder (a self-test on a person\'s Mac can\'t reach his real settings)', () => {
  const was = process.env.CLAUDE_WA_NO_CONFIG
  process.env.CLAUDE_WA_NO_CONFIG = '1'
  try {
    assert.throws(() => addHooks('/Users/someone-not-here/.claude/settings.json', '/Users/someone-not-here/.alfred'), /refusing to change/)
  } finally { if (was === undefined) delete process.env.CLAUDE_WA_NO_CONFIG; else process.env.CLAUDE_WA_NO_CONFIG = was }
})
