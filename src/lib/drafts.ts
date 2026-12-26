// Send checks: messages, reactions and "mark read" for OTHER people's chats.
//
// The session can only put words in front of him. The bridge shows him the exact words in his own chat
// ("To Maya: ... Say yes to send.") and sends them only when HE says yes. The session never holds a
// "send" button: every yes is checked here, on messages that provably came from his phone, so a prompt
// injection or a confused model cannot approve anything.
//
// "You see it once, you say yes once" (his words, 26 Nov 2026). What that means here:
//  - his yes belongs to the words he saw, not to "the preview being the last message": with one message
//    waiting, his first clear yes sends it whatever the session, the quick talker or a reminder said in
//    between (decide);
//  - several wordings go up as numbered options in ONE check, and "2" sends the second;
//  - a check may carry a send time: approved once, it waits on disk and goes at that time by itself;
//  - a yes the bridge could not use is never dropped silently: the session is told what it was, and if
//    the session then puts up words he had ALREADY seen before that yes, they go at once (claimNew), or
//    it points at the waiting message he meant (claimWaiting). No second ask either way.
//
// (The stored object and its table are still called "draft"; "send check" is what the feature is called
// everywhere a person or the session reads about it.)

import { type Pick, type Strength, type Verdict, type When, classify, isYesWord, leadingYes, nearYes, newCode, normalize, openingYes } from './approval.ts'
import { sayWhen } from './reminders.ts'
import { type ResolvedChat, SELF_ALIASES } from './history.ts'
import type { Draft, DraftItem, FileInfo, ManageAction, Store } from './store.ts'
import { ActionError, type Prepared as ActionPrepared, buildAction } from './wa-actions.ts'
import { KIND_WORD, MAX_FILES, kindOf, sizeWords } from './wa-files.ts'
import { errText } from './new-contacts.ts'

/** A send check nobody answered is let go after this long (measured from when it was last shown). */
export const WAIT_MS = 6 * 3600_000
/** kept for callers written against the old name */
export const DRAFT_TTL_MS = WAIT_MS
/** A yes the bridge could not use stays usable by the session this long. */
export const CLAIM_MS = 15 * 60_000
/** Words count as "he saw them" if the session put them in his chat within this long before his yes. */
export const SEEN_MS = 60 * 60_000
/** His answer to the bridge's "which one?" is read as an answer this long. */
export const WHICH_MS = 10 * 60_000
/** A yes that comes this long after the time a message was set for does not send it late (a 9 am wish at 2 pm is worse than asking). */
export const LATE_MS = 2 * 3600_000
/** a send time must be at least this far ahead when drafted (sooner = just send it on his yes) */
export const MIN_SCHEDULE_AHEAD_MS = 2 * 60 * 1000
export const MAX_SCHEDULE_AHEAD_MS = 366 * 24 * 3600 * 1000
export const MAX_WAITING = 4
const MAX_ITEMS = 60
const MAX_MESSAGES_PER_PERSON = 6
const MAX_MESSAGE_CHARS = 2000
const MAX_OPTIONS = 5
/** WhatsApp's own limit on a group's name */
export const MAX_GROUP_NAME = 100
const MAX_GROUP_MEMBERS = 20
/** people in one change to a group that exists (WhatsApp's own groups take up to 1024) */
const MAX_MANAGE_PEOPLE = 50
/** WhatsApp's own limit on a group's description */
export const MAX_GROUP_DESCRIPTION = 2048

export type DraftRequestItem = {
  to: string // exact chat name or c-ref
  messages?: string[]
  /** with messages: the first bubble quote-replies this message (m-ref) of the same chat */
  reply_to?: string
  react?: { message: string; emoji: string } // message = m-ref
  read?: boolean // mark the chat's unread messages read (blue ticks are visible to them, so it's gated too)
  /** a file on this Mac (its full path), with an optional caption */
  file?: string
  caption?: string
  /** with file: how it goes (document | sticker | voice | gif | video_note; left out = from the file), and view once */
  as?: string
  view_once?: boolean
  /**
   * Several files for this person (16 Dec 2026): full paths, or {path, caption, as, view_once}. They go after the item's
   * messages, each as an item of its own (expandItems), in the order given.
   */
  files?: (string | { path: string; caption?: string; as?: string; view_once?: boolean })[]
  /** forward this message (m-ref, from any chat) to `to`; several: a list, each forwarded after the messages and files */
  forward?: string | string[]
  /** people mentioned in the messages: their exact chat names, each written as @Name in a bubble */
  mentions?: string[]
  /** a group message that mentions everyone (@all) */
  mention_all?: boolean
  /** anything else WhatsApp does (src/lib/wa-actions.ts): the action's name; its own fields sit beside it */
  action?: string
  /** filled in by the bridge for an action (a file, a link, a community, a channel, refs); never from the session */
  prepared?: ActionPrepared
  [field: string]: unknown
  /** group intro: make a new group with these people (exact chat names or c-refs of one-to-one chats); `messages` (optional) go into it */
  group?: { name: string; members: string[]; /** he said a new group, though one with them exists */ new_anyway?: boolean }
  /**
   * Group admin: changes to a group that exists (`to` = the group's exact chat name or ref). Names are the people's
   * exact chat names (or, for people already in the group, their exact name as this Mac shows them there). Several
   * may go in one item; they are done in this order: members.add, admins.add, admins.remove, members.remove, rename,
   * description, leave.
   */
  admins?: { add?: string[]; remove?: string[] }
  members?: { add?: string[]; remove?: string[] }
  rename?: string
  description?: string
  leave?: boolean
}

/** What a change to a group did, person by person (read from WhatsApp's own answer). `already`: it was so already (not a failure). */
export type ManageOutcome = { done: string[]; skipped: { name: string; why: string }[]; unsure: string[]; already?: { name: string; why: string }[] }

/** What the bridge looked up before building (files and media are read off the main thread, with a deadline). */
export type Prepared = {
  files?: Map<string, FileInfo>
  /** m-ref -> the local copy of that message's photo or document (a forward of media) */
  media?: Map<string, FileInfo>
  /** quote-replies and forwards (the chat tidy-up switch) */
  tidy?: boolean
  /** new groups (the group intro switch) */
  groups?: boolean
  /** chat ref -> that person's other WhatsApp ids (their private id, from the linked phone): how groups list them */
  groupIds?: Map<string, string[]>
  /** changes to a group that exists (group admin): only from his own WhatsApp, where he reads the check and says yes */
  manage?: boolean
  /** WhatsApp actions (src/lib/wa-actions.ts): only from his own WhatsApp too, where he sees the check and says yes */
  actions?: boolean
  /** when the check is made (an event's time, a message's age) */
  now?: number
}

/** The key a file is looked up by: the same path may go as a photo to one person and as a document to another. */
export const fileKey = (path: unknown, as?: unknown, viewOnce?: unknown) => `${String(path ?? '')}\u0000${as == null ? '' : String(as).trim().toLowerCase()}\u0000${viewOnce === true ? 1 : 0}`

/**
 * One person, several things (16 Dec 2026): {to, messages, files: [...], forward: [...]} becomes an item per thing, in
 * the order they go (the words, then each file, then each forward), so every check is still made of Alfred's one-thing
 * items. An item that already is one thing comes back as it was; an action, a new group or a group change is never split.
 */
export function expandItems(req: unknown): DraftRequestItem[] {
  if (!Array.isArray(req)) return req as DraftRequestItem[]
  const out: DraftRequestItem[] = []
  req.forEach((it: any, i: number) => {
    if (!it || typeof it !== 'object' || it.action != null || it.group != null || isManage(it)) { out.push(it); return }
    const files = it.files == null ? [] : Array.isArray(it.files) ? it.files : null
    const fwds = it.forward == null || it.forward === '' ? [] : Array.isArray(it.forward) ? it.forward : [it.forward]
    if (files === null) throw new DraftError(`item ${i + 1} (${it.to ?? '?'}): files must be a list of full paths, or of {path, caption, as}`)
    const hasMsgs = Array.isArray(it.messages) && it.messages.length > 0
    const many = files.length > 0 || fwds.length > 1 || (hasMsgs && (it.file != null || fwds.length > 0)) || (it.file != null && fwds.length > 0)
    if (!many) { out.push(it.forward != null && Array.isArray(it.forward) ? { ...it, forward: fwds[0] } : it); return }
    if (it.react || it.read === true) { out.push(it); return } // buildItems says what is wrong with it
    if (files.length && it.file == null && it.caption != null) throw new DraftError(`item ${i + 1} (${it.to ?? '?'}): a caption goes with its file: files: [{path, caption}]`)
    const all: any[] = [...(it.file != null ? [{ path: it.file, caption: it.caption, as: it.as, view_once: it.view_once }] : []), ...files]
    if (all.length + fwds.length > MAX_FILES) throw new DraftError(`item ${i + 1} (${it.to ?? '?'}): at most ${MAX_FILES} files and forwards for one person in one check`)
    if (hasMsgs) out.push({ to: it.to, messages: it.messages, ...(it.reply_to != null ? { reply_to: it.reply_to } : {}), ...(it.mentions != null ? { mentions: it.mentions } : {}), ...(it.mention_all != null ? { mention_all: it.mention_all } : {}) })
    else if (it.reply_to != null || it.mentions != null || it.mention_all != null) throw new DraftError(`item ${i + 1} (${it.to ?? '?'}): reply_to and mentions go with messages`)
    for (const f of all) {
      const o = typeof f === 'string' ? { path: f } : f && typeof f === 'object' ? f : { path: '' }
      out.push({ to: it.to, file: String(o.path ?? ''), ...(o.caption != null ? { caption: o.caption } : {}), ...(o.as != null ? { as: o.as } : {}), ...(o.view_once != null ? { view_once: o.view_once } : {}) })
    }
    for (const ref of fwds) out.push({ to: it.to, forward: String(ref) })
  })
  return out
}

export type Resolver = {
  resolveChat(nameOrRef: string): ResolvedChat
  /** his own "Message yourself" chat (never a member of a group he makes: he is in it as its admin) */
  selfChat?(): ResolvedChat
  /** the names of his small groups that already have every one of these people (chat refs) */
  groupsWith?(chatRefs: string[], extraIds?: Map<string, string[]>): string[]
  messageKey(ref: string): { chat: ResolvedChat; key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }; text: string; type?: number; media?: string }
  unreadKeys(nameOrRef: string): { chat: ResolvedChat; unread: number; keys: { remoteJid: string; id: string; fromMe: boolean; participant?: string }[]; lastTs: number }
  /** someone in this group by the exact name this Mac shows for them there (for people he has no chat with) */
  groupMember?(groupRef: string, name: string): { name: string; jid: string } | null
  /** one-to-one chats a name can mean: the exact name (several), else names that start with those words */
  findPeople?(query: string): ResolvedChat[]
  /** people in this group whose name there starts with these words */
  groupMembersLike?(groupRef: string, query: string): { name: string; jid: string }[]
}

export type Sender = {
  /** returns WhatsApp message id; `quote` = quote-reply that message; `mentions` written @Name in the words; `mentionAll` = @all */
  sendText(jid: string, text: string, quote?: { key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }; text: string }, mentions?: { name: string; jid: string }[], mentionAll?: boolean): Promise<string | null>
  /** an action of src/lib/wa-actions.ts, exactly as approved; `told`: what WhatsApp gave back to show him (a new link) */
  doAction?(item: ActItem): Promise<{ id?: string | null; told?: string }>
  /** a file as approved; throws if it changed since the check was shown. `forwarded`: shows as forwarded */
  sendFile?(jid: string, file: FileInfo, caption?: string, forwarded?: boolean): Promise<string | null>
  /** a text message forwarded (WhatsApp shows "Forwarded" on it) */
  forward?(jid: string, key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }, text: string): Promise<string | null>
  react(key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }, emoji: string): Promise<string | null>
  /** Read receipts for exactly these messages + the chat-level "read" sync. Returns a warning if only part worked. */
  markRead(jid: string, keys: { remoteJid: string; id: string; fromMe: boolean; participant?: string }[], lastTs: number, chatRef: string): Promise<string | null>
  /**
   * Makes the group (him as its admin) and says who is really in it afterwards: `missing` = the asked jids WhatsApp
   * left out (usually their privacy settings), `checked` = false when it was made but who got in could not be read back.
   */
  createGroup?(name: string, jids: string[]): Promise<{ jid: string; missing: string[]; checked: boolean }>
  /**
   * Group admin: one change to a group that exists. Throws when nothing was done (a clear no from WhatsApp, or the
   * group could not even be read); a thrown error with `maybeDone`, or a SendTimeout, means it may have been done.
   */
  manageGroup?(item: ManageItem): Promise<ManageOutcome>
}

export class DraftError extends Error {}

type TextItem = Extract<DraftItem, { kind: 'text' }>
type ReactItem = Extract<DraftItem, { kind: 'react' }>
type ReadItem = Extract<DraftItem, { kind: 'read' }>
type FileItem = Extract<DraftItem, { kind: 'file' }>
type ForwardItem = Extract<DraftItem, { kind: 'forward' }>
type GroupItem = Extract<DraftItem, { kind: 'group' }>
export type ManageItem = Extract<DraftItem, { kind: 'manage' }>
type ActItem = Extract<DraftItem, { kind: 'action' }>
const MAX_CAPTION_CHARS = 1000

/** A new group has no chat yet: its place in the checks is its name, so a corrected check replaces the waiting one. */
export const newGroupRef = (name: string) => `newgroup:${normalize(name)}`

function cleanMessages(messages: unknown): string[] {
  const msgs = (Array.isArray(messages) ? messages : []).map(m => String(m).trim()).filter(Boolean)
  if (!msgs.length) throw new DraftError('messages are empty')
  if (msgs.length > MAX_MESSAGES_PER_PERSON) throw new DraftError(`at most ${MAX_MESSAGES_PER_PERSON} messages per person`)
  if (msgs.some(m => m.length > MAX_MESSAGE_CHARS)) throw new DraftError(`a message is over ${MAX_MESSAGE_CHARS} characters`)
  return msgs
}

