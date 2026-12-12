// Reminders and scheduled tasks (his "yeah works", 13 Nov 2026, to "reminders and morning heads-ups").
//
// Two kinds, one table:
//   remind  the bridge itself sends him the words at the time. No model, so it is on time even
//           when the thinker is busy, and it survives restarts.
//   task    at the time, the thinker is handed the words as a task ("draft the birthday message
//           to Nora and show me", "morning heads-up", "has Theo replied? tell me if so").
// Either can repeat. Times are absolute (ms); "every day at 9" repeats in the Mac's own time zone,
// so it stays 9 on the wall clock wherever he is.
//
// Nothing here sends to anyone but him: a task that writes to someone else ends in a draft
// preview that still needs his yes, like every other draft. (A message to someone at a set time
// is a draft with a send time, approved once: see drafts.ts.)

import type { DatabaseSync } from 'node:sqlite'

export const REPEATS = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly'] as const
export type Repeat = typeof REPEATS[number] | ''
export type ReminderKind = 'remind' | 'task'
/** `until`: a repeating one runs for the last time at or before this (ms); null = no end. The bridge stops it after that by itself. */
export type Reminder = { id: number; dueAt: number; anchor: number; text: string; kind: ReminderKind; repeat: Repeat; label: string; createdAt: number; state: 'pending' | 'done' | 'cancelled'; firedAt: number | null; fires: number; until: number | null }

const MAX_PENDING = 200
const clip = (s: unknown, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

/**
 * The next time after `now` on the same wall-clock schedule (local time of this Mac).
 * `anchor` is the first time it was ever set for: a monthly repeat set for the 31st goes 31 Jan, 28 Feb, 31 Mar
 * (counted from the anchor each time, so a short month does not pull every later month down with it).
 */
export function nextDue(dueAt: number, repeat: Repeat, now: number, anchor = dueAt): number | null {
  if (!repeat) return null
  if (repeat === 'monthly') {
    const a = new Date(anchor)
    for (let k = 1; k <= 1200; k++) {
      const c = new Date(a.getFullYear(), a.getMonth() + k, 1, a.getHours(), a.getMinutes(), a.getSeconds())
      c.setDate(Math.min(a.getDate(), new Date(c.getFullYear(), c.getMonth() + 1, 0).getDate()))
      if (c.getTime() > now && c.getTime() > dueAt) return c.getTime()
    }
    return null
  }
  const d = new Date(dueAt), a = new Date(anchor)
  for (let i = 0; i < 100_000 && d.getTime() <= now; i++) {
    // hourly is every 60 minutes: the night the clocks go back has two 1:30s, and setHours(+1) skipped the second
    if (repeat === 'hourly') { d.setTime(d.getTime() + 3_600_000); continue }
    if (repeat === 'weekly') d.setDate(d.getDate() + 7)
    else d.setDate(d.getDate() + 1) // daily, weekdays
    if (repeat === 'weekdays') while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1)
    // back to its own wall-clock time: a daily 2:30 runs at 3:30 the day the clocks skip 2:00-3:00, then 2:30 again.
    // Only that hour's shift: after the Mac changed time zone the anchor's hour there can be most of a day off, and
    // moving to it would run a round twice or skip a day, so it keeps stepping whole days as before.
    const back = new Date(d)
    back.setHours(a.getHours(), a.getMinutes(), a.getSeconds(), a.getMilliseconds())
    if (Math.abs(back.getTime() - d.getTime()) <= 3_600_000) d.setTime(back.getTime())
  }
  return d.getTime() > now ? d.getTime() : null
}

/** "5:00 pm", "tomorrow 9:00 am", "Mon 16 Nov, 9:00 am": how a time is said to him. */
export function sayWhen(at: number, now: number): string {
  const d = new Date(at), n = new Date(now)
  const time = d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase()
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / 86_400_000)
  if (days === 0) return time
  if (days === 1) return `tomorrow ${time}`
  if (days === -1) return `yesterday ${time}`
  return `${d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', ...(d.getFullYear() !== n.getFullYear() ? { year: 'numeric' } : {}) })}, ${time}`
}

/**
 * `at`: an ISO time WITH its offset ("2026-11-13T17:00:00+05:30") or ms. A time without an offset, or a date
 * that does not exist ("30 February", "24:00"), is refused with words the thinker can act on, never guessed.
 */
