// Laptop asks stay off WhatsApp (16 Dec 2026). The owner's words: "you should not ping me here about my laptop asks
// unless i say i am on my phone and tell me, and every 3 hours ask me should i continue sending or no? and i can also
// say yea send me for the next 2 days etc." and "This should be default Alfred behavior for everyone".
//
// A laptop ask = a line about the agents on this Mac that the person did not ask for from WhatsApp: "✋ X is waiting
// for you", "✅ X is done" (agent pings), and what agents say to them over A2A. They are at their Mac most of the
// time, where those agents already show it, so by default the bridge HOLDS these lines here instead of sending them.
//
//   - They open a window from their own chat: "I'm on my phone" (3 hours), "send me laptop updates for 2 days", or a
//     yes to the bridge's ask. While it is open, held lines go out at once (grouped) and new ones go as before.
//   - "Stop sending laptop updates" / "I'm back at my Mac" closes it.
//   - Every 3 hours at most, and only while something is held, the bridge asks once: send them here? Never between 22:00
//     and 08:00 on the Mac's clock (the owner's assistant asked him at 2:12 and 5:12 am, 17 Dec 2026); a night's ask
//     waits for the morning.
//
// Since 25 Dec 2026 a line about a Claude or Codex chat is held with the chat's news itself (`chat`: its whole closing
// words, src/lib/agents.ts), one per chat, the newest. Before it goes, what he has dealt with at his Mac is dropped.
// These words stay in this one file on his Mac (0600), like the chats themselves.
//
// Not laptop asks (they always go): an answer to something they asked from WhatsApp (an agent they told something,
// a Codex reply), a message they put up for their own yes, a send result, and `message --me` (asked for in a chat).

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Agent, ChatEvent } from './agents.ts'

export const LAPTOP_FILE = 'laptop-asks.json'
/** The bridge tags its ask with this: a plain yes or no counts only while the ask is the last thing they got. */
export const LAPTOP_TAG = 'laptop-ask'
export const ASK_EVERY_MS = 3 * 3600_000
/** "I'm on my phone" with no time */
export const DEFAULT_WINDOW_MS = 3 * 3600_000
export const MAX_WINDOW_MS = 14 * 24 * 3600_000
/** A line is held at least this long before the first ask (they may well be at the Mac and see it there). */
export const FIRST_ASK_AFTER_MS = 15 * 60_000
/**
 * No bridge ask at night (17 Dec 2026, the same fix as the owner's assistant, claude-whatsapp 4221e40): from 22:00 to
 * 08:00 on this Mac's clock the ask waits; it goes at the first check after 08:00 (and, as always, never within 10 minutes
 * of their last message). Held lines stay held. A window they open themselves ("I'm on my phone") works at any hour.
 */
export const QUIET_FROM_HOUR = 22
export const QUIET_TO_HOUR = 8
export const quietHours = (ms: number): boolean => { const h = new Date(ms).getHours(); return h >= QUIET_FROM_HOUR || h < QUIET_TO_HOUR }
/** At most this many lines are kept; past it they only count. */
export const MAX_HELD = 40

export type Held = {
  at: number; text: string
  /** the news of one chat, whole; without it `text` is the line */
  chat?: ChatEvent
  /** it came while he was on his phone: said as it is, not as "while you were away" */
  live?: boolean
  /** a long answer goes in pieces: this many went already (a failed send goes on from here) */
  went?: number
  /** sends that got no answer from WhatsApp (they may have arrived) */
  timeouts?: number
}
/** Chat news older than this is left out: he has long been back. */
export const CHAT_NEWS_MS = 24 * 3600_000
/** askedCount: how many were held at the last ask (a "no" keeps them; the next ask needs more to have come) */
export type LaptopState = { until: number | null; lastAsked: number | null; askedCount: number; held: Held[]; dropped: number }