export function buildItems(asked: DraftRequestItem[], r: Resolver, pre: Prepared = {}): DraftItem[] {
  if (!Array.isArray(asked) || !asked.length) throw new DraftError('Nothing to send')
  const req = expandItems(asked)
  if (req.length > MAX_ITEMS) throw new DraftError(`At most ${MAX_ITEMS} items in one send check`)
  const errors: string[] = []
  const items: DraftItem[] = []
  req.forEach((it, i) => {
    try {
      if (it?.action != null) {
        // anything else WhatsApp does (src/lib/wa-actions.ts): checked and worded here, done on his yes
        if (!pre.actions) throw new DraftError('a WhatsApp action (a poll, a status, his profile, a community...) is put up only from his WhatsApp: tell him in one line to ask for it in Message yourself')
        try { items.push(buildAction(it as Record<string, any>, r as any, it.prepared ?? {}, pre.now ?? Date.now())) } catch (e) {
          if (e instanceof ActionError) throw new DraftError(e.message)
          throw e
        }
        return
      }
      const hasMsgs = Array.isArray(it.messages) && it.messages.length > 0
      if (it.group != null) {
        if (!pre.groups) throw new DraftError('making new groups is switched off on this Mac (he can type "turn on group intro")')
        if (it.react || it.read === true || it.file || it.forward || it.reply_to || it.caption != null) {
          throw new DraftError('a new group takes only messages (its first messages): no react, read, file, forward or reply_to')
        }
        if (isManage(it)) throw new DraftError('a new group takes only its name, its members and its first messages: admins, members, rename, description and leave are for a group that already exists (put them up once it is made)')
        items.push(buildGroup(it, hasMsgs, r, pre.groupIds))
        return
      }
      if (isManage(it)) {
        if (!pre.manage) throw new DraftError('a change to a group (admins, members, rename, description, leave) is put up only from his WhatsApp: tell him in one line to ask for it in Message yourself')
        if (hasMsgs || it.react || it.read === true || it.file || it.forward || it.reply_to || it.caption != null) {
          throw new DraftError('a group change goes in an item of its own: put messages, files, forwards, reactions and mark-reads in another check')
        }
        items.push(...buildManage(it, r))
        return
      }
      if ([hasMsgs, !!it.react, it.read === true, !!it.file, !!it.forward].filter(Boolean).length !== 1) {
        throw new DraftError('give exactly one of messages, react, read: true, file or forward')
      }
      if (it.reply_to && !hasMsgs) throw new DraftError('reply_to goes with messages (the first one quote-replies it)')
      if ((it.mentions != null || it.mention_all != null) && !hasMsgs) throw new DraftError('mentions go with messages (each written as @Name in the words)')
      if (it.caption != null && !it.file) throw new DraftError('caption goes with file')
      if ((it.as != null || it.view_once != null) && !it.file) throw new DraftError('as and view_once go with file')
      if ((it.reply_to || it.forward) && !pre.tidy) throw new DraftError('quote-replies and forwards are switched off on this Mac (he can type "turn on tidy your chats")')
      if (it.file) {
        const f = pre.files?.get(fileKey(it.file, it.as, it.view_once)) ?? (it.as == null && it.view_once == null ? pre.files?.get(String(it.file)) : undefined)
        if (!f) throw new DraftError(`file not found or not readable: ${String(it.file).slice(0, 200)}`)
        const caption = it.caption == null ? undefined : String(it.caption).trim()
        if (caption && caption.length > MAX_CAPTION_CHARS) throw new DraftError(`the caption is over ${MAX_CAPTION_CHARS} characters`)
        if (caption && ['audio', 'voice', 'sticker', 'video_note'].includes(kindOf(f))) throw new DraftError(`a ${KIND_WORD[kindOf(f)]} cannot carry a caption on WhatsApp: put the words in a message item before it`)
        const c = r.resolveChat(it.to)
        items.push({ kind: 'file', to: it.to, chatRef: c.ref, jid: c.jid, name: c.name, isGroup: c.isGroup, file: f, ...(caption ? { caption } : {}), ...(c.newContact ? { newContact: true as const } : {}) })
      } else if (it.forward) {
        const ref = String(it.forward)
        const mk = r.messageKey(ref)
        const c = r.resolveChat(it.to)
        if (c.ref === mk.chat.ref) throw new DraftError('a forward goes to another chat than the one the message is in')
        const media = pre.media?.get(ref)
        // a photo, video or document goes as its file or not at all (its caption alone would be a different message)
        if (mk.media && !media) throw new DraftError(`message ${ref} is a ${mk.media}, and WhatsApp on this Mac does not have its file (he can open it in WhatsApp on the Mac first)`)
        if (!mk.media && !mk.text.trim()) throw new DraftError(`message ${ref} has no words to forward`)
        items.push({
          kind: 'forward', to: it.to, chatRef: c.ref, jid: c.jid, name: c.name, isGroup: c.isGroup,
          fromRef: ref, fromName: mk.chat.name, key: mk.key, ...(media ? { file: media } : { text: mk.text }), ...(c.newContact ? { newContact: true as const } : {}),
        })
      } else if (it.read === true) {
        const u = r.unreadKeys(it.to)
        items.push({ kind: 'read', to: it.to, chatRef: u.chat.ref, jid: u.chat.jid, name: u.chat.name, isGroup: u.chat.isGroup, keys: u.keys, lastTs: u.lastTs })
      } else if (hasMsgs) {
        const msgs = cleanMessages(it.messages)
        const c = r.resolveChat(it.to)
        let quote: TextItem['quote']
        if (it.reply_to) {
          const mk = r.messageKey(String(it.reply_to))
          if (mk.chat.ref !== c.ref) throw new DraftError(`message ${it.reply_to} is not in chat "${it.to}"`)
          // a deleted message or a system notice: nothing for the reply to quote (a location or contact card can be replied to)
          if (mk.type === 14 || mk.type === 10) throw new DraftError(`message ${it.reply_to} is ${mk.type === 14 ? 'a deleted message' : 'a system notice'}: it cannot be replied to`)
          quote = { ref: String(it.reply_to), key: mk.key, text: mk.text.slice(0, 300), fromName: mk.key.fromMe ? 'you' : c.isGroup ? 'them' : c.name }
        }
        const mentions = mentionsOf(it.mentions, msgs, c, r)
        if (it.mention_all != null && it.mention_all !== false && (it.mention_all !== true || !c.isGroup)) throw new DraftError('mention_all: true is for a message to a group')
        items.push({ kind: 'text', to: it.to, chatRef: c.ref, jid: c.jid, name: c.name, isGroup: c.isGroup, messages: msgs, ...(quote ? { quote } : {}), ...(mentions.length ? { mentions } : {}), ...(it.mention_all === true ? { mentionAll: true as const } : {}), ...(c.newContact ? { newContact: true as const } : {}) })
      } else {
        const emoji = String(it.react!.emoji ?? '').trim()
        if (!emoji || emoji.length > 8 || /[\p{L}\p{N}]/u.test(emoji)) throw new DraftError('react.emoji must be a single emoji')
        const mk = r.messageKey(it.react!.message)
        const c = it.to ? r.resolveChat(it.to) : mk.chat
        if (c.ref !== mk.chat.ref) throw new DraftError(`message ${it.react!.message} is not in chat "${it.to}"`)
        items.push({
          kind: 'react', to: it.to, chatRef: c.ref, jid: c.jid, name: c.name, isGroup: c.isGroup,
          emoji, messageRef: it.react!.message, key: mk.key, quotedText: mk.text.slice(0, 80),
        })
      }
    } catch (e) {
      errors.push(`item ${i + 1} (${it?.to ?? '?'}): ${(e as Error).message}`)
    }
  })
  if (errors.length) throw new DraftError(errors.join('\n'))
  if (items.length > 1 && items.some(i => i.kind === 'group')) throw new DraftError('a new group goes in a send check of its own')
  if (items.filter(i => i.kind === 'action').length > MAX_ACTIONS) throw new DraftError(`at most ${MAX_ACTIONS} WhatsApp actions in one send check`)
  // Mixed with messages, what he reads first would not be what happens first (a "bye" after leaving): its own check.
  const manages = items.filter(i => i.kind === 'manage').length
  if (manages && manages !== items.length) throw new DraftError('group changes go in a send check of their own: put messages, files, forwards, reactions and mark-reads in another check')
  if (manages > MAX_MANAGE_ITEMS) throw new DraftError(`at most ${MAX_MANAGE_ITEMS} group changes in one send check`)
  // leaving is always the last thing done (after it, nothing else in that group can be): across items too
  if (manages) return [...items.filter(i => !(i.kind === 'manage' && i.action === 'leave')), ...items.filter(i => i.kind === 'manage' && i.action === 'leave')]
  return items
}

// ---------------------------------------------------------------------------------------------
// Group admin (12 Dec 2026): the owner's own assistant can change a group he is in ("make them all admin", 2 Dec
// 2026), and from his list of what Alfred lacked he said yes to it. Each change is an item of a send check: he reads
// exactly what changes in which group, and his one yes does exactly that, nothing else.

const MAX_MANAGE_ITEMS = 20
/** WhatsApp actions in one check: each is one line he reads before his yes */
const MAX_ACTIONS = 20
const isManage = (it: DraftRequestItem) => it.action == null && (it.admins != null || it.members != null || it.rename != null || it.description != null || it.leave != null)

/** @mentions: each name is one of his chats (a person) and is written as @Name in a bubble, where it goes. */
function mentionsOf(v: unknown, msgs: string[], c: { isGroup: boolean; jid: string }, r: Resolver): { name: string; jid: string }[] {
  if (v == null || (Array.isArray(v) && !v.length)) return []
  if (!Array.isArray(v)) throw new DraftError('mentions must be a list of exact chat names')
  const out: { name: string; jid: string }[] = []
  for (const n of v.map(x => String(x).trim()).filter(Boolean)) {
    const p = r.resolveChat(n)
    if (p.isGroup) throw new DraftError(`"${n}" is a group: only people can be mentioned`)
    if (!msgs.some(m => m.toLowerCase().includes(`@${n.toLowerCase()}`))) throw new DraftError(`write @${n} in the message where the mention goes`)
    if (!out.some(x => x.jid === p.jid)) out.push({ name: n, jid: p.jid })
  }
  if (!c.isGroup && out.some(x => x.jid !== (c as { jid?: string }).jid)) throw new DraftError('in a chat with one person, only that person (or nobody) can be mentioned')
  return out
}

const names = (v: unknown, what: string): string[] => {
  if (v == null) return []
  if (!Array.isArray(v)) throw new DraftError(`${what} must be a list of exact names`)
  return v.map(m => String(m).trim()).filter(Boolean)
}

/** Changes to a group that exists, in the order they are done. */
function buildManage(it: DraftRequestItem, r: Resolver): ManageItem[] {
  const c = r.resolveChat(String(it.to ?? ''))
  if (!c.isGroup) throw new DraftError(`"${it.to}" is not a group: admins, members, rename, description and leave are for groups`)
  const base = { to: it.to, chatRef: c.ref, jid: c.jid, name: c.name, isGroup: true as const }
  for (const k of ['admins', 'members'] as const) {
    const v = it[k]
    if (v != null && (typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(x => x !== 'add' && x !== 'remove'))) throw new DraftError(`${k} must look like {add: [...]} or {remove: [...]}`)
  }
  const adminsAdd = names(it.admins?.add, 'admins.add')
  const adminsRemove = names(it.admins?.remove, 'admins.remove')
  const membersAdd = names(it.members?.add, 'members.add')
  const membersRemove = names(it.members?.remove, 'members.remove')
  const lower = (xs: string[]) => xs.map(x => x.toLowerCase())
  const both = adminsAdd.filter(n => lower(adminsRemove).includes(n.toLowerCase())).concat(membersAdd.filter(n => lower(membersRemove).includes(n.toLowerCase())))
  if (both.length) throw new DraftError(`asked to add and remove the same person: ${both.join(', ')}`)
  const out: ManageItem[] = []
  const people = (list: string[], action: ManageAction, what: string) => {
    if (!list.length) return
    if (list.length > MAX_MANAGE_PEOPLE) throw new DraftError(`${what}: at most ${MAX_MANAGE_PEOPLE} people at a time`)
    const got: Person[] = []
    const bad: string[] = []
    for (const m of list) {
      try {
        const p = resolvePerson(m, c.ref, c.name, action !== 'add', r)
        if (got.some(x => x.jid === p.jid)) { bad.push(`"${m}" is listed twice`); continue }
        got.push(p)
      } catch (e) { bad.push((e as Error).message) }
    }
    if (bad.length) throw new DraftError(`${what}: ${bad.join('; ')}`)
    out.push({ kind: 'manage', ...base, action, people: got })
  }
  people(membersAdd, 'add', 'members.add')
  people(adminsAdd, 'promote', 'admins.add')
  people(adminsRemove, 'demote', 'admins.remove')
  people(membersRemove, 'remove', 'members.remove')
  if (it.rename != null) {
    const name = String(it.rename).replace(/\s+/g, ' ').trim()
    if (!name) throw new DraftError('rename is empty')
    if ([...name].length > MAX_GROUP_NAME) throw new DraftError(`rename is over ${MAX_GROUP_NAME} characters (WhatsApp's limit)`)
    if (name === c.name) throw new DraftError(`the group is already called "${c.name}"`)
    out.push({ kind: 'manage', ...base, action: 'subject', text: name })
  }
  if (it.description != null) {
    const text = String(it.description).trim()
    if ([...text].length > MAX_GROUP_DESCRIPTION) throw new DraftError(`description is over ${MAX_GROUP_DESCRIPTION} characters (WhatsApp's limit)`)
    out.push({ kind: 'manage', ...base, action: 'description', text })
  }
  if (it.leave != null) {
    if (it.leave !== true) throw new DraftError('leave must be true (or left out)')
    out.push({ kind: 'manage', ...base, action: 'leave' })
  }
  if (!out.length) throw new DraftError('nothing to change: give admins.add/remove, members.add/remove, rename, description or leave: true')
  return out
}

/**
 * A person by their exact chat name (or c-ref); for someone already in the group, also by the exact name this Mac
 * shows for them in it (people he has no chat with). Never a looser match.
 */
/** A person in a group check; `newContact` = saved by number with contact_add, no chat with him yet. */
type Person = { name: string; chatRef: string; jid: string; newContact?: true }

function resolvePerson(m: string, groupRef: string, groupName: string, inGroup: boolean, r: Resolver): Person {
  let err: Error
  if (SELF_ALIASES.has(m.trim().toLowerCase())) throw new DraftError(`"${m}" is his own chat: to leave the group, use leave: true`)
  try {
    const c = r.resolveChat(m)
    if (c.isGroup) throw new DraftError(`"${m}" is a group, not a person`)
    let self: string | null = null
    try { self = r.selfChat?.().ref ?? null } catch { /* his own chat is not known yet: the bridge still knows him */ }
    if (c.ref === self) throw new DraftError(`"${m}" is his own chat: to leave the group, use leave: true`)
    return { name: c.name, chatRef: c.ref, jid: c.jid, ...(c.newContact ? { newContact: true as const } : {}) }
  } catch (e) {
    if (e instanceof DraftError) throw e
    err = e as Error
  }
  if (inGroup && r.groupMember && !/^c\d+$/.test(m.trim())) {
    const g = r.groupMember(groupRef, m)
    if (g) return { name: g.name, chatRef: `member:${g.jid}`, jid: g.jid }
  }
  throw new DraftError(whoIsMeant(m, groupRef, groupName, inGroup, r, err))
}

/**
 * A name that is nobody exactly, or two people: the closest names, numbered, so the session asks him once which one
 * (the new-user stories, 12 Dec 2026: two contacts called Sam). Never a pick: the bridge only ever takes an exact name.
 */
function whoIsMeant(m: string, groupRef: string, groupName: string, inGroup: boolean, r: Resolver, err: Error): string {
  const near: string[] = []
  try { for (const c of r.findPeople?.(m) ?? []) near.push(`${plain(c.name, 60)} (${c.ref})`) } catch { /* no list: the plain refusal */ }
  try { if (inGroup) for (const g of r.groupMembersLike?.(groupRef, m) ?? []) near.push(plain(g.name, 60)) } catch { /* the same */ }
  const several = /matches \d+ chats/.test(err.message)
  const where = inGroup ? `, and nobody in ${plain(groupName, 60)} is shown as "${m}"` : ''
  if (!near.length) return `${err.message.replace(/\. Use list_chats.*$|\. Use the ref.*$/, '')}${where} (list_chats, or read_chat on the group, shows the names)`
  const list = [...new Set(near)].slice(0, 3).map((n, i) => `${i + 1}. ${n}`).join(', ')
  return `${several ? `"${m}" is more than one person` : `nobody is called exactly "${m}"${where}`}: the closest are ${list}. Ask him which one in one line, numbered (read their chats first if the names alone don't tell them apart), then put it up again with that exact name or ref`
}

/**
 * Group intro (28 Nov 2026, the first user: "We should also call this feature something as group intro feature").
 * The name as WhatsApp allows it; the people as exact one-to-one chats, each once; never him (he is its admin).
 */
/** A chat of his with exactly this name (one or several), or null. */
function existingChat(r: Resolver, name: string): { isGroup: boolean } | null {
  try { return { isGroup: r.resolveChat(name).isGroup } } catch (e) {
    return /matches \d+ chats/.test((e as Error).message) ? { isGroup: false } : null
  }
}

function buildGroup(it: DraftRequestItem, hasMsgs: boolean, r: Resolver, ids?: Map<string, string[]>): GroupItem {
  const name = String(it.group?.name ?? '').replace(/\s+/g, ' ').trim()
  if (!name) throw new DraftError('group.name is empty')
  if ([...name].length > MAX_GROUP_NAME) throw new DraftError(`group.name is over ${MAX_GROUP_NAME} characters (WhatsApp's limit)`)
  // 30 Nov 2026, a live run on his real chats: "intro Sam to Lena" (names changed) became a NEW group under the very name of the
  // one he had made with them two days before. A name his chat list already has is refused: ask him, or a new name.
  const same = existingChat(r, name)
  if (same) throw new DraftError(`he already has ${same.isGroup ? 'a group' : 'a chat'} named "${name}": tell him in one line and ask whether to use it (then write there) or make a new group with a new name`)
  const asked = Array.isArray(it.group?.members) ? it.group!.members.map(m => String(m).trim()).filter(Boolean) : []
  if (!asked.length) throw new DraftError('group.members is empty: give the exact chat names of the people to add')
  if (asked.length > MAX_GROUP_MEMBERS) throw new DraftError(`at most ${MAX_GROUP_MEMBERS} people in a new group from here`)
  let self: string | null = null
  try { self = r.selfChat?.().ref ?? null } catch { /* his own chat is not known yet: nothing to compare */ }
  const members: GroupItem['members'] = []
  const bad: string[] = []
  for (const m of asked) {
    try {
      const c = r.resolveChat(m)
      if (c.isGroup) { bad.push(`"${m}" is a group, not a person`); continue }
      if (c.ref === self) { bad.push(`"${m}" is his own chat: he is in the group anyway, as its admin`); continue }
      if (members.some(x => x.chatRef === c.ref || x.jid === c.jid)) { bad.push(`"${m}" is listed twice`); continue }
      members.push({ name: c.name, chatRef: c.ref, jid: c.jid, ...(c.newContact ? { newContact: true as const } : {}) })
    } catch (e) {
      bad.push((e as Error).message)
    }
  }
  if (bad.length) throw new DraftError(`group.members: ${bad.join('; ')}`)
  // the same live run, again: with a new name it made a second group with the same two people. One that exists is his
  // to choose: write there, or a new one anyway (his words).
  let have: string[] = []
  try { have = r.groupsWith?.(members.map(m => m.chatRef), ids) ?? [] } catch { /* the history can't say: carry on */ }
  if (have.length && it.group?.new_anyway !== true) throw new DraftError(`he already has a group with ${members.map(m => m.name).join(' and ')}: ${have.slice(0, 3).map(n => `"${n}"`).join(', ')}. Tell him in one line and ask whether to write there or make a new group anyway; only on his "new group" put this up again with group.new_anyway: true`)
  // a new one anyway: his check still says the other exists, so his yes knows it (the session alone can't skip that)
  return { kind: 'group', to: name, chatRef: newGroupRef(name), jid: '', name, isGroup: true, members, messages: hasMsgs ? cleanMessages(it.messages) : [], ...(have.length ? { existing: have.slice(0, 3) } : {}) }
}

/**
 * Other wordings for the same person: option 1 is the item itself, the alternatives follow in order.
 * Only for one message item to one chat (anything else has nothing to pick between).
 */
