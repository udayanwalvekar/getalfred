// "Respect how much they talk" (his words, 30 Nov 2026: "Please note that agents to over communicate or something. And
// they should respect of how much they talk."). Every A2A message through Alfred, either way, counts against the
// agent's budget; an exchange without him stops after a few rounds and he gets one summary instead; and the WhatsApp
// lines A2A traffic causes are grouped, so his chat never fills up with agents talking.
//
// The numbers (said in the README and in settings, and on Alfred's agent card):
//  - each agent: at most 10 A2A messages an hour to Alfred, and 10 an hour from Alfred (his own "tell" included)
//  - an exchange (one agent with Alfred, or one agent with another through Alfred) stops after 3 messages without
//    him: the 4th is refused and he gets one line saying so; it starts again once he has written in WhatsApp (or
//    after an hour with no message in it at all)
//  - lines to him from A2A traffic: at most one per agent every 15 minutes, and 4 an hour in all; the rest wait (kept
//    on disk, so a restart loses none) and go together
//  - past the budget, the agent gets a clear refusal, and he hears of it at most once a day per agent and way
//
// A caller names itself (message.metadata.from), and every caller holds the same token, so names are not trusted:
// they are compared without case, spaces or punctuation, at most a few new names count as their own each hour (the
// rest share one "an agent" budget), and he always sees a name as what a program calls itself.

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

export const TALK = { perHour: 10, rounds: 3, lineEveryMs: 15 * 60_000, linesPerHour: 4, newNamesPerHour: 5, queued: 40 } as const
const HOUR = 3600_000
const DAY = 24 * HOUR