export class LaptopAsks {
  private file: string | null
  private now: () => number
  s: LaptopState = { until: null, lastAsked: null, askedCount: 0, held: [], dropped: 0 }
  constructor(stateDir: string | null, now: () => number = Date.now) {
    this.now = now
    this.file = stateDir ? join(stateDir, LAPTOP_FILE) : null
    try {
      if (this.file && existsSync(this.file)) {
        const j = JSON.parse(readFileSync(this.file, 'utf8'))
        this.s = {
          until: typeof j.until === 'number' ? j.until : null,
          lastAsked: typeof j.lastAsked === 'number' ? j.lastAsked : null,
          askedCount: Number(j.askedCount) || 0,
          held: Array.isArray(j.held) ? j.held.filter((h: any) => h && typeof h.text === 'string').map((h: any) => ({ ...h, at: Number(h.at) || 0 })) : [],
          dropped: Number(j.dropped) || 0,
        }
      }
    } catch { /* unreadable: start closed and empty */ }
  }

  private save(): void {
    if (!this.file) return
    try {
      writeFileSync(this.file + '.tmp', JSON.stringify(this.s) + '\n', { mode: 0o600 })
      renameSync(this.file + '.tmp', this.file)
    } catch { /* next save */ }
  }

  isOpen(): boolean { return this.s.until != null && this.s.until > this.now() }
  until(): number | null { return this.isOpen() ? this.s.until : null }
  count(): number { return this.s.held.length + this.s.dropped }

  /** Open (or move) the window: from now, for ms (capped at 14 days). Returns its end. */
  open(ms: number): number {
    const end = this.now() + Math.max(60_000, Math.min(ms, MAX_WINDOW_MS))
    this.s.until = end
    this.save()
    return end
  }

  close(): void { this.s.until = null; this.save() }

  hold(text: string, live = false): void {
    if (this.s.held.length >= MAX_HELD) this.s.dropped++
    else this.s.held.push({ at: this.now(), text, ...(live ? { live } : {}) })
    this.save()
  }

  /** News of a chat: it takes the place of what waited for that chat. */
  holdChat(e: ChatEvent, live: boolean): void {
    // two of his own messages are two answers, and what goes out right now is not replaced either
    const apart = (h: Held) => h.chat!.kind !== 'waiting' && h.chat!.kind !== 'still' && (h.chat!.at !== e.at || h.chat!.answer !== e.answer) && (h.chat!.asked ? !!e.asked : !!h.live && live)
    const old = this.s.held.filter(h => h.chat?.key === e.key && !apart(h))
    this.s.held = this.s.held.filter(h => !old.includes(h))
    const asked = e.asked || old.some(h => h.chat!.asked)
    this.s.held.push({ at: this.now(), text: e.line, chat: { ...e, ...(asked ? { asked } : {}) }, ...(live ? { live } : {}) })
    this.save()
  }

  /**
   * What he has seen or answered at his Mac goes: he wrote to that chat after it said this, or it no longer waits for
   * him. A chat that was renamed carries its new name; a command that ended meanwhile makes "still running" a "done".
   */
  prune(agents: Agent[], wroteAt = (a: Agent): number => a.lastAskAt ?? 0): void {
    const now = this.now()
    const keep = this.s.held.filter(h => {
      if (!h.chat) return true
      const a = agents.find(x => x.key === h.chat!.key)
      if (now - h.at > CHAT_NEWS_MS) return false
      if (!a) return h.chat.kind !== 'waiting'
      if (h.chat.kind === 'waiting' ? a.state !== 'waiting' : wroteAt(a) > h.chat.at) return false
      h.chat.name = a.name; h.chat.folder = a.folder
      if (h.chat.kind === 'still' && a.state === 'idle' && a.finalAt === h.chat.at) h.chat.kind = 'done'
      return true
    })
    if (keep.length === this.s.held.length) return
    this.s.held = keep
    this.s.askedCount = Math.min(this.s.askedCount, this.count()) // new ones after these are new again
    this.save()
  }

  /** These went (or are not wanted any more). */
  drop(gone: Held[]): void {
    this.s.held = this.s.held.filter(h => !gone.includes(h))
    this.s.askedCount = 0
    this.save()
  }
  /** a piece of a long answer went, or a send got no answer */
  touched(): void { this.save() }

  /** The lines that are not a chat's answer (one that waits for him, an A2A line). */
  private plain(): Held[] { return this.s.held.filter(h => !h.chat || h.chat.kind === 'waiting') }

