// Talk for me (0.3.0): for a few minutes the owner names, the assistant replies to ONE person by itself.
// His words when he picked it as a launch: "talk for me for a few minutes".
//
// What makes it safe is that the bridge, not the model, holds every rule (the shape of the first user's Code Red):
//   - only HE starts it, by typing (or saying) "talk for me with Sam for 10 min" in his own chat; the session has no
//     way to start, move or extend a window;
//   - the name must match exactly one one-to-one chat, or nothing starts and he is asked; a group is refused;
//   - at most MAX_MINUTES; "stop" or "end talk for me" ends it at once;
//   - while it is on, only that person's messages reach the session, and only ones they wrote during the window;
//   - a reply goes only to that person, only while the window is open, only when they have written something that
//     has not been answered yet (one reply per message or burst of theirs), at most MAX_SENDS per window;
//   - every line that goes is shown to him right after it goes ("Said to Sam: …");
//   - a reply that carries a code, a long number, money or an email address is refused (a guard, not a wall: the
//     session's rules say never to agree to money, payments, OTPs, meetings or promises, and never to share private
//     information; when unsure it says it will get back to them and pings him).

import type { DatabaseSync } from 'node:sqlite'
import { normalize } from './approval.ts'

export const DEFAULT_MINUTES = 10
export const MAX_MINUTES = 60
export const MAX_SENDS = 10
/** one reply is at most this long: it is a chat line, not a letter */
export const MAX_REPLY_CHARS = 700

export type TalkWindow = {
  id: number; chatRef: string; jid: string; user: string; name: string
  startedAt: number; endsAt: number; endedAt: number | null; endReason: string | null; endTold: boolean
  sends: number; maxSends: number; owedSince: number | null; lastInAt: number | null
}

export type TalkCommand =
  /** defaulted = he gave no time: then only an exact saved name starts it, anything else is ordinary chat */
  | { kind: 'start'; who: string; minutes: number; defaulted: boolean }
  | { kind: 'end' }
  | { kind: 'status' }

export class TalkError extends Error {}

const UNIT = String.raw`(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)`
const toMinutes = (n: string, unit: string) => Number(n) * (/^h/.test(unit) ? 60 : 1)
// "talk for me" only ("reply for me to the email in 2 hours" is an ask for the session); voice notes hear "talk for mi"
const TFM = String.raw`talk(?:ing)? for (?:me|mi)`
const WITH = String.raw`(?:with|to)`

/** His own words in his own chat → a talk-for-me command, or null (then it is ordinary chat for the session). */
export function parseTalkCommand(text: string): TalkCommand | null {
  const n = normalize(String(text ?? '').replace(/\ban hour\b/gi, '1 hour')).replace(/ (now|please|pls|right now)$/, '').replace(/^(please|pls|can you|could you) /, '')
  if (!n) return null
  if (new RegExp(`^${TFM}(?: status)?$`).test(n) || /^(?:who are you|whos|who is) talking for me$/.test(n)) return { kind: 'status' }
  // ("turn off talk for me" is the settings switch: it ends a window too, and switches the part off)
  if (new RegExp(`^(?:end|stop|cancel|close|kill) ${TFM}(?: (?:with|for) .+)?$`).test(n)
    || new RegExp(`^${TFM} (?:off|end|stop|over|done)$`).test(n)) return { kind: 'end' }
  // "talk for me with Sam for 10 min", "talk to Sam for me for 10 min"
  const m = new RegExp(`^${TFM} ${WITH} (.+?)(?: for| plus)? (\\d{1,4}) ?${UNIT}$`).exec(n)
    ?? new RegExp(`^talk to (.+?) for me(?: for)? (\\d{1,4}) ?${UNIT}$`).exec(n)
  if (m) return { kind: 'start', who: m[1]!.trim(), minutes: toMinutes(m[2]!, m[3]!), defaulted: false }
  // "talk for me for 10 min with Sam"
  const r = new RegExp(`^${TFM} for (\\d{1,4}) ?${UNIT} ${WITH} (.+)$`).exec(n)
  if (r) return { kind: 'start', who: r[3]!.trim(), minutes: toMinutes(r[1]!, r[2]!), defaulted: false }
  const d = new RegExp(`^${TFM} ${WITH} ([\\p{L} ]{2,60})$`, 'u').exec(n) ?? /^talk to ([\p{L} ]{2,60}) for me$/u.exec(n)
  if (d) return { kind: 'start', who: d[1]!.trim(), minutes: DEFAULT_MINUTES, defaulted: true }
  return null
}

