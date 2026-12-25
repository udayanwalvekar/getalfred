// "Message from your Claude": what Claude runs in one of the person's Claude Code chats (through the product's
// command by its full path, ~/.alfred/current/bin/cli message). Putting words up sends nothing.
//  - Claude Code in Terminal (it records a prompt the person typed as typed): Claude Code shows them the exact words
//    under the reply, and their next typed "yes" in that chat sends them; "no" drops them; anything else lets them go
//    and they are told so in one line.
//  - Any other chat (the Claude app, a headless run, Codex: none can show that the person typed the yes): the exact
//    words go to their own WhatsApp (Message yourself) as a send check, and their one yes there sends them. "no"
//    drops them; anything else leaves them unsent. `<name> message --status REF` says what became of it.
//
//   <name> message '{"items":[{"to":"Lena Ortiz","messages":["first bubble","second bubble"]}],"note":"one line"}'
//   echo '<same json>' | <name> message
//   <name> message --me "text"       to their own WhatsApp (Message yourself): nobody else gets it, no yes needed
//   <name> chats NAME                the exact chat names that match (people and groups)
//   <name> message --status [REF]    what became of words put up for their yes on WhatsApp (no ref: the recent ones)
//   <name> message --earlier-yes REF their answer in this chat opened with a yes and went on about other things ("send
//                                    it. why is it idea dump. build it"): only when you are told to, and only if that yes
//                                    was about these words; it goes on that yes, no second ask
//
// Optional fields: "note" (one line shown above the words, sent to nobody), "send_at" (ISO time with an offset: their
// one yes approves it and it goes then), "alternatives" ([{"messages":[...]}], other wordings they pick by number),
// "again": true (only when they asked for words they had passed over to be put up again). Items can also be
// {"to","react":{...}}, {"to","read":true} or {"to","file":"/full/path","caption":"..."}, as in the WhatsApp send check.
//
// Group intro (a new group to introduce people, with "Group intro" on): one item, alone, never at a set time:
//   <name> message '{"items":[{"to":"Group name","group":{"name":"Group name","members":["Exact Name","Exact Name"]},"messages":["first message in it"]}]}'
// They see the group's name, who goes in (and them, as its admin) and the first messages; one yes makes it and sends them.

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DIR, PORT, STATE_DIR } from '../src/lib/paths.ts'
import { CLI, PRODUCT, cliPath } from '../src/lib/product.ts'

const N = PRODUCT.name
const CMD = cliPath(APP_DIR)
const die = (msg: string): never => { process.stderr.write(`${N} message: ${msg}\n`); process.exit(1) }
const HELP = readFileSync(new URL(import.meta.url), 'utf8').split('\nimport ')[0]!.replace(/^\/\/ ?/gm, '').replace(/<name>/g, CMD) + '\n'

async function bridge(method: string, path: string, body?: unknown, o: { quiet?: boolean } = {}): Promise<any> {
  let token: string
  try { token = readFileSync(join(STATE_DIR, 'token'), 'utf8').trim() } catch { return die(`${PRODUCT.title} is not set up on this Mac (no bridge token). Nothing was put up or sent.`) }
  let r: Response, out: any
  try {
    r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-wa-channel': '2' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(240_000),
    })
    out = await r.json().catch(() => ({}))
  } catch (e) { return die(`${PRODUCT.title} did not answer (${(e as Error).message}). Is it running? (${CLI()} status) Nothing was put up or sent.`) }
  if (!r.ok) {
    if (o.quiet) throw new Error(String(out.error ?? `${PRODUCT.title} answered ${r.status}`))
    return die(`${out.error ?? `${PRODUCT.title} answered ${r.status}`}. Nothing was put up or sent.`)
  }
  return out
}

