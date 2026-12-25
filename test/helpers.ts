import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Bridge, type BridgeDeps, type SockLike } from '../src/bridge.ts'
import { History } from '../src/lib/history.ts'
import type { Picker } from '../src/lib/reactpick.ts'

export const ME_PHONE = '15550100001'
export const ME_LID = '5550100999'
export const SELF_JID = `${ME_PHONE}@s.whatsapp.net`
export const SELF_LID_JID = `${ME_LID}@lid`
export const APPLE = 978307200

// Every folder tmp() makes is removed when this test process ends, and folders a killed run left behind are swept
// once they are a day old. Without this, test runs left ~190,000 folders (29 GB) in the Mac's temp folder in 5 days.
const made: string[] = []
function remove(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }) } catch {
    unlock(dir) // some tests take away a folder's permissions to play a Mac that says no
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}
function unlock(path: string): void {
  try {
    if (!lstatSync(path).isDirectory()) return
    chmodSync(path, 0o700)
    for (const name of readdirSync(path)) unlock(join(path, name))
  } catch {}
}
process.on('exit', () => {
  let names: string[] = []
  try { names = readdirSync(tmpdir()) } catch {}
  for (const dir of made) {
    remove(dir)
    // and folders a test made beside it (e.g. `${dir}-media-lookalike`)
    for (const name of names) if (name.startsWith(basename(dir) + '-')) remove(join(tmpdir(), name))
  }
})
try {
  const dayAgo = Date.now() - 86_400_000
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith('cwa-')) continue
    const dir = join(tmpdir(), name)
    try { if (statSync(dir).mtimeMs < dayAgo) remove(dir) } catch {}
  }
} catch {}

export function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cwa-'))
  made.push(dir)
  return dir
}

export function selfMsg(id: string, text: string, opts: { ts?: number; jid?: string; fromMe?: boolean; quotedId?: string; quotedText?: string; forwarded?: boolean; message?: any } = {}) {
  const ctx: any = {}
  if (opts.quotedId) { ctx.stanzaId = opts.quotedId; ctx.quotedMessage = { conversation: opts.quotedText ?? 'earlier' } }
  if (opts.forwarded) ctx.isForwarded = true
  const message = opts.message ?? (Object.keys(ctx).length
    ? { extendedTextMessage: { text, contextInfo: ctx } }
    : { conversation: text })
  return {
    key: { remoteJid: opts.jid ?? SELF_LID_JID, fromMe: opts.fromMe ?? true, id },
    messageTimestamp: opts.ts ?? Math.floor(Date.now() / 1000),
    message,
  }
}

