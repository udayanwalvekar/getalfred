// The bridge's own durable state (separate from WhatsApp's login files).
// - sent_ids: everything we sent, so our own messages are never read back as his
//   (an earlier bot kept this in memory only, so restarts re-read its own replies)
// - inbox: messages waiting for Claude, with a cursor so a restart loses nothing
// - drafts / receipts: send checks, i.e. messages to other people waiting for his yes (or approved,
//   waiting for their send time). The table keeps its old name so nothing stored is lost.
// - shown: what the session has put on his screen lately (replies and send checks), so a yes can be
//   tied to words he really saw

import { DatabaseSync } from 'node:sqlite'

type MsgKey = { remoteJid: string; id: string; fromMe: boolean; participant?: string }
/** a file as he saw it in the send check: it goes only if it is still the same file (size and time) when he says yes */
export type FileInfo = { path: string; name: string; size: number; mtimeMs: number
  /** where he knows it from (~/Documents/Trips), shown in the check; `path` is the bridge's own copy made when he was shown it */
  from?: string }
export type DraftItem =
  | { kind: 'text'; to: string; chatRef: string; jid: string; name: string; isGroup: boolean; messages: string[]
      /** the first bubble quote-replies this message of that chat */
      quote?: { ref: string; key: MsgKey; text: string; fromName: string } }
  | { kind: 'file'; to: string; chatRef: string; jid: string; name: string; isGroup: boolean; file: FileInfo; caption?: string }
  | { kind: 'forward'; to: string; chatRef: string; jid: string; name: string; isGroup: boolean
      /** the message forwarded: from which chat, its words (a text message) or its file (a photo, a document) */
      fromRef: string; fromName: string; key: MsgKey; text?: string; file?: FileInfo }
  | { kind: 'react'; to: string; chatRef: string; jid: string; name: string; isGroup: boolean
      emoji: string; messageRef: string; key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }
      quotedText: string }
  | { kind: 'read'; to: string; chatRef: string; jid: string; name: string; isGroup: boolean
      /** the unread incoming messages seen when the draft was made, newest first; only these get marked */
      keys: { remoteJid: string; id: string; fromMe: boolean; participant?: string }[]
      /** secs; timestamp of keys[0] (needed for the chat-level "read" sync) */
      lastTs: number }
  /**
   * Group intro: a new group he asked for ("make a group with Sam and Lena"), made on his yes with him as its admin,
   * then its first messages go into it. `chatRef` is "newgroup:<name>" (there is no chat yet) and `jid` is empty
   * until it exists.
   */
  | { kind: 'group'; to: string; chatRef: string; jid: string; name: string; isGroup: true
      /** the people to add, as resolved when the check was made (never him: he is in it as its maker) */
      members: { name: string; chatRef: string; jid: string }[]
      /** the first messages in the new group; may be empty */
      messages: string[]
      /** groups he already has with these people, when he asked for a new one anyway: his check says so */
      existing?: string[] }
  /**
   * Group admin (12 Dec 2026, ported from the owner's own assistant): one change to a group that already exists, done
   * on his yes. promote/demote/add/remove carry `people` (as resolved when he was shown the check); subject (rename)
   * and description carry `text` ('' clears the description); leave carries neither. What it did is read back from
   * WhatsApp's own answer, person by person.
   */
  | { kind: 'manage'; to: string; chatRef: string; jid: string; name: string; isGroup: true
      action: ManageAction
      people?: { name: string; chatRef: string; jid: string }[]
      text?: string }

export type ManageAction = 'promote' | 'demote' | 'add' | 'remove' | 'subject' | 'description' | 'leave'

/** 'scheduled' = he approved it and it waits for its send time (it never expires like an unanswered preview) */
export type DraftStatus = 'pending' | 'scheduled' | 'sending' | 'sent' | 'partial' | 'cancelled' | 'superseded' | 'expired'

