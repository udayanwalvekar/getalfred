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
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'
import { Store } from '../src/lib/store.ts'
import { DEFAULTS, type KitSettings, parseSwitch } from '../src/lib/features.ts'
import { addHooks, hasHooks, hookCommand, removeHooks } from '../src/lib/claude-hooks.ts'
import { claudeHooks, detect } from '../scripts/kit-config.ts'
import { welcomeMessages } from '../src/lib/onboarding.ts'
import { readProduct } from '../src/lib/product.ts'
import { leadingYes } from '../src/lib/approval.ts'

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
    heTypes: async (prompt: string, o: { gapMs?: number; source?: string; thenWritesKB?: number } = {}) => {
      now += o.gapMs ?? 2000
      const id = `prompt-${++n}`
      const r = json((await run('scripts/terminal-hook.sh', ['prompt'], env(session), JSON.stringify({ session_id: session, prompt, prompt_id: id, transcript_path: transcript(session), hook_event_name: 'UserPromptSubmit' }))).out)
      appendFileSync(transcript(session), JSON.stringify({ type: 'user', promptId: id, sessionId: session, message: { role: 'user', content: prompt }, origin: { kind: 'human' }, promptSource: o.source ?? 'typed' }) + '\n'
        // what Claude Code writes in the same instant, right after his prompt (rules, skill lists, the request it sends)
        + (o.thenWritesKB ? Array.from({ length: Math.ceil(o.thenWritesKB / 64) }, () => JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', content: 'x'.repeat(64 * 1024) } }) + '\n').join('') : ''))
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
    /** Claude Code writes something else into this chat's record (a tool's output, a message he queued mid-turn) */
    recordGets: (line: any) => appendFileSync(transcript(session), JSON.stringify(line) + '\n'),
    /** the model, having read his whole message, says its yes was about the words shown */
    earlierYes: async (code: string) => { now += 1500; return await run('scripts/message.ts', ['message', '--earlier-yes', code], env(session)) },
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

test('his "go ahead" is the first message after a long chat was summarised, and Claude Code writes 380 KB right after it. It still goes on that one yes', async () => {
  // As it happened on 3 Dec 2026: he typed "go ahead" for a new group, read "Got your yes. Making the group", and
  // nothing was made. The record got 380 KB of rules and lists in the same instant, and only its last 256 KB was
  // searched for his prompt. He asked three hours later whether the group had been made.
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    const yes = await here.heTypes('go ahead', { thenWritesKB: 380 })
    assert.equal(yes.systemMessage, SENDING)
    assert.deepEqual(t.got(LENA), ['hi lena'], 'it reached her, once')
    assert.equal((await here.replyEnds()).systemMessage, SENT)
  } finally { await t.end() }
})

test('3 MB of rules land after his yes, some of them after the search has started. It still goes', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    await here.replyEnds()
    const typed = here.heTypes('yes', { thenWritesKB: 2048 })
    await tick(200)
    here.recordGets({ type: 'attachment', attachment: { type: 'more', content: 'y'.repeat(1024 * 1024) } })
    await typed
    await tick(600)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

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

test('0.6.0 port: "Yes. And ..." on a check from the Claude app is held like a plain yes there: other things were said after it, so the session is told to decide first', async () => {
  const t = await terminal()
  try {
    await t.chat().putsUp({ items: [{ to: 'Lena Ortiz', messages: ['running late'] }] }, APP)
    await t.b.http('POST', '/self/send', { text: 'Your 3 pm moved to 4.' }) // the session says something after it
    await onPhone(t, 'Yes. And what is on tomorrow?')
    await tick(200)
    assert.deepEqual(t.got(LENA), [])
    const ev = (await t.b.http('GET', '/events?after=0&wait=0')).body.events as any[]
    const m = ev.filter(e => e.kind === 'message').at(-1)
    assert.equal(m?.payload?.text, 'Yes. And what is on tomorrow?')
    assert.match(String(m?.payload?.notes), /other things were said after it was shown, so his yes may be about those\. First decide what his words were about/)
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

// ============================================================================================
// Group intro (0.4.3). His words, 28 Nov 2026, after his own assistant learnt to make a WhatsApp group on his one yes:
// "We should also call this feature something as group intro feature. It would work really well on social media when
// we launch Alfred properly." Then: "why is it idea dump. build it". One yes makes a new group (him as its admin) with
// the people named, and sends its first messages in it. Ported from his assistant's stories, with made-up people.
// ============================================================================================

const FELIX_LID = '777000111@lid' // "Felix" (chat c2) in the test chats, known to WhatsApp for Mac only by his private id
const FELIX_PHONE = '15550100044'
const GROUP = 'Coast Trip - Lena and Felix'
const INTRO = ['Hey both, connecting you here', 'Felix knows the coast well, he will help with the stays']
const newGroup = (o: { members?: string[]; messages?: string[]; name?: string } = {}) =>
  ({ items: [{ to: o.name ?? GROUP, group: { name: o.name ?? GROUP, members: o.members ?? ['Lena Ortiz', 'c2'] }, ...(o.messages === undefined ? { messages: INTRO } : o.messages.length ? { messages: o.messages } : {}) }] })

test('group intro: he asks for a group; under the reply he sees its name, who goes in and the first messages; one yes makes it with both and sends them once', async () => {
  const t = await terminal()
  try {
    t.b.sock.lidToPhone.set(FELIX_LID, `${FELIX_PHONE}@s.whatsapp.net`)
    const here = t.chat()
    const put = await here.putsUp(newGroup())
    assert.equal(put.code, 0, put.err)
    assert.match(put.out, new RegExp(`The group ${GROUP} is not made yet and nothing has been sent\\.`))
    assert.match(put.out, /"yes" makes the group and sends its first messages/)
    assert.equal(t.b.sock.groups.length, 0, 'putting it up makes nothing')

    const shown = await here.replyEnds()
    const lines = shown.systemMessage.split('\n')
    assert.equal(lines[0], `📤 New group: ${GROUP}`)
    assert.equal(lines[1], 'With Lena Ortiz, Felix (and you, as its admin)')
    assert.match(shown.systemMessage, /First 2 messages in it:/)
    for (const w of INTRO) assert.ok(shown.systemMessage.includes(`> ${w}`), `he sees "${w}"`)
    assert.match(shown.systemMessage, /Type yes to make it and send\. Type no to drop it\.$/)

    const yes = await here.heTypes('yes')
    assert.equal(yes.systemMessage, `📤 Got your yes. Making the group ${GROUP} now.`)
    assert.equal(t.b.sock.groups.length, 1, 'one group')
    const g = t.b.sock.groups[0]!
    assert.equal(g.subject, GROUP)
    assert.deepEqual(g.participants, [LENA, `${FELIX_PHONE}@s.whatsapp.net`], 'Felix is added by his phone number, as WhatsApp\'s own apps do')
    assert.deepEqual(t.got(g.id), INTRO, 'the first messages, in order, once, in the new group')
    assert.deepEqual(t.got(LENA), [], 'nothing went to anyone one to one')
    assert.equal((await here.replyEnds()).systemMessage, `📤 Made the group ${GROUP} with Lena Ortiz, Felix and sent the first 2 messages ✓`)
    assert.ok(t.hisWhatsApp().some(m => m.includes(`Made the group ${GROUP}`)), 'his WhatsApp keeps the record')

    // he types yes again, and Claude tries to put the same group up again: no second group
    assert.deepEqual(await here.heTypes('yes'), {})
    const again = await here.putsUp(newGroup())
    assert.notEqual(again.code, 0)
    assert.match(again.err, /already made/)
    assert.equal(t.b.sock.groups.length, 1)
  } finally { await t.end() }
})

test('group intro: "no" makes nothing and sends nothing', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    const no = await here.heTypes('no')
    assert.match(no.systemMessage, /Dropped\. Nothing was sent/)
    await tick(300)
    assert.equal(t.b.sock.groups.length, 0)
    assert.deepEqual(t.b.sock.toOthers(), [])
  } finally { await t.end() }
})

test('group intro with no first message: his yes makes it and nothing is sent in it', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const put = await here.putsUp(newGroup({ messages: [] }))
    assert.equal(put.code, 0, put.err)
    const shown = await here.replyEnds()
    assert.ok(!/First message/.test(shown.systemMessage))
    assert.match(shown.systemMessage, /Type yes to make it\. Type no to drop it\.$/)
    await here.heTypes('yes')
    assert.equal(t.b.sock.groups.length, 1)
    assert.deepEqual(t.b.sock.toOthers(), [])
    assert.equal((await here.replyEnds()).systemMessage, `📤 Made the group ${GROUP} with Lena Ortiz, Felix ✓`)
  } finally { await t.end() }
})

test('group intro: someone whose privacy settings stop him adding them: the group is made, the messages go, and he is told who is missing and how to reach them', async () => {
  const t = await terminal()
  try {
    t.b.sock.cannotAdd.add(LENA)
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    const g = t.b.sock.groups[0]!
    assert.deepEqual(t.got(g.id), INTRO)
    const told = (await here.replyEnds()).systemMessage
    assert.match(told, /Made the group .* and sent the first 2 messages, but Lena Ortiz is not in it: WhatsApp did not let me add them \(usually their privacy settings\)/)
    assert.match(told, /invite link/)
  } finally { await t.end() }
})

test('group intro: WhatsApp does not answer while making the group: nothing is sent into it, he is told to look before asking again, and the same group is not put up again', async () => {
  const t = await terminal()
  try {
    t.b.bridge.sendTimeoutMs = 300
    t.b.sock.groupHangs = true
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    await tick(1200)
    assert.deepEqual(t.b.sock.toOthers(), [], 'nothing sent into a group that may or may not exist')
    const told = (await here.replyEnds()).systemMessage
    assert.match(told, /Not sure the group .* was made/)
    assert.match(told, /Look in your WhatsApp before asking again/)
    const again = await here.putsUp(newGroup())
    assert.notEqual(again.code, 0, 'a retry could make a second group')
  } finally { await t.end() }
})

test('group intro: WhatsApp refuses to make the group: he is told, nothing is sent, nothing is retried, and asking again is allowed', async () => {
  const t = await terminal()
  try {
    t.b.sock.groupRefused = 403
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    assert.deepEqual(t.b.sock.toOthers(), [])
    assert.match((await here.replyEnds()).systemMessage, /NOT made: the group .*not-authorized.*Nothing was sent/s)
    // WhatsApp clearly said no, so there is no group: asking again is allowed (and needs his yes again)
    const again = await here.putsUp(newGroup())
    assert.equal(again.code, 0, again.err)
  } finally { await t.end() }
})

test('group intro: a member who matches no chat, matches two, is a group, is listed twice, or too many, or a name too long: nothing is put up and the error says why', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const r = await here.putsUp(newGroup({ members: ['Nobody Here', 'Felix', 'Book Club', 'me'] }))
    assert.notEqual(r.code, 0)
    assert.match(r.err, /Nobody Here/)
    assert.match(r.err, /"Felix" matches 2 chats/)
    assert.match(r.err, /"Book Club" is a group/)
    const twice = await here.putsUp(newGroup({ members: ['Lena Ortiz', 'c1'] }))
    assert.match(twice.err, /"c1" is listed twice/)
    const name = await here.putsUp(newGroup({ name: 'x'.repeat(101) }))
    assert.match(name.err, /over 100 characters/)
    const many = await here.putsUp(newGroup({ members: Array.from({ length: 21 }, (_, i) => `Person ${i}`) }))
    assert.match(many.err, /at most 20 people/)
    assert.deepEqual(await here.replyEnds(), {}, 'nothing shown under the reply')
    assert.equal(t.b.sock.groups.length, 0)
  } finally { await t.end() }
})

test('group intro goes up alone and on his yes only: mixed with a message to someone else, or with a send time, nothing is put up', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const mixed = await here.putsUp({ items: [...newGroup().items, { to: 'Lena Ortiz', messages: ['hi'] }] })
    assert.notEqual(mixed.code, 0)
    assert.match(mixed.err, /check of its own/)
    const timed = await here.putsUp({ ...newGroup(), send_at: new Date(Date.now() + 3600_000).toISOString() })
    assert.notEqual(timed.code, 0)
    assert.match(timed.err, /not at a set time/)
    assert.equal(t.b.sock.groups.length, 0)
  } finally { await t.end() }
})