export class FakeSock implements SockLike {
  user = { id: `${ME_PHONE}:7@s.whatsapp.net`, lid: `${ME_LID}:7@lid` }
  handlers: Record<string, ((a: any) => void)[]> = {}
  sent: { jid: string; content: any; opts?: any; id: string }[] = []
  presence: string[] = []
  failFor = new Set<string>()
  /** sends of exactly this text fail */
  failOnText = new Set<string>()
  inFlight = 0
  maxInFlight = 0
  delayMs = 0
  private n = 0
  ev = { on: (e: string, f: (a: any) => void) => { (this.handlers[e] ??= []).push(f) } }
  emit(e: string, a: any) { for (const f of this.handlers[e] ?? []) f(a) }
  /** the raw connection: Baileys emits 'CB:message' with each message stanza before it decodes it */
  rawHandlers: Record<string, ((n: any) => void)[]> = {}
  ws = { on: (e: string, f: (n: any) => void) => { (this.rawHandlers[e] ??= []).push(f) } }
  emitRaw(e: string, n: any) { for (const f of this.rawHandlers[e] ?? []) f(n) }
  async sendMessage(jid: string, content: any, opts?: any) {
    this.inFlight++
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight)
    try {
      if (this.delayMs) await new Promise(r => setTimeout(r, this.delayMs))
      if (this.failFor.has(jid) || this.failOnText.has(content?.text)) throw new Error('boom')
      const id = `OUT${++this.n}`
      this.sent.push({ jid, content, opts, id })
      return { key: { id, remoteJid: jid, fromMe: true } }
    } finally {
      this.inFlight--
    }
  }
  async sendPresenceUpdate(t: string, jid?: string) { this.presence.push(`${t}:${jid}`) }
  /** mark-read calls: read receipts and chat-level "read" syncs */
  reads: { keys: any[] }[] = []
  chatMods: { jid: string; mod: any }[] = []
  async readMessages(keys: any[]) { this.reads.push({ keys }) }
  async chatModify(mod: any, jid: string) { this.chatMods.push({ jid, mod }) }
  // ---- group intro: Baileys' group calls, the way WhatsApp answers them ----
  /** groups made: name, the jids asked for, the new group's jid */
  groups: { subject: string; participants: string[]; id: string }[] = []
  /** jids whose privacy settings don't let him add them (WhatsApp still answers "made") */
  cannotAdd = new Set<string>()
  /** private ids the link knows the phone number of */
  lidToPhone = new Map<string, string>()
  /** WhatsApp says no: Baileys throws a Boom carrying the error node's code as a number */
  groupRefused: number | null = null
  /** no answer and nothing made */
  groupHangs = false
  /** WhatsApp makes the group but the answer is lost: Baileys' query times out quietly and groupCreate throws a plain error */
  groupAnswerLost = false
  readBackFails = false
  /** the group's info lists these members (phone jid -> private id) by private id only, with no phone number */
  listedByLid = new Map<string, string>()
  /** phone numbers the link knows the private id of (group admin: groups often list people by private id only) */
  phoneToLid = new Map<string, string>()
  signalRepository = { lidMapping: {
    getPNForLID: async (lid: string) => this.lidToPhone.get(lid) ?? null,
    getLIDForPN: async (pn: string) => this.phoneToLid.get(pn) ?? null,
  } }
  async groupCreate(subject: string, participants: string[]) {
    if (this.groupHangs) await new Promise(() => {})
    if (this.groupRefused) throw Object.assign(new Error('not-authorized'), { isBoom: true, data: this.groupRefused })
    const id = `1203630000000000${90 + this.groups.length}@g.us`
    this.groups.push({ subject, participants, id })
    if (this.groupAnswerLost) throw Object.assign(new Error('Invalid group metadata response: missing <group> node'), { isBoom: true })
    // like WhatsApp: the create answer lists everyone asked for, even those it could not add
    return { id, participants: [{ id: SELF_JID }, ...participants.map(p => ({ id: p }))] }
  }
  async groupMetadata(id: string) {
    const known = this.groupInfo.get(id)
    if (known) {
      if (this.infoFails) throw new Error('item-not-found')
      return { id, subject: known.subject, desc: known.desc, restrict: known.restrict, memberAddMode: known.memberAddMode, joinApprovalMode: known.joinApprovalMode, participants: known.participants.map(p => ({ ...p })) }
    }
    if (this.readBackFails) throw new Error('item-not-found')
    const g = this.groups.find(x => x.id === id)!
    return { id, participants: [{ id: SELF_JID, admin: 'superadmin' }, ...g.participants.filter(p => !this.cannotAdd.has(p)).map(p => ({ id: this.listedByLid.get(p) ?? p, admin: null }))] }
  }
  // ---- group admin: groups that already exist, the way WhatsApp answers changes to them ----
  /** groups he is in, as WhatsApp lists them (participants with admin = 'admin' | 'superadmin' | null) */
  groupInfo = new Map<string, { subject: string; desc?: string; restrict?: boolean; memberAddMode?: boolean; joinApprovalMode?: boolean; participants: { id: string; phoneNumber?: string; lid?: string; admin?: string | null }[] }>()
  /** the group's info can't be read */
  infoFails = false
  /** every add / remove / promote / demote call, as made */
  participantCalls: { jid: string; participants: string[]; action: string }[] = []
  /** WhatsApp answers this code for this person (403 on add = their privacy settings) */
  participantRefused = new Map<string, string>()
  /** the change is made but the answer is lost (Baileys' query times out quietly) */
  participantAnswerLost = false
  /** a clear no for the whole call (an error node's code) */
  participantCallRefused: number | null = null
  /** WhatsApp answers for this person under another id (asked jid -> the id in the answer) */
  answerAs = new Map<string, string>()
  /** the call takes this long (its answer comes after the bridge stopped waiting; the change is made at the end) */
  participantDelayMs = 0
  /** renames, descriptions and leaves, as made */
  groupChanges: { jid: string; what: string; value?: string }[] = []
  /** a clear no to a rename, a description or a leave */
  changeRefused: number | null = null
  /** a rename, description or leave is made but the answer is lost */
  changeAnswerLost = false
  /** called right after a rename, description or leave is made (e.g. the group can't be read any more) */
  afterChange: (() => void) | null = null
  async groupParticipantsUpdate(jid: string, participants: string[], action: string) {
    this.participantCalls.push({ jid, participants, action })
    if (this.participantDelayMs) await new Promise(r => setTimeout(r, this.participantDelayMs))
    if (this.participantCallRefused) throw Object.assign(new Error('forbidden'), { isBoom: true, data: this.participantCallRefused })
    const known = this.groupInfo.get(jid)
    const meAdmin = !!known?.participants.some(x => x.id === SELF_JID && (x.admin === 'admin' || x.admin === 'superadmin'))
    const out = participants.map(p => {
      const st = this.participantRefused.get(p)
      if (st) return { status: st, jid: this.answerAs.get(p) ?? p }
      // a group that approves new members: an add by someone who is not an admin is a request ("200", nobody added yet)
      if (known?.joinApprovalMode && action === 'add' && !meAdmin) return { status: '200', jid: this.answerAs.get(p) ?? p }
      if (known) {
        const at = known.participants.findIndex(x => x.id === p)
        if (action === 'promote' && at >= 0) known.participants[at]!.admin = 'admin'
        if (action === 'demote' && at >= 0) known.participants[at]!.admin = null
        if (action === 'remove' && at >= 0) known.participants.splice(at, 1)
        if (action === 'add' && at < 0) known.participants.push({ id: p, admin: null })
      }
      return { status: '200', jid: this.answerAs.get(p) ?? p }
    })
    if (this.participantAnswerLost) throw Object.assign(new Error('Timed Out'), { isBoom: true })
    return out
  }
  private groupChange(jid: string, what: string, value: string | undefined, apply: () => void) {
    if (this.changeRefused) throw Object.assign(new Error('not-authorized'), { isBoom: true, data: this.changeRefused })
    this.groupChanges.push({ jid, what, ...(value !== undefined ? { value } : {}) })
    apply()
    this.afterChange?.()
    if (this.changeAnswerLost) throw Object.assign(new Error('Timed Out'), { isBoom: true })
  }
  async groupUpdateSubject(jid: string, subject: string) { this.groupChange(jid, 'subject', subject, () => { const g = this.groupInfo.get(jid); if (g) g.subject = subject }) }
  async groupUpdateDescription(jid: string, description?: string) { this.groupChange(jid, 'description', description, () => { const g = this.groupInfo.get(jid); if (g) g.desc = description }) }
  async groupLeave(jid: string) { this.groupChange(jid, 'leave', undefined, () => { const g = this.groupInfo.get(jid); if (g) g.participants = g.participants.filter(p => p.id !== SELF_JID) }) }
  /** the group's invite code (null = WhatsApp says he may not have it: not an admin) */
  inviteCode: string | null = 'AbCdEf123456'
  async groupInviteCode(jid: string) { if (!this.inviteCode) throw Object.assign(new Error('not-authorized'), { isBoom: true, data: 401 }); return this.groupInfo.has(jid) ? this.inviteCode : undefined }
  async groupFetchAllParticipating() {
    const now = Math.floor(Date.now() / 1000)
    return Object.fromEntries(this.groups.map(g => [g.id, { id: g.id, subject: g.subject, creation: now, owner: SELF_JID }]))
  }
  end() {}
  /** people saved by number (contact_add): every made-up number is "on WhatsApp" except these (phone jids) */
  notOnWhatsApp = new Set<string>()
  async onWhatsApp(...jids: string[]) { return jids.filter(j => !this.notOnWhatsApp.has(j)).map(j => ({ jid: j, exists: true })) }
  /** what reached people other than him */
  toOthers() { return this.sent.filter(s => s.jid !== SELF_JID && !s.content.react) }
  toSelf() { return this.sent.filter(s => s.jid === SELF_JID && s.content.text) }
}

