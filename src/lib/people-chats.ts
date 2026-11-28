// People notes: reading the chats. Read-only, and only ever on the bridge's own COPY of WhatsApp for Mac's
// database (<state>/history-copy/ChatStorage.sqlite, made by the history helper): never WhatsApp's own
// folder, which is what brings the macOS pop-up (DESIGN.md, "Why a separate history helper").
//
// What comes out: every 1:1 chat with its messages ("me" / "them"), every group chat with its messages
// (each sender named, and tagged with their page's slug when they have one), and who shares which groups.
// No phone numbers leave this file: a chat is known by its ref (c<row>), a person's WhatsApp address only
// by a short one-way fingerprint (to notice a chat row that now belongs to someone else).

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { redactNumbers } from './people-pages.ts'

export const APPLE_EPOCH = 978307200
/** A chat is "someone he really talks to" from 5 messages, both sides writing. */
export const MIN_MESSAGES = 5
/** A group this small says something about the people in it. */
export const SMALL_GROUP = 25

export type Line = {
  /** seconds since 2001 (WhatsApp's clock) */
  at: number
  /** "YYYY-MM-DD HH:MM" in his time zone */
  stamp: string
  /** "me", "them" (1:1) or the sender's name (groups) */
  who: string
  /** he wrote it */
  self: boolean
  /** groups: the sender's WhatsApp address (never shown to a model or written anywhere) */
  jid?: string
  text: string
}
export type Person = {
  slug: string; name: string; savedName: string | null; pushName: string | null
  chat: number; id: string
  /** fingerprints of every WhatsApp address of the chat (phone and newer forms) */
  ids: string[]
  messages: number; mine: number; theirs: number; first: string; last: string; lastFromMe: boolean
  tier: 'page' | 'light'
  /** group chat refs they are in, small groups first */
  groups: number[]
}
export type Group = { gslug: string; name: string; chat: number; members: number; lines: number; mine: number; first: string; last: string }
export type Chats = {
  people: Person[]
  groups: Group[]
  chatLines: Map<number, Line[]>
  groupLines: Map<number, Line[]>
  /** WhatsApp addresses of a 1:1 chat (to find the person's lines in groups) */
  jidsOf: Map<number, string[]>
  groupSize: Map<number, number>
  /** folder names chosen tonight for chats never seen before (to be kept from now on) */
  newSlugs: Record<string, string>
  newGslugs: Record<string, string>
}

const TYPE: Record<number, string> = { 1: '[image]', 2: '[video]', 3: '[voice note]', 4: '[contact card]', 5: '[location]', 8: '[document]', 11: '[gif]', 14: '[deleted message]', 15: '[sticker]' }