test('group intro: the group was made but who got in could not be read back: he is told to have a look', async () => {
  const t = await terminal()
  try {
    t.b.sock.readBackFails = true
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    const told = (await here.replyEnds()).systemMessage
    assert.equal(told, `📤 Made the group ${GROUP} and sent the first 2 messages ✓ I asked for Lena Ortiz, Felix but could not read back who got in: have a look in your WhatsApp.`)
  } finally { await t.end() }
})

test('group intro: WhatsApp makes the group but its answer is lost (what Baileys does on a timeout); the bridge finds the group, sends the messages once and says Made', async () => {
  const t = await terminal()
  try {
    t.b.sock.groupAnswerLost = true
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    await tick(300)
    assert.equal(t.b.sock.groups.length, 1)
    assert.deepEqual(t.got(t.b.sock.groups[0]!.id), INTRO)
    assert.match((await here.replyEnds()).systemMessage, /^📤 Made the group .* ✓$/)
  } finally { await t.end() }
})

test('group intro: the same group waiting on his phone and put up in a Claude Code chat; the newer replaces the older, so his phone yes makes nothing and one group is made', async () => {
  const t = await terminal()
  try {
    const phone = await t.b.http('POST', '/drafts', newGroup({ messages: ['hi all'] }))
    assert.equal(phone.status, 200, JSON.stringify(phone.body))
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    t.b.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('HIS-PHONE-YES', 'yes', { ts: Math.floor(Date.now() / 1000) + 60 })] })
    await tick(500)
    assert.equal(t.b.sock.groups.length, 1, 'one group')
    assert.deepEqual(t.b.sock.toOthers().map((s: any) => s.content.text), INTRO, 'only the Claude Code chat\'s went')
  } finally { await t.end() }
})