  /** Those lines, as one message (or null). Nothing is removed until done(n) says it went. */
  peek(): { text: string; n: number; dropped: number } | null {
    const plain = this.plain(), more = this.s.dropped
    if (!plain.length && !more) return null
    const live = !more && plain.every(h => h.live)
    const text = live ? plain.map(h => h.text).join('\n')
      : [`🖥️ From your laptop while you were away:`, ...plain.map(h => `• ${h.text}`), ...(more ? [`…and ${more} more.`] : [])].join('\n')
    return { text, n: plain.length, dropped: more }
  }

  /** The first n of those lines (and the uncounted ones) went: remove them; what came meanwhile stays. */
  done(n: number, dropped: number): void {
    const went = this.plain().slice(0, n)
    this.s.held = this.s.held.filter(h => !went.includes(h))
    this.s.dropped = Math.max(0, this.s.dropped - dropped)
    this.s.askedCount = 0
    this.save()
  }

  /**
   * The ask's words if it is due now: window closed, something held long enough, none asked in the last 3 hours, and
   * more held than at the last ask (after a "no", only new ones bring it back), and not at night (quietHours).
   */
  dueAsk(): string | null {
    if (this.isOpen() || !this.s.held.length || this.count() <= this.s.askedCount) return null
    const now = this.now()
    if (now - this.s.held[0]!.at < FIRST_ASK_AFTER_MS) return null
    if (this.s.lastAsked != null && now - this.s.lastAsked < ASK_EVERY_MS) return null
    if (quietHours(now)) return null
    return askText(this.count())
  }

  asked(): void { this.s.lastAsked = this.now(); this.s.askedCount = this.count(); this.save() }
}

export const askText = (n: number) =>
  `🖥️ ${n === 1 ? '1 update' : `${n} updates`} from the agents on your laptop ${n === 1 ? 'is' : 'are'} waiting. I keep these off WhatsApp while you're at your Mac. Send ${n === 1 ? 'it' : 'them'} here? Say yes, or "send me laptop updates for 2 days".`
export const notNowText = () => `Okay, they stay on your Mac. I'll ask again in 3 hours if more come in.`
export const closedText = (n: number) =>
  `Okay, laptop updates stay off WhatsApp again.${n ? ` ${n} waiting on your Mac.` : ''} Say "I'm on my phone" when you want them here.`

/** "5 pm", "in 2 days" etc. said back to them */
export function openText(until: number, now: number, sent: boolean): string {
  return `Okay, laptop updates come here until ${sayUntil(until, now)}.${sent ? '' : ' Nothing is waiting right now.'} Say "stop sending laptop updates" to end it sooner.`
}

export function sayUntil(ms: number, now: number): string {
  const d = new Date(ms)
  const t = d.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true }).replace(':00', '').replace(/\s/g, ' ')
  const sameDay = new Date(now).toDateString() === d.toDateString()
  if (sameDay) return t
  const tomorrow = new Date(now + 86_400_000).toDateString() === d.toDateString()
  if (tomorrow) return `tomorrow ${t}`
  return `${d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}, ${t}`
}

const NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, couple: 2, few: 3 }
const UNIT: [RegExp, number][] = [[/^(m|min|mins|minute|minutes)$/, 60_000], [/^(h|hr|hrs|hour|hours)$/, 3600_000], [/^(d|day|days)$/, 86_400_000], [/^(w|wk|wks|week|weeks)$/, 7 * 86_400_000]]