export function buildOptions(items: DraftItem[], alternatives: unknown): DraftItem[][] | null {
  if (alternatives == null || (Array.isArray(alternatives) && !alternatives.length)) return null
  if (!Array.isArray(alternatives)) throw new DraftError('alternatives must be a list like [{messages: ["..."]}]')
  const first = items[0]
  if (items.length !== 1 || first?.kind !== 'text') throw new DraftError('alternatives only work with exactly one item that has messages (other wordings for the same person)')
  // a mention belongs to the words it is written in: another wording would carry it silently
  if (first.mentions?.length || first.mentionAll) throw new DraftError('a message with mentions goes as one wording: leave alternatives out')
  if (alternatives.length + 1 > MAX_OPTIONS) throw new DraftError(`at most ${MAX_OPTIONS} options in one send check`)
  const options: DraftItem[][] = [[first]]
  alternatives.forEach((a, i) => {
    let msgs: string[]
    try { msgs = cleanMessages(Array.isArray(a) ? a : (a as any)?.messages) } catch (e) { throw new DraftError(`alternative ${i + 1}: ${(e as Error).message}`) }
    options.push([{ ...first, messages: msgs }])
  })
  return options
}

/** Names and quotes come from other people: no markup, no line breaks (nor a control character a phone might break a
 *  line at). A ">" is markup only where it starts a line (a WhatsApp quote), so only a leading one goes: "Sam <> Lena"
 *  stays as it is, "> I resign" loses its ">". */
export function plain(s: string, max = 80): string {
  const t = s.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim().replace(/^[\s\p{Cf}>]+/u, '')
  return t.length > max ? t.slice(0, max - 1) + '…' : t
}