/** A tiny ChatStorage.sqlite with WhatsApp Desktop's real column names. */
export function makeChatStorage(dir: string): string {
  const path = join(dir, 'ChatStorage.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZSESSIONTYPE INTEGER, ZREMOVED INTEGER, ZARCHIVED INTEGER,
      ZUNREADCOUNT INTEGER, ZLASTMESSAGEDATE TIMESTAMP, ZCONTACTJID VARCHAR, ZLASTMESSAGETEXT VARCHAR, ZPARTNERNAME VARCHAR, ZLASTMESSAGE INTEGER);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZISFROMME INTEGER, ZMESSAGETYPE INTEGER, ZCHATSESSION INTEGER,
      ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER, ZMESSAGEDATE TIMESTAMP, ZFROMJID VARCHAR, ZPUSHNAME VARCHAR, ZSTANZAID VARCHAR, ZTEXT VARCHAR);
    CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZCONTACTNAME VARCHAR, ZFIRSTNAME VARCHAR, ZMEMBERJID VARCHAR);
    CREATE TABLE ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID VARCHAR, ZPUSHNAME VARCHAR);
    CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH VARCHAR, ZTITLE VARCHAR,
      ZFILESIZE INTEGER, ZMEDIAURL VARCHAR, ZVCARDNAME VARCHAR, ZVCARDSTRING VARCHAR, ZMEDIAKEY BLOB, ZMETADATA BLOB);
  `)
  const now = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  chat.run(1, 0, 0, 0, 1, now - 60, '15550100002@s.whatsapp.net', 'Happy Diwali!!', 'Lena Ortiz', 3)
  chat.run(2, 0, 0, 0, 0, now - 7200, '777000111@lid', 'see you', 'Felix', 8)
  chat.run(3, 0, 0, 0, 0, now - 9000, '777000222@lid', 'hi', 'Felix', null) // same name twice
  chat.run(4, 1, 0, 0, 3, now - 300, '120363000000001@g.us', 'anyone used an ORM agency?', 'Book Club', 6)
  chat.run(5, 3, 0, 0, 0, now - 10, '1@status', 'status', 'Status', null) // excluded type
  chat.run(6, 0, 1, 0, 0, now - 10, '15550100009@s.whatsapp.net', 'x', 'Removed Person', null) // removed
  chat.run(7, 0, 0, 0, 0, now - 400000, '15550100003@s.whatsapp.net', 'old', 'Hugo', null)
  db.prepare('INSERT INTO ZWAGROUPMEMBER VALUES (?,?,?,?,?)').run(1, 4, 'Jonas', 'Jonas', '555000111@lid')
  db.prepare('INSERT INTO ZWAGROUPMEMBER VALUES (?,?,?,?,?)').run(2, 4, null, null, '555000222@lid')
  db.prepare('INSERT INTO ZWAPROFILEPUSHNAME VALUES (?,?,?)').run(1, '555000222@lid', 'Ines')
  db.prepare('INSERT INTO ZWAMEDIAITEM (Z_PK, ZMESSAGE, ZMEDIALOCALPATH, ZTITLE) VALUES (?,?,?,?)').run(1, 6, 'Media/doc.pdf', 'Invoice.pdf')
  const m = db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  m.run(1, 0, 0, 1, null, null, now - 100, '15550100002@s.whatsapp.net', null, 'IN-1', 'Happy Diwali to you and family')
  m.run(2, 1, 0, 1, null, null, now - 90, null, null, 'OUT-1', 'thank you!')
  m.run(3, 0, 0, 1, null, null, now - 60, '15550100002@s.whatsapp.net', null, 'IN-2', 'Happy Diwali!!')
  m.run(4, 0, 0, 4, 1, null, now - 400, '120363000000001@g.us', null, 'G-1', 'anyone used an ORM agency for reddit?')
  m.run(5, 0, 0, 4, 2, null, now - 300, '120363000000001@g.us', null, 'G-2', 'We used a review agency for ORM, recommend')
  m.run(6, 0, 8, 4, 2, 1, now - 200, '120363000000001@g.us', null, 'G-3', null)
  m.run(7, 0, 10, 4, null, null, now - 100, null, null, 'SYS-1', null)
  m.run(8, 0, 0, 2, null, null, now - 7200, '777000111@lid', null, 'R-1', 'see you')
  db.close()
  return path
}

/** A history with his own past intros in groups (made-up people), and the things that are not intros. */
export function chatStorageWithIntros(): string {
  const src = makeChatStorage(tmp())
  const db = new DatabaseSync(src)
  const now = Date.now() / 1000 - APPLE
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  const m = db.prepare('INSERT INTO ZWAMESSAGE VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  chat.run(40, 1, 0, 0, 0, now - 1000, '120363000000000401@g.us', 'x', 'Rhea <> Omar', null)
  chat.run(41, 1, 0, 0, 0, now - 2000, '120363000000000402@g.us', 'x', 'Tom / Priya', null)
  chat.run(42, 1, 0, 0, 0, now - 50, '120363000000000403@g.us', 'x', 'Saturday plans', null)
  chat.run(43, 0, 0, 0, 0, now - 40, '15550100060@s.whatsapp.net', 'x', 'Dana', null)
  chat.run(44, 1, 0, 0, 0, now - 30, '120363000000000404@g.us', 'x', 'Someone else made this', null)
  chat.run(45, 1, 0, 0, 0, now - 3000, '120363000000000405@g.us', 'x', 'Old one', null)
  chat.run(46, 1, 0, 0, 0, now - 20, '120363000000000406@g.us', 'x', 'Asking', null)
  chat.run(47, 1, 0, 0, 0, now - 10, '120363000000000407@g.us', 'x', 'Kai <> Lu', null)
  let pk = 500
  const row = (c: number, me: number, ago: number, text: string) => m.run(pk++, me, 0, c, null, null, now - ago, me ? null : 'x@lid', null, `I-${pk}`, text)
  row(40, 1, 1000, 'yo both! rhea meet omar, omar meet rhea')
  row(40, 1, 980, 'rhea runs growth at Pebble. @15550100099 over to you two 🙌') // his second message, 20 s later
  row(40, 1, 100, 'thanks folks') // much later: not part of it
  row(41, 1, 2000, 'Hey folks,\n\nVery happy to make this intro.\n\nTom, please meet Priya.')
  row(41, 1, 1900, 'Tom, please meet Priya again') // the same group again: one per group
  row(42, 1, 50, "let's meet at 5 near the gym") // a plan, not an intro
  row(43, 1, 40, 'Dana, please meet Sam') // a one-to-one chat: not a group
  row(44, 0, 30, 'Ivy, please meet Joe') // someone else's intro
  row(45, 1, 3000, 'Hey Gus, connecting you with Ana. Her number is +1 555 010 0123, mail ana@example.com')
  row(46, 1, 20, 'can someone make an intro to Stripe?') // asks for one
  row(47, 1, 10, 'Kai, please meet Lu') // sent by the assistant itself (its id is in the bridge's sent list)
  db.close()
  return src
}

export async function startBridge(opts: { history?: boolean | History; dir?: string; port?: number; now?: () => number; pickReaction?: Picker | null; deps?: Partial<BridgeDeps> } = {}) {
  const dir = opts.dir ?? tmp()
  const sock = new FakeSock()
  const history = opts.history === false ? null
    : opts.history instanceof History ? opts.history
      : new History({ source: makeChatStorage(tmp()), workDir: join(dir, 'hc'), maxAgeMs: 0 })
  const bridge = new Bridge({
    stateDir: dir, port: opts.port ?? 0, token: 'test-token', makeSocket: async () => sock, history,
    downloadMedia: async () => Buffer.from('fake-bytes'), transcribe: async () => 'kal ka plan confirm karo', reconnect: true,
    bubbleGapMs: 0, // no real pause between two bubbles to one person
    now: opts.now, pickReaction: opts.pickReaction, ...(opts.deps ?? {}),
  })
  await bridge.listen()
  await bridge.connect()
  sock.emit('connection.update', { connection: 'open' })
  const port = (bridge.server!.address() as any).port as number
  const base = `http://127.0.0.1:${port}`
  const http = async (method: string, path: string, body?: any, headers: Record<string, string> = {}) => {
    const r = await fetch(base + path, {
      method, body: body ? JSON.stringify(body) : undefined,
      // x-wa-channel 2 = a channel that knows send_check (pass { 'x-wa-channel': '1' } to play a session started before 26 Nov 2026)
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json', 'x-wa-channel': '2', ...headers },
    })
    return { status: r.status, body: await r.json() as any }
  }
  return { bridge, sock, dir, base, port, http }
}