export const slugify = (s: string): string => s.normalize('NFKD').replace(/[^\x00-\x7F]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
const isNumberish = (s: string | null) => !s || /^[\d\s+()~\-‪‬ ]+$/.test(s)
const clean = (s: unknown) => String(s ?? '').replace(/\s*\n\s*/g, ' / ').replace(/[\[\]|]/g, ' ').trim()
/** A name as the notes show it: a number written into a saved name ("Plumber 98201 23456") stays out. */
const cleanName = (s: unknown) => redactNumbers(clean(s)).replace(/\s*\[number left out\]\s*/g, ' ').replace(/\s+/g, ' ').trim()
/** A one-way fingerprint of a WhatsApp address: enough to tell "the same person", never the number. */
export const fingerprint = (jid: string): string => createHash('sha256').update(jid).digest('hex').slice(0, 16)

/** "YYYY-MM-DD HH:MM" for a WhatsApp time, in a time zone `tzOffsetMin` minutes east of UTC. */
export const stampOf = (appleSecs: number, tzOffsetMin: number): string =>
  new Date((appleSecs + APPLE_EPOCH + tzOffsetMin * 60) * 1000).toISOString().slice(0, 16).replace('T', ' ')

/** The text of one message as the notes show it, or '' for rows with nothing to read (system rows, calls). */
function bodyOf(m: { t: unknown; x: unknown; cap: unknown }, max: number): string {
  const text = clean(m.x)
  const t = Number(m.t)
  const tag = TYPE[t]
  let body = ''
  if (t === 0 || t === 7) body = text
  else if (tag) body = [tag, text || (m.cap && !/^[\w-]+\.\w{2,5}$/.test(String(m.cap)) ? clean(m.cap) : '')].filter(Boolean).join(' ')
  else if (t !== 10 && t !== 6) body = text
  return body.slice(0, max)
}

/**
 * Read every chat from the history copy. `slugs` / `gslugs` are the folder names chosen on earlier runs
 * (chat ref -> name: fixed once chosen).
 */
export function readChats(dbPath: string, o: { tzOffsetMin: number; slugs?: Record<string, string>; gslugs?: Record<string, string>; existing?: string[] }): Chats {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const all = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[]
    const stamp = (d: number) => stampOf(d, o.tzOffsetMin)
    const slugs = o.slugs ?? {}, gslugs = o.gslugs ?? {}
    const newSlugs: Record<string, string> = {}, newGslugs: Record<string, string> = {}

    const pushNames = new Map<string, string>()
    for (const r of all('SELECT ZJID, ZPUSHNAME FROM ZWAPROFILEPUSHNAME')) if (r.ZJID && r.ZPUSHNAME) pushNames.set(r.ZJID, cleanName(r.ZPUSHNAME))
    const groupName = new Map<number, string>()
    for (const r of all('SELECT Z_PK, ZPARTNERNAME FROM ZWACHATSESSION WHERE ZSESSIONTYPE=1 AND COALESCE(ZREMOVED,0)=0')) groupName.set(Number(r.Z_PK), cleanName(r.ZPARTNERNAME) || '(unnamed group)')
    const groupSize = new Map<number, number>()
    const memberGroups = new Map<string, Set<number>>()
    for (const r of all('SELECT ZMEMBERJID, ZCHATSESSION FROM ZWAGROUPMEMBER')) {
      const g = Number(r.ZCHATSESSION)
      if (!r.ZMEMBERJID || !groupName.has(g)) continue
      groupSize.set(g, (groupSize.get(g) ?? 0) + 1)
      ;(memberGroups.get(r.ZMEMBERJID) ?? memberGroups.set(r.ZMEMBERJID, new Set()).get(r.ZMEMBERJID)!).add(g)
    }
    // 1:1 chats have a column ZCONTACTIDENTIFIER only on newer WhatsApp versions
    const cols = new Set((all("SELECT name FROM pragma_table_info('ZWACHATSESSION')") as any[]).map(r => String(r.name)))
    const ident = cols.has('ZCONTACTIDENTIFIER') ? 'ZCONTACTIDENTIFIER' : 'NULL'

    // One pass over the messages, sorted once, whatever indexes the copy has: a query per chat scans the whole table
    // when the chat column has no index (a stand-in history of 270,000 messages took half a minute that way).
    // A big group he never wrote in is counted only: it gets no page and feeds no page.
    const counts = new Map((all(`SELECT ZCHATSESSION c, COUNT(*) n, COALESCE(SUM(ZISFROMME),0) mine, MIN(ZMESSAGEDATE) a, MAX(ZMESSAGEDATE) b FROM ZWAMESSAGE
      WHERE ZMESSAGEDATE IS NOT NULL AND (ZTEXT IS NOT NULL OR ZMESSAGETYPE IN (1,2,3,4,5,8,11,15)) GROUP BY ZCHATSESSION`)).map(r => [Number(r.c), r]))
    const silentBig = (g: number) => (groupSize.get(g) ?? 0) > SMALL_GROUP && !Number(counts.get(g)?.mine)
    const rowsOf = new Map<number, any[]>()
    for (const r of all('SELECT Z_PK FROM ZWACHATSESSION WHERE ZSESSIONTYPE=0 AND COALESCE(ZREMOVED,0)=0')) rowsOf.set(Number(r.Z_PK), [])
    for (const g of groupName.keys()) if (!silentBig(g)) rowsOf.set(g, [])
    for (const m of db.prepare(`SELECT m.ZCHATSESSION c, m.ZISFROMME f, m.ZMESSAGETYPE t, m.ZTEXT x, m.ZMESSAGEDATE d, m.ZPUSHNAME p, g.ZMEMBERJID j, i.ZTITLE cap
        FROM ZWAMESSAGE m LEFT JOIN ZWAGROUPMEMBER g ON g.Z_PK=m.ZGROUPMEMBER LEFT JOIN ZWAMEDIAITEM i ON i.Z_PK=m.ZMEDIAITEM
        WHERE m.ZMESSAGEDATE IS NOT NULL ORDER BY m.ZCHATSESSION, m.ZMESSAGEDATE, m.Z_PK`).iterate() as Iterable<any>) {
      rowsOf.get(Number(m.c))?.push(m)
    }

    // A folder name belongs to one chat. A folder on disk that no chat holds yet (made by hand for this person) is
    // adopted by the chat whose name it is: the nightly job then never writes into it (see people-run.ts).
    const held = new Set<string>([...Object.values(slugs), 'groups', '_build'])
    const people: Person[] = []
    const chatLines = new Map<number, Line[]>()
    const jidsOf = new Map<number, string[]>()
    const nameByJid = new Map<string, string>()
    for (const s of all(`SELECT Z_PK, ZCONTACTJID, ${ident} ZCONTACTIDENTIFIER, ZPARTNERNAME FROM ZWACHATSESSION WHERE ZSESSIONTYPE=0 AND COALESCE(ZREMOVED,0)=0 ORDER BY Z_PK`)) {
      const jid: string = s.ZCONTACTJID ?? ''
      const chat = Number(s.Z_PK)
      const other: string | null = s.ZCONTACTIDENTIFIER && /@/.test(s.ZCONTACTIDENTIFIER) ? String(s.ZCONTACTIDENTIFIER) : null
      const lid = jid.endsWith('@lid') ? jid : s.ZCONTACTIDENTIFIER && /^\d+$/.test(s.ZCONTACTIDENTIFIER) ? `${s.ZCONTACTIDENTIFIER}@lid` : null
      const jids = [...new Set([jid, lid, other].filter((x): x is string => !!x))]
      const saved: string | null = isNumberish(s.ZPARTNERNAME) ? null : cleanName(s.ZPARTNERNAME) || null
      if (saved) for (const j of jids) nameByJid.set(j, saved)
      if (!jid || s.ZPARTNERNAME === 'You') continue // his own "Message yourself" chat
      const msgs = rowsOf.get(chat) ?? []
      const lines: Line[] = []
      let mine = 0, theirs = 0
      for (const m of msgs) {
        const body = bodyOf(m, 1500)
        if (!body) continue
        if (m.f) mine++; else theirs++
        lines.push({ at: Number(m.d), stamp: stamp(Number(m.d)), who: m.f ? 'me' : 'them', self: !!m.f, text: body })
      }
      if (!lines.length) continue
      const push = pushNames.get(jid) ?? (lid ? pushNames.get(lid) : undefined) ?? null
      const name = saved ?? (push ? `${push} (not saved in contacts)` : `Unsaved contact (chat c${chat})`)
      let slug = slugs[chat] ?? ''
      if (!slug) { // a chat never seen before: a folder name no other chat has; fixed from now on
        slug = slugify(saved ?? push ?? '') || `contact-${chat}`
        // a folder already on disk (made by hand) is only ever joined by a chat saved under that name in his contacts:
        // a stranger whose own WhatsApp name matches must never land in the notes about someone he knows
        if (held.has(slug) || (!saved && o.existing?.includes(slug))) slug = `${slug}-${chat}`
        held.add(slug)
        newSlugs[chat] = slug
      }
      const groups = [...new Set(jids.flatMap(j => [...(memberGroups.get(j) ?? [])]))].sort((a, b) => (groupSize.get(a) ?? 0) - (groupSize.get(b) ?? 0))
      people.push({
        slug, name, savedName: saved, pushName: push, chat, id: fingerprint(jid), ids: jids.map(fingerprint), messages: lines.length, mine, theirs,
        first: lines[0]!.stamp.slice(0, 10), last: lines[lines.length - 1]!.stamp.slice(0, 10), lastFromMe: lines[lines.length - 1]!.self,
        tier: mine > 0 && theirs > 0 && lines.length >= MIN_MESSAGES ? 'page' : 'light', groups,
      })
      chatLines.set(chat, lines)
      jidsOf.set(chat, jids)
    }
    people.sort((a, b) => b.messages - a.messages || a.chat - b.chat)

    const gused = new Set<string>(Object.values(gslugs))
    const groups: Group[] = []
    const groupLines = new Map<number, Line[]>()
    for (const [chat, gname] of [...groupName.entries()].sort((a, b) => a[0] - b[0])) {
      const members = groupSize.get(chat) ?? 0
      if (silentBig(chat)) { // only its name and size are needed (no need to hold a large community's whole history in memory)
        const count = counts.get(chat)
        if (!count || Number(count.n) < MIN_MESSAGES) continue
        let gslug = gslugs[chat] ?? ''
        // "index" would be the same file as INDEX.md on a Mac disk (letter case is ignored)
        if (!gslug) { gslug = slugify(gname) || `group-${chat}`; if (gused.has(gslug) || gslug === 'index') gslug = `${gslug}-${chat}`; gused.add(gslug); newGslugs[chat] = gslug }
        groups.push({ gslug, name: gname, chat, members, lines: Number(count.n), mine: 0, first: stamp(Number(count.a)).slice(0, 10), last: stamp(Number(count.b)).slice(0, 10) })
        groupLines.set(chat, [])
        continue
      }
      const msgs = rowsOf.get(chat) ?? []
      const lines: Line[] = []
      let mine = 0
      for (const m of msgs) {
        const body = bodyOf(m, 1200)
        if (!body) continue
        if (!m.f && !m.j) continue // a system row
        if (m.f) mine++
        const jid = m.f ? '' : String(m.j)
        let who = m.f ? 'me' : cleanName(nameByJid.get(jid) ?? pushNames.get(jid) ?? (m.p ? String(m.p) : '')) || 'unnamed member'
        if (!m.f && /^(me|them)$/i.test(who.trim())) who = `a member named "${who.trim()}"` // only his own lines are "me"
        lines.push({ at: Number(m.d), stamp: stamp(Number(m.d)), who, self: !!m.f, ...(m.f ? {} : { jid }), text: body })
      }
      if (lines.length < MIN_MESSAGES) continue
      let gslug = gslugs[chat] ?? ''
      if (!gslug) {
        gslug = slugify(gname) || `group-${chat}`
        if (gused.has(gslug) || gslug === 'index') gslug = `${gslug}-${chat}`
        gused.add(gslug)
        newGslugs[chat] = gslug
      }
      groups.push({ gslug, name: gname, chat, members, lines: lines.length, mine, first: lines[0]!.stamp.slice(0, 10), last: lines[lines.length - 1]!.stamp.slice(0, 10) })
      groupLines.set(chat, lines)
    }
    return { people, groups, chatLines, groupLines, jidsOf, groupSize, newSlugs, newGslugs }
  } finally {
    db.close()
  }
}