// scripts/message.ts message [--me] ARGS | chats NAME  (the product's command calls it this way)
const argv = process.argv.slice(2)
let mode = argv[0] === 'chats' ? 'chats' : 'send'
let rest = argv.slice(1)
if (mode === 'send' && rest[0] === '--me') { mode = 'me'; rest = rest.slice(1) }
if (mode === 'send' && rest[0] === '--status') { mode = 'status'; rest = rest.slice(1) }
if (mode === 'send' && rest[0] === '--earlier-yes') { mode = 'earlier'; rest = rest.slice(1) }
if ((['-h', '--help', 'help'].includes(rest[0] ?? '') && mode !== 'me') || (mode === 'send' && !rest.length && process.stdin.isTTY)) { process.stdout.write(HELP); process.exit(0) }
// the assistant's own session has its own send check (on WhatsApp): this is for the person's other Claude Code chats
if (process.env.CLAUDE_WA_ASSISTANT === '1') die('this is the assistant\'s own session: use send_check (he answers on WhatsApp).')

if (mode === 'chats') {
  const q = rest.join(' ').trim()
  const out = await bridge('GET', `/history/chats?limit=15${q ? `&query=${encodeURIComponent(q)}` : ''}`)
  const rows = (Array.isArray(out) ? out : []) as { name: string; kind: string; lastAt: string | null }[]
  if (!rows.length) { console.log(q ? `No chat name contains "${q}".` : 'No chats.'); process.exit(0) }
  for (const c of rows) console.log(`${c.name}${c.kind === 'person' ? '' : ` (${c.kind})`}${c.lastAt ? `  · last message ${c.lastAt.slice(0, 10)}` : ''}`)
  console.log('\nUse the exact name as "to".')
  process.exit(0)
}

if (mode === 'status') {
  const code = String(rest[0] ?? '').trim().toUpperCase()
  if (code) {
    if (!/^[A-Z0-9]{3,8}$/.test(code)) die('give the ref it printed: message --status REF (or no ref for the recent ones)')
    const out = await bridge('GET', `/terminal/phone?code=${encodeURIComponent(code)}`)
    console.log(`${out.text} (ref ${code})`)
  } else {
    // a new chat has no ref: the recent ones put up for a yes on WhatsApp, newest first
    const out = await bridge('GET', '/terminal/phone')
    const rows = (out.recent ?? []) as { code: string; to: string; words: string; text: string }[]
    if (!rows.length) console.log('Nothing was put up for their yes on WhatsApp from a Claude chat in the last two days.')
    for (const r of rows) console.log(`ref ${r.code}, to ${r.to}: "${r.words}". ${r.text}`)
  }
  process.exit(0)
}

if (mode === 'earlier') {
  // their answer opened with a yes and went on ("send it. why is it idea dump. build it"): the bridge checks it is
  // theirs, typed in this chat right after the words, with nothing typed since, then sends as if they had typed "yes"
  const session = process.env.CLAUDE_CODE_SESSION_ID ?? ''
  const code = String(rest[0] ?? '').trim().toUpperCase()
  if (!/^[A-Z0-9]{3,8}$/.test(code)) die('give the ref it printed: message --earlier-yes REF')
  if (!session || (process.env.CLAUDE_CODE_ENTRYPOINT ?? 'cli') !== 'cli') die('only in the Claude Code chat in Terminal where the words were shown.')
  const out = await bridge('POST', '/terminal/earlier-yes', { code, session })
  // the Stop hook looks only in chats with a marker: it shows how it went under the reply
  mkdirSync(join(STATE_DIR, 'terminal'), { recursive: true, mode: 0o700 })
  writeFileSync(join(STATE_DIR, 'terminal', session), JSON.stringify({ code, to: out.to ?? '', at: Date.now() }) + '\n', { mode: 0o600 })
  console.log(`Done on their yes (ref ${code}). Claude Code shows them how it went under your reply when it ends: don't say it went, and don't repeat it.`)
  process.exit(0)
}

if (mode === 'me') {
  const text = rest.join(' ').trim() || (process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim())
  if (!text) die('give the text: message --me "text"')
  await bridge('POST', '/terminal/self', { text, session: process.env.CLAUDE_CODE_SESSION_ID ?? '' })
  console.log('Sent to their own WhatsApp (Message yourself). Nobody else gets it. Don\'t say more about it than that.')
  process.exit(0)
}