test('group intro: two first messages and the second fails; he reads that the first went and the second did not', async () => {
  const t = await terminal()
  try {
    t.b.sock.failOnText.add(INTRO[1]!)
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    assert.deepEqual(t.got(t.b.sock.groups[0]!.id), [INTRO[0]])
    const told = (await here.replyEnds()).systemMessage
    assert.match(told, /^📤 Made the group .* with Lena Ortiz, Felix ✓\n✗ Message 2 of 2 was NOT sent \(the ones before it went\)\. I won't retry on my own\.$/)
  } finally { await t.end() }
})

test('group intro: WhatsApp lists a member by private id only; he is not reported missing', async () => {
  const t = await terminal()
  try {
    t.b.sock.lidToPhone.set(FELIX_LID, `${FELIX_PHONE}@s.whatsapp.net`)
    t.b.sock.listedByLid.set(`${FELIX_PHONE}@s.whatsapp.net`, FELIX_LID)
    t.b.sock.listedByLid.set(LENA, '999000555@lid') // Lena: shown by an id the link can map back
    t.b.sock.lidToPhone.set('999000555@lid', '15550100002:3@s.whatsapp.net')
    const here = t.chat()
    await here.putsUp(newGroup())
    await here.replyEnds()
    await here.heTypes('yes')
    assert.equal((await here.replyEnds()).systemMessage, `📤 Made the group ${GROUP} with Lena Ortiz, Felix and sent the first 2 messages ✓`)
  } finally { await t.end() }
})

test('group intro from a chat in the Claude app: the group goes to his WhatsApp for his yes, nothing is made before it, and one yes there makes it', async () => {
  const t = await terminal()
  try {
    const r = await t.chat().putsUp(newGroup(), APP)
    assert.equal(r.code, 0, r.err)
    assert.match(r.out, new RegExp(`^Put up on their WhatsApp for their yes \\(ref [A-Z0-9]+\\), because a chat in the Claude app can't show that they typed the yes\\. The group ${GROUP} is not made yet and nothing has been sent\\.`))
    const shown = t.hisWhatsApp().filter(m => m.includes(`📤 *New group: ${GROUP}*`))
    assert.equal(shown.length, 1, 'the check is in his Message yourself chat, once')
    assert.match(shown[0]!, /With Lena Ortiz, Felix \(and you, as its admin\)/)
    assert.match(shown[0]!, /From a Claude chat on your Mac/)
    assert.match(shown[0]!, /Say \*yes\* to make it and send\.$/)
    assert.equal(t.b.sock.groups.length, 0)
    await onPhone(t, 'yes')
    await until(() => t.hisWhatsApp().some(m => m.includes('Made the group')), 3000)
    assert.equal(t.b.sock.groups.length, 1)
    assert.deepEqual(t.got(t.b.sock.groups[0]!.id), INTRO)
    const ref = r.out.match(/ref ([A-Z0-9]+)/)![1]!
    const st = await run('scripts/message.ts', ['message', '--status', ref], { CLAUDE_WA_STATE: t.dir, CLAUDE_WA_PORT: String(t.b.port) })
    assert.match(st.out, new RegExp(`^Made the group ${GROUP} on their yes\\.`))
    await onPhone(t, 'yes', 120)
    assert.equal(t.b.sock.groups.length, 1, 'a second yes makes nothing')
  } finally { await t.end() }
})

test('group intro switched off: a new group is refused from a Claude Code chat, from the Claude app and from the assistant; a plain message still goes up', async () => {
  const t = await terminal({ features: { ...DEFAULTS, features: { ...DEFAULTS.features, groupIntro: false } } })
  try {
    const here = t.chat()
    const r = await here.putsUp(newGroup())
    assert.notEqual(r.code, 0)
    assert.match(r.err, /making new groups is switched off on this Mac \(he can type "turn on group intro"\)/)
    const app = await t.chat(OTHER).putsUp(newGroup(), APP)
    assert.notEqual(app.code, 0)
    assert.match(app.err, /switched off/)
    const own = await t.b.http('POST', '/drafts', newGroup())
    assert.equal(own.status, 400)
    assert.match(own.body.error, /turn on group intro/)
    assert.equal(t.b.sock.groups.length, 0)
    assert.ok(!t.hisWhatsApp().some(m => /New group/.test(m)), 'nothing reached his chat')
    const plain = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.equal(plain.code, 0, plain.err)
    assert.equal(parseSwitch('turn off group intro')?.feature, 'groupIntro')
  } finally { await t.end() }
})

test('group intro: making the group was cut off by a restart: he is told it may exist and to look before asking again; it is not made again', async () => {
  const dir = tmp()
  const st = new Store(join(dir, 'bridge.sqlite3'))
  st.insertDraft({ code: 'GCUT', status: 'sending', createdAt: Date.now(), previewAt: Date.now(), previewMsgId: 'P', approvedByMsgId: 'G',
    items: [{ kind: 'group', to: GROUP, chatRef: 'newgroup:x', jid: '', name: GROUP, isGroup: true, members: [{ name: 'Lena Ortiz', chatRef: 'c1', jid: LENA }], messages: ['hi'] }] })
  st.close()
  const b = await startBridge({ dir })
  try {
    assert.equal(b.bridge.store.getDraft('GCUT')!.status, 'partial')
    await until(() => b.sock.toSelf().some(m => /cut off/.test(m.content.text)))
    assert.match(b.sock.toSelf().map(m => m.content.text).join('\n'), new RegExp(`📤 Making the group ${GROUP} was cut off by a restart, so I can't tell whether it exists or its first message went\\. Look in your WhatsApp before asking again\\. I won't retry on my own\\.`))
    assert.equal(b.sock.groups.length, 0, 'never made again by itself')
    assert.ok(b.bridge.store.groupAlreadyMade('newgroup:x', Date.now() - 3600_000), 'and the same group is not put up again for a day')
  } finally { await b.bridge.stop() }
})

// ============================================================================================
// A yes that says more. His words, 28 Nov 2026, with a group waiting under the reply in his own assistant: "send it.
// why is it idea dump. build it". The hook let it go because his yes came with more words, and the only road left was
// showing him the same words again for a second yes: the double confirmation he has asked many times never to see.
// Ported from his assistant (6ce4f1e, with its fresh review's stories). In Alfred the road is `message --earlier-yes`
// (`"again": true` already means "put up words he passed over, because he asked").
// ============================================================================================

const refOf = (out: string) => /\(ref ([A-Z0-9]{4})\)/.exec(out)![1]!
const LONG_YES = 'send it. why is it idea dump. build it'

test('"send it. why is it idea dump. build it": nothing goes by itself; Claude says it was his yes and it goes once, no second ask', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    const r = await here.heTypes(LONG_YES)
    assert.deepEqual(t.got(LENA), [], 'the bridge does not decide it by itself')
    assert.equal(r.systemMessage, undefined, 'no "Not sent" line: Claude reads the rest first')
    assert.match(r.hookSpecificOutput.additionalContext, new RegExp(`message --earlier-yes ${code}$`))
    assert.ok(!/put it up again/.test(r.hookSpecificOutput.additionalContext), 'no road to a second ask')
    const a = await here.earlierYes(code)
    assert.equal(a.code, 0, a.err)
    assert.match(a.out, /^Done on their yes/)
    assert.deepEqual(t.got(LENA), ['hi lena'], 'it went, once')
    assert.equal((await here.replyEnds()).systemMessage, SENT, 'he reads how it went under the reply')
    assert.notEqual((await here.earlierYes(code)).code, 0, 'a second --earlier-yes sends nothing')
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('a yes that says more, on a new group: Claude saying so makes the group and sends the intro', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp(newGroup())).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    assert.equal(t.b.sock.groups.length, 0)
    assert.equal((await here.earlierYes(code)).code, 0)
    assert.equal(t.b.sock.groups.length, 1)
    assert.deepEqual(t.got(t.b.sock.groups[0]!.id), INTRO)
    assert.match((await here.replyEnds()).systemMessage, /^📤 Made the group /)
  } finally { await t.end() }
})