export const tick = (ms = 0) => new Promise(r => setTimeout(r, ms))

/** Wait until cond() is true (history copies run in a child process now, so a fixed tick is too short). */
export async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await tick(20)
}

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
/** A zsh script in a real terminal of 80 columns (macOS's own expect), with everything it put on the screen. `press` is
 *  typed once `after` has shown. Nothing opens on this Mac's screen. */
export function onTerminal(script: string, env: NodeJS.ProcessEnv, o: { after?: RegExp; press?: string; rows?: number } = {}): { out: string; code: number | null } {
  const dir = tmp(), file = join(dir, 'script.zsh'), run = join(dir, 'run.exp')
  writeFileSync(file, script)
  const type = o.after ? `expect -re {${o.after.source.replace(/\[\\s\\S\]/g, '.')}}\nsend -- "${[...o.press!].map(c => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')}"\n` : ''
  writeFileSync(run, `set timeout 50\nset stty_init "rows ${o.rows ?? 50} columns 80"\nspawn -noecho /bin/zsh -f ${file}\n${type}expect {\n  timeout { exec kill -9 [exp_pid]; exit 124 }\n  eof\n}\nexit [lindex [wait] 3]\n`)
  const r = spawnSync('/usr/bin/expect', ['-f', run], { env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 1 << 26 })
  return { out: r.stdout, code: r.status }
}