/** "for the next 2 days", "for 3 hours", "for a week", "for half an hour" -> ms; "today" -> till midnight. */
export function durationIn(text: string, now: number): number | null {
  const t = text.toLowerCase()
  if (/\bhalf an? hour\b/.test(t)) return 30 * 60_000
  const m = t.match(/\b(?:for|next|in)\s+(?:the\s+)?(?:next\s+)?(?:a\s+)?(\d+(?:\.\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|couple(?:\s+of)?|few)\s*([a-z]+)\b/)
  if (m) {
    const n = /^\d/.test(m[1]!) ? Number(m[1]) : NUM[m[1]!.replace(/\s+of$/, '')] ?? null
    const unit = UNIT.find(([re]) => re.test(m[2]!))?.[1]
    if (n != null && unit) return n * unit
  }
  if (/\b(for )?(the rest of )?(today|the day|tonight)\b/.test(t)) {
    const d = new Date(now); d.setHours(23, 59, 0, 0)
    return Math.max(60_000, d.getTime() - now)
  }
  if (/\b(till|until) tomorrow\b/.test(t)) {
    const d = new Date(now + 86_400_000); d.setHours(9, 0, 0, 0)
    return d.getTime() - now
  }
  return null
}

const ABOUT = String.raw`(?:laptop|mac|computer|agent)\s+(?:asks?|updates?|pings?|stuff|messages?|notifications?)`
/** an optional time at the end: "for 2 days", "for the next 5 hours", "till tomorrow", "for today" */
const WHEN = String.raw`(?:\s+(?:for|next|in)\s+(?:the\s+)?(?:next\s+)?(?:a\s+)?(?:\d+(?:\.\d+)?|an?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|couple(?:\s+of)?|few|half\s+an?)\s*[a-z]+|\s+(?:for\s+)?(?:the\s+rest\s+of\s+)?(?:today|the\s+day|tonight)|\s+(?:till|until)\s+tomorrow)?`
const END = String.raw`\s*[.!]*$`
const plain = (text: string) => text.toLowerCase().replace(/[’']/g, "'").replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim()

/**
 * Their own words about the window, caught by the bridge without a model, only when the message is just that (with
 * a time at most): "I'm on my phone, can you check …" goes to the session, which has laptop_asks.
 */
export function laptopWords(text: string, now: number): { do: 'open'; ms: number } | { do: 'close' } | null {
  const t = plain(text)
  if (t.length > 80) return null
  if (new RegExp(String.raw`^(?:please\s+|pls\s+)?(?:stop|don't|do not|no more|quit|pause)\s+(?:sending|forwarding|pinging\s+me\s+about)?\s*(?:me\s+)?(?:the\s+|my\s+)?${ABOUT}(?:\s+here|\s+on whatsapp)?${END}`).test(t)
    || new RegExp(String.raw`^(?:ok\s+)?(?:i'?m|i am|im)\s+(?:back\s+)?(?:at|on)\s+(?:my|the)\s+(?:laptop|mac|computer|desk)(?:\s+now)?${END}`).test(t)) return { do: 'close' }
  const phone = new RegExp(String.raw`^(?:i'?m|i am|im)\s+(?:on|using)\s+(?:my|the)\s+(?:phone|mobile)(?:\s+now)?${WHEN}${END}`).test(t)
  const send = new RegExp(String.raw`^(?:please\s+|pls\s+)?(?:send|forward|give)\s+(?:me\s+)?(?:the\s+|my\s+)?${ABOUT}(?:\s+here|\s+on whatsapp)?${WHEN}${END}`).test(t)
  if (phone || send) return { do: 'open', ms: durationIn(t, now) ?? DEFAULT_WINDOW_MS }
  return null
}

/**
 * Right after the ask, the whole message as the answer: "yes", "yea send me for the next 2 days", "send them" ->
 * open; "no", "not now" -> no. Anything longer ("ok what's on my calendar") is not an answer: it goes to the session.
 */
export function askAnswer(text: string, now: number): { do: 'open'; ms: number } | { do: 'no' } | null {
  const t = plain(text)
  if (t.length > 60) return null
  if (/^(no|nope|nah|not now|not yet|later|no thanks|keep them there|leave them|don't)[.!]*$/.test(t)) return { do: 'no' }
  const yes = new RegExp(String.raw`^(?:(?:yes|yeah|yea|ya|yep|yup|ok|okay|sure|go|go ahead|y|👍)(?:\s+please|\s+pls)?(?:\s+(?:send|forward)(?:\s+(?:me|them|it|those))?(?:\s+(?:here|them))?)?|(?:send|forward)(?:\s+(?:me|them|it|those))?(?:\s+(?:here|them))?)${WHEN}${END}`)
  if (yes.test(t)) return { do: 'open', ms: durationIn(t, now) ?? DEFAULT_WINDOW_MS }
  return null
}