test('a yes that goes on to ask for a change ("send it. but change lena to lenu") can never be used: corrected words are the road', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    const r = await here.heTypes('send it. but change lena to lenu')
    assert.equal(r.systemMessage, NOT_SENT, 'let go, and he is told so in one line, as for any answer that is not a yes')
    assert.ok(!/earlier-yes/.test(r.hookSpecificOutput?.additionalContext ?? ''))
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /his answer to it was not a yes that can be used/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('Claude cannot turn a message with no yes in it into one ("what about her surname"), or use a yes before he answered', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    assert.notEqual((await here.earlierYes(code)).code, 0, 'not shown yet')
    await here.replyEnds()
    const notYet = await here.earlierYes(code)
    assert.notEqual(notYet.code, 0, 'shown, but he has not answered')
    assert.match(notYet.err, /he has not answered it yet/)
    await here.heTypes('what about her surname')
    assert.notEqual((await here.earlierYes(code)).code, 0, 'his answer has no yes in it')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('once he has typed something else after his "send it. ...", that yes no longer stands', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes('send it. also build the trip page')
    await here.heTypes('actually hold on')
    const r = await here.earlierYes(code)
    assert.notEqual(r.code, 0)
    assert.match(r.err, /he has typed more since that answer/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('another Claude Code chat cannot use his yes from this one', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    const e = await t.chat(OTHER).earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, new RegExp(`no message ${code} was put up in this chat`))
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a made-up answer the model hands the hook itself is not his: --earlier-yes sends nothing', async () => {
  const t = await terminal({ transcriptWaitMs: 600 })
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.modelForges(LONG_YES) // the hook runs, but Claude Code wrote no such prompt of his
    const r = await here.earlierYes(code)
    assert.notEqual(r.code, 0)
    assert.match(r.err, /not in this chat's record as typed by him/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a "send it. ..." that waited in the queue (not typed at the prompt) is not his answer', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES, { source: 'queued' })
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /not in this chat's record as typed by him/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('two wordings: "send both" was let go for not picking one, so --earlier-yes cannot send either; "send it. ..." sends the first', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const alts = { items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }], alternatives: [{ messages: ['hey lenu'] }] }
    const code = refOf((await here.putsUp(alts)).out)
    await here.replyEnds()
    await here.heTypes('send both')
    assert.notEqual((await here.earlierYes(code)).code, 0)
    assert.deepEqual(t.got(LENA), [])
    const code2 = refOf((await here.putsUp({ ...alts, again: true })).out) // he asked again for the words he passed over
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    assert.equal((await here.earlierYes(code2)).code, 0)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('a check that lapsed unanswered stays let go: "yes. thanks" afterwards cannot bring it back', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await t.clock.passes(7 * 3600_000)
    await here.heTypes('yes. thanks')
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /his answer to it was not a yes that can be used/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('corrected words went up after his "send it. ...": the old ones stay let go, and his yes to the new ones sends them once', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena!'] }] })
    const r = await here.earlierYes(code)
    assert.notEqual(r.code, 0)
    assert.match(r.err, /newer words were put up in this chat/)
    await here.replyEnds()
    await here.heTypes('yes')
    assert.deepEqual(t.got(LENA), ['hi lena!'], 'once, the corrected words')
  } finally { await t.end() }
})

test('Claude puts the very same words up again instead: refused, and told that his earlier yes is the road, not a second ask', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    const r = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.notEqual(r.code, 0)
    assert.match(r.err, new RegExp(`opened with a yes\\. If that yes was about them, send them on it with: message --earlier-yes ${code}`))
    assert.equal((await here.earlierYes(code)).code, 0)
    assert.deepEqual(t.got(LENA), ['hi lena'], 'once, never asked twice')
  } finally { await t.end() }
})

test('the same words waiting on his WhatsApp: --earlier-yes sends nothing, so one yes cannot make two sends', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    const phone = await t.b.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.equal(phone.status, 200, JSON.stringify(phone.body))
    const r = await here.earlierYes(code)
    assert.notEqual(r.code, 0)
    assert.match(r.err, /already waiting or gone elsewhere/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a long turn of tool output after his "send it. ..." does not hide what he typed next', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const big = { type: 'user', sessionId: HERE, message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(1_200_000) }] } }
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    here.recordGets(big)
    here.recordGets(big)
    await here.heTypes('yes. go on with the build') // a later prompt, after the big output: his first answer no longer stands
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /he has typed more since that answer/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('his "send it. ..." stays usable behind a long turn of tool output', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    for (let i = 0; i < 3; i++) here.recordGets({ type: 'user', sessionId: HERE, message: { role: 'user', content: [{ type: 'tool_result', content: 'x'.repeat(600_000) }] } })
    assert.equal((await here.earlierYes(code)).code, 0)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('a message he queued while the turn ran ("wait, don\'t send it") counts as typing more: --earlier-yes sends nothing', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    // the shape Claude Code really writes for a message queued mid-turn (found by the review, checked on real records):
    // the origin sits inside the attachment, not at the top of the line
    here.recordGets({ type: 'attachment', sessionId: HERE, attachment: { type: 'queued_command', prompt: "wait, don't send it", commandMode: 'prompt', origin: { kind: 'human' } } })
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /he has typed more since that answer/)
    assert.match(e.err, /put the same words up again with "again": true/, 'and the way out, if he still wants it')
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a background task\'s notification queued after his "send it. ..." is not him typing more: it still goes on his yes', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    here.recordGets({ type: 'attachment', sessionId: HERE, attachment: { type: 'queued_command', prompt: '<task-notification>done</task-notification>', commandMode: 'task-notification', origin: { kind: 'task-notification' } } })
    assert.equal((await here.earlierYes(code)).code, 0)
    assert.deepEqual(t.got(LENA), ['hi lena'])
  } finally { await t.end() }
})

test('found by the review: once his earlier yes no longer stands, Claude is not sent round in a circle; the words go up again only with "again": true', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes(LONG_YES)
    await here.heTypes('also, how long will the build take') // his yes no longer stands
    const e = await here.earlierYes(code)
    assert.match(e.err, /he has typed more since that answer[\s\S]*"again": true/)
    const same = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })
    assert.notEqual(same.code, 0)
    assert.doesNotMatch(same.err, /earlier-yes/, 'not pointed back at a yes that cannot be used')
    assert.match(same.err, /if he did ask, add "again": true/)
    const asked = await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }], again: true })
    assert.equal(asked.code, 0, asked.err)
    await here.replyEnds()
    await here.heTypes('yes')
    assert.deepEqual(t.got(LENA), ['hi lena'], 'once, on his new yes')
  } finally { await t.end() }
})