export function parseAt(at: unknown): number {
  if (typeof at === 'number') return at
  const s = String(at ?? '').trim()
  // a time without an offset would be read in whatever zone this process runs in: refuse it instead of guessing
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/.test(s)) throw new ReminderError('"at" must be a full time with its offset, like 2026-11-13T17:00:00+05:30 (run `date +%Y-%m-%dT%H:%M:%S%z` to see now)')
  const norm = s.replace(/([+-]\d\d)(\d\d)$/, '$1:$2')
  const dueAt = Date.parse(norm)
  // "30 February" and "24:00" are read by JavaScript as some other day: a date that does not exist is refused, not moved
  const [y, mo, da, h, mi] = s.match(/\d+/g)!.map(Number) as [number, number, number, number, number]
  const offMin = /Z$/.test(norm) ? 0 : (m => (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])))(/([+-])(\d\d):(\d\d)$/.exec(norm)!)
  const w = new Date(dueAt + offMin * 60_000)
  if (!Number.isFinite(dueAt) || w.getUTCFullYear() !== y || w.getUTCMonth() + 1 !== mo || w.getUTCDate() !== da || w.getUTCHours() !== h || w.getUTCMinutes() !== mi) throw new ReminderError(`"${s}" is not a real date and time`)
  return dueAt
}

export class ReminderError extends Error {}