export type Draft = {
  code: string
  status: DraftStatus
  createdAt: number // ms
  previewAt: number | null // ms, when it was last put in his chat
  /** ms, when it was first put in his chat (set by the store) */
  firstPreviewAt?: number | null
  previewMsgId: string | null
  approvedByMsgId: string | null
  items: DraftItem[]
  /** ms; when it goes out once approved (null/absent = right away) */
  sendAt?: number | null
  /**
   * Other wordings he can pick instead (same person). options[0] is the same as `items` until he picks;
   * his pick becomes `items` and options is cleared. null/absent = nothing to pick.
   */
  options?: DraftItem[][] | null
  /** one line from the session shown above the words (never sent to anyone) */
  note?: string | null
  /**
   * Where he sees it and says yes. null/absent = his WhatsApp chat. "terminal:<Claude Code session id>" =
   * that Claude Code chat only ("Message from your Claude"): the words show under the reply there, and his
   * next typed yes there sends them.
   */
  origin?: string | null
}

export type InboxRow = { seq: number; kind: string; payload: any; at: number }
export type SentKind = 'reply' | 'ack' | 'react' | 'notice' | 'other' | 'talk' | 'reminder'

/** A message of his that has not been handed to the thinker yet (it was mid-turn when the message came). */
export type HeldRow = { id: number; waId: string | null; kind: string; payload: any; at: number; route: string | null }