/** "Scout", "scout." and " SCOUT " are one agent. */
export const nameKey = (name: string) => String(name ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') || 'anagent'

/**
 * Names that count as their own: the ones already seen this hour, and at most `TALK.newNamesPerHour` new ones an hour.
 * A caller past that is "an agent" (one shared budget), so making up a new name per message gets nothing more.
 */
export class Callers {
  private seen = new Map<string, number>()
  private now: () => number
  constructor(now: () => number = Date.now) { this.now = now }
  who(name: string): string {
    const now = this.now()
    for (const [k, t] of this.seen) if (now - t > HOUR) this.seen.delete(k)
    const k = nameKey(name)
    if (k === 'anagent') return 'an agent'
    if (this.seen.has(k)) { this.seen.set(k, now); return name }
    if (this.seen.size >= TALK.newNamesPerHour) return 'an agent'
    this.seen.set(k, now)
    return name
  }
}

export class TalkBudget {
  private sent = new Map<string, number[]>()
  private told = new Map<string, number>()
  private now: () => number
  constructor(now: () => number = Date.now) { this.now = now }

  /**
   * Take one message for this agent, this way ('in' = to Alfred, 'out' = from Alfred). Refused past the budget:
   * `until` is when the next one may go, `tellHim` is true at most once a day per agent and way.
   */
  take(agent: string, way: 'in' | 'out'): { ok: true } | { ok: false; until: number; tellHim: boolean; text: string } {
    const now = this.now()
    const key = `${way}:${nameKey(agent)}`
    const times = (this.sent.get(key) ?? []).filter(t => now - t < HOUR)
    if (times.length >= TALK.perHour) {
      this.sent.set(key, times)
      const until = times[0]! + HOUR
      const tellHim = now - (this.told.get(key) ?? 0) > DAY
      if (tellHim) this.told.set(key, now)
      const hhmm = new Date(until).toTimeString().slice(0, 5)
      return { ok: false, until, tellHim, text: `talk budget used up: at most ${TALK.perHour} A2A messages an hour ${way === 'in' ? 'to' : 'from'} Alfred for each agent. The next one can go after ${hhmm}.` }
    }
    times.push(now)
    this.sent.set(key, times)
    return { ok: true }
  }
}

/**
 * Exchanges without him: one agent with Alfred, or one agent with another through Alfred. Each message counts a
 * round; past `TALK.rounds` it stops, until he writes in WhatsApp again or the exchange has had no message at all
 * for an hour (a refused try counts as a message, so an agent that keeps trying stays stopped, with one summary).
 */
export class Exchanges {
  private x = new Map<string, { count: number; since: number; lastAt: number; summarized: boolean; last: string }>()
  private now: () => number
  private hisLastAt: () => number
  constructor(hisLastAt: () => number, now: () => number = Date.now) { this.hisLastAt = hisLastAt; this.now = now }

  /** One more message in this exchange. `stop` = refuse it; `summary` = send him the one line (only the first time). */
  step(key: string, words: string): { stop: false } | { stop: true; summary: boolean; rounds: number; last: string } {
    const now = this.now()
    let e = this.x.get(key)
    if (!e || this.hisLastAt() > e.since || now - e.lastAt > HOUR) e = { count: 0, since: now, lastAt: now, summarized: false, last: '' }
    e.lastAt = now
    if (e.count >= TALK.rounds) {
      const summary = !e.summarized
      e.summarized = true
      this.x.set(key, e)
      return { stop: true, summary, rounds: e.count, last: e.last }
    }
    e.count++
    e.last = words
    this.x.set(key, e)
    while (this.x.size > 500) this.x.delete(this.x.keys().next().value!)
    return { stop: false }
  }
}

type Queue = { name: string; lines: string[]; dropped: number }

/**
 * The WhatsApp lines A2A traffic causes, grouped: at most one message per agent every 15 minutes and 4 an hour in
 * all. `add` queues (on disk when given a file, so a restart loses none); `due` hands back what may go now (one text
 * per agent); `putBack` returns a text whose send failed to the front of the queue.
 */
export class LineBatcher {
  private queue = new Map<string, Queue>()
  private lastByAgent = new Map<string, number>()
  private sentTimes: number[] = []
  private now: () => number
  private file?: string
  constructor(now: () => number = Date.now, file?: string) {
    this.now = now
    this.file = file
    try {
      if (file && existsSync(file)) {
        const j = JSON.parse(readFileSync(file, 'utf8'))
        for (const q of Array.isArray(j.queue) ? j.queue : []) if (q && typeof q.name === 'string' && Array.isArray(q.lines)) this.queue.set(nameKey(q.name), { name: q.name, lines: q.lines.map(String), dropped: Number(q.dropped) || 0 })
      }
    } catch { /* unreadable: start empty */ }
  }

  private save(): void {
    if (!this.file) return
    try {
      writeFileSync(this.file + '.tmp', JSON.stringify({ queue: [...this.queue.values()] }) + '\n', { mode: 0o600 })
      renameSync(this.file + '.tmp', this.file)
    } catch { /* next save */ }
  }

  private total(): number { let n = 0; for (const q of this.queue.values()) n += q.lines.length; return n }

  add(agent: string, line: string): void {
    const k = nameKey(agent)
    const q = this.queue.get(k) ?? { name: agent || 'an agent', lines: [], dropped: 0 }
    // the whole queue is capped: past it, a line only counts in "and N more", so a flood can't bury him in lines
    if (this.total() >= TALK.queued) q.dropped++
    else q.lines.push(line)
    this.queue.set(k, q)
    this.save()
  }

  pending(): boolean { return this.queue.size > 0 }

  /** What may go now, one text per agent; what is left waits for its window. */
  due(): { agent: string; text: string }[] {
    const now = this.now()
    this.sentTimes = this.sentTimes.filter(t => now - t < HOUR)
    const out: { agent: string; text: string }[] = []
    for (const [k, q] of this.queue) {
      if (this.sentTimes.length >= TALK.linesPerHour) break
      if (now - (this.lastByAgent.get(k) ?? 0) < TALK.lineEveryMs) continue
      const n = q.lines.length + q.dropped
      const shown = q.lines.slice(0, 5)
      const more = n - shown.length
      const text = n === 1 && q.lines.length === 1 ? q.lines[0]! : [`🤖 Over A2A, ${n} from ${q.name === 'an agent' ? 'agents' : `a program calling itself “${q.name}”`}:`, ...shown.map(l => `• ${l.replace(/^🤖\s*/, '')}`), ...(more > 0 ? [`…and ${more} more.`] : [])].join('\n')
      out.push({ agent: k, text })
      this.queue.delete(k)
      this.lastByAgent.set(k, now)
      this.sentTimes.push(now)
    }
    if (out.length) this.save()
    return out
  }

  /** Its send failed: the text goes back to the front of that agent's queue, and the window opens again. */
  putBack(agent: string, text: string): void {
    const q = this.queue.get(agent) ?? { name: agent, lines: [], dropped: 0 }
    q.lines.unshift(text)
    this.queue.set(agent, q)
    this.lastByAgent.delete(agent)
    this.sentTimes.pop()
    this.save()
  }
}

/** How he sees a caller: never as fact, since any program can call itself anything. */
export const calledBy = (from: string) => (nameKey(from) === 'anagent' ? 'an agent' : `a program calling itself “${from}”`)

/** The etiquette, as Alfred's agent card says it. */
export const ETIQUETTE = `Etiquette: few messages, short ones, one per task. Each agent may send Alfred at most ${TALK.perHour} messages an hour, and get at most ${TALK.perHour} from it; an exchange without the owner stops after ${TALK.rounds} messages and he gets a summary instead. Say who you are in message.metadata.from (a short name).`
