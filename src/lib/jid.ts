// WhatsApp identifiers. A JID looks like "<user>[:device]@<domain>".
// Domains we care about: s.whatsapp.net (phone), lid (privacy id), g.us (group),
// broadcast / newsletter (never conversational).

export type Me = { phone: string; lid?: string }

export function domainOf(jid: string): string {
  const at = jid.indexOf('@')
  return at >= 0 ? jid.slice(at + 1) : ''
}

/** "+1 555..:12@s.whatsapp.net" -> "1555..." (device and domain stripped). */
export function bareUser(jid: string): string {
  const at = jid.indexOf('@')
  const user = at >= 0 ? jid.slice(0, at) : jid
  return user.split(':')[0]!.replace(/^\+/, '').replace(/[\s-]/g, '')
}

export function isGroup(jid: string): boolean {
  return domainOf(jid) === 'g.us'
}

export function isBroadcastLike(jid: string): boolean {
  const d = domainOf(jid)
  return d === 'broadcast' || d === 'newsletter' || jid === 'status@broadcast'
}

/** The "Message yourself" chat can show up under the phone JID or the LID. */
export function isSelfChat(chatJid: string, me: Me): boolean {
  const d = domainOf(chatJid)
  if (d !== 's.whatsapp.net' && d !== 'lid') return false
  const u = bareUser(chatJid)
  return u === me.phone || (!!me.lid && u === me.lid)
}

/** Bare phone or "+phone" -> phone JID; full JIDs lose their device suffix. */
export function toJid(x: string): string {
  const t = x.trim()
  if (t.includes('@')) return `${bareUser(t)}@${domainOf(t)}`
  const digits = t.replace(/[^\d]/g, '')
  if (!digits) throw new Error('not a phone number or JID')
  return `${digits}@s.whatsapp.net`
}

export function meFromSockUser(user: { id?: string; lid?: string } | undefined): Me | null {
  if (!user?.id) return null
  return { phone: bareUser(user.id), lid: user.lid ? bareUser(user.lid) : undefined }
}

/** For logs: never write a full number or id. */
export function redact(jid: string): string {
  const u = bareUser(jid)
  return `${u.length > 4 ? '…' + u.slice(-4) : '…'}@${domainOf(jid)}`
}