export class Store {
  db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sent_ids (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, wa_id TEXT UNIQUE, kind TEXT NOT NULL,
        payload TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS drafts (
        code TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL,
        preview_at INTEGER, preview_msg_id TEXT, approved_by_msg_id TEXT, items TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (
        code TEXT NOT NULL, idx INTEGER NOT NULL, part INTEGER NOT NULL, status TEXT NOT NULL,
        wa_msg_id TEXT, error TEXT, at INTEGER NOT NULL, PRIMARY KEY (code, idx, part));
      CREATE TABLE IF NOT EXISTS held (
        id INTEGER PRIMARY KEY AUTOINCREMENT, wa_id TEXT UNIQUE, payload TEXT NOT NULL, at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'held', route TEXT, kind TEXT NOT NULL DEFAULT 'message');
      CREATE TABLE IF NOT EXISTS shown (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL DEFAULT 'session', text TEXT NOT NULL);
    `)
    // What each sent id was (reply / react / notice / other). Rows from before this column are NULL.
    const cols = (this.db.prepare('PRAGMA table_info(sent_ids)').all() as any[]).map(c => c.name)
    if (!cols.includes('kind')) this.db.exec('ALTER TABLE sent_ids ADD COLUMN kind TEXT')
    const dcols = (this.db.prepare('PRAGMA table_info(drafts)').all() as any[]).map(c => c.name)
    if (!dcols.includes('send_at')) this.db.exec('ALTER TABLE drafts ADD COLUMN send_at INTEGER')
    if (!dcols.includes('options')) this.db.exec('ALTER TABLE drafts ADD COLUMN options TEXT')
    if (!dcols.includes('note')) this.db.exec('ALTER TABLE drafts ADD COLUMN note TEXT')
    if (!dcols.includes('first_preview_at')) this.db.exec('ALTER TABLE drafts ADD COLUMN first_preview_at INTEGER')
    if (!dcols.includes('origin')) this.db.exec('ALTER TABLE drafts ADD COLUMN origin TEXT')
    // A check put up from a Claude Code chat, shown under a reply there: when, and whether his next prompt has come since.
    // state: shown -> answered (his yes, being checked and sent) | passed (anything else he typed); result = the line for him
    this.db.exec("CREATE TABLE IF NOT EXISTS terminal_shown (code TEXT NOT NULL, session TEXT NOT NULL, at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'shown', result TEXT, reported INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(code, session))")
    // A prompt of his that passed the check over but opened with a yes (`message --earlier-yes` may use it, once): which
    // prompt, its words, the wording it picked, when, and where the chat's record ended when it came (his line is after it).
    const tcols = (this.db.prepare('PRAGMA table_info(terminal_shown)').all() as any[]).map(c => c.name)
    for (const [c, t] of [['yes_prompt_id', 'TEXT'], ['yes_prompt', 'TEXT'], ['yes_items', 'TEXT'], ['yes_at', 'INTEGER'], ['yes_from', 'INTEGER']]) {
      if (!tcols.includes(c!)) this.db.exec(`ALTER TABLE terminal_shown ADD COLUMN ${c} ${t}`)
    }
    this.db.exec('CREATE TABLE IF NOT EXISTS preview_msgs (msg_id TEXT PRIMARY KEY, code TEXT NOT NULL)')
  }

  getMeta(k: string): string | null {
    const r = this.db.prepare('SELECT v FROM meta WHERE k=?').get(k) as any
    return r ? r.v : null
  }
  setMeta(k: string, v: string): void {
    this.db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v)
  }

  /**
   * kind: 'reply' = Claude answered him (text, file, draft preview); 'ack' = Claude's own reaction to
   * his message (e.g. ✅); 'react' = the bridge's automatic reaction (👀 / Haiku's pick); 'notice' = the
   * bridge's own line (reports, "Was stuck, back now"); 'other' = to someone else.
   * 'talk' = the quick talker's line ("noted, right after this") or a progress line from the job board.
   * 'reply' and 'ack' count as handling his message (watchdog + rollover guard); 'talk' never does:
   * the thinker still owes him the real answer.
   */
  rememberSent(id: string, at = Date.now(), kind: SentKind = 'reply'): void {
    this.db.prepare('INSERT OR IGNORE INTO sent_ids(id,at,kind) VALUES(?,?,?)').run(id, at, kind)
  }
  wasSent(id: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM sent_ids WHERE id=?').get(id)
  }

  /** Returns the new seq, or null if this WhatsApp message was already queued. */
  enqueue(kind: string, payload: any, waId: string | null = null, at = Date.now()): number | null {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO inbox(wa_id,kind,payload,at) VALUES(?,?,?,?)')
      .run(waId, kind, JSON.stringify(payload), at)
    return r.changes ? Number(r.lastInsertRowid) : null
  }
  /** Has this WhatsApp message been seen before (queued or consumed as an approval)? */
  seen(waId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM inbox WHERE wa_id=?').get(waId)
      || !!this.db.prepare('SELECT 1 FROM held WHERE wa_id=?').get(waId)
  }

  // ---- held: his messages waiting for the thinker to be between turns ----
  /** Durable: a message is on disk before anything else happens to it. Null = already seen. */
  hold(payload: any, waId: string | null, at = Date.now(), kind = 'message'): number | null {
    if (waId != null && this.seen(waId)) return null
    const r = this.db.prepare('INSERT OR IGNORE INTO held(wa_id,payload,at,kind) VALUES(?,?,?,?)').run(waId, JSON.stringify(payload), at, kind)
    return r.changes ? Number(r.lastInsertRowid) : null
  }
  /** still waiting, oldest first */
  heldRows(): HeldRow[] {
    return (this.db.prepare("SELECT id,wa_id,kind,payload,at,route FROM held WHERE state='held' ORDER BY id").all() as any[])
      .map(r => ({ id: Number(r.id), waId: r.wa_id, kind: r.kind, payload: JSON.parse(r.payload), at: Number(r.at), route: r.route }))
  }
  setHeldRoute(id: number, route: string): void {
    this.db.prepare("UPDATE held SET route=? WHERE id=? AND state='held'").run(route, id)
  }
  /** Hand it to the thinker: one transaction, so it is never both held and queued, and never neither. */
  releaseHeld(id: number, extra: Record<string, unknown> = {}, now = Date.now()): number | null {
    const row = this.db.prepare("SELECT wa_id,kind,payload,at FROM held WHERE id=? AND state='held'").get(id) as any
    if (!row) return null
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const payload = { ...JSON.parse(row.payload), ...extra }
      const r = this.db.prepare('INSERT OR IGNORE INTO inbox(wa_id,kind,payload,at) VALUES(?,?,?,?)')
        // queued "now": the watchdog times an undelivered row from when it became deliverable, not from
        // when he typed it (a message held 4 min must not look like a channel that failed for 4 min)
        .run(row.wa_id, row.kind, JSON.stringify(payload), now)
      this.db.prepare("UPDATE held SET state='released' WHERE id=?").run(id)
      this.db.exec('COMMIT')
      return r.changes ? Number(r.lastInsertRowid) : null
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  /** The talker answered it (a "done?" or a repeat) or he said stop: it never becomes a turn of the thinker. */
  closeHeld(id: number, state: 'consumed' | 'dropped'): void {
    this.db.prepare("UPDATE held SET state=? WHERE id=? AND state='held'").run(state, id)
  }
  inboxAfter(seq: number, limit = 100): InboxRow[] {
    return (this.db.prepare('SELECT seq,kind,payload,at FROM inbox WHERE seq>? ORDER BY seq LIMIT ?').all(seq, limit) as any[])
      .map(r => ({ seq: Number(r.seq), kind: r.kind, payload: JSON.parse(r.payload), at: Number(r.at) }))
  }
  lastSeq(): number {
    const r = this.db.prepare('SELECT MAX(seq) AS s FROM inbox').get() as any
    return Number(r?.s ?? 0)
  }

  // ---- drafts ----
  insertDraft(d: Draft): void {
    this.db.prepare(
      'INSERT INTO drafts(code,status,created_at,preview_at,preview_msg_id,approved_by_msg_id,items,send_at,options,note,origin) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    ).run(d.code, d.status, d.createdAt, d.previewAt, d.previewMsgId, d.approvedByMsgId, JSON.stringify(d.items), d.sendAt ?? null,
      d.options?.length ? JSON.stringify(d.options) : null, d.note ?? null, d.origin ?? null)
  }
  getDraft(code: string): Draft | null {
    const r = this.db.prepare('SELECT * FROM drafts WHERE code=?').get(code) as any
    return r ? rowToDraft(r) : null
  }
  /** drafts left half-sent by a bridge that stopped mid-send */
  stuckSending(): Draft[] {
    return (this.db.prepare("SELECT * FROM drafts WHERE status='sending' ORDER BY created_at").all() as any[]).map(rowToDraft)
  }
  pendingDrafts(): Draft[] {
    return (this.db.prepare("SELECT * FROM drafts WHERE status='pending' ORDER BY created_at DESC").all() as any[]).map(rowToDraft)
  }
  /** approved, waiting for their send time; soonest first */
  scheduledDrafts(): Draft[] {
    return (this.db.prepare("SELECT * FROM drafts WHERE status='scheduled' ORDER BY send_at, created_at").all() as any[]).map(rowToDraft)
  }
  dueScheduled(now = Date.now()): Draft[] {
    return (this.db.prepare("SELECT * FROM drafts WHERE status='scheduled' AND send_at<=? ORDER BY send_at, created_at").all(now) as any[]).map(rowToDraft)
  }
  /** `first`: keep the time it was FIRST shown too (a yes only counts if it came after he could see it). */
  setPreview(code: string, at: number, msgId: string | null): void {
    this.db.prepare('UPDATE drafts SET preview_at=?, preview_msg_id=?, first_preview_at=COALESCE(first_preview_at, ?) WHERE code=?').run(at, msgId, at, code)
    if (msgId) this.db.prepare('INSERT OR IGNORE INTO preview_msgs(msg_id,code) VALUES(?,?)').run(msgId, code)
  }
  /** Atomic status change; returns false if the draft was not in `from`. */
  transition(code: string, from: DraftStatus, to: DraftStatus, approvedBy?: string): boolean {
    const r = approvedBy
      ? this.db.prepare('UPDATE drafts SET status=?, approved_by_msg_id=? WHERE code=? AND status=?').run(to, approvedBy, code, from)
      : this.db.prepare('UPDATE drafts SET status=? WHERE code=? AND status=?').run(to, code, from)
    return r.changes === 1
  }
  /** Every message that showed this send check (it can be shown again) points back to it. */
  draftForPreviewMsg(msgId: string): Draft | null {
    const r = (this.db.prepare('SELECT * FROM drafts WHERE preview_msg_id=?').get(msgId)
      ?? this.db.prepare('SELECT d.* FROM drafts d JOIN preview_msgs p ON p.code=d.code WHERE p.msg_id=?').get(msgId)) as any
    return r ? rowToDraft(r) : null
  }
  /** A long send check goes out as several messages: each of them can be swiped to answer it. */
  addPreviewMsg(code: string, msgId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO preview_msgs(msg_id,code) VALUES(?,?)').run(msgId, code)
  }
  /** What his message `msgId` approved and is going or gone in full (sending, sent, or waiting for its time; not one that failed in part or whole). */
  approvedBy(msgId: string): Draft[] {
    return (this.db.prepare("SELECT * FROM drafts WHERE approved_by_msg_id=? AND status IN ('sent','sending','scheduled')").all(msgId) as any[]).map(rowToDraft)
  }
  /** Did exactly these bubbles already go (or are they set to go) to this chat since `since`? */
  alreadyGoing(chatRef: string, messages: string[], since: number): boolean {
    const rows = this.db.prepare("SELECT items FROM drafts WHERE status IN ('sent','sending','scheduled','partial') AND created_at>=?").all(since) as any[]
    const want = JSON.stringify(messages)
    return rows.some(r => {
      try {
        const items = JSON.parse(r.items) as DraftItem[]
        return items.some(i => i.kind === 'text' && i.chatRef === chatRef && JSON.stringify(i.messages) === want)
      } catch { return false }
    })
  }
  /**
   * A group of this name may exist from a check since `since`: one yes, one group. Counts checks being sent or set for a
   * time, sent ones, and partial ones unless making the group itself clearly failed (WhatsApp said no: then there is none).
   * `except`: the check asking (it is 'sending' itself).
   */
  groupAlreadyMade(chatRef: string, since: number, except?: string): boolean {
    const rows = this.db.prepare("SELECT code,status,items FROM drafts WHERE status IN ('sent','sending','scheduled','partial') AND created_at>=?").all(since) as any[]
    return rows.some(r => {
      if (r.code === except) return false
      let idx = -1
      try { idx = (JSON.parse(r.items) as DraftItem[]).findIndex(i => i.kind === 'group' && i.chatRef === chatRef) } catch { return false }
      if (idx < 0) return false
      if (r.status !== 'partial') return true
      const made = this.db.prepare('SELECT status FROM receipts WHERE code=? AND idx=? AND part=0').get(r.code, idx) as any
      return made?.status !== 'failed'
    })
  }
  // ---- checks put up from a Claude Code chat (origin "terminal:<session>") ----
  /** checks put up from this Claude Code chat that still wait for his yes, newest first */
  terminalPending(session: string): Draft[] {
    return (this.db.prepare("SELECT * FROM drafts WHERE status='pending' AND origin=? ORDER BY created_at DESC").all(`terminal:${session}`) as any[]).map(rowToDraft)
  }
  /** the newest check put up from this Claude Code chat, whatever happened to it */
  terminalLatest(session: string): Draft | null {
    const r = this.db.prepare('SELECT * FROM drafts WHERE origin=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(`terminal:${session}`) as any
    return r ? rowToDraft(r) : null
  }
  /** checks from this Claude Code chat that he passed over (typed something else) since `since`: never put up again unasked */
  terminalPassed(session: string, since: number): Draft[] {
    return (this.db.prepare("SELECT d.* FROM drafts d JOIN terminal_shown t ON t.code=d.code AND t.session=? WHERE d.origin=? AND t.state='passed' AND d.created_at>=?").all(session, `terminal:${session}`, since) as any[]).map(rowToDraft)
  }
  terminalShown(code: string, session: string): { at: number; state: 'shown' | 'answered' | 'passed'; result: string | null; reported: boolean } | null {
    const r = this.db.prepare('SELECT at, state, result, reported FROM terminal_shown WHERE code=? AND session=?').get(code, session) as any
    return r ? { at: Number(r.at), state: r.state, result: r.result ?? null, reported: !!r.reported } : null
  }
  /**
   * Shown (again) under the reply that just ended in that Claude Code chat. Never again once he answered or
   * passed it over: then it has to be put up as a new check.
   */
  markTerminalShown(code: string, session: string, at: number): boolean {
    return this.db.prepare("INSERT INTO terminal_shown(code, session, at) VALUES(?,?,?) ON CONFLICT(code, session) DO UPDATE SET at=excluded.at WHERE state='shown'").run(code, session, at).changes === 1
  }
  /** his next prompt came: whatever it was, a later prompt is not an answer to these words */
  passTerminal(code: string, session: string): void {
    this.db.prepare("UPDATE terminal_shown SET state='passed' WHERE code=? AND session=? AND state='shown'").run(code, session)
  }
  /** his prompt passed it over but opened with a yes: keep which one, for `message --earlier-yes` (only on a passed row, only once) */
  setTerminalYes(code: string, session: string, y: { promptId: string; prompt: string; items: DraftItem[] | null; at: number; from: number }): void {
    this.db.prepare("UPDATE terminal_shown SET yes_prompt_id=?, yes_prompt=?, yes_items=?, yes_at=?, yes_from=? WHERE code=? AND session=? AND state='passed' AND yes_prompt_id IS NULL")
      .run(y.promptId, y.prompt, JSON.stringify(y.items), y.at, y.from, code, session)
  }
  terminalYes(code: string, session: string): { promptId: string; prompt: string; items: DraftItem[] | null; at: number; from: number } | null {
    const r = this.db.prepare('SELECT yes_prompt_id, yes_prompt, yes_items, yes_at, yes_from FROM terminal_shown WHERE code=? AND session=?').get(code, session) as any
    if (!r?.yes_prompt_id) return null
    let items: DraftItem[] | null = null
    try { items = JSON.parse(r.yes_items) } catch { return null }
    return { promptId: String(r.yes_prompt_id), prompt: String(r.yes_prompt ?? ''), items, at: Number(r.yes_at), from: Number(r.yes_from ?? 0) }
  }
  /** the very same message waiting or going anywhere else (his WhatsApp, another chat): one yes must not make two sends */
  sameWordsElsewhere(code: string, items: DraftItem[], since: number): boolean {
    const key = (ds: DraftItem[]) => JSON.stringify(ds.map(i => (i.kind === 'text' ? [i.chatRef, i.messages] : i.kind === 'group' ? [i.chatRef, i.members.map(m => m.chatRef), i.messages]
      : i.kind === 'manage' ? [i.chatRef, 'manage', i.action, (i.people ?? []).map(p => p.jid), i.text ?? null] : [i.chatRef, i.kind])))
    const want = key(items)
    const rows = this.db.prepare("SELECT code, items FROM drafts WHERE code<>? AND (status IN ('pending','scheduled','sending') OR (status IN ('sent','partial') AND created_at>=?))").all(code, since) as any[]
    return rows.some(r => { try { return key(JSON.parse(r.items)) === want } catch { return false } })
  }
  /** his yes: the bridge is checking it and sending */
  answerTerminal(code: string, session: string): void {
    this.db.prepare("UPDATE terminal_shown SET state='answered' WHERE code=? AND session=?").run(code, session)
  }
  /** the line he reads under the next reply ("Sent to Lena ✓", or why not) */
  setTerminalResult(code: string, session: string, text: string): void {
    this.db.prepare('UPDATE terminal_shown SET result=?, reported=0 WHERE code=? AND session=?').run(text, code, session)
  }
  markTerminalReported(code: string, session: string): void {
    this.db.prepare('UPDATE terminal_shown SET reported=1 WHERE code=? AND session=?').run(code, session)
  }

  /** He picked one of the options: that wording is now the whole message. */
  chooseOption(code: string, items: DraftItem[]): void {
    this.db.prepare('UPDATE drafts SET items=?, options=NULL WHERE code=?').run(JSON.stringify(items), code)
  }

  // ---- shown: the last lines of his chat, in full and on the bridge's own clock ----
  /** who: 'session' = a reply or a send check the session put on his screen; 'him' = his own words; 'talker' = a quick line */
  rememberShown(text: string, at = Date.now(), who: 'session' | 'him' | 'talker' = 'session'): void {
    const t = String(text ?? '').trim()
    if (!t) return
    this.db.prepare('INSERT INTO shown(at,who,text) VALUES(?,?,?)').run(at, who, t.slice(0, 8000))
    this.db.prepare('DELETE FROM shown WHERE id <= (SELECT MAX(id) FROM shown) - 400').run()
  }
  /** from `from` (inclusive) to `to` (exclusive), oldest first; `who` narrows it */
  shownBetween(from: number, to: number, who?: 'session' | 'him' | 'talker'): { at: number; who: string; text: string }[] {
    const rows = (who
      ? this.db.prepare('SELECT at,who,text FROM shown WHERE at>=? AND at<? AND who=? ORDER BY id').all(from, to, who)
      : this.db.prepare('SELECT at,who,text FROM shown WHERE at>=? AND at<? ORDER BY id').all(from, to)) as any[]
    return rows.map(r => ({ at: Number(r.at), who: r.who, text: r.text }))
  }
  codeExists(code: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM drafts WHERE code=?').get(code)
  }
  addReceipt(code: string, idx: number, part: number, status: string, waMsgId: string | null, error: string | null): void {
    this.db.prepare('INSERT OR REPLACE INTO receipts(code,idx,part,status,wa_msg_id,error,at) VALUES(?,?,?,?,?,?,?)')
      .run(code, idx, part, status, waMsgId, error, Date.now())
  }
  receipts(code: string): { idx: number; part: number; status: string; error: string | null }[] {
    return (this.db.prepare('SELECT idx,part,status,error FROM receipts WHERE code=? ORDER BY idx,part').all(code) as any[])
      .map(r => ({ idx: Number(r.idx), part: Number(r.part), status: r.status, error: r.error }))
  }

  prune(now = Date.now()): void {
    const month = 30 * 24 * 3600 * 1000
    this.db.prepare('DELETE FROM sent_ids WHERE at<?').run(now - month)
    this.db.prepare('DELETE FROM inbox WHERE at<?').run(now - month)
    this.db.prepare("DELETE FROM held WHERE at<? AND state!='held'").run(now - month)
    this.db.prepare('DELETE FROM shown WHERE at<?').run(now - 2 * 24 * 3600 * 1000)
  }

  close(): void {
    this.db.close()
  }
}

function rowToDraft(r: any): Draft {
  return {
    code: r.code,
    status: r.status,
    createdAt: Number(r.created_at),
    previewAt: r.preview_at == null ? null : Number(r.preview_at),
    previewMsgId: r.preview_msg_id,
    approvedByMsgId: r.approved_by_msg_id,
    items: JSON.parse(r.items),
    sendAt: r.send_at == null ? null : Number(r.send_at),
    options: r.options ? JSON.parse(r.options) : null,
    note: r.note ?? null,
    origin: r.origin ?? null,
    firstPreviewAt: r.first_preview_at == null ? (r.preview_at == null ? null : Number(r.preview_at)) : Number(r.first_preview_at),
  }
}
