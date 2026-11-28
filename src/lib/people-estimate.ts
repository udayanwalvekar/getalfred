// People notes: what the first read would cost, in plain words, before he switches it on.
// No model and nothing written: it counts the chats and messages the first build would read, measures the
// text it would hand the model (the same inputs the build makes), and turns that into one or two lines.
//
// The Claude plans do not publish a token allowance, so the words are relative and deliberately cautious:
// a heavy WhatsApp history can use a large part of a week's plan limit, once; a light one a small part.
// After the first read, each night reads only what is new, which is small.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { MIN_MESSAGES, SMALL_GROUP, readChats } from './people-chats.ts'
import { DEFAULT_CAPS, GROUP_SYSTEM, NEW_SYSTEM, newGroupInput, newPersonInput } from './people-run.ts'

/** Characters per token for chat text (WhatsApp text mixes languages, emoji and short words: fewer characters per token than prose). */
export const CHARS_PER_TOKEN = 3.2
/** What one answer costs on average (a person's first page is a whole page; a group's page is a short JSON). Measured on
 *  the stand-in proof run (28 Nov 2026): about 1,100 per person and 350 per group for short chats; longer chats write longer pages. */
export const OUT_TOKENS = { person: 1500, group: 450 }
/** What `claude -p` adds to every call on its own (measured: about 600 tokens with no tools). */
export const CALL_OVERHEAD = 700
/** Where the plain words change, in tokens for the whole first read. */
export const BANDS = { small: 1_500_000, large: 6_000_000 }

export type Estimate = {
  people: number; groups: number; messages: number
  tokens: number; calls: number; nights: number
  size: 'small' | 'fair' | 'large'
  lines: string[]
}

const round = (n: number) => (n >= 10_000 ? Math.round(n / 1000) * 1000 : n >= 1000 ? Math.round(n / 100) * 100 : n)
const fmt = (n: number) => round(n).toLocaleString('en-US')

/** The estimate for the history copy at `db`. */
export function estimatePeople(db: string, o: { tzOffsetMin?: number; caps?: { buildPeople?: number; buildGroups?: number } } = {}): Estimate {
  const c = readChats(db, { tzOffsetMin: o.tzOffsetMin ?? -new Date().getTimezoneOffset() })
  const people = c.people.filter(p => p.tier === 'page')
  const groups = c.groups.filter(g => g.mine > 0 || g.members <= SMALL_GROUP)
  const sysP = NEW_SYSTEM('2026-01-01').length, sysG = GROUP_SYSTEM('2026-01-01').length
  let chars = 0, messages = 0
  for (const p of people) { chars += sysP + newPersonInput(c, p).input.length; messages += p.messages }
  for (const g of groups) { chars += sysG + newGroupInput(c, g).length; messages += g.lines }
  const tokens = Math.round(chars / CHARS_PER_TOKEN) + (people.length + groups.length) * CALL_OVERHEAD + people.length * OUT_TOKENS.person + groups.length * OUT_TOKENS.group
  const capP = o.caps?.buildPeople ?? DEFAULT_CAPS.buildPeople, capG = o.caps?.buildGroups ?? DEFAULT_CAPS.buildGroups
  const nights = Math.max(1, Math.ceil(people.length / capP), Math.ceil(groups.length / capG))
  const size = tokens < BANDS.small ? 'small' : tokens < BANDS.large ? 'fair' : 'large'
  return { people: people.length, groups: groups.length, messages, tokens, calls: people.length + groups.length, nights, size, lines: estimateLines({ people: people.length, groups: groups.length, messages, size, nights }) }
}

/** The one or two lines he reads. */
export function estimateLines(e: { people: number; groups: number; messages: number; size: Estimate['size']; nights: number }): string[] {
  if (!e.people && !e.groups) return [`There is not much to read yet: nobody you have written to ${MIN_MESSAGES}+ times with replies. It costs next to nothing.`]
  const what = `${e.people} ${e.people === 1 ? 'person' : 'people'}${e.groups ? ` and ${e.groups} ${e.groups === 1 ? 'group' : 'groups'}` : ''}`
  const first = `The first read covers ${what}, about ${fmt(e.messages)} messages.`
  const share = e.size === 'large' ? 'a large part of a week\'s Claude plan limit'
    : e.size === 'fair' ? 'a fair part of a week\'s Claude plan'
    : 'a small part of a week\'s Claude plan'
  const nights = e.nights > 1 ? ` It takes about ${e.nights} nights.` : ''
  return [first, `It uses ${share}, once; after that each night reads only what's new.${nights}`]
}

/**
 * What the bridge says when he types "turn on people notes": that it is on, what the first read will cover and
 * cost (the estimate's lines; null = it could not count them in time), and when it happens.
 */
export function peopleOnText(lines: string[] | null): string {
  const cost = lines?.length ? lines.join(' ')
    : 'I couldn\'t count your chats just now; a long WhatsApp history can use a large part of a week\'s Claude plan limit, once.'
  return `People notes are on. ${cost}\n\nI'll read them tonight and tell you when they're ready.`
}
/** ... and "turn off people notes". */
export const PEOPLE_OFF_TEXT = 'People notes are off. The notes already made stay on this Mac, and nothing new is read.'

/**
 * The same estimate, worked out in a child process with a deadline (reading every chat of a big history takes a
 * few seconds, and the bridge never does slow work on its own main thread). null = it did not finish in time.
 */
export function estimateInChild(db: string, o: { timeoutMs?: number } = {}): Promise<Estimate | null> {
  return new Promise(resolve => {
    const script = fileURLToPath(new URL('../../scripts/people.ts', import.meta.url))
    const child = spawn(process.execPath, [script, 'estimate', '--json', '--db', db], { stdio: ['ignore', 'pipe', 'ignore'] })
    let out = ''
    let done = false
    const end = (v: Estimate | null) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } }
    const timer = setTimeout(() => { child.kill('SIGKILL'); end(null) }, o.timeoutMs ?? 60_000)
    child.stdout!.on('data', d => { if (out.length < 100_000) out += d })
    child.on('error', () => end(null))
    child.on('close', code => { try { end(code === 0 ? JSON.parse(out) : null) } catch { end(null) } })
  })
}