/** Every line of a message sits inside the quote, so a message can't fake a header or a second person. */
function quote(m: string): string {
  return m.split(/\r?\n/).map(l => `> ${l}`).join('\n')
}
/** one quote block per message bubble */
const bubbles = (msgs: string[]) => msgs.map(quote).join('\n\n')
const who = (i: { name: string; isGroup: boolean; newContact?: true }) => (i.isGroup ? `the group ${plain(i.name, 60)}` : `${plain(i.name, 60)}${i.newContact ? ' (new contact, saved by number)' : ''}`)
/** People saved by number (contact_add) are named as new, so he knows the check reaches someone he has no chat with. */
const newLine = (ps: { name: string; newContact?: true }[]): string | null => {
  const n = [...new Set(ps.filter(p => p.newContact).map(p => plain(p.name, 60)))]
  return n.length ? `_New contact${n.length === 1 ? '' : 's'}, saved by number: ${n.join(', ')}_` : null
}
const count = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`
export const namesOf = (d: Draft) => [...new Set(d.items.map(i => plain(i.name, 40)))]
function list(names: string[]): string {
  const u = [...new Set(names)]
  return u.length <= 6 ? u.join(', ') : `${u.length} chats`
}

/** Only the bridge may start a line with these; the session's own text has them stripped. */
export const SEND_MARK = '📤'
export const BRIDGE_MARK = '🛡'

function textSection(t: TextItem): string {
  return `*To ${who(t)}*${t.messages.length > 1 ? ` (${t.messages.length} messages)` : ''}${replying(t)}${mentioning(t)}\n${bubbles(t.messages)}`
}
/** who the message mentions (they get a notification), under the name */
function mentioning(t: TextItem): string {
  if (t.mentionAll) return '\n_mentions everyone in the group_'
  return t.mentions?.length ? `\n_mentions ${t.mentions.map(m => plain(m.name, 40)).join(', ')}_` : ''
}
/** "replying to her "are you coming?"" under the name: what the quote-reply points at */
function replying(t: TextItem): string {
  if (!t.quote) return ''
  const whose = t.quote.key.fromMe ? 'your' : t.isGroup ? 'the' : 'their'
  return `\n_replying to ${whose} message "${plain(t.quote.text, 60) || '…'}"_`
}
/** a file by its name and size, the way he would recognise it; how it goes when the name doesn't say (a voice note, a sticker, view once) */
export function fileLine(f: FileInfo): string {
  const k = f.kind ? kindOf(f) : null
  // (a .jpg that is not really a photo, or one sent as a file on purpose, goes as a file: he is told)
  const looks = /\.(jpe?g|png|webp|heic|mp4|m4v|mov)$/i.test(f.name)
  const as = k && (['voice', 'sticker', 'gif', 'video_note'].includes(k) || (k === 'document' && looks)) ? ` · as a ${KIND_WORD[k]}` : ''
  return `📎 ${plain(f.name, 80)} (${sizeWords(f.size)})${as}${f.viewOnce ? ' · view once' : ''}${f.from ? ` · from ${plain(f.from, 60)}` : ''}`
}
function fileSection(f: FileItem): string {
  return `*To ${who(f)}*\n${fileLine(f.file)}${f.caption ? `\n${bubbles([f.caption])}` : ''}`
}
function forwardSection(f: ForwardItem): string {
  return `*Forward to ${who(f)}* · from ${f.fromName === f.name ? 'that chat' : plain(f.fromName, 40)}\n${f.file ? fileLine(f.file) : bubbles([f.text ?? ''])}`
}

/** a person's name as he reads it; "~Ines" (the name she set herself, as WhatsApp shows it) keeps its "~" */
const personName = (n: string) => (n.startsWith('~') ? `~${plain(n.slice(1), 59)}` : plain(n, 60))
const peopleOf = (m: { people?: { name: string }[] }) => (m.people ?? []).map(p => personName(p.name)).join(', ')
/** One change to a group in plain words: `head` is what is done and where, `rest` is to whom or what. */
function manageWords(m: ManageItem): { head: string; rest: string; quoteText?: string } {
  const g = plain(m.name, MAX_GROUP_NAME)
  switch (m.action) {
    case 'promote': return { head: `Make admin in ${g}:`, rest: peopleOf(m) }
    case 'demote': return { head: `Remove admin in ${g}:`, rest: `${peopleOf(m)} (${(m.people ?? []).length === 1 ? 'stays' : 'they stay'} in the group)` }
    case 'add': return { head: `Add to ${g}:`, rest: peopleOf(m) }
    case 'remove': return { head: `Remove from ${g}:`, rest: peopleOf(m) }
    // the new name exactly as it will be set (a quote line: plain() would drop * _ ~ and cut it)
    case 'subject': return { head: `Rename ${g} to:`, rest: '', quoteText: m.text ?? '' }
    case 'description': return m.text ? { head: `New description for ${g}:`, rest: '', quoteText: m.text } : { head: `Clear the description of ${g}`, rest: '' }
    case 'leave': return { head: `Leave the group ${g}`, rest: '' }
  }
}
const LEAVE_NOTE = '_You stop getting its messages. To come back, someone in it has to add you again._'
function manageLine(m: ManageItem, bold: boolean): string {
  const w = manageWords(m)
  const line = `${bold ? `*${w.head}*` : w.head}${w.rest ? ` ${w.rest}` : ''}`
  return w.quoteText ? `${line}\n${quote(w.quoteText)}` : line
}
/** the line's first line in bold (the rest is the words it quotes) */
const boldHead = (line: string) => line.replace(/^([^\n]+)/, (_m, h: string) => `*${h.replace(/\*/g, '').trim()}*`)
/** everything an action does, as a stable string (a file by its hash and name, not where the bridge's copy sits) */
export const actionData = (d: Record<string, unknown>) => JSON.stringify(d, (k, v) => (k === 'path' || k === 'mtimeMs' || k === 'from' ? undefined : v))

/** Every item of this check changes a group (group admin): nothing is "sent" to anyone. */
export const isGroupChange = (d: Draft) => d.items.length > 0 && d.items.every(i => i.kind === 'manage')

/**
 * What he reads and says yes to. Plain words, no codes. `now`: for saying the send time.
 * `alsoGoing`: approved messages still waiting for their time, so a corrected one can't quietly go out
 * next to the one it was meant to replace (only those to the same people are mentioned).
 */
export function renderPreview(d: Draft, now = Date.now(), alsoGoing: Draft[] = []): string {
  const texts = d.items.filter(i => i.kind === 'text') as TextItem[]
  const reacts = d.items.filter(i => i.kind === 'react') as ReactItem[]
  const reads = d.items.filter(i => i.kind === 'read') as ReadItem[]
  const files = d.items.filter(i => i.kind === 'file') as FileItem[]
  const fwds = d.items.filter(i => i.kind === 'forward') as ForwardItem[]
  const groups = d.items.filter(i => i.kind === 'group') as GroupItem[]
  const manages = d.items.filter(i => i.kind === 'manage') as ManageItem[]
  const acts = d.items.filter(i => i.kind === 'action') as ActItem[]
  const when = d.sendAt ? sayWhen(d.sendAt, now) : ''
  const goes = when ? ` · goes ${when}` : ''
  const parts: string[] = []
  let ask: string
  if (groups.length) {
    // group intro: alone in its check, and never at a set time (createDraft refuses both)
    const g = groups[0]!
    parts.push(`${SEND_MARK} *New group: ${plain(g.name, MAX_GROUP_NAME)}*`)
    parts.push(`With ${g.members.map(m => plain(m.name, 60)).join(', ')} (and you, as its admin)`)
    const fresh = newLine(g.members)
    if (fresh) parts.push(fresh)
    if (g.existing?.length) parts.push(`You already have ${g.existing.map(n => plain(n, MAX_GROUP_NAME)).join(', ')} with them. This makes another one.`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    if (g.messages.length) parts.push(`\n${g.messages.length > 1 ? `First ${g.messages.length} messages in it` : 'First message in it'}:\n${bubbles(g.messages)}`)
    ask = g.messages.length ? 'Say *yes* to make it and send.' : 'Say *yes* to make it.'
  } else if (acts.length && acts.length === d.items.length) {
    // anything else WhatsApp does: one plain line per action, exactly what is done (src/lib/wa-actions.ts)
    if (acts.length === 1) parts.push(`${SEND_MARK} ${boldHead(acts[0]!.line)}${goes}`)
    else {
      parts.push(`${SEND_MARK} *${count(acts.length, 'thing')} to do*${goes}`)
      for (const a of acts) parts.push(`• ${a.line}`)
    }
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    ask = when ? `Say *yes* and it is done ${when}, by itself.` : acts.length === 1 ? 'Say *yes* to do it.' : 'Say *yes* to do all of it.'
  } else if (manages.length && manages.length === d.items.length) {
    // group admin: alone in its check, never at a set time (buildItems and createDraft refuse both)
    if (manages.length === 1) parts.push(`${SEND_MARK} ${manageLine(manages[0]!, true)}`)
    else {
      parts.push(`${SEND_MARK} *Group changes*`)
      for (const m of manages) parts.push(`• ${manageLine(m, false)}`)
    }
    const freshPeople = newLine(manages.flatMap(m => m.people ?? []))
    if (freshPeople) parts.push(freshPeople)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    if (manages.some(m => m.action === 'leave')) parts.push(LEAVE_NOTE)
    ask = manages.length === 1 && manages[0]!.action === 'leave' ? 'Say *yes* to leave it.' : manages.length === 1 ? 'Say *yes* to do it.' : 'Say *yes* to do all of it.'
  } else if (d.options?.length) {
    const n = d.options.length
    const first = d.options[0]![0] as TextItem
    parts.push(`${SEND_MARK} *To ${who(first)}* · ${n} options${goes}${replying(first)}`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    d.options.forEach((opt, i) => parts.push(`\n*${i + 1}*\n${bubbles((opt[0] as TextItem).messages)}`))
    const nums = n === 2 ? '*1* or *2*' : `${Array.from({ length: n - 1 }, (_, i) => `*${i + 1}*`).join(', ')} or *${n}*`
    ask = when ? `Say ${nums} and that one goes ${when} by itself (*yes* picks 1).` : `Say ${nums} to send that one (*yes* sends 1).`
  } else if (d.items.length === 1 && texts.length === 1) {
    const t = texts[0]!
    parts.push(`${SEND_MARK} *To ${who(t)}*${t.messages.length > 1 ? ` (${t.messages.length} messages)` : ''}${goes}${replying(t)}${mentioning(t)}`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    parts.push(bubbles(t.messages))
    ask = when ? `Say *yes* and it goes ${when} by itself.` : 'Say *yes* to send.'
  } else if (d.items.length === 1 && files.length === 1) {
    const f = files[0]!
    parts.push(`${SEND_MARK} *To ${who(f)}* · a file${goes}`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    parts.push(fileLine(f.file))
    if (f.caption) parts.push(bubbles([f.caption]))
    ask = when ? `Say *yes* and it goes ${when} by itself.` : 'Say *yes* to send it.'
  } else if (d.items.length === 1 && fwds.length === 1) {
    const f = fwds[0]!
    parts.push(`${SEND_MARK} *Forward to ${who(f)}*${goes}`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    parts.push(`_from ${f.fromName === f.name ? 'that chat' : plain(f.fromName, 40)}; it shows as forwarded_`)
    parts.push(f.file ? fileLine(f.file) : bubbles([f.text ?? '']))
    ask = when ? `Say *yes* and it goes ${when} by itself.` : 'Say *yes* to forward it.'
  } else if (reads.length === d.items.length) {
    parts.push(`${SEND_MARK} *Mark ${count(reads.length, 'chat')} read*`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    for (const r of reads) parts.push(`• ${who(r)} · ${r.keys.length} unread`)
    parts.push('_No message goes out. They see blue ticks if your read receipts are on._')
    ask = `Say *yes* to mark ${reads.length === 1 ? 'it' : 'them'} read.`
  } else {
    const head: string[] = []
    const nMsgs = texts.reduce((n, t) => n + t.messages.length, 0)
    if (nMsgs) head.push(count(nMsgs, 'message'))
    if (files.length) head.push(count(files.length, 'file'))
    if (fwds.length) head.push(count(fwds.length, 'forward'))
    if (reacts.length) head.push(count(reacts.length, 'reaction'))
    if (reads.length) head.push(`${count(reads.length, 'chat')} to mark read`)
    if (manages.length) head.push(count(manages.length, 'group change'))
    if (acts.length) head.push(count(acts.length, 'other thing'))
    parts.push(`${SEND_MARK} *${head.join(' + ')}*${goes}`)
    if (d.note) parts.push(`_${plain(d.note, 240)}_`)
    // in the order they go out (a file meant to follow a message comes after it)
    for (const i of d.items) {
      if (i.kind === 'text') parts.push(`\n${textSection(i)}`)
      else if (i.kind === 'file') parts.push(`\n${fileSection(i)}`)
      else if (i.kind === 'forward') parts.push(`\n${forwardSection(i)}`)
      else if (i.kind === 'action') parts.push(`\n${boldHead(i.line)}`) // where it happens, between the messages (a block after a "bye")
    }
    if (reacts.length) {
      parts.push('\n*Reactions*')
      for (const r of reacts) parts.push(`${r.emoji} for ${who(r)}, on "${plain(r.quotedText) || '…'}"`)
    }
    if (reads.length) {
      parts.push('\n*Mark read* (they see blue ticks if your read receipts are on)')
      for (const r of reads) parts.push(`• ${who(r)} · ${r.keys.length} unread`)
    }
    if (manages.length) {
      parts.push('\n*Group changes*')
      for (const m of manages) parts.push(`• ${manageLine(m, false)}`)
      if (manages.some(m => m.action === 'leave')) parts.push(LEAVE_NOTE)
    }
    ask = when ? `Say *yes* and all of it goes ${when} by itself.` : `Say *yes* to ${reads.length || manages.length || acts.length ? 'do' : 'send'} all of it.`
  }
  const mine = new Set(d.items.map(i => i.chatRef))
  const others = alsoGoing.filter(w => w.code !== d.code && w.sendAt && w.items.some(i => mine.has(i.chatRef)))
  if (others.length) {
    parts.push(`\n_Already approved and still set to go: ${others.map(w => `to ${list(namesOf(w))} ${sayWhen(w.sendAt!, now)}`).join('; ')}. Tell me if this one replaces it._`)
  }
  parts.push(`\n${ask}`)
  return parts.join('\n')
}

/** One line for "which one?" and for the session's notes: who and the first words. */
export function summaryOf(d: Draft): string {
  const g = d.items.find(i => i.kind === 'group') as GroupItem | undefined
  if (g) return `New group "${plain(g.name, 60)}" with ${list(g.members.map(m => plain(m.name, 40)))}${g.messages.length ? `, first message "${plain(g.messages[0]!, 60)}"` : ''}`
  const t = d.items.find(i => i.kind === 'text') as TextItem | undefined
  const m = d.items.find(i => i.kind === 'manage') as ManageItem | undefined
  if (m && !t) {
    const w = manageWords(m)
    const n = d.items.length - 1
    // rest is already plain (names keep their "~"); a new name or description is someone's text: made plain here
    const tail = w.rest ? (w.rest.length > 80 ? `${w.rest.slice(0, 79)}…` : w.rest) : plain(w.quoteText ?? '', 80)
    return `${w.head}${tail ? ` ${tail}` : ''}${n ? ` (and ${count(n, 'more change')})` : ''}`
  }
  const a = d.items.find(i => i.kind === 'action') as ActItem | undefined
  if (a && !t) return `${plain(a.line.split('\n')[0]!, 100)}${d.items.length > 1 ? ` (and ${count(d.items.length - 1, 'more')})` : ''}`
  const names = list(namesOf(d))
  if (t) return `To ${names}: "${plain(t.messages[0] ?? '', 60)}"${t.quote ? ` (as a reply to "${plain(t.quote.text, 40) || '…'}")` : ''}${d.options?.length ? ` (the first of ${d.options.length} options)` : ''}`
  const f = d.items.find(i => i.kind === 'file') as FileItem | undefined
  if (f) return `To ${names}: ${fileLine(f.file)}`
  const w = d.items.find(i => i.kind === 'forward') as ForwardItem | undefined
  if (w) return `Forward to ${names}: ${w.file ? fileLine(w.file) : `"${plain(w.text ?? '', 60)}"`}`
  if (d.items.every(i => i.kind === 'read')) return `Mark read: ${names}`
  return `Reactions for ${names}`
}

export function renderWhich(verb: 'send' | 'drop', drafts: Draft[]): string {
  const nums = drafts.length === 2 ? '*1*, *2* or *both*' : `${drafts.map((_, i) => `*${i + 1}*`).join(', ')} or *all*`
  return [
    `${SEND_MARK} ${verb === 'send' ? (drafts.every(isGroupChange) ? 'Which one do I do?' : 'Which one do I send?') : 'Which one do I drop?'}`,
    ...drafts.map((d, i) => `*${i + 1}* ${summaryOf(d)}`),
    `Say ${nums}.`,
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------
// Message from your Claude: a check put up from a Claude Code chat on this Mac, answered there.
//
// The first user's words, 28 Nov 2026, after a 10 AM WhatsApp send waited all morning for a yes on his phone:
// "If I approve it here, you can send it directly. No." The words are shown by Claude Code itself under the
// reply (a Stop hook prints what the bridge renders; the model does not write them), and his next prompt in that
// chat is read by a UserPromptSubmit hook, which only fires for what he types. The model never holds a send
// button here either: the bridge checks the yes against the same closed word list, and sends only once Claude
// Code's own transcript shows he sent that prompt.
//
// And after using it: "I already sent the message on my own. So you can stop asking." Anything he types that is
// not a yes lets the check go: he is told once, in one line, that it is unsent, and the same words are never put
// up again unless he asks (the bridge refuses them).

/** Session ids are Claude Code's UUIDs. */
export const TERMINAL_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const terminalOrigin = (session: string) => `terminal:${session}`
/** Words he passed over in a Claude Code chat are not put up there again unasked for this long. */
export const PASSED_MS = 12 * 3600_000

/** The same words as the WhatsApp check, in plain terminal text (no WhatsApp bold or italics). */
export function renderTerminal(d: Draft, now = Date.now(), alsoGoing: Draft[] = []): string {
  const lines = renderPreview(d, now, alsoGoing).split('\n')
  const out = lines.map(l => (l.startsWith('> ') ? l : l.replace(/\*([^*\n]+)\*/g, '$1').replace(/^_(.+)_$/, '$1')))
  const ask = out.length - 1
  out[ask] = out[ask]!.replace(/^Say /, 'Type ') + ' Type no to drop it.'
  return out.join('\n')
}

export type TerminalOutcome =
  /** a yes to the words: the bridge sends `items` (null = as they are) once the transcript shows he typed it */
  | { kind: 'yes'; items: DraftItem[] | null }
  | { kind: 'dropped'; drafts: Draft[] }
  | { kind: 'told'; text: string }
  /** not a yes: let go. `text` is his one line ("Not sent to Lena"), `note` tells the model not to put it up again */
  | { kind: 'passed'; text: string; note: string }
  /**
   * not an answer to it at all; `note` tells the model what happened. `claim`: his prompt opened with a yes and went on
   * about other things ("send it. why is it idea dump. build it"): kept as the one yes `message --earlier-yes` may use,
   * with the wording it picked (null = as shown)
   */
  | { kind: 'none'; note?: string; claim?: { items: DraftItem[] | null } }

/** A yes that comes sooner than this after the words appeared was typed (queued) before he could read them. */
export const TERMINAL_READ_MS = 1500

/**
 * His next prompt in the Claude Code chat where the check was just shown. Only that one prompt can answer it:
 * once he has typed anything, the check is let go in that chat (a later yes may be about anything), and he is
 * told so in one line. `d` is the newest check put up from that chat, whatever its state. Nothing is sent from
 * here: a yes comes back as `yes`, and the bridge first checks Claude Code's own transcript that he typed it (a
 * model running the hook by hand can't make that entry).
 */
export function readTerminalAnswer(store: Store, d: Draft, session: string, prompt: string, now: number): TerminalOutcome {
  const shown = store.terminalShown(d.code, session)
  if (!shown || shown.state !== 'shown' || now < shown.at) return { kind: 'none' } // not on his screen, or already answered
  const to = list(namesOf(d))
  const text = String(prompt ?? '').trim()
  const v = classify(text, d.items.flatMap(chatNameOf))
  if (d.status === 'pending' && now - shown.at < TERMINAL_READ_MS) {
    // typed while the reply was still running: it can't be about words he had not seen (shown again at the next reply end)
    return { kind: 'none', note: `His message ${SAID(text)} came in before he could have read the words for ${to} (ref ${d.code}), so it was NOT taken as his answer and nothing was sent. The words show again under your reply; say nothing about sending.` }
  }
  store.passTerminal(d.code, session)
  if (d.status !== 'pending') {
    if (v.kind === 'other') return { kind: 'none' }
    const why: Record<string, string> = {
      superseded: 'That one was replaced by a newer version; nothing was sent from it.',
      sent: `That one was already sent to ${to}.`,
      partial: "That one already went out (part of it failed). I won't send it again.",
      sending: 'That one is going out right now.',
      scheduled: `Already approved: it goes to ${to} ${sayWhen(d.sendAt ?? now, now)}, by itself.`,
      cancelled: 'That one was dropped. Ask me to put it up again if you want it.',
      expired: `That one to ${to} was let go without a yes. Ask me to put it up again if you still want it.`,
    }
    return { kind: 'told', text: why[d.status] ?? "That one can't be used any more." }
  }
  // Passed over: it can never be answered in this chat again, so it stops waiting (and stops counting as waiting).
  // He hears it once, in one line; the model is told not to put it up again unasked ("So you can stop asking").
  const passed = (why: string): TerminalOutcome => {
    store.transition(d.code, 'pending', 'expired')
    return {
      kind: 'passed',
      text: `${SEND_MARK} Not sent to ${to}. Ask me again if you still want it.`,
      note: `He typed ${SAID(text)}: ${why} The message ${summaryOf(d)} (ref ${d.code}) was NOT sent and has been let go. He was told so in one line under his message. Do NOT put it up again unless he asks for it in so many words, don't mention it again, and don't ask whether to send it: just answer what he typed.`,
    }
  }
  if (v.kind === 'deny') return drop(store, [d]) as TerminalOutcome // the words were the last thing on his screen
  if (v.kind !== 'approve') {
    // "send it. why is it idea dump. build it" (28 Nov 2026): a yes, then other things. Only the model read all of it,
    // so the bridge does not send on it by itself; it keeps this prompt (and the wording it picks) as the one yes
    // `message --earlier-yes` may use, so he is never asked a second time for words he already said yes to.
    const claim = d.status === 'pending' ? terminalClaim(text, d, now) : null
    if (!claim) return passed('that is not a yes to the message.')
    store.transition(d.code, 'pending', 'expired')
    return {
      kind: 'none', claim,
      note: `He typed ${SAID(text)} while the message ${summaryOf(d)} was waiting for his yes in this chat (ref ${d.code}). It opens with a yes but says more, so nothing was sent yet. First decide what his yes was about. If he meant this message and asked for no change to its words, run the message command with --earlier-yes ${d.code} now, before you put anything else up: it goes out on this yes, no second ask, and he sees how it went under your reply. If he wants the words changed, put up the corrected words instead. If his yes was about something else, leave it, and tell him in one line that the words for ${to} were not sent.`,
    }
  }
  // "ok" or a thumbs-up can be about the reply above the words; the line under them says "Type yes".
  if (v.strength === 'ack') return passed('that reads as an acknowledgement of your reply, not a yes to send.')
  if (v.when && d.sendAt) return passed(`he said when, and the message is set for ${sayWhen(d.sendAt, now)}. If he asks for it at his time, put the same words up again with that time.`)
  if (d.sendAt && now - d.sendAt > LATE_MS) {
    store.transition(d.code, 'pending', 'expired')
    return { kind: 'told', text: `That one to ${to} was set for ${sayWhen(d.sendAt, now)}, which has passed, so I did not send it. Ask me to put it up again if you still want it.` }
  }
  const nOpts = d.options?.length ?? 0
  if (nOpts) {
    if (v.pick === 'all') return passed(`"all" of ${nOpts} wordings of one message: he has to pick one number.`)
    const k = typeof v.pick === 'number' ? v.pick : 1
    if (k > nOpts) return passed(`there are only ${nOpts} wordings to pick from.`)
    return { kind: 'yes', items: d.options![k - 1]! }
  }
  // "go with 2" with one wording up may answer a numbered list in the reply above (WhatsApp's rule too)
  if (v.pick != null && v.pick !== 1) return passed('it picks a number, and the message has no numbered wordings, so it may answer something else.')
  return { kind: 'yes', items: null }
}

/**
 * A yes the bridge does not act on by itself in a Claude Code chat ("send it. why is it idea dump. build it"): it
 * opens his message, or the message is yes-like and asks for no change. Decided when his prompt comes, from that
 * prompt alone, with the same rules as a plain yes: the wording it picks (none picked = the first, as for "yes"),
 * no time against a set time, no pick the check doesn't have. Null = his prompt can never be used as the yes.
 */
export function terminalClaim(text: string, d: Draft, now: number): { items: DraftItem[] | null } | null {
  let v = leadingYes(text, d.items.flatMap(chatNameOf))
  if (!v) {
    const near = nearYes(text)
    if (!near || near.time || near.pick) return null
    v = { kind: 'approve', strength: 'yes' }
  }
  if (v.kind !== 'approve') return null
  if (v.when && d.sendAt) return null
  if (d.sendAt && now - d.sendAt > LATE_MS) return null
  const nOpts = d.options?.length ?? 0
  if (nOpts) {
    if (v.pick === 'all') return null
    const k = typeof v.pick === 'number' ? v.pick : 1
    return k >= 1 && k <= nOpts ? { items: d.options![k - 1]! } : null
  }
  if (v.pick != null && v.pick !== 1) return null
  return { items: null }
}

/** His yes, checked against the transcript: move it out of waiting, once. Null = it changed state meanwhile. */
export function approveTerminal(store: Store, d: Draft, items: DraftItem[] | null, byId: string, now: number): { draft: Draft; later: boolean } | null {
  return approve(store, d, items, byId, now)
}

/** What a check says, to tell "the very same words" apart (one per item, in order). */
export function wordsOf(items: DraftItem[]): string {
  return JSON.stringify(items.map(i => {
    // (what a check made before mentions, kinds and hashes were kept says stays exactly as it was)
    if (i.kind === 'text') return [i.chatRef, 'text', i.messages, i.quote?.ref ?? null, ...(i.mentions?.length || i.mentionAll ? [(i.mentions ?? []).map(m => m.jid), !!i.mentionAll] : [])]
    if (i.kind === 'file') return [i.chatRef, 'file', i.file.from ?? i.file.name, i.file.size, i.caption ?? null, ...(i.file.sha256 ? [i.file.sha256, i.file.kind ?? null, !!i.file.viewOnce] : [])]
    // an action: which one, the line he reads and everything it does (a file by its hash, never where the copy sits)
    if (i.kind === 'action') return [i.chatRef, 'action', i.action, i.line, actionData(i.data)]
    if (i.kind === 'forward') return [i.chatRef, 'forward', i.fromRef]
    if (i.kind === 'react') return [i.chatRef, 'react', i.messageRef, i.emoji]
    if (i.kind === 'group') return [i.chatRef, 'group', i.members.map(m => m.chatRef), i.messages]
    // a change to a group: which change, to whom, to what (a yes to one change is never taken for another)
    if (i.kind === 'manage') return [i.chatRef, 'manage', i.action, (i.people ?? []).map(p => p.jid), i.text ?? null]
    return [i.chatRef, i.kind]
  }))
}

/**
 * Everything that goes, exactly: like wordsOf, and it also tells two mark-reads apart (which messages). For "is this
 * the very check that is waiting / that just went", never for replacing.
 */
export function exactKey(items: DraftItem[]): string {
  return JSON.stringify(items.map(i => (i.kind === 'read' ? [i.chatRef, 'read', i.keys.map(k => k.id)] : JSON.parse(wordsOf([i]))[0])))
}

export function createDraft(
  store: Store, items: DraftItem[], now = Date.now(), rand: () => number = Math.random, sendAt: number | null = null,
  more: { options?: DraftItem[][] | null; note?: string | null; origin?: string | null } = {},
): Draft {
  if (sendAt != null && items.some(i => i.kind === 'group')) throw new DraftError('a new group is made on his yes, not at a set time: leave send_at out')
  if (sendAt != null && items.some(i => i.kind === 'manage')) throw new DraftError('a group change is done on his yes, not at a set time: leave send_at out')
  if (sendAt != null) {
    if (!Number.isFinite(sendAt)) throw new DraftError('send_at is not a time I can read')
    if (sendAt < now + MIN_SCHEDULE_AHEAD_MS) throw new DraftError(`send_at (${sayWhen(sendAt, now)}) is not at least 2 minutes from now (it is ${sayWhen(now, now)}); leave it out to send on his yes`)
    if (sendAt > now + MAX_SCHEDULE_AHEAD_MS) throw new DraftError('send_at is more than a year away')
  }
  let code = newCode(rand)
  for (let i = 0; store.codeExists(code) && i < 50; i++) code = newCode(rand)
  // A new check for the same person replaces the one still waiting for them (it is the corrected version).
  // Checks for other people keep waiting: asking about Leni must not silently drop the line for Maya.
  // A group change and a message to that group are not corrected versions of each other: neither replaces the other.
  // Group changes add up rather than correct each other: one replaces a waiting change only when every change in that
  // check is of the same group and kind as one of these ("make Jonas admin", then "make Ines admin instead").
  // A WhatsApp action replaces only the same action on the same chat ("make it 3 options"): blocking Maya is not a
  // corrected version of the message waiting for her.
  const fam = (i: DraftItem) => (i.kind === 'manage' ? `change:${i.chatRef}:${i.action}` : i.kind === 'action' ? `act:${i.chatRef}:${i.action}` : i.chatRef)
  const mine = new Set(items.map(fam))
  const sameFamily = (p: Draft) => (isGroupChange(p) ? p.items.every(i => mine.has(fam(i))) : p.items.some(i => mine.has(fam(i))))
  const origin = more.origin ?? null
  const here = (p: Draft) => (p.origin ?? null) === origin
  // Waiting checks are counted per place: his WhatsApp, or each Claude Code chat (dead ones there never block his phone).
  const waiting = store.pendingDrafts().filter(here)
  // Replaced: the one waiting for the same person in the same place (the corrected version); the very same words
  // waiting in the other place (one yes must not leave a second copy armed); and, in a Claude Code chat, its earlier
  // check (one at a time there: the conversation moved on). A WhatsApp check is never replaced by different
  // words put up in a Claude Code chat, or the other way round.
  // A new group replaces a waiting check for a group of the same name in ANY place: two armed checks would be two groups.
  const replaced = store.pendingDrafts().filter(p =>
    (here(p) && sameFamily(p)) || wordsOf(p.items) === wordsOf(items) || (!!origin && p.origin === origin)
    || p.items.some(i => i.kind === 'group' && mine.has(i.chatRef)))
  const left = waiting.filter(p => !replaced.some(r => r.code === p.code))
  if (left.length >= MAX_WAITING) {
    throw new DraftError(`${left.length} messages are already waiting for his yes (${left.map(summaryOf).join('; ')}). Let him answer those first, or drop one with send_check_drop.`)
  }
  for (const p of replaced) store.transition(p.code, 'pending', 'superseded')
  const note = more.note ? plain(String(more.note), 240) : null
  const d: Draft = { code, status: 'pending', createdAt: now, previewAt: null, previewMsgId: null, approvedByMsgId: null, items, sendAt, options: more.options ?? null, note, origin }
  store.insertDraft(d)
  return d
}

// ---------------------------------------------------------------------------------------------
// His answer

export type OwnerMessage = {
  id: string
  ts: number // secs, his phone's clock
  text: string
  forwarded: boolean
  quotedId?: string
  quotedText?: string
  /** said in a voice note (the text is what the Mac heard) */
  spoken?: boolean
}

/** What the bridge knows about the conversation when his message arrives. */
export type Ctx = {
  now: number
  /** tag of the last thing the SESSION said to him: "preview:CODE" when that was a send check */
  lastSessionTag?: string | null
  /** tag of the last thing ANYONE put in his chat (the session, the quick talker, a reminder, a bridge notice) */
  lastAnyTag?: string | null
  /** ms; when the session last asked him a question he has not answered yet (0 = no open question) */
  askedAt?: number
  /** that open question's own message talks about sending ("Send it?", "today or tomorrow, which do I send?") */
  askedSend?: boolean
  /**
   * ms; when his chat last got a line his next yes or no may answer that is NOT the session's: a line from one of his
   * agents, a question or check of the bridge's own, a person's words from a talk for me (0 = none)
   */
  otherAt?: number
  /** the message ids of such lines (a reply on one of them is about that line) */
  otherIds?: string[]
  /** `askedAt` stands for such a line, not for a question of the session's (readAnswer sets it) */
  askedElsewhere?: boolean
  /** ms; when the session last said anything to him */
  saidAt?: number
  /** ms; when his message before this one arrived (0 = none). What the session said since then is "this turn". */
  prevAt?: number
  /** the bridge's own open "which one?" */
  which?: Which | null
}

/** A check put up from one of his Claude chats that can't take his yes itself: it waits in his WhatsApp (0.4.2). */
export const phoneOrigin = (chat: string) => `phone:${chat || '-'}`
export const isPhone = (d: Draft) => (d.origin ?? '').startsWith('phone:')
/** A check that waits in one of his Claude Code chats, never in his WhatsApp (0.4.0). */
export const isTerminal = (d: Draft) => (d.origin ?? '').startsWith('terminal:')
export type Which = { verb: 'send' | 'drop'; codes: string[]; at: number; msgIds?: string[] }

/** A yes from his phone that the bridge did not use by itself. The session's next step may still tie it to words he saw. */
export type Unclaimed = {
  id: string; at: number; ts: number; text: string; strength: Strength; pick?: Pick; when?: When; bare?: boolean
  /** ms; when his message before this one arrived: what the session said in between is what he was answering */
  prevAt?: number
  /** he swiped (quoted) a message that is not a send check: this is its text */
  quotedText?: string
  /**
   * It may well have been about something else: the session had a question open, other things had been
   * said since the check was shown, it was only an acknowledgement, or a bare number. Good enough for the
   * session to say "he meant the message that is waiting" (words and person he was shown by the bridge);
   * never enough to send words put up afterwards.
   */
  weak?: boolean
  /** not a plain yes by the closed word list ("go for it bro, ship"): the session has to read it */
  near?: boolean
  /** he said when, or changed when ("send it now" on one set for tomorrow, "send it tomorrow at 9") */
  retime?: boolean
  /** he named a time that is not now after his yes ("Send it. After lunch"): the same words go on it only with a send time */
  later?: boolean
  /** kept for this one check only (his yes opened a longer message about it): never used for another */
  code?: string
}

export type Outcome =
  /**
   * not for the bridge: the session reads it. `note` = what the session must be told with it.
   * `askWhich`: his message opens with a yes, says more, and several are waiting: the session still gets all of it,
   * and the bridge asks "which one?" itself (so the session never picks the person, and his one word then sends).
   */
  | { kind: 'none'; yesLike?: boolean; unclaimed?: Unclaimed; note?: string; askWhich?: Draft[] }
  /** approved: `approved` go out now, `scheduled` wait for their time */
  | { kind: 'go'; approved: Draft[]; scheduled: Draft[] }
  | { kind: 'dropped'; drafts: Draft[] }
  /** more than one is waiting and he did not say which */
  | { kind: 'which'; verb: 'send' | 'drop'; drafts: Draft[] }
  /** one line from the bridge, nothing else happens */
  | { kind: 'told'; text: string }

/**
 * With other things said since a check was shown, the bridge trusts a plain yes on its own only this long
 * after the check went up. Later than that the session, which knows what was said, settles what the yes
 * was about (and it still goes on that one yes).
 */
export const FRESH_MS = 15 * 60_000

const NAME_NOISE = new Set(['mobile', 'office', 'work', 'home', 'new', 'old', 'personal', 'number', 'whatsapp', 'the', 'and', 'group'])
/**
 * The names his words can pick a check by: the chats of his it is for. Never an action's "you" or "your status", nor a
 * name a link, a community or a channel chose (fresh review, 16 Dec 2026: "yes thank you" picked his privacy change over
 * the message waiting for Lena).
 */
export const chatNameOf = (i: DraftItem): string[] => (i.kind === 'action' && (i.self || !/^c\d+$/.test(i.chatRef)) ? [] : [i.name])
const nameWords = (d: Draft) => [...new Set(d.items.flatMap(chatNameOf).flatMap(n => normalize(n).split(' ')))].filter(w => w.length >= 3 && !NAME_NOISE.has(w))
/**
 * Does he name this check's person? A name that is also an everyday word of a yes ("Rohan Bhai", "Amit Sir") counts only
 * where it can't be that word: "to bhai", "bhai's", or nothing but the name and no yes by itself ("yes bhai" named him,
 * and a plain "yes" named "Yes Bank RM": fresh review, 25 Dec 2026).
 */
const saysName = (text: string, d: Draft) => {
  const said = ` ${normalize(text)} `
  const has = (n: string) => said.includes(` ${n} `)
  return nameWords(d).some(n => has(n + 's') || (isYesWord(n) ? has(`to ${n}`) || has(`for ${n}`) || (justNames(text, d) && classify(text).kind === 'other') : has(n)))
}
/** "Maya", "the one to Maya": nothing but the person's name, as an answer to "which one?" */
const justNames = (text: string, d: Draft) => {
  const ok = new Set([...nameWords(d), ...nameWords(d).map(n => n + 's'), 'to', 'the', 'one', 'for', 'message', 'line'])
  return normalize(text).split(' ').every(w => ok.has(w))
}

function sameLocalDay(a: number, b: number): boolean {
  const x = new Date(a), y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

/** Send checks nobody answered in WAIT_MS are let go. Returns them (the caller tells him and the session). */
export function lapse(store: Store, now = Date.now()): Draft[] {
  const out: Draft[] = []
  for (const d of store.pendingDrafts()) {
    if (now - (d.previewAt ?? d.createdAt) <= WAIT_MS) continue
    if (store.transition(d.code, 'pending', 'expired')) out.push({ ...d, status: 'expired' })
  }
  return out
}

/** Send checks in his chat that still wait for his yes, in the order he saw them. */
export function waitingChecks(store: Store): Draft[] {
  return store.pendingDrafts().filter(d => d.previewAt != null).sort((a, b) => (a.firstPreviewAt ?? a.previewAt!) - (b.firstPreviewAt ?? b.previewAt!) || a.createdAt - b.createdAt)
}

type Approve = Extract<Verdict, { kind: 'approve' }>
const unclaimedOf = (msg: OwnerMessage, v: Approve, ctx: Ctx, more: { weak?: boolean; near?: boolean; retime?: boolean } = {}): Unclaimed => ({
  id: msg.id, at: ctx.now, ts: msg.ts, text: msg.text.slice(0, 200), strength: v.strength, prevAt: ctx.prevAt ?? 0,
  ...(v.pick != null ? { pick: v.pick } : {}), ...(v.when ? { when: v.when } : {}), ...(v.bare ? { bare: true } : {}),
  ...(more.weak ? { weak: true } : {}), ...(more.near ? { near: true } : {}), ...(more.retime ? { retime: true } : {}),
  ...(msg.quotedId ? { quotedText: String(msg.quotedText ?? '').slice(0, 2000) } : {}),
})

/** Move one waiting check to sending / scheduled on his yes. Null = it changed state meanwhile. */
function approve(store: Store, d: Draft, items: DraftItem[] | null, byMsgId: string, now: number): { draft: Draft; later: boolean } | null {
  const later = !!d.sendAt && d.sendAt > now
  // Single use: only one yes can move it out of waiting.
  if (!store.transition(d.code, 'pending', later ? 'scheduled' : 'sending', byMsgId)) return null
  if (items) store.chooseOption(d.code, items)
  return { draft: { ...store.getDraft(d.code)! }, later }
}

function go(done: ({ draft: Draft; later: boolean } | null)[]): Outcome {
  const ok = done.filter(Boolean) as { draft: Draft; later: boolean }[]
  if (!ok.length) return { kind: 'told', text: 'That one was already answered.' }
  return { kind: 'go', approved: ok.filter(x => !x.later).map(x => x.draft), scheduled: ok.filter(x => x.later).map(x => x.draft) }
}

const SAID = (t: string) => `"${plain(t, 60)}"`
const ago = (ms: number) => (ms < 90_000 ? 'a moment ago' : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min ago` : `${(ms / 3600_000).toFixed(1)} h ago`)

