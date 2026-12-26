// Pull readable content out of a Baileys message proto (plain JSON shape).

export type MediaType =
  | 'image' | 'video' | 'gif' | 'ptt' | 'audio' | 'document' | 'sticker'
  | 'location' | 'contact'

export type Extracted = {
  body: string
  mediaType?: MediaType
  mime?: string
  fileName?: string
  /** what he replied to. mediaType and message only for a quoted photo, voice note etc. (message = its proto, which
   * carries the file's download keys: a quoted voice note can be fetched and transcribed from it) */
  quoted?: { id?: string; text: string; mediaType?: MediaType; message?: any }
  forwarded: boolean
  /** a place, a contact card, a poll ...: `body` is our description of it, not words of his */
  described?: boolean
  /** reactions, deletes, edits, key-distribution etc: not something to answer */
  nonContent: boolean
}

const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
] as const

export function unwrap(message: any): any {
  let m = message
  for (let i = 0; i < 6 && m; i++) {
    const w = WRAPPERS.find(k => m[k]?.message)
    if (!w) break
    m = m[w].message
  }
  return m
}

function contextOf(m: any): any {
  for (const k of Object.keys(m ?? {})) {
    const v = m[k]
    if (v && typeof v === 'object' && v.contextInfo) return v.contextInfo
  }
  return undefined
}

export function extract(message: any): Extracted {
  const m = unwrap(message)
  const out: Extracted = { body: '', forwarded: false, nonContent: false }
  if (!m) return { ...out, nonContent: true }

  // Reactions, deletes/edits (protocolMessage), poll votes, key distribution:
  // none of them match a branch below, so they fall through to nonContent.
  if (typeof m.conversation === 'string') out.body = m.conversation
  else if (m.extendedTextMessage) out.body = m.extendedTextMessage.text ?? ''
  else if (m.imageMessage) {
    out.mediaType = 'image'; out.body = m.imageMessage.caption ?? ''; out.mime = m.imageMessage.mimetype
  } else if (m.videoMessage) {
    out.mediaType = m.videoMessage.gifPlayback ? 'gif' : 'video'
    out.body = m.videoMessage.caption ?? ''; out.mime = m.videoMessage.mimetype
  } else if (m.audioMessage) {
    out.mediaType = m.audioMessage.ptt ? 'ptt' : 'audio'; out.mime = m.audioMessage.mimetype
  } else if (m.documentMessage) {
    out.mediaType = 'document'; out.body = m.documentMessage.caption ?? ''
    out.fileName = m.documentMessage.fileName; out.mime = m.documentMessage.mimetype
  } else if (m.stickerMessage) {
    out.mediaType = 'sticker'; out.described = true; out.body = '[Sticker]'
  } else if (m.locationMessage || m.liveLocationMessage) {
    const l = m.locationMessage ?? m.liveLocationMessage
    out.mediaType = 'location'; out.described = true
    out.body = `[Location: ${l.name ? l.name + ' ' : ''}${l.degreesLatitude},${l.degreesLongitude}]${l.caption ? `\n${l.caption}` : ''}`
  } else if (m.contactMessage) {
    out.mediaType = 'contact'; out.described = true; out.body = `[Contact: ${m.contactMessage.displayName ?? 'unknown'}]`
  } else if (m.contactsArrayMessage) {
    out.mediaType = 'contact'; out.described = true
    out.body = `[Contacts: ${(m.contactsArrayMessage.contacts ?? []).map((c: any) => c.displayName).join(', ')}]`
  } else if (m.pollCreationMessage || m.pollCreationMessageV3) {
    const p = m.pollCreationMessage ?? m.pollCreationMessageV3
    out.described = true
    out.body = `[Poll: ${p.name} Options: ${(p.options ?? []).map((o: any) => o.optionName).join(' | ')}]`
  } else {
    return { ...out, nonContent: true }
  }

  const ctx = contextOf(m)
  if (ctx) {
    out.forwarded = !!ctx.isForwarded || (ctx.forwardingScore ?? 0) > 0
    if (ctx.quotedMessage) {
      const q = extract(ctx.quotedMessage)
      const qt = q.body || (q.mediaType ? `[${q.mediaType}]` : '')
      out.quoted = { id: ctx.stanzaId ?? undefined, text: qt, ...(q.mediaType ? { mediaType: q.mediaType, message: ctx.quotedMessage } : {}) }
    }
  }
  return out
}
