// The session's guard on email and on connector acts that reach people (a Claude Code hook in its settings, made by
// scripts/kit-config.ts). Claude Code runs it before and after every call to a tool of a mail, calendar or file-sharing
// connector (src/lib/email.ts MAIL_MATCHER), also with permission prompts off (measured 12 Dec 2026 on 2.1.345).
// A calendar event with guests, a change to an event, an answer to an invite, a Drive share: only the exact call he said
// yes to (action_check), once.
//
//   mail-guard.ts pre     PreToolUse: a call that only reads goes on untouched. Gmail's send_message goes only when the
//                         bridge says it is exactly the email he said yes to (src/lib/email.ts mismatch), and then as
//                         the bridge rebuilt it (updatedInput: the approved fields, the files from his copies). Every
//                         other send (reply, forward, a draft by its id, a filter, another mail server) is refused.
//   mail-guard.ts post    PostToolUse / PostToolUseFailure: tells the bridge how the send went (the bridge tells him).
//
// Fails closed: the bridge not answering, a bad answer, anything odd = the send is refused. It holds the bridge's key
// (<state>/token), which the session can't read (deny rules); the model never needs it.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gateOf } from '../src/lib/email.ts'
import { TOOLS } from '../src/channel.ts'

/** Alfred's own channel tools (by name, from the channel itself, so a new one never lands in the guard), and old names scheduled tasks may still use. */
export const OWN = new Set([...TOOLS.map(t => t.name), 'draft_messages', 'show_draft', 'draft_status'])
import { PORT, STATE_DIR, isMain } from '../src/lib/paths.ts'

type HookInput = { tool_name?: string; tool_input?: Record<string, unknown>; tool_response?: unknown; error?: unknown; hook_event_name?: string; session_id?: string; tool_use_id?: string }

export const NOT_THIS_WAY = 'Not done. Email leaves only through Gmail\'s send_message, after his yes to exactly that email: put it up with email_check (a reply in a thread = email_check with thread_id). Replies, forwards, drafts sent by id, filters, other mail tools and other ways to share or post through a connector are not used.'

/** What a PreToolUse hook prints to stop a call (Claude shows the reason to the model). */
export const deny = (why: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } })
/** ...and to let it go with these exact arguments (they replace what the model passed). */
export const allow = (input: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'the email he said yes to', updatedInput: input } })

export type Ask = (path: string, body: unknown) => Promise<any>

export function bridgeAsk(o: { port?: number; stateDir?: string; timeoutMs?: number } = {}): Ask {
  return async (path, body) => {
    const token = readFileSync(join(o.stateDir ?? STATE_DIR, 'token'), 'utf8').trim()
    const r = await fetch(`http://127.0.0.1:${o.port ?? PORT}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(String((j as any)?.error ?? `bridge ${r.status}`))
    return j
  }
}

/** Before a connector tool runs: null = it reaches nobody (let it be); else what to print. */
export async function pre(h: HookInput, ask: Ask): Promise<object | null> {
  const name = String(h.tool_name ?? '')
  const input = h.tool_input && typeof h.tool_input === 'object' ? h.tool_input : {}
  const g = gateOf(name, input, OWN)
  if (!g) return null
  if (g === 'refuse') return deny(NOT_THIS_WAY)
  try {
    const r = await ask(g === 'email' ? '/email/use' : '/action/use', { tool: name, input, toolUseId: h.tool_use_id })
    if (r?.allow === true && r.input && typeof r.input === 'object') return allow(r.input)
    return deny(`Not done: ${String(r?.why ?? 'no yes from him for this')}`.slice(0, 900))
  } catch (e) {
    return deny(`Not done: ${String((e as Error).message).slice(0, 300)}. Nothing goes without the bridge's check.`)
  }
}

/** A short, plain line from what the tool answered: the message id or the error, never the words. */
export function outcome(h: HookInput): { ok: boolean; detail: string } {
  const failed = h.hook_event_name === 'PostToolUseFailure' || h.error != null
  const r: any = h.tool_response
  const text = (Array.isArray(r) ? r : Array.isArray(r?.content) ? r.content : []).filter((x: any) => x?.type === 'text').map((x: any) => String(x.text)).join(' ')
  const isError = failed || r?.isError === true || /^\s*(error|failed)\b/i.test(text)
  if (isError) return { ok: false, detail: String(h.error ?? text ?? 'the tool failed').replace(/\s+/g, ' ').slice(0, 200) }
  let id = ''
  try { const j = JSON.parse(text); id = String(j.id ?? j.message?.id ?? '') } catch { id = (text.match(/\bid\W{0,3}([A-Za-z0-9_-]{6,})/)?.[1]) ?? '' }
  return { ok: true, detail: id ? `message ${id}` : '' }
}

/** After a send or another held act: tell the bridge (it tells him). Never blocks anything. */
export async function post(h: HookInput, ask: Ask): Promise<void> {
  const g = gateOf(String(h.tool_name ?? ''), h.tool_input && typeof h.tool_input === 'object' ? h.tool_input : {}, OWN)
  if (g !== 'email' && g !== 'action') return
  try { await ask(g === 'email' ? '/email/done' : '/action/done', { ...outcome(h), toolUseId: h.tool_use_id }) } catch { /* the bridge says "can't tell" by itself after a few minutes */ }
}

if (isMain(import.meta.url)) {
  const mode = process.argv[2]
  let h: HookInput = {}
  try { h = JSON.parse(readFileSync(0, 'utf8')) } catch {}
  const ask = bridgeAsk()
  if (mode === 'pre') {
    const out = await pre(h, ask).catch(() => deny('Not sent: the email guard failed.'))
    if (out) process.stdout.write(JSON.stringify(out))
  } else if (mode === 'post') await post(h, ask)
  process.exit(0)
}