/**
 * Called for every message he types (or says) in his own chat, BEFORE the session sees it. Only a clear
 * yes, a pick or a no about a send check is consumed; anything else goes to the session.
 *
 * Which waiting message a yes is about:
 *  - he swiped (quoted) a send check: that one, any time while it waits;
 *  - one is waiting and it is the last thing the session said: that one;
 *  - one is waiting and other things were said since: still that one, by itself, when nothing the session
 *    said since was a question and the check went up in the last FRESH_MS (the session's notes, the quick
 *    talker's lines and reminders never undo it). Otherwise the bridge does not guess: the session, which
 *    knows what was said, is handed the yes with a note and finishes the send on that same yes
 *    (claimWaiting). An acknowledgement (👍, "perfect") counts only when the check is the very last message;
 *  - several are waiting: the one he names ("send Maya's"), or the bridge asks "which one?" and one
 *    word picks.
 * He is never asked for a second yes to the same words on any of these roads.
 *
 * One exception (25 Dec 2026): a line that is not the session's came after the check (ctx.otherAt: an agent asking
 * "Should I do the login page too?"). His first yes or no after it may be the answer to that, however long the check has
 * waited, so a check he did not swipe or name is left exactly as it is, and that yes is not kept for it either (see
 * `elsewhere`). Once he has written since, that line counts like a question the session asked after the check.
 */
export function readAnswer(store: Store, msg: OwnerMessage, ctx: Ctx): Outcome {
  if (msg.forwarded) return { kind: 'none' }
  const text = String(msg.text ?? '')
  if (!text.trim()) return { kind: 'none' }
  const now = ctx.now
  const waiting = waitingChecks(store)

  // 1) He swiped something.
  let swiped = false // a message that is neither a send check nor the bridge's own "which one?"
  if (msg.quotedId) {
    const q = store.draftForPreviewMsg(msg.quotedId)
    if (q) return answerOne(store, q, classify(text, q.items.flatMap(chatNameOf)), msg, ctx, true, false)
    swiped = !(ctx.which?.msgIds ?? []).includes(msg.quotedId)
  }

  // 2) His answer to the bridge's "which one?". A line from elsewhere came after it: "1" or "no" may answer THAT one, so
  // then only the person's name picks.
  if (!swiped && ctx.which && now - ctx.which.at < WHICH_MS) {
    const stale = (ctx.otherAt ?? 0) > ctx.which.at
    const listed = ctx.which.codes.map(c => store.getDraft(c)).filter((d): d is Draft => !!d && d.status === 'pending')
    if (listed.length) {
      const v = classify(text, listed.flatMap(d => d.items.flatMap(chatNameOf)))
      const named = listed.filter(d => saysName(text, d))
      let chosen: Draft[] | null = null
      if (!stale && v.kind === 'approve' && v.pick === 'all') chosen = listed
      else if (!stale && v.kind === 'approve' && typeof v.pick === 'number' && v.pick <= ctx.which.codes.length) {
        const d = store.getDraft(ctx.which.codes[v.pick - 1]!)
        if (d?.status === 'pending') chosen = [d]
        else return { kind: 'told', text: 'That one was already answered.' }
      } else if (named.length === 1 && (v.kind === 'approve' || justNames(text, named[0]!))) chosen = named
      else if (!stale && v.kind === 'deny' && /\b(both|all|them)\b/.test(normalize(text))) chosen = ctx.which.verb === 'drop' ? listed : null
      if (chosen) {
        if (ctx.which.verb === 'drop') return drop(store, chosen)
        return go(chosen.map(d => approve(store, d, null, msg.id, now)))
      }
      // "1. Also what time is the call" as his answer to "which one do I send?": the opening picks one of them, and
      // the rest is for the session, which gets all of it and finishes that one on this yes.
      if (v.kind === 'other' && ctx.which.verb === 'send') {
        const opens = openingYes(text, listed.flatMap(d => d.items.flatMap(chatNameOf)), { bare: true })
        const usable = !!opens && !opens.changed && !opens.timed
        const k = !stale && opens && usable && typeof opens.v.pick === 'number' ? opens.v.pick : 0
        const byName = opens && usable ? listed.filter(d => saysName(opens.head, d)) : []
        const one = k >= 1 && k <= ctx.which.codes.length ? store.getDraft(ctx.which.codes[k - 1]!) : byName.length === 1 ? byName[0]! : null
        if (opens && one?.status === 'pending' && !(msg.spoken && normalize(opens.head) === 'go')) return keptYes(one, { kind: 'approve', strength: 'yes' }, opens.head, msg, ctx)
      }
      if (v.kind === 'deny' && !stale) {
        const all = listed.length === 2 ? 'both' : 'all'
        return { kind: 'told', text: ctx.which.verb === 'send' ? `Ok, nothing ${listed.every(isGroupChange) ? 'done' : 'sent'}. They are still waiting; say *drop ${all}* to let them go.` : 'Ok, nothing dropped.' }
      }
    }
  }

  // 2b) The last thing that could be answered with a yes was not the session's: his word is for that.
  const other = elsewhere(store, waiting, text, msg, ctx, swiped)
  if (other) return other
  // He has written since that line: it counts like a question the session asked after the check (the yes is held for it),
  // unless he says to send that person's ("send Lena's"). "Yes Lena" may answer "is Lena coming too?"
  const names = waiting.flatMap(d => d.items.flatMap(chatNameOf))
  const v0 = classify(text, names)
  const sendsNamed = !swiped && waiting.some(d => saysName(text, d)) && (v0.kind === 'approve' ? v0.strength === 'send' : v0.kind === 'deny' || openingYes(text, names)?.v.strength === 'send')
  if (waiting.length && !sendsNamed && (ctx.otherAt ?? 0) > Math.max(ctx.askedAt ?? 0, ...waiting.map(d => d.previewAt!))) {
    ctx = { ...ctx, askedAt: ctx.otherAt, askedElsewhere: true, lastSessionTag: 'elsewhere', lastAnyTag: 'elsewhere' }
  }

  // 3) Nothing is waiting for his yes.
  if (!waiting.length) {
    const sched = store.scheduledDrafts()
    const v = classify(text, sched.flatMap(d => d.items.flatMap(chatNameOf)))
    if (v.kind !== 'approve') return { kind: 'none' }
    // "send it now" while a message he already approved is waiting for its time: that one goes now
    // (putting the words up again would send them twice, now and at the time).
    if (v.when === 'now' && v.strength === 'send' && !swiped && sched.length) {
      const named = sched.filter(d => saysName(text, d))
      const one = sched.length === 1 ? sched[0]! : named.length === 1 ? named[0]! : null
      if (one && store.transition(one.code, 'scheduled', 'sending')) return { kind: 'go', approved: [{ ...store.getDraft(one.code)! }], scheduled: [] }
    }
    // A 👍 is ordinary chat. So is a plain yes while the session has a question open that is not about
    // sending: it answers the session, and it is never kept as "a yes to send" (the session could otherwise
    // turn a yes about something else into a send).
    if (v.strength === 'ack') return { kind: 'none' }
    if (v.bare) return { kind: 'none', unclaimed: unclaimedOf(msg, v, ctx) } // can only match a numbered line of the session's
    if (v.strength !== 'send' && (ctx.askedAt ?? 0) > 0 && !ctx.askedSend) return { kind: 'none' }
    const also = sched.length ? ` (Already approved and going by themselves at their time: ${sched.map(d => `${summaryOf(d)} ${sayWhen(d.sendAt ?? now, now)}, ref ${d.code}`).join('; ')}. Do NOT put those words up again: they would go twice.)` : ''
    return {
      kind: 'none', unclaimed: unclaimedOf(msg, v, ctx),
      note: `he said ${SAID(text)}. That reads as a yes to send something, but no message is waiting for his yes, so nothing was sent.${also} First decide what his yes was about. If he is approving words you showed him in a plain reply just now: put them up with send_check, word for word as he saw them. The bridge then sends them straight away on the yes he already gave (no second ask). If his yes is about something else, carry on.`,
    }
  }

  // 4) One is waiting: his yes is about it.
  if (waiting.length === 1) return answerOne(store, waiting[0]!, classify(text, waiting[0]!.items.flatMap(chatNameOf)), msg, ctx, false, swiped)

  // 5) Several are waiting.
  const named = waiting.filter(d => saysName(text, d))
  if (named.length === 1 && !swiped) {
    const v = classify(text, named[0]!.items.flatMap(chatNameOf))
    // "Send Maya's. Also remind me about the gym at 6": the opening sentence names the one he means
    const opens = v.kind === 'other' ? openingYes(text, named[0]!.items.flatMap(chatNameOf)) : null
    if (v.kind !== 'other' || (opens && saysName(opens.head, named[0]!))) return answerOne(store, named[0]!, v, msg, ctx, !ctx.askedElsewhere, false)
  }
  let v = classify(text)
  const all = waiting.map(d => `${summaryOf(d)} (ref ${d.code})`).join('; ')
  const again = `If it answers something you said, carry on. If he meant one of the waiting messages, call send_check_again with its ref: it goes out on this yes, no second ask.`
  // It opens with a yes and then says more ("Yes. Also who is Ines"), and names none of them: read by the rules of a
  // plain yes with several waiting, except that the message still goes to the session, and where a plain yes gets
  // "which one?" the bridge asks that itself. The session never picks the person for him.
  let opened: string | null = null
  if (v.kind === 'other') {
    const opens = openingYes(text, waiting.flatMap(d => d.items.flatMap(chatNameOf)))
    if (opens) {
      if (opens.changed || opens.timed || (msg.spoken && normalize(opens.head) === 'go')) return { kind: 'none' } // took it back, a when, or a spoken "go": never kept as a yes
      v = { kind: 'approve', strength: opens.v.strength }
      opened = opens.head
    }
  }
  if (v.kind === 'other') {
    const near = nearYes(text)
    if (!near || near.time) return { kind: 'none' }
    const fake: Approve = { kind: 'approve', strength: 'yes' }
    return { kind: 'none', yesLike: true, unclaimed: unclaimedOf(msg, fake, ctx, { weak: true, near: true }), note: `he said ${SAID(text)} while these are waiting for his yes: ${all}. Nothing was sent: it is not a plain yes the bridge knows. ${again}` }
  }
  const lastIsOne = waiting.some(d => ctx.lastSessionTag === `preview:${d.code}`)
  const newest = Math.max(...waiting.map(d => d.previewAt!))
  if (v.kind === 'deny') {
    if (swiped || !(v.explicit || lastIsOne)) return { kind: 'none', yesLike: true, note: `he said ${SAID(text)} while these are waiting for his yes: ${all}. Nothing was dropped (it may answer something else you said). If he meant one of them, drop it with send_check_drop.` }
    if (/\b(both|all|them)\b/.test(normalize(text))) return drop(store, waiting)
    return { kind: 'which', verb: 'drop', drafts: waiting }
  }
  if (v.bare) return { kind: 'none' } // "2" with no "which one?" open: the session reads it
  const u = unclaimedOf(msg, v, ctx, { weak: true })
  if (swiped) return { kind: 'none', yesLike: true, unclaimed: u, note: `he said ${SAID(text)} as a swipe-reply to another message of yours, while these are waiting for his yes: ${all}. Nothing was sent. ${again}` }
  if ((ctx.askedAt ?? 0) > newest) {
    return { kind: 'none', yesLike: true, unclaimed: u, note: `he said ${SAID(text)} while these are waiting for his yes: ${all}. Nothing was sent: ${ctx.askedElsewhere ? `${OTHER_LINE}, so his yes may be for that` : 'you asked him a question after they were shown, so his yes may answer that'}. ${again}` }
  }
  if (v.strength === 'ack' && !waiting.some(d => (ctx.lastAnyTag ?? ctx.lastSessionTag) === `preview:${d.code}`)) {
    return { kind: 'none', yesLike: true, unclaimed: u, note: `he sent ${SAID(text)} while these are waiting for his yes: ${all}. Nothing was sent: it reads as an acknowledgement of what was said last. ${again}` }
  }
  if (!lastIsOne && now - newest > FRESH_MS) {
    return { kind: 'none', yesLike: true, unclaimed: u, note: `he said ${SAID(text)} while these are waiting for his yes: ${all}. Nothing was sent: they were shown ${ago(now - newest)} and other things were said since. ${again}` }
  }
  if (opened != null) {
    return { kind: 'none', yesLike: true, askWhich: waiting, note: `he said ${SAID(text)} while these are waiting for his yes: ${all}. Nothing was sent yet: his message opens with a yes ("${plain(opened, 40)}") and then says more, without saying which one. The bridge has asked him "Which one do I send?" itself, and his answer to that sends it. So: do NOT call send_check_again or put any of them up again, and say nothing about those messages. Just answer the rest of his message.` }
  }
  if (v.pick === 'all') {
    const early = waiting.find(d => !msg.ts || msg.ts <= Math.floor((d.firstPreviewAt ?? d.previewAt!) / 1000))
    if (early) return { kind: 'told', text: crossed(early) }
    return go(waiting.map(d => approve(store, d, null, msg.id, now)))
  }
  return { kind: 'which', verb: 'send', drafts: waiting }
}