export class Reminders {
  private db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, due_at INTEGER NOT NULL, text TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'remind',
        repeat TEXT NOT NULL DEFAULT '', label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', fired_at INTEGER, fires INTEGER NOT NULL DEFAULT 0, anchor INTEGER, until_at INTEGER);
    `)
    // `until` (12 Dec 2026, EA mode: "ends itself after N hours"): a table made before it has no such column
    const cols = (db.prepare('PRAGMA table_info(reminders)').all() as any[]).map(c => c.name)
    if (!cols.includes('until_at')) db.exec('ALTER TABLE reminders ADD COLUMN until_at INTEGER')
  }

  private row(r: any): Reminder {
    return { id: Number(r.id), dueAt: Number(r.due_at), anchor: Number(r.anchor ?? r.due_at), text: r.text, kind: r.kind, repeat: r.repeat, label: r.label, createdAt: Number(r.created_at), state: r.state, firedAt: r.fired_at == null ? null : Number(r.fired_at), fires: Number(r.fires), until: r.until_at == null ? null : Number(r.until_at) }
  }

  /**
   * `at`: an ISO time WITH its offset ("2026-11-13T17:00:00+05:30") or ms. `until` (with `repeat` only): the same kind of
   * time, the last moment it may run. Throws ReminderError with words the thinker can act on.
   */
  add(o: { at: unknown; text: unknown; kind?: unknown; repeat?: unknown; label?: unknown; until?: unknown }, now = Date.now()): Reminder {
    if (o.kind != null && o.kind !== 'remind' && o.kind !== 'task') throw new ReminderError('kind must be "remind" (the words are sent to him) or "task" (you are handed the words); nothing was set')
    const kind: ReminderKind = o.kind === 'task' ? 'task' : 'remind'
    const text = kind === 'task' ? String(o.text ?? '').trim().slice(0, 3000) : clip(o.text, 600)
    if (!text) throw new ReminderError('a reminder needs its words (text)')
    const repeat = (o.repeat == null || o.repeat === '' || o.repeat === 'none' ? '' : String(o.repeat)) as Repeat
    if (repeat && !REPEATS.includes(repeat as any)) throw new ReminderError(`repeat must be one of: ${REPEATS.join(', ')} (or left out)`)
    let dueAt = parseAt(o.at)
    if (!Number.isFinite(dueAt)) throw new ReminderError('"at" is not a time I can read')
    if (dueAt < now - 60_000) throw new ReminderError(`that time (${sayWhen(dueAt, now)}) has already passed; it is ${sayWhen(now, now)} now`)
    if (dueAt > now + 3 * 366 * 86_400_000) throw new ReminderError('that is more than three years away')
    let until: number | null = null
    if (o.until != null && o.until !== '') {
      if (!repeat) throw new ReminderError('"until" goes only with "repeat" (a single one simply happens once); nothing was set')
      try { until = parseAt(o.until) } catch (e) { throw new ReminderError(String((e as Error).message).replace('"at"', '"until"')) }
      if (until < dueAt) throw new ReminderError(`"until" (${sayWhen(until, now)}) is before its first time (${sayWhen(dueAt, now)}); nothing was set`)
      if (until > now + 3 * 366 * 86_400_000) throw new ReminderError('"until" is more than three years away')
    }
    const pending = Number((this.db.prepare("SELECT COUNT(*) c FROM reminders WHERE state='pending'").get() as any).c)
    if (pending >= MAX_PENDING) throw new ReminderError(`there are already ${pending} reminders waiting; cancel some first`)
    if (repeat === 'weekdays') { // "weekdays" that starts on a weekend starts on the Monday
      const d = new Date(dueAt)
      while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1)
      dueAt = d.getTime()
    }
    const label = clip(o.label, 60) || clip(text, 60)
    const r = this.db.prepare('INSERT INTO reminders(due_at,text,kind,repeat,label,created_at,anchor,until_at) VALUES(?,?,?,?,?,?,?,?)').run(dueAt, text, kind, repeat, label, now, dueAt, until)
    return this.get(Number(r.lastInsertRowid))!
  }

  get(id: number): Reminder | null {
    const r = this.db.prepare('SELECT * FROM reminders WHERE id=?').get(id)
    return r ? this.row(r) : null
  }
  /** waiting, soonest first */
  pending(): Reminder[] {
    return (this.db.prepare("SELECT * FROM reminders WHERE state='pending' ORDER BY due_at, id").all() as any[]).map(r => this.row(r))
  }
  due(now = Date.now()): Reminder[] {
    return (this.db.prepare("SELECT * FROM reminders WHERE state='pending' AND due_at<=? ORDER BY due_at, id").all(now) as any[]).map(r => this.row(r))
  }
  cancel(id: number): Reminder | null {
    const r = this.get(id)
    if (!r || r.state !== 'pending') return null
    this.db.prepare("UPDATE reminders SET state='cancelled' WHERE id=?").run(id)
    return r
  }
  /**
   * It went out. A repeating one moves to its next time AFTER now (a Mac that slept through three
   * mornings sends one heads-up, not three); a single one is done.
   */
  fired(id: number, now = Date.now()): Reminder | null {
    const r = this.get(id)
    if (!r || r.state !== 'pending') return null
    const next = nextAfter(r, now)
    if (next) this.db.prepare('UPDATE reminders SET due_at=?, fired_at=?, fires=fires+1 WHERE id=?').run(next, now, id)
    else this.db.prepare("UPDATE reminders SET state='done', fired_at=?, fires=fires+1 WHERE id=?").run(now, id)
    return this.get(id)
  }
}

/**
 * Its next time after `now`, or null when there is none: not repeating, or past its `until`. A repeat whose next time
 * would be past its end has one more round AT the end ("EA mode till 3", set at 12:07: rounds at 13:07, 14:07 and
 * 15:00), unless the end has already passed (a Mac that slept through it: the late round it is handing over is the last).
 */
function nextAfter(r: Reminder, now: number): number | null {
  const next = nextDue(r.dueAt, r.repeat, now, r.anchor)
  if (next == null || r.until == null || next <= r.until) return next
  return r.dueAt < r.until && r.until > now ? r.until : null
}

/** This round of a repeating one with an end (`until`) is its last: the next would be past it. */
export function lastRound(r: Reminder, now: number): boolean {
  return !!r.repeat && r.until != null && nextAfter(r, now) == null
}

/** "repeats hourly" or "repeats hourly until 6:00 pm" */
export function repeatWords(r: Reminder, now: number): string {
  return `repeats ${r.repeat}${r.until != null ? ` until ${sayWhen(r.until, now)}` : ''}`
}

/** One line per waiting reminder, for the thinker and the quick talker. */
export function renderReminders(list: Reminder[], now: number): string {
  if (!list.length) return 'No reminders or scheduled tasks are waiting.'
  return list.map(r => `#${r.id} ${sayWhen(r.dueAt, now)}${r.repeat ? ` (${repeatWords(r, now)})` : ''} | ${r.kind === 'task' ? 'task for you' : 'reminder to him'} | ${r.kind === 'task' ? `${r.label} | its words: ${clip(r.text, 700)}` : r.text}`).join('\n')
}
