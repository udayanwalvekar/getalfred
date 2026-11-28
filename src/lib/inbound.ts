// Which incoming WhatsApp events are "the owner talking to Claude"?
// Only messages he types in his own "Message yourself" chat.

import { type Me, isBroadcastLike, isGroup, isSelfChat } from './jid.ts'
import { type Extracted, extract } from './text.ts'

export type InboundEvent = {
  id: string
  chatJid: string
  ts: number // unix seconds
  text: string
  extracted: Extracted
  raw: any
}

export type Decision =
  | { accept: true; event: InboundEvent }
  | { accept: false; reason: string }

export type DecideCtx = {
  me: Me | null
  isEcho: (id: string) => boolean
  selfPrefix: string
  /** messages older than this (unix seconds) are history replay, not new input */
  notBefore: number
}

export function tsOf(raw: any): number {
  const t = raw?.messageTimestamp
  if (t == null) return 0
  if (typeof t === 'number') return t
  if (typeof t === 'object' && 'low' in t) return Number(t.low) >>> 0
  return Number(t)
}

export function decide(raw: any, ctx: DecideCtx): Decision {
  const key = raw?.key
  const chatJid: string | undefined = key?.remoteJid
  if (!chatJid || !key?.id) return { accept: false, reason: 'no_key' }
  if (!ctx.me) return { accept: false, reason: 'not_ready' }
  if (isBroadcastLike(chatJid)) return { accept: false, reason: 'broadcast' }
  if (isGroup(chatJid)) return { accept: false, reason: 'group' }
  if (!isSelfChat(chatJid, ctx.me)) return { accept: false, reason: 'not_self_chat' }
  // In the self chat everything he types is fromMe. A fromMe:false row there is
  // another device's history noise (a trap an earlier bot fell into), never a fresh message.
  if (!key.fromMe) return { accept: false, reason: 'not_from_me' }
  if (ctx.isEcho(key.id)) return { accept: false, reason: 'echo' }
  const ts = tsOf(raw)
  if (ts && ts < ctx.notBefore) return { accept: false, reason: 'stale' }
  const ex = extract(raw.message)
  if (ex.nonContent) return { accept: false, reason: 'non_content' }
  if (ctx.selfPrefix && ex.body.startsWith(ctx.selfPrefix)) return { accept: false, reason: 'echo_prefix' }
  // Replies sent before 9 Nov 2026 carry the old ✳ prefix.
  if (ex.body.startsWith('✳ ')) return { accept: false, reason: 'echo_prefix' }
  if (!ex.body.trim() && !ex.mediaType) return { accept: false, reason: 'empty' }
  return { accept: true, event: { id: key.id, chatJid, ts, text: ex.body, extracted: ex, raw } }
}