test('found by the review: a group from the Claude app that WhatsApp refused: --status says it was not made, not "only part of it went"', async () => {
  const t = await terminal()
  try {
    t.b.sock.groupRefused = 403
    const r = await t.chat().putsUp(newGroup(), APP)
    const ref = r.out.match(/ref ([A-Z0-9]+)/)![1]!
    await onPhone(t, 'yes')
    await until(() => t.hisWhatsApp().some(m => m.includes('NOT made')), 3000)
    const st = await run('scripts/message.ts', ['message', '--status', ref], { CLAUDE_WA_STATE: t.dir, CLAUDE_WA_PORT: String(t.b.port) })
    assert.match(st.out, new RegExp(`^The group ${GROUP} was not made, and nothing was sent: they were told on WhatsApp\\.`))
    assert.equal(t.b.sock.groups.length, 0)
  } finally { await t.end() }
})

test('"send it. ..." typed before the words were on his screen is not kept as his yes', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }] })).out)
    await here.replyEnds()
    await here.heTypes('send it. then fix the tests', { gapMs: 200 })
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /he has not answered it yet/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('a message set for later: "send it now. ..." changes its time, so --earlier-yes cannot use it', async () => {
  const t = await terminal()
  try {
    const here = t.chat()
    const at = new Date(Date.now() + 3 * 3600_000).toISOString()
    const code = refOf((await here.putsUp({ items: [{ to: 'Lena Ortiz', messages: ['hi lena'] }], send_at: at })).out)
    await here.replyEnds()
    await here.heTypes('send it now. why is it idea dump')
    const e = await here.earlierYes(code)
    assert.notEqual(e.code, 0)
    assert.match(e.err, /his answer to it was not a yes that can be used/)
    assert.deepEqual(t.got(LENA), [])
  } finally { await t.end() }
})

test('message from your Claude switched off: --earlier-yes is refused like every other route of it', async () => {
  const t = await terminal({ features: { ...DEFAULTS, features: { ...DEFAULTS.features, fromClaude: false } } })
  try {
    const r = await t.chat().earlierYes('ABCD')
    assert.notEqual(r.code, 0)
    assert.match(r.err, /switched off/)
  } finally { await t.end() }
})

test('which openings with a yes can be used: only when the rest neither takes it back nor changes, picks or times the words', () => {
  for (const t of [LONG_YES, 'yes go\nalso build the trip page', 'send it. and then push the PR']) assert.ok(leadingYes(t), t)
  for (const t of ['send it. nvm', 'send it. nah', 'send it. never mind', 'send it. forget it', 'send it. scratch that', 'send it. jk', 'send it. make it hey lenu',
    'send it. add her surname', 'send it. fix her name', 'send it. lekin naam badlo', 'send it. tomorrow 9am', 'send it. the second one', 'send it. go with 2',
    'send it. but change the time', 'send it. actually wait', 'send it? and build', 'ok. build it', 'send it']) assert.equal(leadingYes(t), null, t)
})