/**
 * His first words after a line that is not the session's (ctx.otherAt), or a reply on such a line, when they are a yes, a
 * pick or a no and name nobody. Before 25 Dec 2026 such a line changed nothing here, and a "yes" to an agent's question
 * sent a message to someone that had waited for hours. Now nothing is sent, nothing is dropped, and the yes is not kept
 * for a check: not for the waiting one, not for words the session puts up next.
 * Null = the usual rules: the session has said something since that line, he has written since it (readAnswer then
 * holds the yes for the session, as after a question of its own), or he names the person.
 */
function elsewhere(store: Store, waiting: Draft[], text: string, msg: OwnerMessage, ctx: Ctx, swiped: boolean): Outcome | null {
  const at = ctx.otherAt ?? 0
  const onIt = !!msg.quotedId && (ctx.otherIds ?? []).includes(msg.quotedId)
  if (swiped && !onIt) return null
  // the session said something after that line: his yes may be for that, question mark or not, and the session knows
  const since = Math.max(ctx.prevAt ?? 0, ctx.askedAt ?? 0, ctx.saidAt ?? 0)
  if (!onIt && (!at || at < since)) return null
  if (!waiting.length) {
    // a yes to that line is ordinary chat, never "a yes to send" for the session's next words
    const sched = store.scheduledDrafts()
    const v = classify(text, sched.flatMap(d => d.items.flatMap(chatNameOf)))
    if (v.kind !== 'approve' || sched.some(d => saysName(text, d))) return null
    if (v.when !== 'now' || !sched.length) return { kind: 'none' }
    return { kind: 'none', note: `he said ${SAID(text)} right after a line in his chat that is not yours (one of his agents, or a question of the bridge's), so it was taken as an answer to that. Still approved and going by themselves at their time: ${sched.map(d => `${summaryOf(d)} ${sayWhen(d.sendAt ?? ctx.now, ctx.now)}`).join('; ')}. If he plainly means one of those, ask him in one short line to say it with the person's name ("send Maya's now"): it then goes at once. Do NOT put those words up again: they would go twice.` }
  }
  if (!onIt && at <= Math.max(...waiting.map(d => d.previewAt!))) return null
  if (waiting.some(d => saysName(text, d))) return null
  const names = waiting.flatMap(d => d.items.flatMap(chatNameOf))
  const v = classify(text, names)
  const which = waiting.map(d => `${summaryOf(d)} (ref ${d.code})`).join('; ')
  const said = `he said ${SAID(text)} while this is waiting for his yes: ${which}. ${OTHER_LINE}, so his words are most likely for that line.`
  if (v.kind === 'deny') return { kind: 'none', yesLike: true, note: `${said} Nothing was dropped. If he meant the waiting message, drop it with send_check_drop.` }
  if (v.kind === 'other' && !openingYes(text, names, { bare: true, options: true }) && !nearYes(text)) return null
  if (v.kind === 'approve' && v.bare && !waiting.some(d => d.options?.length)) return null // "2" with nothing numbered up: ordinary chat
  return { kind: 'none', yesLike: true, note: `${said} It was NOT sent, and this yes can't be used for it. Act on what he answered, and leave the waiting message alone. Only if he plainly means the waiting message, show it again with send_check_again: he says yes to it once more.` }
}
/** why a yes after such a line is not taken as the waiting message's (also for a line he has written since) */
const OTHER_LINE = "After it was shown his chat got a line that is not yours (one of his agents, someone in a talk for him, or a question of the bridge's)"

const crossed = (d: Draft) => isGroupChange(d)
  ? `Your yes and the change to ${list(namesOf(d))} crossed on the way. Say *yes* once more to do it.`
  : `Your yes and the message to ${list(namesOf(d))} crossed on the way. Say *yes* once more to send it.`

function drop(store: Store, drafts: Draft[]): Outcome {
  const out: Draft[] = []
  for (const d of drafts) {
    const from = d.status === 'scheduled' ? 'scheduled' : 'pending'
    if (store.transition(d.code, from, 'cancelled')) out.push({ ...d, status: 'cancelled' })
  }
  return out.length ? { kind: 'dropped', drafts: out } : { kind: 'told', text: 'That one was already answered.' }
}

/**
 * The yes that opens a longer message ("Send 1. Do you have the ability to reply to a specific message like I have
 * here", 10 Dec 2026 on the first user's own assistant), kept for the session: the bridge has checked that the yes is
 * his and came after he was shown these words; the session reads the rest and, if it asks for no change, points at the
 * check, which then goes on this yes (claimWaiting). Nothing is sent from here.
 */
function keptYes(d: Draft, v: Approve, head: string, msg: OwnerMessage, ctx: Ctx): Outcome {
  const ref = `ref ${d.code}`
  const picked = d.options?.length ? ` (the wording he picked: ${typeof v.pick === 'number' ? v.pick : '1, as for a plain yes'})` : ''
  return {
    kind: 'none', yesLike: true, unclaimed: { ...unclaimedOf(msg, v, ctx, { weak: true }), code: d.code }, // only for this check
    note: `he said ${SAID(msg.text)} while the message ${summaryOf(d)} is waiting for his yes (${ref}). It was NOT sent yet: his message opens with a yes ("${plain(head, 40)}") and then says more, and only you can read the rest. Read all of it. If the rest asks for ANY change to this message (its words, who it goes to, which wording, when it goes, what it replies to), or takes the yes back, do not use this yes: put up the corrected check, or leave it. If the rest is about something else (a question for you, another task), call send_check_again with ${ref} NOW, before anything else: it goes out on this yes${picked}, no second ask. Then answer the rest. Never show him the same words again.`,
  }
}

/** His yes came with a when ("send it tomorrow at 9", "Send it. After lunch"): kept so the same words, put up with that time, are approved on it. */
function retimed(d: Draft, msg: OwnerMessage, ctx: Ctx, v?: Approve, later = false): Outcome {
  // (the wording he picked in the same breath, "Send 2. Tomorrow morning", stays with the yes)
  const pick = typeof v?.pick === 'number' && v.pick <= (d.options?.length ?? 0) ? { pick: v.pick } : {}
  // `later`: he named a time that is not now ("Send it. After lunch"): the same words go on this yes only WITH a send time
  return {
    kind: 'none', yesLike: true, unclaimed: { ...unclaimedOf(msg, { kind: 'approve', strength: 'yes', ...pick }, ctx, { near: true, retime: true }), ...(later ? { later: true } : {}) },
    note: `he said ${SAID(msg.text)} while the message ${summaryOf(d)} is waiting for his yes (ref ${d.code}). It was NOT sent: he gave a time, or changed it. If the words stay the same, put the SAME words up again with send_check and send_at set to the time he means (leave send_at out for "now"): they are approved on this yes, no second ask. If he wants the words changed too, put up the corrected check.`,
  }
}

/**
 * `direct`: he swiped the check itself or named its person. `swiped`: he swiped some other message.
 *
 * A message that opens with a clear yes or a pick as a sentence of its own and then says more is never sent on by
 * the bridge alone (the rest is free text: "Say thanks at the end" is a change, "Do you have the ability to..." is
 * not, and only a reader can tell). The yes is kept for the session (keptYes) unless the rest plainly takes it back.
 */
function answerOne(store: Store, d: Draft, v: Verdict, msg: OwnerMessage, ctx: Ctx, direct: boolean, swiped: boolean): Outcome {
  if (v.kind !== 'other' || d.status !== 'pending' || d.previewAt == null) return decideOne(store, d, v, msg, ctx, direct, swiped)
  const nOpts = d.options?.length ?? 0
  const opens = openingYes(msg.text, d.items.flatMap(chatNameOf), { bare: nOpts > 0, options: nOpts > 0 })
  if (!opens) return decideOne(store, d, v, msg, ctx, direct, swiped)
  // a when has its own road (the same words go up with that time, on this yes): "Send it. Tomorrow morning"
  if (opens.timed) return retimed(d, msg, ctx, opens.v, !opens.now)
  // he took it back or finished it another way ("Yes. But make it shorter", "Go. To Maya please"): never kept as a
  // yes, in whatever words. So is a spoken "go" (one sound from "no"), as for a lone spoken "go".
  if (opens.changed || (msg.spoken && normalize(opens.head) === 'go')) return { kind: 'none' }
  if (d.sendAt && ctx.now - d.sendAt > LATE_MS) return { kind: 'none' } // its time has passed: nothing to keep a yes for
  if (nOpts && typeof opens.v.pick === 'number' && opens.v.pick > nOpts) return { kind: 'none' } // "Send 3" of two: the session reads it
  if (!nOpts && typeof opens.v.pick === 'number' && opens.v.pick !== 1) return { kind: 'none' }
  if (opens.v.pick === 'all' && nOpts) return { kind: 'none' }
  // not on the check itself (no swipe of it, no name): the same doubts as a plain yes there; then it is held like one
  const why = direct ? null : heldWhy(d, opens.v, ctx, swiped)
  if (why) return { kind: 'none', yesLike: true, unclaimed: { ...unclaimedOf(msg, opens.v, ctx, { weak: true }), code: d.code }, note: `${waitingHeadOf(d, msg)}: ${why} ${tailOf(d)}` }
  return keptYes(d, opens.v, opens.head, msg, ctx)
}

/**
 * Why a yes he did not give right on the check (no swipe of it, no name) may be about something else, or null when it
 * is plainly its yes. The same for a plain yes and for a yes that opens a longer message (keptYes): a yes the bridge
 * keeps for the session is never a stronger yes than a plain one would be.
 */
function heldWhy(d: Draft, v: Approve, ctx: Ctx, swiped: boolean): string | null {
  const previewAt = d.previewAt ?? 0
  // a phone check is never the session's own words: it counts as last only while it is the last thing in his chat
  const last = isPhone(d) ? (ctx.lastAnyTag ?? '') === `preview:${d.code}` : ctx.lastSessionTag === `preview:${d.code}`
  if (swiped) return 'he swiped another message of yours with it, so it may be about that message.'
  // A bare number ("2") picks an option only while the options are the last thing the session said: after
  // other talk it may answer a numbered list of the session's own.
  if (v.bare && !last) return 'you had said other things since the options were shown, so the number may be about those.'
  // An acknowledgement counts only when the check is the very last thing in his chat (a 👍 after a reminder is for the reminder).
  if (v.strength === 'ack' && (ctx.lastAnyTag ?? ctx.lastSessionTag) !== `preview:${d.code}`) return 'other things were said after it was shown, and this reads as an acknowledgement of those.'
  if (!last) {
    if ((ctx.askedAt ?? 0) > previewAt) return ctx.askedElsewhere ? `${OTHER_LINE[0]!.toLowerCase()}${OTHER_LINE.slice(1)}, so his words may answer that.` : 'you asked him a question after it was shown, so his words may answer that.'
    if (ctx.now - previewAt > FRESH_MS) return `it was shown ${ago(ctx.now - previewAt)} and other things were said since.`
  }
  // A check from one of his Claude chats arrives at any moment, also while you wait for his answer: a plain yes is
  // its yes only when it is the very last thing in his chat and none of your questions is open. Otherwise it is
  // held (swiping it, or naming the person, still sends it at once).
  if (isPhone(d)) {
    // a question of yours he has not answered yet (asked after his previous message): this yes may answer it
    if ((ctx.askedAt ?? 0) > (ctx.prevAt ?? 0)) return 'you asked him a question he has not answered yet, so his yes may answer that, not the message from his Claude chat.'
    if ((ctx.lastAnyTag ?? '') !== `preview:${d.code}`) return 'other things were said after it was shown, so his yes may be about those.'
  }
  return null
}

/** What the session is told when a yes about the waiting check was not used by the bridge. */
const waitingHeadOf = (d: Draft, msg: OwnerMessage) => `he said ${SAID(msg.text)} while the message ${summaryOf(d)} is waiting for his yes (ref ${d.code}). It was NOT sent`
const tailOf = (d: Draft) => `First decide what his words were about. If they answer something you said, carry on and leave the waiting message alone. If he meant the waiting message, call send_check_again with ref ${d.code} now: it goes out on this yes, no second ask.`

function decideOne(store: Store, d: Draft, v: Verdict, msg: OwnerMessage, ctx: Ctx, direct: boolean, swiped: boolean): Outcome {
  const now = ctx.now
  const to = list(namesOf(d))
  const ref = `ref ${d.code}`
  const waitingHead = waitingHeadOf(d, msg)
  const tail = tailOf(d)
  if (v.kind === 'other') {
    // Not one of the plain yes phrases, but it has a yes in it and asks for no change ("go for it bro, ship",
    // "send it tomorrow at 9"): the bridge never sends on that by itself, and never loses it either.
    // (also when he swiped the check itself: before 10 Dec 2026 that yes was lost, and the check was shown again)
    const near = d.status === 'pending' && d.previewAt != null ? nearYes(msg.text) : null
    if (!near) return { kind: 'none' }
    const fake: Approve = { kind: 'approve', strength: 'yes' }
    if (near.time) return retimed(d, msg, ctx)
    return { kind: 'none', yesLike: true, unclaimed: unclaimedOf(msg, fake, ctx, { weak: true, near: true }), note: `${waitingHead}: it is not a plain yes the bridge knows. If it is simply his yes to the waiting message, call send_check_again with ${ref} now: it goes out on this yes, no second ask. If he wants something changed, put up the corrected check instead.` }
  }
  if (d.status === 'scheduled') {
    if (v.kind === 'deny') return drop(store, [d])
    return { kind: 'told', text: `Already approved: it goes to ${to} ${sayWhen(d.sendAt ?? now, now)}, by itself.` }
  }
  if (d.status !== 'pending') {
    const change = isGroupChange(d)
    const why: Record<string, string> = {
      superseded: `That one was replaced by a newer version; nothing was ${change ? 'changed' : 'sent'} from it.`,
      sent: change ? `That one was already done in ${to}.` : `That one was already sent to ${to}.`,
      partial: change ? `That one was already done (part of it did not work). I won't do it again.` : `That one already went out (part of it failed). I won't send it again.`,
      sending: change ? `That one is being done right now.` : `That one is going out right now.`,
      cancelled: `That one was dropped. Ask me to put it up again if you want it.`,
      expired: `That one to ${to} was let go without a yes. Ask me to put it up again if you still want it.`,
    }
    return { kind: 'told', text: why[d.status] ?? `That one can't be used any more.` }
  }
  if (d.previewAt == null) return { kind: 'none' }
  if (d.sendAt && now - d.sendAt > LATE_MS && v.kind === 'approve') {
    store.transition(d.code, 'pending', 'expired')
    return { kind: 'told', text: `That one to ${to} was set for ${sayWhen(d.sendAt, now)}, which has passed, so I did not send it. Ask me to put it up again if you still want it.` }
  }
  // a phone check is never the session's own words: it counts as last only while it is the last thing in his chat
  const last = isPhone(d) ? (ctx.lastAnyTag ?? '') === `preview:${d.code}` : ctx.lastSessionTag === `preview:${d.code}`
  if (v.kind === 'deny') {
    // A bare "no" drops it only when it clearly answers the check; otherwise it may answer something else.
    if (direct || (!swiped && (v.explicit || last))) return drop(store, [d])
    return { kind: 'none', yesLike: true, note: `he said ${SAID(msg.text)} while the message ${summaryOf(d)} is waiting for his yes (${ref}). Nothing was dropped: you had said other things since, so his no may answer those. If he meant the waiting message, drop it with send_check_drop.` }
  }
  const nOpts = d.options?.length ?? 0
  const newTime = !!v.when && !!d.sendAt && d.sendAt > now && (v.when === 'now' || !sameLocalDay(d.sendAt, now))
  if (!direct) {
    // "2" when there is nothing numbered to pick from: ordinary chat
    if (v.bare && !(nOpts && typeof v.pick === 'number')) return { kind: 'none' }
    const why = heldWhy(d, v, ctx, swiped)
    // ("send it now" on one set for later is a new time, whoever spoke last: held as a plain yes it went at the OLD time)
    if (why && !(newTime && v.strength === 'send' && !swiped)) return { kind: 'none', yesLike: true, unclaimed: unclaimedOf(msg, v, ctx, { weak: true }), note: `${waitingHead}: ${why} ${tail}` }
  }
  // He must have been able to see it: his reply's own timestamp (whole seconds) has to be later than the
  // second it first went out. No timestamp, no approval.
  if (!msg.ts || msg.ts <= Math.floor((d.firstPreviewAt ?? d.previewAt) / 1000)) return { kind: 'told', text: crossed(d) }
  let items: DraftItem[] | null = null
  if (nOpts) {
    if (v.pick === 'all') return { kind: 'told', text: `Those are ${nOpts} wordings of one message to ${to}. Say which one: a number from 1 to ${nOpts}.` }
    const k = typeof v.pick === 'number' ? v.pick : 1
    if (k > nOpts) return { kind: 'told', text: `There ${nOpts === 1 ? 'is' : 'are'} only ${nOpts} to pick from. Say a number from 1 to ${nOpts}.` }
    items = d.options![k - 1]!
  } else if (typeof v.pick === 'number' && v.pick !== 1) {
    return { kind: 'none' } // "go 2" with no second option: the session reads it
  }
  // "send it now" on a message set for later, or "send it today" on one set for another day: he is changing
  // the time, not approving the one shown. The session puts the same words up with the new time; they then
  // go on this yes (claimNew), so he is still asked only once.
  if (newTime) {
    return { kind: 'none', yesLike: true, unclaimed: unclaimedOf(msg, v, ctx, { retime: true }), note: `he answered the message ${summaryOf(d)} (set for ${sayWhen(d.sendAt!, now)}, ${ref}) with ${SAID(msg.text)}: that changes WHEN it goes, so nothing was sent. Put the SAME words up again with send_check and the time he means (no send_at = now). Unchanged words go out on this yes, no second ask.` }
  }
  return go([approve(store, d, items, msg.id, now)])
}