// mode === 'send': words for someone else, up for their yes
const session = process.env.CLAUDE_CODE_SESSION_ID ?? ''
const arg = rest[0]
let req: any
try { req = JSON.parse(arg ?? readFileSync(0, 'utf8')) } catch (e) { die(`the argument is not JSON (${(e as Error).message}). Run: ${CMD} message --help`) }
if (!Array.isArray(req?.items) || !req.items.length) die('give "items": [{"to": "exact chat name", "messages": ["..."]}]')
const body = { items: req.items, note: req.note, sendAt: req.send_at ?? req.sendAt, alternatives: req.alternatives, again: req.again === true }
const to = [...new Set(req.items.map((i: any) => String(i.to)))].join(', ')
// group intro: nothing is made until their yes, and the words go to nobody before then
const isGroup = req.items.some((i: any) => i?.group != null)
const nothingYet = isGroup ? `The group ${to} is not made yet and nothing has been sent.` : `Nothing has been sent to ${to}.`

/**
 * The phone check: the words go to their own WhatsApp, and their one yes there sends them. For every chat that can't
 * show that the person typed the yes in it: the Claude app (it drives Claude Code like a program, and records prompts
 * as "sdk"), a headless run, Codex, or a Claude Code chat whose record is not where Claude Code keeps chats.
 */
async function phone(why: string): Promise<never> {
  const out = await bridge('POST', '/terminal/phone', { ...body, session })
  process.stdout.write([
    `Put up on their WhatsApp for their yes (ref ${out.code}), because ${why}. ${nothingYet}`,
    'Their own "Message yourself" chat now shows them these exact words:',
    '',
    out.preview,
    '',
    `Tell them in one line that the words are waiting for their yes on WhatsApp. Don't ask for the yes here, and don't paste the words again: their "yes" there sends them, "no" drops them, anything else leaves them unsent. Don't put them up again unless they ask. If they ask later whether it went: ${CMD} message --status ${out.code}`,
    '',
  ].join('\n'))
  process.exit(0)
}

// Only Claude Code in Terminal marks a prompt the person typed as typed: there the yes is taken in the chat itself.
const entry = process.env.CLAUDE_CODE_ENTRYPOINT ?? 'cli'
if (!session) await phone('this is not a Claude Code chat they can type a yes into')
if (entry !== 'cli') await phone(/^claude-desktop/.test(entry) ? 'a chat in the Claude app can\'t show that they typed the yes' : 'this kind of chat can\'t show that they typed the yes')

let out: any
try {
  out = await bridge('POST', '/terminal/check', { ...body, session }, { quiet: true })
} catch (e) {
  // a Claude Code chat whose record is not where Claude Code keeps its chats can't be answered here: their phone instead
  if (/not where Claude Code keeps its chats/.test(String((e as Error).message))) await phone('this chat\'s record is not where Claude Code keeps its chats')
  die(`${(e as Error).message}. Nothing was put up or sent.`)
}
if (!out.terminal) die('the answer was not a check for this chat. Nothing was put up or sent.')
mkdirSync(join(STATE_DIR, 'terminal'), { recursive: true, mode: 0o700 })
writeFileSync(join(STATE_DIR, 'terminal', session), JSON.stringify({ code: out.code, to, at: Date.now() }) + '\n', { mode: 0o600 })

process.stdout.write([
  `Put up for their yes in this chat (ref ${out.code}). ${isGroup ? `The group ${to} is not made yet and nothing has been sent.` : 'Nothing has been sent.'}`,
  'When your reply ends, Claude Code shows them these exact words under it:',
  '',
  out.preview,
  '',
  `End your reply now. Don't paste the words again, and don't ask or offer anything else in this reply: their next message is read as the answer. "yes" ${isGroup ? 'makes the group and sends its first messages' : 'sends it'}, "no" drops it, and anything else leaves it unsent (they are told so in one line; then don't put it up again unless they ask). ${PRODUCT.title} tells them what happened; don't repeat it.`,
  '',
].join('\n'))
