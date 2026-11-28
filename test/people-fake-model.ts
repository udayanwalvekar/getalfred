// A stand-in for the model in the people-notes stories: it answers like Sonnet would, from what it is handed,
// so the code's checks (sections, quotes, patches, guards) are what is being tested. It never calls anything.

import type { Ask } from '../src/lib/people-run.ts'

export type Call = { system: string; input: string }

/** The 1:1 lines of an input ("date time | me or them | text"). */
/** the start of a message, cut at a whole word (a quote is whole words) */
const words = (t: string) => t.length <= 60 ? t : t.slice(0, 60).replace(/\s+\S*$/, "")
export const chatLines = (input: string) => input.split('\n').map(l => /^(\d{4}-\d\d-\d\d) \d\d:\d\d \| (me|them) \| (.*)$/.exec(l)).filter((m): m is RegExpExecArray => !!m)

export function firstPage(input: string, o: { badQuote?: boolean; drop?: string } = {}): string {
  const name = /^# (.*)$/m.exec(input)?.[1] ?? 'Someone'
  const lines = chatLines(input)
  const quotes = lines.slice(-3).map(m => `- ${m[1]} ${m[2]}: ${words(m[3]!)}`)
  if (o.badQuote) quotes.push(`- ${lines[0]?.[1] ?? '2026-01-01'} them: this sentence was never written by anyone`)
  const secs: [string, string[]][] = [
    ['At a glance', ['- Who they are to him: someone he talks to', '- Work: not known', '- Where: not known', '- Number: +1 555 0100 999']],
    ['How they know each other', ['- not known']],
    ['What they talk about', ['- plans']],
    ['How they talk', ['- short and friendly']],
    ['Open loops', ['- none']],
    ['Dates and facts worth remembering', ['- none']],
    ['In group chats', [/GROUP CHATS/.test(input) ? '- Saturday Runners (2026-11-01): runs on Saturdays' : '- nothing from group chats']],
    ['Evidence', quotes],
    ['Not known', ['- surname']],
  ]
  const profile = [`# ${name}`, '', ...secs.filter(([t]) => t !== o.drop).flatMap(([t, b]) => [`## ${t}`, ...b, ''])].join('\n')
  return JSON.stringify({ profile, last_contact_about: 'the last plan', card: { name, relationship: 'friend', one_line: 'a friend', closeness: 3, open_loops: [] } })
}

export function patchAnswer(input: string, o: { section?: string } = {}): string {
  const fresh = input.split('(new from here)').pop() ?? input
  const lines = chatLines(fresh)
  const last = lines[lines.length - 1]
  return JSON.stringify({
    last_contact_about: 'the newest plan',
    at_a_glance: { who: null, work: null, where: null },
    sections: { 'Open loops': '- He owes them an answer on the newest plan.', ...(o.section ? { [o.section]: '- changed by the model' } : {}) },
    in_group_chats_add: /NEW IN THE GROUP "([^"]+)"/.test(input) ? [`${/NEW IN THE GROUP "([^"]+)"/.exec(input)![1]} (${last?.[1] ?? '2026-11-27'}): said something new there`] : [],
    evidence_add: last ? [`${last[1]} ${last[2]}: ${words(last[3]!)}`, `${last[1]} them: words that are not in any message at all`] : [],
    card: { one_line: null, relationship: null, closeness: 5, company: null, role: null, city: null, open_loops: ['answer on the newest plan'] },
  })
}

export const groupAnswer = (input: string) => JSON.stringify({
  what_it_is: /no page yet/.test(input) ? 'A group of people who meet often.' : null,
  kind: /no page yet/.test(input) ? 'friends' : null,
  his_role: /no page yet/.test(input) ? 'a regular' : null,
  topics_add: ['the next meet-up'], for_him: ['He said he would bring something next time'],
})

export const recentAnswer = () => ['## What is going on', '- talking', '## Open between them', '- nothing open', '## Dates and plans mentioned', '- none',
  '## Mood and tone lately', '- warm', '## Last exchange', '- they wrote last'].join('\n')

/** A model that answers every kind of call; `calls` records what it was handed. */
export function fakeModel(o: { down?: (c: Call, n: number) => boolean; answer?: (c: Call) => string | null } = {}): Ask & { calls: Call[] } {
  const calls: Call[] = []
  const ask = (async (system: string, input: string) => {
    const call = { system, input }
    calls.push(call)
    if (o.down?.(call, calls.length)) return null
    const custom = o.answer?.(call)
    if (custom !== undefined && custom !== null) return { text: custom, usage: { calls: 1, input: Math.round(input.length / 3.2), output: 500 } }
    let text: string
    if (system.includes('writing the page for ONE person')) text = firstPage(input)
    else if (system.includes('bringing ONE person')) text = patchAnswer(input)
    else if (system.includes('ONE WhatsApp group chat')) text = groupAnswer(input)
    else text = recentAnswer()
    return { text, usage: { calls: 1, input: Math.round((system.length + input.length) / 3.2), output: 500 } }
  }) as Ask & { calls: Call[] }
  ask.calls = calls
  return ask
}