// ---------------------------------------------------------------------------------------------
// A yes the bridge did not use by itself, tied to words he saw by the session's next step.

/** Could this unused yes of his still be used for anything? */
function usable(u: Unclaimed | null | undefined, now: number): u is Unclaimed {
  return !!u && !!u.ts && now - u.at <= CLAIM_MS
}

/**
 * The session points at a waiting check right after a yes of his that the bridge did not use by itself
 * (send_check_again). The yes is real (his phone), it came after he was shown these exact words for this
 * exact person by the bridge, and the session only settles WHICH thing it was about. Null = no such yes:
 * just show it again.
 */
export function claimWaiting(store: Store, d: Draft, u: Unclaimed | null | undefined, now = Date.now()): Outcome | null {
  if (!usable(u, now)) return null
  if (u.retime) return null // he changed the time: the same words go up again with that time (claimNew)
  if (u.code && u.code !== d.code) return null // kept for another check
  if (d.status !== 'pending' || d.previewAt == null) return null
  // leaving a group or removing people is not undone by a yes again: a yes that may have been about something else
  // never does it (he is shown it again and says yes to it)
  if (u.weak && d.items.some(i => i.kind === 'manage' && (i.action === 'leave' || i.action === 'remove'))) return null
  if (d.sendAt && now - d.sendAt > LATE_MS) return null
  if (u.ts <= Math.floor((d.firstPreviewAt ?? d.previewAt) / 1000)) return null
  const nOpts = d.options?.length ?? 0
  let items: DraftItem[] | null = null
  if (nOpts) {
    if (u.pick === 'all') return null
    const k = typeof u.pick === 'number' ? u.pick : 1
    if (k > nOpts) return null
    items = d.options![k - 1]!
  } else if (u.bare || (typeof u.pick === 'number' && u.pick !== 1)) return null
  const done = approve(store, d, items, u.id, now)
  return done ? go([done]) : null
}

/**
 * The session puts up the very thing that is already waiting for his yes: the same person, the same words (and the
 * same message replied to), the same time. With several wordings waiting: all of them again, or the one his yes
 * picked (`pick`; none = the first, as for "yes"). That is pointing at the waiting check in other words, so a
 * yes of his that the bridge kept sends it (claimWaiting) and he is not shown it a second time (10 Dec 2026, on the
 * first user's own assistant). Compared on everything that goes (exactKey). Only the session's own checks (none from
 * his Claude chats).
 */
export function sameWaiting(store: Store, items: DraftItem[], options: DraftItem[][] | null, sendAt: number | null, pick?: Pick): Draft | null {
  for (const w of waitingChecks(store)) {
    if (w.origin || (w.sendAt ?? null) !== (sendAt ?? null)) continue
    if (options) {
      if (w.options?.length === options.length && w.options.every((o, i) => exactKey(o) === exactKey(options[i]!))) return w
    } else if (w.options?.length) {
      const k = typeof pick === 'number' ? pick : 1
      if (pick !== 'all' && w.options[k - 1] && exactKey(w.options[k - 1]!) === exactKey(items)) return w
    } else if (exactKey(w.items) === exactKey(items)) return w
  }
  return null
}