/**
 * Is this reply safe to go without his yes? Null = yes; otherwise what is wrong with it, in words for the session.
 * A guard on top of the session's rules, not instead of them: it catches the shapes that do harm in one line
 * (a code, an account or phone number, an amount of money, an email address), not every promise a model can word.
 */
export function replyProblem(text: string): string | null {
  const t = String(text ?? '').trim()
  if (!t) return 'the reply is empty'
  if (t.length > MAX_REPLY_CHARS) return `the reply is over ${MAX_REPLY_CHARS} characters; talk for me sends short chat lines`
  // dates and times are not codes ("2026-11-28", "18:30"); digits with spaces or dashes between them are one number
  // ("98765 43210", "4829-13"); a 4-digit number that is not a year can be a PIN or a short OTP
  const plain = t.replace(/\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}[:.]\d{2}\b/g, ' ')
  const digits = plain.replace(/(\d)[\s-]+(?=\d)/g, '$1')
  if (/\d{5,}/.test(digits)) return 'it has a long number in it (a code, a phone or an account number)'
  if (/\b(?!(?:19|20)\d\d\b)\d{4}\b/.test(plain)) return 'it has a 4-digit number in it (it could be a PIN or a code)'
  if (/\b(otp|one time password|password|passcode|cvv|verification code|pin (?:code|number)|(?:your|my|the) pin)\b/i.test(t)) return 'it is about a code or a password'
  if (/[₹$€£]\s?\d|\d\s?(?:₹|\$|€|£)|\b(?:rs|inr|usd|eur|gbp|rupees?|dollars?|lakhs?|crores?)\b\.?\s?\d|\d\s?(?:k|l)?\s?(?:rs|inr|usd|eur|gbp|rupees?|dollars?|lakhs?|crores?)\b/i.test(t)) return 'it names an amount of money'
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(t)) return 'it has an email address in it'
  // a promise to hand something over or to pay, in his name (28 Nov 2026, the live run: asked for his PAN number, the
  // session wrote "will send it a bit later"): the holding line says it will be checked, never that it will happen
  if (/\b(?:i'?ll|i will|will|gonna|going to|i can|can)\s+(?:send|share|transfer|pay|forward|give|book|confirm|lend)\b/i.test(t.replace(/[’]/g, "'"))) return 'it promises to send, share, pay or book something for him'
  return null
}

export class TalkForMe {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`CREATE TABLE IF NOT EXISTS talk_for_me (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat_ref TEXT NOT NULL, jid TEXT NOT NULL, user TEXT NOT NULL, name TEXT NOT NULL,
      started_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT, end_told INTEGER NOT NULL DEFAULT 0,
      sends INTEGER NOT NULL DEFAULT 0, max_sends INTEGER NOT NULL, owed_since INTEGER, last_in_at INTEGER)`)
  }
  private row(r: any): TalkWindow {
    return {
      id: Number(r.id), chatRef: r.chat_ref, jid: r.jid, user: r.user, name: r.name, startedAt: Number(r.started_at), endsAt: Number(r.ends_at),
      endedAt: r.ended_at == null ? null : Number(r.ended_at), endReason: r.end_reason ?? null, endTold: !!r.end_told,
      sends: Number(r.sends), maxSends: Number(r.max_sends), owedSince: r.owed_since == null ? null : Number(r.owed_since),
      lastInAt: r.last_in_at == null ? null : Number(r.last_in_at),
    }
  }
  get(id: number): TalkWindow | null {
    const r = this.db.prepare('SELECT * FROM talk_for_me WHERE id=?').get(id)
    return r ? this.row(r) : null
  }
  /** The window that is on now (not ended, its time not up), if any. There is at most one. */
  live(now = Date.now()): TalkWindow | null {
    const r = this.db.prepare('SELECT * FROM talk_for_me WHERE ended_at IS NULL AND ends_at>? ORDER BY id DESC LIMIT 1').get(now)
    return r ? this.row(r) : null
  }
  /** A new window, or the live one for the same person moved to now + minutes. Another person's live window: refused. */
  start(chat: { ref: string; jid: string; name: string; user: string }, minutes: number, now = Date.now(), maxSends = MAX_SENDS): { w: TalkWindow; moved: boolean } {
    if (!(Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES)) throw new TalkError(`talk for me runs 1 to ${MAX_MINUTES} minutes`)
    const cur = this.live(now)
    if (cur && cur.chatRef !== chat.ref) throw new TalkError(`talk for me is already on with ${cur.name}`)
    if (cur) {
      this.db.prepare('UPDATE talk_for_me SET ends_at=? WHERE id=?').run(now + minutes * 60_000, cur.id)
      return { w: this.get(cur.id)!, moved: true }
    }
    const r = this.db.prepare('INSERT INTO talk_for_me(chat_ref,jid,user,name,started_at,ends_at,max_sends) VALUES(?,?,?,?,?,?,?)')
      .run(chat.ref, chat.jid, chat.user, chat.name, now, now + minutes * 60_000, maxSends)
    return { w: this.get(Number(r.lastInsertRowid))!, moved: false }
  }
  /** Ended before its time (he said stop, the cap, he wrote to them himself): he is told right away, so marked told. */
  end(id: number, reason: string, now = Date.now()): TalkWindow | null {
    const r = this.db.prepare('UPDATE talk_for_me SET ended_at=?, end_reason=?, end_told=1 WHERE id=? AND ended_at IS NULL AND ends_at>?').run(now, reason, id, now)
    return r.changes ? this.get(id) : null
  }
  /** Windows whose time ran out and he hasn't been told yet; marks them told. */
  takeEnded(now = Date.now()): TalkWindow[] {
    const rows = (this.db.prepare('SELECT * FROM talk_for_me WHERE end_told=0 AND ended_at IS NULL AND ends_at<=?').all(now) as any[]).map(r => this.row(r))
    for (const w of rows) this.db.prepare("UPDATE talk_for_me SET ended_at=ends_at, end_reason='time', end_told=1 WHERE id=?").run(w.id)
    return rows.map(w => this.get(w.id)!)
  }
  /** The live window for a message from any of these ids (phone number or privacy id), if any. */
  forUsers(users: string[], now = Date.now()): TalkWindow | null {
    const w = this.live(now)
    return w && users.filter(Boolean).includes(w.user) ? w : null
  }
  /** They wrote during the window: a reply is now owed (from the first unanswered message). */
  markIn(id: number, at: number): void {
    this.db.prepare('UPDATE talk_for_me SET owed_since=COALESCE(owed_since, ?), last_in_at=? WHERE id=?').run(at, at, id)
  }
  /**
   * One reply, counted BEFORE it goes (a crash mid-send can never let one more through than the cap), and only while
   * the window is open and something they wrote is still unanswered. Null = refused, with the reason.
   */
  claimReply(id: number, now = Date.now()): { w: TalkWindow } | { why: 'ended' | 'nothing_to_answer' | 'cap' } {
    const r = this.db.prepare('UPDATE talk_for_me SET sends=sends+1, owed_since=NULL WHERE id=? AND ended_at IS NULL AND ends_at>? AND owed_since IS NOT NULL AND sends<max_sends').run(id, now)
    if (r.changes === 1) return { w: this.get(id)! }
    const w = this.get(id)
    if (!w || w.endedAt != null || w.endsAt <= now) return { why: 'ended' }
    if (w.sends >= w.maxSends) return { why: 'cap' }
    return { why: 'nothing_to_answer' }
  }
}

/** "Sam Lee until 10:20 (2 of 10 messages sent)" */
export function renderWindow(w: TalkWindow | null, say: (ms: number) => string): string {
  if (!w) return 'Talk for me is off.'
  return `Talk for me is on with ${w.name} until ${say(w.endsAt)} (${w.sends} of ${w.maxSends} messages sent${w.lastInAt ? '' : '; they have not written yet'}). Say "stop" to end it.`
}
