// "Message from your Claude": the Claude Code hooks (the bridge side is in src/bridge.ts, terminalShow /
// terminalAnswer, and src/lib/drafts.ts, "Message from your Claude").
//
//   terminal-hook.ts stop     Stop hook: this chat put words up with `<name> message`, so show them, exactly as the
//                             bridge renders them, under the reply that just ended.
//   terminal-hook.ts prompt   UserPromptSubmit hook: what he types next is his answer. The bridge reads it with the
//                             same closed yes/no list as WhatsApp: yes sends, no drops, anything else lets it go and
//                             he is told so in one line. A yes that opens a longer prompt ("send it. why is it idea
//                             dump. build it") is kept: Claude reads the rest and may send on it with --earlier-yes. With nothing waiting, a prompt that names WhatsApp gets one
//                             note for Claude on how to message from this chat (once per chat).
//
// The first user's words, 28 Nov 2026: "If I approve it here, you can send it directly. No." Then: "I already sent
// the message on my own. So you can stop asking."
//
// These hooks hold the hooks' key (state/terminal-key); the model never needs it. They stay silent and quick (one
// file check in terminal-hook.sh) in every chat that has nothing waiting, never block a prompt or a stop, and act only
// in interactive chats (not headless runs).

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APP_DIR, PORT, STATE_DIR } from '../src/lib/paths.ts'
import { PRODUCT, cliPath } from '../src/lib/product.ts'

const TIMEOUT_MS = Number(process.env.CLAUDE_WA_HOOK_TIMEOUT_MS ?? 0) || null // default: 12 s at a reply end (it may wait for a send), 6 s on a prompt
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const mode = process.argv[2]