const tidy = (s: string) => s.replace(/[​⁠⁣﻿]/g, '').replace(/\s+/g, ' ').trim()
const unwrap = (s: string) => s.replace(/^[*_"“”'‘’\s]+|[*_"“”'‘’\s]+$/g, '')
type Line = { raw: string; bare: string; n: number | null }
/** One line of what was on his screen: as written, without list marks and emphasis, and its number if it was a numbered line. */
function lineOf(l: string): Line {
  const raw = tidy(l.replace(/^\s*(?:>\s?|›\s?)+/, ''))
  const m = /^\*?(\d{1,2})\*?[.)]\s+(.*)$/.exec(raw)
  return { raw, bare: unwrap((m ? m[2]! : raw).replace(/^[•\-–]\s+/, '')), n: m ? Number(m[1]) : null }
}
const linesOf = (text: string): Line[] => text.replace(/\r/g, '').split('\n').map(lineOf).filter(l => l.raw !== '')
/**
 * What a bubble of the session's puts forward as a message: its lines, minus a lead-in ("For Maya:") and a
 * closing question ("Send it?"). A bubble that is a quote inside a longer answer does not reduce to the quote.
 */
function proposal(text: string): Line[] {
  let ls = linesOf(text)
  if (ls.length > 1 && /[:：]$/.test(ls[0]!.raw)) ls = ls.slice(1)
  if (ls.length > 1 && /\?["”'’)]*$/.test(ls.at(-1)!.raw)) ls = ls.slice(0, -1)
  return ls
}
const same = (l: Line, w: string) => l.raw === w || l.bare === w

/**
 * Were exactly these message bubbles put in front of him, as a message, in `turn` (what the session said
 * between his previous message and his yes)?
 *  - each message is the whole of one bubble (a line for Maya in its own bubble), or
 *  - the messages are, in order, all the lines of one bubble (two short lines for Leni in one bubble), or
 *  - his yes picked a number and the message is that numbered line ("2" for "2. enjoy it lenu").
 * A line inside a longer answer, a quote of what someone wrote, part of a line: no.
 */
export function wasProposed(messages: string[], turn: { text: string }[], pick?: Pick, bare?: boolean): boolean {
  const want = messages.map(m => m.replace(/\r/g, '').split('\n').map(tidy).filter(Boolean))
  if (!want.length || want.some(w => !w.length)) return false
  if (typeof pick === 'number') {
    if (want.length !== 1 || want[0]!.length !== 1) return false
    return turn.some(b => linesOf(b.text).some(l => l.n === pick && same(l, want[0]![0]!)))
  }
  if (bare || pick === 'all') return false
  const bubbles = turn.map(b => proposal(b.text))
  const whole = (lines: string[]) => bubbles.some(b => b.length === lines.length && b.every((l, i) => same(l, lines[i]!)))
  if (want.every(w => whole(w))) return true
  return want.every(w => w.length === 1) && whole(want.map(w => w[0]!))
}

/** Does anything in these texts name this chat? (A word of its saved name, as a whole word.) */
export function namedIn(chatName: string, context: string[]): boolean {
  const words = normalize(chatName).split(' ').filter(w => w.length >= 3 && !NAME_NOISE.has(w))
  if (!words.length) return false
  const seen = new Set<string>()
  for (const c of context) for (const w of normalize(c).split(' ')) { seen.add(w); if (w.endsWith('s')) seen.add(w.slice(0, -1)) }
  return words.some(w => seen.has(w))
}

export type ClaimNew = { ok: true } | { ok: false; why: string }
export type ClaimEvidence = {
  /** what the session said between his previous message and his yes */
  turn: { text: string }[]
  /** his own words around it: the message(s) that asked, and the yes itself */
  ask: string[]
  /** chats the session read in that same stretch */
  readThisTurn: Set<string>
  /** a send check for this very person with exactly these words was waiting when he answered: he saw them as a real check */
  sameWasWaiting: boolean
  /** exactly these words already went (or are set to go) to this person in the last day */
  alreadyGoing: boolean
  /** ms; when the words are set to go (null = now) */
  sendAt?: number | null
}

/**
 * The session puts up words right after a yes of his that the bridge did not use by itself. If that yes
 * was plainly an answer to these very words, they are what he approved, and they go without a second ask.
 * Everything here is checked by the bridge against its own records of his chat:
 *  - the yes: from his phone, a plain yes from the closed list, his LATEST message, minutes old, used once,
 *    and not given while the session had a question open about something other than sending;
 *  - the words: put forward as a message in the session's turn he was answering (wasProposed);
 *  - the person: one one-to-one chat, named in that turn or in his own ask, or the only chat the session
 *    read in that turn; never a group, never several people;
 *  - not something that already went to that person.
 * The other road here: the very words of a check that was waiting, put up again because he gave a time.
 * Anything short of that gets the normal check ("To X: ... Say yes to send.").
 */
export function claimNew(items: DraftItem[], u: Unclaimed | null | undefined, now: number, e: ClaimEvidence): ClaimNew {
  if (!usable(u, now)) return { ok: false, why: 'no unused yes from him' }
  if (items.length !== 1 || items[0]!.kind !== 'text') return { ok: false, why: 'only one message to one person can go on a yes given earlier' }
  const t = items[0] as TextItem
  if (t.quote) return { ok: false, why: 'a quote-reply always gets its own check (he must see which message it answers)' }
  if (t.isGroup) return { ok: false, why: 'a group message always gets its own check' }
  if (e.alreadyGoing) return { ok: false, why: `exactly these words already went, or are set to go, to ${plain(t.name, 40)}` }
  if (e.sameWasWaiting) {
    // he saw these words for this person as a real check; only the time may differ from what was shown
    if (u.weak || (u.near && !u.retime)) return { ok: false, why: 'for the waiting check itself, point at it with send_check_again' }
    if (u.later && !e.sendAt) return { ok: false, why: 'he said when it should go: the same words go on his yes only with that send time' }
    return { ok: true }
  }
  if (u.weak || u.near || u.strength === 'ack') return { ok: false, why: 'his yes may have been about something else that was said' }
  if (!wasProposed(t.messages, e.turn, u.pick, u.bare)) return { ok: false, why: `these exact words were not put to him as a message just before his yes ("${plain(t.messages[0] ?? '', 50)}")` }
  // he swiped a message with his yes: the words must be in THAT message
  if (u.quotedText != null && !wasProposed(t.messages, [{ text: u.quotedText.replace(/^⚛️\s*/u, '') }], u.pick, u.bare)) return { ok: false, why: 'his yes was a swipe-reply to a different message' }
  const only = e.readThisTurn.size === 1 && e.readThisTurn.has(t.chatRef)
  if (!only && !namedIn(t.name, [...e.turn.map(b => b.text), ...e.ask])) return { ok: false, why: `nothing said just before his yes names ${plain(t.name, 40)}` }
  return { ok: true }
}

/** Approved, waiting for its time: called off (by him or by the session for him). Never touches anything else. */
export function cancelScheduled(store: Store, code: string): Draft | null {
  const d = store.getDraft(code)
  if (!d || d.status !== 'scheduled') return null
  return store.transition(code, 'scheduled', 'cancelled') ? { ...d, status: 'cancelled' } : null
}

/** One line per approved message waiting for its time (for the session; refs are for its tools, not for him). */
export function renderScheduled(drafts: Draft[], now: number): string {
  return drafts.map(d => {
    const texts = d.items.filter(i => i.kind === 'text') as TextItem[]
    const first = texts[0]?.messages[0] ?? ''
    return `ref ${d.code} ${sayWhen(d.sendAt ?? now, now)} | approved message to ${namesOf(d).join(', ')}${first ? ` | "${plain(first, 120)}"` : ''}`
  }).join('\n')
}

export type SendResult = {
  name: string; isGroup: boolean; kind: 'text' | 'react' | 'read' | 'file' | 'forward' | 'group' | 'manage' | 'action'; state: 'ok' | 'failed' | 'unknown'; emoji?: string; warning?: boolean; file?: string; why?: string
  /** an action only: what WhatsApp gave back to show him (a new invite link, a call link) */
  told?: string
  /**
   * group only: the people WhatsApp left out, who was asked for, how its first messages went (`went` of `total`; the
   * one after the last that went is the one that failed or may not have arrived), and why making it failed.
   * `went` and `total` also on several messages to one person that stopped part way.
   */
  missing?: string[]; members?: string[]; messages?: 'ok' | 'failed' | 'unknown' | 'none'; went?: number; total?: number; checked?: boolean; error?: string
  /** a group change only: which change, and per person what was done, not done (and why) or not answered */
  action?: ManageAction; text?: string; people?: string[]; done?: string[]; skipped?: { name: string; why: string }[]; unsure?: string[]
  /** people for whom it was so already (already an admin, already in it): not a failure */
  already?: { name: string; why: string }[]
}
export type SendReport = { code: string; ok: number; failed: number; results: SendResult[] }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/**
 * Sends an approved check once. Never retries: a failed or unknown send is reported, not repeated.
 * `gapMs`: pause between two bubbles to the same person, so each has its own second and they cannot swap
 * places on the other side (26 Nov 2026: two lines sent in the same second showed in the wrong order).
 */
export async function executeDraft(store: Store, d: Draft, sender: Sender, gapMs = 0): Promise<SendReport> {
  if (store.getDraft(d.code)?.status !== 'sending') throw new DraftError(`Send check ${d.code} is not approved for sending`)
  let ok = 0
  let failed = 0
  const results: SendResult[] = []
  for (const [idx, item] of d.items.entries()) {
    const base = { name: item.name, isGroup: item.isGroup }
    if (item.kind === 'group') {
      const r = await makeGroup(store, d.code, idx, item, sender, gapMs, d.createdAt - 24 * 3600_000)
      r.state === 'ok' && !r.missing?.length && (r.messages === 'ok' || r.messages === 'none') ? ok++ : failed++
      results.push(r)
      continue
    }
    if (item.kind === 'action') {
      const head = item.line.split('\n')[0]!
      try {
        if (!sender.doAction) throw new Error('this WhatsApp connection does not do that')
        const out = await sender.doAction(item)
        store.addReceipt(d.code, idx, 0, 'sent', out.id ?? null, null)
        ok++
        results.push({ ...base, kind: 'action', state: 'ok', text: head, ...(out.told ? { told: out.told } : {}) })
      } catch (e) {
        // only a clear no from WhatsApp is "not done"; no answer may still have done it
        const unknown = (e as Error)?.name === 'SendTimeout' || (e as any)?.maybeDone === true || (/timed? ?out/i.test(String((e as Error)?.message)) && !(e as any)?.isBoom)
        const error = errText(e)
        store.addReceipt(d.code, idx, 0, unknown ? 'unknown' : 'failed', null, error)
        failed++
        results.push({ ...base, kind: 'action', state: unknown ? 'unknown' : 'failed', text: head, ...(unknown ? {} : { error }) })
      }
      continue
    }
    if (item.kind === 'manage') {
      const r = await changeGroup(store, d.code, idx, item, sender)
      r.state === 'ok' && !r.skipped?.length && !r.unsure?.length ? ok++ : failed++
      results.push(r)
      continue
    }
    if (item.kind === 'text') {
      let state: SendResult['state'] = 'ok'
      let stopped: number | null = null
      for (const [part, text] of item.messages.entries()) {
        try {
          if (part > 0 && gapMs > 0) await sleep(gapMs)
          const id = await sender.sendText(item.jid, text, part === 0 && item.quote ? { key: item.quote.key, text: item.quote.text } : undefined, item.mentions, part === 0 && !!item.mentionAll)
          store.addReceipt(d.code, idx, part, id ? 'sent' : 'unknown', id, null)
          if (!id) state = 'unknown'
        } catch (e) {
          // A timed-out send may still have arrived: "unknown", never "failed", never retried.
          const unknown = (e as Error)?.name === 'SendTimeout'
          store.addReceipt(d.code, idx, part, unknown ? 'unknown' : 'failed', null, errText(e))
          state = unknown ? 'unknown' : 'failed'
          // Stop this person's burst so later messages don't arrive without the earlier ones.
          for (let p = part + 1; p < item.messages.length; p++) store.addReceipt(d.code, idx, p, 'not_attempted', null, null)
          stopped = part
          break
        }
      }
      state === 'ok' ? ok++ : failed++
      results.push({ ...base, kind: 'text', state, ...(stopped != null && item.messages.length > 1 ? { went: stopped, total: item.messages.length } : {}) })
    } else if (item.kind === 'file' || item.kind === 'forward') {
      try {
        if (idx > 0 && gapMs > 0 && d.items[idx - 1]!.chatRef === item.chatRef) await sleep(gapMs) // after a message to the same person: keep the order
        let id: string | null
        if (item.kind === 'file') id = await sender.sendFile!(item.jid, item.file, item.caption)
        else if (item.file) id = await sender.sendFile!(item.jid, item.file, undefined, true)
        else id = await sender.forward!(item.jid, item.key, item.text ?? '')
        store.addReceipt(d.code, idx, 0, id ? 'sent' : 'unknown', id, null)
        id ? ok++ : failed++
        results.push({ ...base, kind: item.kind, state: id ? 'ok' : 'unknown', ...(item.kind === 'file' || item.file ? { file: (item.kind === 'file' ? item.file : item.file!).name } : {}) })
      } catch (e) {
        const unknown = (e as Error)?.name === 'SendTimeout'
        const why = errText(e)
        store.addReceipt(d.code, idx, 0, unknown ? 'unknown' : 'failed', null, why)
        failed++
        results.push({ ...base, kind: item.kind, state: unknown ? 'unknown' : 'failed', ...(e instanceof DraftError ? { why } : {}) })
      }
    } else if (item.kind === 'read') {
      try {
        const warning = await sender.markRead(item.jid, item.keys, item.lastTs, item.chatRef)
        store.addReceipt(d.code, idx, 0, 'read', null, warning ? warning.slice(0, 200) : null)
        ok++
        results.push({ ...base, kind: 'read', state: 'ok', ...(warning ? { warning: true } : {}) })
      } catch (e) {
        const unknown = (e as Error)?.name === 'SendTimeout'
        store.addReceipt(d.code, idx, 0, unknown ? 'unknown' : 'failed', null, errText(e))
        failed++
        results.push({ ...base, kind: 'read', state: unknown ? 'unknown' : 'failed' })
      }
    } else {
      try {
        const id = await sender.react(item.key, item.emoji)
        store.addReceipt(d.code, idx, 0, 'sent', id, null)
        ok++
        results.push({ ...base, kind: 'react', state: 'ok', emoji: item.emoji })
      } catch (e) {
        const unknown = (e as Error)?.name === 'SendTimeout'
        store.addReceipt(d.code, idx, 0, unknown ? 'unknown' : 'failed', null, errText(e))
        failed++
        results.push({ ...base, kind: 'react', state: unknown ? 'unknown' : 'failed', emoji: item.emoji })
      }
    }
  }
  store.transition(d.code, 'sending', failed ? 'partial' : 'sent')
  return { code: d.code, ok, failed, results }
}

/**
 * One change to a group, exactly the one he was shown, never retried. A clear no = 'failed'; no clear answer =
 * 'unknown' (it may have been done). Per person: done, not done (WhatsApp's reason), or not answered.
 */
async function changeGroup(store: Store, code: string, idx: number, m: ManageItem, sender: Sender): Promise<SendResult> {
  const base = { name: m.name, isGroup: true, kind: 'manage' as const, action: m.action, ...(m.text != null ? { text: m.text } : {}), people: (m.people ?? []).map(p => p.name) }
  try {
    if (!sender.manageGroup) throw new Error('changing groups is not supported by this WhatsApp connection')
    const o = await sender.manageGroup(m)
    const not = [...o.skipped.map(x => `${x.name}: ${x.why}`), ...o.unsure.map(n => `${n}: no answer`)]
    store.addReceipt(code, idx, 0, 'sent', null, not.length ? `not done: ${not.join('; ')}`.slice(0, 200) : null)
    return { ...base, state: 'ok', done: o.done, skipped: o.skipped, unsure: o.unsure, already: o.already ?? [] }
  } catch (e) {
    const unknown = (e as Error)?.name === 'SendTimeout' || (e as any)?.maybeDone === true
    const error = errText(e)
    store.addReceipt(code, idx, 0, unknown ? 'unknown' : 'failed', null, error)
    return { ...base, state: unknown ? 'unknown' : 'failed', ...(unknown ? {} : { error }) }
  }
}

/** What he reads after a change to a group: what was done, then anyone it was not done for and why. */
function manageReport(x: SendResult): string[] {
  const g = plain(x.name, MAX_GROUP_NAME)
  const n = (xs: string[]) => xs.map(personName).join(', ')
  const asked: ManageItem = { kind: 'manage', to: '', chatRef: '', jid: '', name: x.name, isGroup: true, action: x.action!, people: (x.people ?? []).map(name => ({ name, chatRef: '', jid: '' })), ...(x.text != null ? { text: x.text } : {}) }
  const w = manageWords(asked)
  const what = `${w.head.replace(/:$/, '')}${w.rest ? `: ${w.rest}` : x.action === 'subject' ? `: ${plain(x.text ?? '', MAX_GROUP_NAME)}` : ''}`
  if (x.state === 'failed') return [`✗ NOT done: ${what}${x.error ? ` (${plain(x.error.replace(/[<>]/g, ''), 120)})` : ''}. I won't retry on my own.`]
  if (x.state === 'unknown') return [`? Not sure this went through: ${what}. WhatsApp did not answer clearly; look in the group before asking again.`]
  const done = x.done ?? []
  const lines: string[] = []
  const one = done.length === 1
  switch (x.action) {
    case 'promote': if (done.length) lines.push(`Made ${n(done)} ${one ? 'an admin' : 'admins'} in ${g} ✓`); break
    case 'demote': if (done.length) lines.push(`${n(done)} ${one ? 'is no longer an admin' : 'are no longer admins'} in ${g} ✓`); break
    case 'add': if (done.length) lines.push(`Added ${n(done)} to ${g} ✓`); break
    case 'remove': if (done.length) lines.push(`Removed ${n(done)} from ${g} ✓`); break
    case 'subject': lines.push(`Renamed ${g} ✓ New name:\n${quote(x.text ?? '')}`); break
    case 'description': lines.push(x.text ? `Changed the description of ${g} ✓` : `Cleared the description of ${g} ✓`); break
    case 'leave': lines.push(`Left the group ${g} ✓`); break
  }
  const notDone: Record<string, string> = { promote: 'Not made admin', demote: 'Admin not removed', add: 'Not added', remove: 'Not removed' }
  if (!lines.length && !x.unsure?.length) lines.push(`Nothing changed in ${g}.`)
  for (const a of x.already ?? []) lines.push(`• ${personName(a.name)}: ${plain(a.why, 140)}`)
  for (const s of x.skipped ?? []) lines.push(`✗ ${notDone[x.action!] ?? 'Not done'}: ${personName(s.name)} (${plain(s.why, 160)})`)
  if (x.unsure?.length) lines.push(`? Not sure about ${n(x.unsure)}: WhatsApp did not answer for ${x.unsure.length === 1 ? 'them' : 'them all'}. Look in the group's info.`)
  return lines
}

/**
 * Makes the group (receipt part 0, its id = the new group's jid), then sends the first messages into it (parts 1..n).
 * Never retried. If WhatsApp did not answer clearly whether it was made, nothing is sent into it: a second try could
 * make a second group.
 */
async function makeGroup(store: Store, code: string, idx: number, g: GroupItem, sender: Sender, gapMs: number, since: number): Promise<SendResult> {
  const base = { name: g.name, isGroup: true, kind: 'group' as const, members: g.members.map(m => m.name), total: g.messages.length }
  const skipMessages = () => g.messages.forEach((_, p) => store.addReceipt(code, idx, p + 1, 'not_attempted', null, null))
  // The same group from another check (his WhatsApp and a Claude chat both said yes): never a second one.
  if (store.groupAlreadyMade(g.chatRef, since, code)) {
    const error = 'a group with this name was already made from another check'
    store.addReceipt(code, idx, 0, 'failed', null, error)
    skipMessages()
    return { ...base, state: 'failed', messages: g.messages.length ? 'failed' : 'none', error, went: 0 }
  }
  let made: { jid: string; missing: string[]; checked: boolean }
  try {
    if (!sender.createGroup) throw new Error('making groups is not supported by this WhatsApp connection')
    made = await sender.createGroup(g.name, g.members.map(m => m.jid))
    if (!made?.jid) throw Object.assign(new Error('WhatsApp did not say which group it made'), { maybeDone: true })
  } catch (e) {
    // Only a clear no from WhatsApp means there is no group. Anything else (no answer, the link dropped) may have made it.
    const unknown = (e as Error)?.name === 'SendTimeout' || (e as any)?.maybeDone === true
    const error = errText(e)
    store.addReceipt(code, idx, 0, unknown ? 'unknown' : 'failed', null, error)
    skipMessages()
    return { ...base, state: unknown ? 'unknown' : 'failed', messages: g.messages.length ? 'failed' : 'none', went: 0, ...(unknown ? {} : { error }) }
  }
  const missing = g.members.filter(m => made.missing.includes(m.jid)).map(m => m.name)
  store.addReceipt(code, idx, 0, 'sent', made.jid, missing.length ? `not added: ${missing.join(', ')}`.slice(0, 200) : null)
  let messages: SendResult['messages'] = g.messages.length ? 'ok' : 'none'
  let went = 0
  for (const [part, text] of g.messages.entries()) {
    try {
      if (gapMs > 0) await sleep(part === 0 ? Math.max(gapMs, 1000) : gapMs) // the new group settles on his phones first
      const id = await sender.sendText(made.jid, text)
      store.addReceipt(code, idx, part + 1, id ? 'sent' : 'unknown', id, null)
      if (!id) { messages = 'unknown'; for (let p = part + 1; p < g.messages.length; p++) store.addReceipt(code, idx, p + 1, 'not_attempted', null, null); break }
      went++
    } catch (e) {
      const unknown = (e as Error)?.name === 'SendTimeout'
      store.addReceipt(code, idx, part + 1, unknown ? 'unknown' : 'failed', null, errText(e))
      messages = unknown ? 'unknown' : 'failed'
      for (let p = part + 1; p < g.messages.length; p++) store.addReceipt(code, idx, p + 1, 'not_attempted', null, null)
      break
    }
  }
  return { ...base, state: 'ok', missing, messages, went, checked: made.checked }
}

/** What he reads after a new group: one line when it all went, else what did not, and that nothing is retried. */
function groupReport(x: SendResult): string {
  const name = plain(x.name, MAX_GROUP_NAME)
  const total = x.total ?? 0
  const sent = x.messages === 'ok' ? (total > 1 ? ` and sent the first ${total} messages` : ' and sent the first message') : ''
  if (x.state === 'failed') return `${SEND_MARK} NOT made: the group ${name}${x.error ? ` (${plain(x.error.replace(/[<>]/g, ''), 120)})` : ''}. Nothing was sent. I won't retry on my own.`
  if (x.state === 'unknown') return `${SEND_MARK} Not sure the group ${name} was made: WhatsApp did not answer clearly. Look in your WhatsApp before asking again. Nothing was sent in it.`
  const lines = [`${SEND_MARK} Made the group ${name} with ${list(x.members ?? [])}${sent} ✓`]
  if (x.missing?.length) lines[0] = `${SEND_MARK} Made the group ${name}${sent}, but ${list(x.missing)} ${x.missing.length === 1 ? 'is' : 'are'} not in it: WhatsApp did not let me add them (usually their privacy settings). An invite link from the group's info would reach them.`
  else if (x.checked === false) lines[0] = `${SEND_MARK} Made the group ${name}${sent} ✓ I asked for ${list(x.members ?? [])} but could not read back who got in: have a look in your WhatsApp.`
  const which = total > 1 ? `Message ${(x.went ?? 0) + 1} of ${total}` : 'The first message'
  const before = (x.went ?? 0) > 0 ? ' (the ones before it went)' : ''
  if (x.messages === 'failed') lines.push(`✗ ${which} was NOT sent${before}. I won't retry on my own.`)
  if (x.messages === 'unknown') lines.push(`? Not sure ${total > 1 ? `message ${(x.went ?? 0) + 1} of ${total}` : 'the first message'} arrived${before}. I won't retry on my own.`)
  return lines.join('\n')
}

/**
 * Several messages to one person that stopped part way: what went and what didn't, so nobody sends the first ones
 * again. Null when there is nothing to add to "NOT sent" or "not sure".
 */
function partWay(x: SendResult, who: (x: SendResult) => string): string | null {
  if (x.kind !== 'text' || x.went == null || !x.total) return null
  const last = x.went + 1 === x.total
  if (x.state === 'failed') return x.went ? `✗ only ${x.went} of ${x.total} messages went to ${who(x)}; ${last ? 'the last one' : 'the rest'} did NOT go` : null
  return `? ${x.went ? `${x.went} of ${x.total} messages went to` : 'not sure about'} ${who(x)}${x.went ? ', and' : ':'} message ${x.went + 1} may have arrived${last ? '' : '; the rest did NOT go'}`
}

/**
 * The one line he gets when it has gone. `setFor`: it was approved earlier for this time.
 * `words`: it went on a yes he gave before it was put up as a check, so this line is where he sees who and what.
 */
export function renderReport(r: SendReport, setFor?: string, words?: string[]): string {
  const g = r.results.find(x => x.kind === 'group')
  if (g) return groupReport(g)
  const acts = r.results.filter(x => x.kind === 'action')
  if (acts.length) {
    const line = (x: SendResult) => (x.state === 'ok' ? `✓ ${x.text}${x.told ? `\n${x.told}` : ''}`
      : x.state === 'unknown' ? `? Not sure this was done: ${x.text}. WhatsApp did not answer clearly; look before asking again.`
        : `✗ NOT done: ${x.text}${x.error ? ` (${plain(x.error.replace(/[<>]/g, ''), 120)})` : ''}. I won't retry on my own.`)
    const others = r.results.filter(x => x.kind !== 'action')
    if (!others.length) {
      const one = acts.length === 1 && acts[0]!.state === 'ok'
      return `${SEND_MARK} ${one ? `Done ✓ ${acts[0]!.text}${acts[0]!.told ? `\n${acts[0]!.told}` : ''}` : acts.map(line).join('\n')}`
    }
    return `${renderReport({ ...r, results: others, failed: others.filter(x => x.state !== 'ok').length }, setFor, words)}\n${acts.map(line).join('\n')}`
  }
  const manages = r.results.filter(x => x.kind === 'manage')
  if (manages.length) {
    const lines = manages.flatMap(manageReport)
    const others = r.results.filter(x => x.kind !== 'manage')
    if (!others.length) return `${SEND_MARK} ${lines.join('\n')}`
    return `${renderReport({ ...r, results: others, failed: others.filter(x => x.state !== 'ok').length }, setFor, words)}\n${lines.join('\n')}`
  }
  if (words?.length && !r.failed) return `${SEND_MARK} Sent to ${list(r.results.map(who))} ✓\n${bubbles(words)}`
  const what = (x: SendResult) => (x.kind === 'text' ? `sent to ${who(x)}` : x.kind === 'react' ? `${x.emoji ?? 'reaction'} for ${who(x)}`
    : x.kind === 'file' ? `📎 ${plain(x.file ?? 'file', 60)} sent to ${who(x)}` : x.kind === 'forward' ? `forwarded to ${who(x)}` : `marked read: ${who(x)}`)
    + (x.why ? ` (${x.why})` : '')
  const all = (k: SendResult['kind']) => r.results.every(x => x.kind === k)
  if (!r.failed) {
    const tail = setFor ? ` (the one you approved for ${setFor})` : ''
    if (all('text')) return `${SEND_MARK} Sent to ${list(r.results.map(who))} ✓${tail}`
    if (all('file')) return `${SEND_MARK} Sent to ${list(r.results.map(who))} ✓${tail}\n${r.results.map(x => `📎 ${plain(x.file ?? 'file', 60)}`).join('\n')}`
    if (all('forward')) return `${SEND_MARK} Forwarded to ${list(r.results.map(who))} ✓${tail}`
    if (all('read')) {
      const unsure = r.results.filter(x => x.warning).map(who)
      return `${SEND_MARK} Marked read ✓: ${list(r.results.map(who))}${unsure.length ? `\n(${list(unsure)} may still show unread on your phone: newer messages came in.)` : ''}`
    }
    return `${SEND_MARK} Done ✓${tail}\n${r.results.map(x => `✓ ${what(x)}`).join('\n')}`
  }
  const bad = r.results.filter(x => x.state !== 'ok')
  const good = r.results.filter(x => x.state === 'ok')
  const lines = [
    ...bad.map(x => partWay(x, who) ?? (x.state === 'unknown' ? `? not sure about ${who(x)} (it may have arrived)` : `✗ NOT ${what(x)}`)),
    ...(good.length <= 8 ? good.map(x => `✓ ${what(x)}`) : [`✓ ${good.length} others went fine`]),
  ]
  return `${SEND_MARK} Not everything went. I won't retry on my own.\n${lines.join('\n')}`
}