const print = (obj: unknown) => process.stdout.write(JSON.stringify(obj))
const context = (text: string) => ({ hookEventName: 'UserPromptSubmit', additionalContext: text })
const rm = (p: string) => { try { unlinkSync(p) } catch {} }
/** Turns the harness delivers itself (a background task finished, a notice, a message from another chat) are not him. */
const notice = (p: string) => /^\s*(<|\[SYSTEM NOTIFICATION|Another Claude session sent a message)/.test(p) || p.slice(0, 2000).includes('<task-notification>')
  || /usage limit has reset/i.test(p.slice(0, 300))
const N = PRODUCT.name
const CMD = cliPath(APP_DIR) // what Claude runs (never assumes the optional command is on PATH)

/** What Claude is told, once per chat, when he names WhatsApp and nothing is waiting. */
export const HINT = [
  `${PRODUCT.title}, the WhatsApp assistant on this Mac, lets you message people on WhatsApp from this chat. Nothing goes without the user's own typed yes here.`,
  `To send someone a WhatsApp message for the user, put the exact words up for their yes: ${CMD} message '{"items":[{"to":"exact chat name","messages":["first bubble","second bubble"]}],"note":"one line for them"}'`,
  `Find the exact chat name first with: ${CMD} chats NAME. More (a send time, other wordings): ${CMD} message --help. To send something to the user's own WhatsApp (their Message yourself chat, nobody else), use: ${CMD} message --me "text"`,
  'Claude Code shows them the words under your reply when it ends: end that reply right after, with no question or offer, and don\'t paste the words again.',
  'Their next message is the answer: yes sends, no drops, anything else leaves it unsent and they are told so in one line. Then don\'t put it up again unless they ask.',
].join('\n')

async function main(): Promise<void> {
  if ((process.env.CLAUDE_CODE_ENTRYPOINT ?? 'cli') !== 'cli') return
  if (!existsSync(join(STATE_DIR, 'terminal-on'))) return
  let input: any
  try { input = JSON.parse(readFileSync(0, 'utf8')) } catch { return }
  const session = String(input?.session_id ?? '')
  if (!SESSION.test(session)) return
  const dir = join(STATE_DIR, 'terminal')
  const marker = join(dir, session)
  if (!existsSync(marker)) {
    // nothing waiting in this chat: the one note, when he names WhatsApp
    if (mode !== 'prompt') return
    const prompt = String(input.prompt ?? '')
    if (notice(prompt) || !new RegExp(`whatsapp|\\b${N}\\b`, 'i').test(prompt)) return
    const hinted = join(dir, `hinted-${session}`)
    if (existsSync(hinted)) return
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(hinted, `${Date.now()}\n`, { mode: 0o600 })
    prune(dir)
    print({ hookSpecificOutput: context(HINT) })
    return
  }
  let waiting: any = {}
  try { waiting = JSON.parse(readFileSync(marker, 'utf8')) } catch {}
  const who = waiting.to ? String(waiting.to) : 'them'

  const call = async (path: string, body: Record<string, unknown>) => {
    body.sentAt = Date.now() // the bridge refuses a request it gets to late (it stalled): this hook has given up by then
    const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readFileSync(join(STATE_DIR, 'token'), 'utf8').trim()}`,
        'x-terminal-key': readFileSync(join(STATE_DIR, 'terminal-key'), 'utf8').trim(),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS ?? (mode === 'stop' ? 12_000 : 6_000)),
    })
    const out: any = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(out.error ?? `bridge answered ${r.status}`)
    return out
  }

  if (mode === 'stop') {
    if (input.stop_hook_active) return
    try {
      const r = await call('/terminal/show', { session })
      if (!r.pending) rm(marker)
      if (r.text) print({ systemMessage: r.text })
    } catch {
      print({ systemMessage: `📤 The message to ${who} can't be shown: ${PRODUCT.title} isn't answering right now. Nothing was sent.` })
    }
    return
  }

  if (mode === 'prompt') {
    const prompt = String(input.prompt ?? '')
    if (notice(prompt)) return
    try {
      const r = await call('/terminal/answer', { session, prompt, promptId: String(input.prompt_id ?? ''), transcriptPath: String(input.transcript_path ?? '') })
      if (!r.pending) rm(marker)
      if (r.handled) {
        print({
          systemMessage: r.text,
          hookSpecificOutput: context(`${PRODUCT.title} acted on what they just typed, by itself: "${r.text}" They see that line under their message, and the outcome shows under your reply when it ends. Don't repeat it, don't say it was sent, and don't send or put up anything for it yourself. Answer in a few words, or carry on with what you were doing.`),
        })
      } else if (r.text) {
        // not a yes: the one line for him, and for the model what happened (never put it up again unasked)
        print({ systemMessage: r.text, hookSpecificOutput: context(String(r.note ?? '')) })
      } else if (r.note) {
        // a yes that opened a longer prompt: the model reads all of it, and has the exact command if it was about the words
        print({ hookSpecificOutput: context(r.earlierYes ? `${r.note}\nThe command: ${CMD} message --earlier-yes ${r.earlierYes}` : r.note) })
      }
    } catch (e) {
      print({ hookSpecificOutput: context(`A message to ${who} (ref ${waiting.code ?? '?'}) was waiting for their yes in this chat, but ${PRODUCT.title} did not answer in time (${String((e as Error)?.message ?? e).slice(0, 120)}). It refuses a request it gets to late, so what they just typed was not used and nothing was sent from it. If they meant yes, tell them plainly it did not go because ${PRODUCT.title} is not answering, and put it up again only if they ask (it refuses words that already went, so that can't send twice).`) })
    }
  }
}

/** The once-per-chat notes are small files; the ones older than two days go. */
function prune(dir: string): void {
  try {
    const old = Date.now() - 2 * 24 * 3600_000
    for (const f of readdirSync(dir)) if (f.startsWith('hinted-') && statSync(join(dir, f)).mtimeMs < old) rm(join(dir, f))
  } catch {}
}

main().catch(() => {}).finally(() => process.exit(0))
