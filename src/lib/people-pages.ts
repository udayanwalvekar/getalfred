// People notes: the pages, and every rule about what may change in them. Pure functions only (no files,
// no model, no clock), so every rule is tested on its own.
//
// Ported from the first user's live assistant (its nightly refresh, 13 Nov 2026). The rule this file
// enforces: a model never writes over a page that exists. For a page that exists it answers with a small
// patch (which lines changed, the new open loops, a quote or two); the code here cleans that patch,
// applies it only to the sections a refresh may touch, puts every line the model carried over back
// exactly as it stood, and checks the result. A first page is written by the model whole, but the code
// rebuilds its frame (title, the line under it, the chat ref, the last contact) and keeps a quote only
// when its words are found in that person's messages. Why: given a whole section to re-type, the model
// changed every quotation mark and shortened lines it was only meant to keep (seen on 13 Nov 2026).
//
// No phone numbers anywhere in the notes: a person is known by the chat ref ("c123") the history tools
// use, so a number can never reach what the session reads or says (DESIGN.md: refs, never numbers).

export const RELS = ['family', 'partner', 'close friend', 'friend', 'colleague', 'work contact', 'client or customer', 'founder or peer',
  'investor', 'vendor or service', 'candidate or recruiter', 'neighbour or community', 'acquaintance', 'unknown']

/** Sections of a person's page a patch may replace (matched by the start of the title). */
export const PATCHABLE = ['How they know each other', 'What they talk about', 'How they talk', 'Open loops', 'Dates and facts worth remembering', 'Not known']
/** Every section a person's page has, in order. */
export const PAGE_SECTIONS = ['At a glance', 'How they know each other', 'What they talk about', 'How they talk', 'Open loops',
  'Dates and facts worth remembering', 'In group chats', 'Evidence', 'Not known']
/** Every section a group's page has, in order. */
export const GROUP_SECTIONS = ['What it is', 'What gets discussed', 'Open or important for him', 'People in it he deals with']

export type Sec = { title: string; body: string[] }
export type Page = { head: string[]; secs: Sec[] }

/** Split on "## " headings. joinPage(splitPage(x)) === x for any text. */
export function splitPage(md: string): Page {
  const head: string[] = []
  const secs: Sec[] = []
  for (const line of md.split('\n')) {
    if (line.startsWith('## ')) secs.push({ title: line.slice(3), body: [] })
    else if (secs.length) secs[secs.length - 1]!.body.push(line)
    else head.push(line)
  }
  return { head, secs }
}
export const joinPage = (p: Page): string => [...p.head, ...p.secs.flatMap(s => ['## ' + s.title, ...s.body])].join('\n')
export const findSec = (p: Page, prefix: string): Sec | undefined => p.secs.find(s => s.title.toLowerCase().startsWith(prefix.toLowerCase()))

/** Every kind of line break becomes "\n", so a heading cannot hide behind a carriage return or a Unicode line separator. */
const breaks = (s: string) => s.replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, '\n')
/**
 * A phone, card or account number the model copied out of a message stays out of the notes (a person is known
 * by the chat ref): a run of 9 to 19 digits (or 8 written like a phone number) becomes "[number left out]".
 * Dates and times in any common form are kept, and so are lists of years and of small numbers.
 */
export function redactNumbers(s: string): string {
  const keep: string[] = []
  const hide = (m: string) => { keep.push(m); return `\u0000${keep.length - 1}\u0000` }
  const masked = s
    .replace(/\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d)?/g, hide) // 2026-11-13 09:10
    .replace(/\b\d{1,2}[-./]\d{1,2}[-./](?:\d{4}|\d{2})(?:,?\s+\d{1,2}[:.]\d\d)?\b/g, hide) // 13-11-2026 14:30, 13.11.26 18.30, 13/11/2026
  return masked
    .replace(/\+?\d[\d \-().]{5,}\d/g, m => {
      const groups = m.split(/\D+/).filter(Boolean)
      const n = groups.join('').length
      if (groups.length > 1 && groups.every(g => /^(19|20)\d\d$/.test(g))) return m // 2024 2025 2026
      if (groups.filter(g => g.length <= 2).length * 2 > groups.length) return m // 2 3 4 5 6 7 8 9 10
      if (n >= 9 && n <= 19) return '[number left out]'
      if (n === 8 && (m.startsWith('+') || /^\d{4}[ -]\d{4}$/.test(m))) return '[number left out]' // a short phone number written 4 and 4, or after a plus
      return m
    })
    .replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]!)
}
export const hasNumber = (s: string): boolean => redactNumbers(s) !== s

const str = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null
  const s = redactNumbers(breaks(v).replace(/```/g, '').replace(/\u0000/g, '')).trim()
  return s ? s.slice(0, max) : null
}
export const oneLine = (v: unknown, max: number): string | null => {
  const s = str(v, max * 2)
  return s ? s.replace(/\s+/g, ' ').replace(/^[-*]\s+/, '').trim().slice(0, max) || null : null
}
/** A section body from the model: no headings, no fences, a sane size. */
const bodyText = (v: unknown): string | null => {
  const s = str(v, 6000)
  if (!s) return null
  const lines = s.split('\n').map(l => l.replace(/\s+$/, '')).filter(l => !/^\s*#/.test(l))
  while (lines.length && !lines[0]!.trim()) lines.shift()
  return lines.slice(0, 45).join('\n').trim() || null
}
const bullets = (v: unknown, max: number, len = 400): string[] =>
  (Array.isArray(v) ? v : []).map(x => oneLine(x, len)).filter((x): x is string => !!x).slice(0, max)

/** Letters and digits only, lower case: how a quote is compared with the messages. */
export const norm = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

/** The model's answer as an object: tolerates a ```json fence and words around it. */
export function parseJsonReply(text: string): any | null {
  const t = String(text ?? '').replace(/```(?:json)?/gi, '')
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    const j = JSON.parse(t.slice(a, b + 1))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------- quotes

/**
 * One message as the code knows it: its day (in his time zone), who wrote it ("me" = him, "them" = the person
 * the page is about, "other" = someone else in a group, with their name), its words.
 */
export type QuoteLine = { day: string; who: 'me' | 'them' | 'other'; name?: string; text: string }

/** "2026-11-13 them: the words" -> its parts; null = not in that form. */
export function parseQuote(q: string): { day: string; who: string; words: string } | null {
  const m = /^(\d{4}-\d\d-\d\d) ([^:]{1,60}): (.+)$/.exec(q.replace(/^-\s+/, '').trim())
  if (!m) return null
  const words = m[3]!.trim().replace(/^["“”'‘’«]+|["“”'‘’»]+$/g, '').trim()
  return { day: m[1]!, who: m[2]!.trim(), words }
}

/**
 * Is this quote really in the messages? Word for word (whole words, letters and digits, case aside) inside ONE
 * message of that day, from that writer: "me" = him, "them" = the person, a name = the person or the group member
 * of that first name, one unbroken run of its words ("..." only at an end). Short quotes (under 8 letters and
 * digits) prove nothing and do not count.
 */
export function quoteFound(q: string, lines: QuoteLine[]): boolean {
  const p = parseQuote(q)
  if (!p) return false
  // a "..." at either end only says the message goes on; one in the middle could leave out a "not": not a quote
  const words = p.words.replace(/^(?:\.\.\.|…)\s*|\s*(?:\.\.\.|…)$/g, '')
  if (/\.\.\.|…/.test(words)) return false
  const parts = [norm(words)].filter(Boolean)
  if (!parts.length || parts.join(' ').length < 8) return false
  const sp = norm(p.who)
  const first = (n: string) => norm(n).split(' ')[0] ?? ''
  const byWriter = (l: QuoteLine) => /^(me|him)$/.test(sp) ? l.who === 'me'
    : /^(them|they)$/.test(sp) ? l.who === 'them'
    : l.who === 'them' || (l.who === 'other' && !!l.name && first(l.name) === first(sp))
  return lines.some(l => {
    if (l.day !== p.day || !byWriter(l)) return false
    const t = ` ${norm(l.text)} `
    let at = 0
    for (const x of parts) {
      const i = t.indexOf(` ${x} `, at)
      if (i < 0) return false
      at = i + x.length + 1
    }
    return true
  })
}

// ---------------------------------------------------------------------------- refresh: a patch for a person

export type PersonPatch = {
  about: string | null
  who: string | null; work: string | null; where: string | null
  sections: Record<string, string>
  groupNotes: string[]
  evidence: string[]
  card: { one_line: string | null; relationship: string | null; closeness: number | null; company: string | null; role: string | null; city: string | null; open_loops: string[] | null }
  dropped: string[] // what was thrown away, for the log (never message text)
}

/**
 * Clean what the model answered. Anything of the wrong type is dropped, not guessed at.
 * A quote is kept only when it is dated and its words are in the new messages (`delta`).
 */
export function cleanPersonPatch(raw: any, delta: QuoteLine[]): PersonPatch {
  const dropped: string[] = []
  const g = raw?.at_a_glance ?? {}
  const sections: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw?.sections ?? {})) {
    const title = PATCHABLE.find(t => String(k).toLowerCase().startsWith(t.toLowerCase()))
    if (!title) { if (v != null) dropped.push(`section "${String(k).slice(0, 30)}" is not one a refresh may change`); continue }
    const b = bodyText(v)
    if (b) sections[title] = b
  }
  const evidence: string[] = []
  for (const q of bullets(raw?.evidence_add, 3, 320)) {
    if (!quoteFound(q, delta)) { dropped.push('a quote that is not in the new messages'); continue }
    evidence.push(q)
  }
  const c = raw?.card ?? {}
  const rel = oneLine(c.relationship, 40)
  if (rel && !RELS.includes(rel)) dropped.push(`relationship "${rel}" is not one of the known kinds`)
  const close = Number(c.closeness)
  return {
    about: oneLine(raw?.last_contact_about, 200),
    who: oneLine(g.who, 400), work: oneLine(g.work, 400), where: oneLine(g.where, 300),
    sections,
    groupNotes: bullets(raw?.in_group_chats_add, 3, 400),
    evidence,
    card: {
      one_line: oneLine(c.one_line, 140), relationship: rel && RELS.includes(rel) ? rel : null,
      closeness: Number.isInteger(close) && close >= 1 && close <= 5 ? close : null,
      company: oneLine(c.company, 80), role: oneLine(c.role, 80), city: oneLine(c.city, 60),
      open_loops: Array.isArray(c.open_loops) ? bullets(c.open_loops, 8, 160) : null,
    },
    dropped,
  }
}

export type PersonCtx = {
  today: string
  /** set when the 1:1 chat has new messages: fresh counts and who wrote last */
  chat?: { messages: number; first: string; last: string; lastFrom: 'me' | 'them' }
  /** date of the newest message used (1:1 or group) */
  last: string
  /** the code's own "Groups in common" line for "In group chats" (no model) */
  groupsLine?: string
}

const setBody = (s: Sec, text: string) => { s.body = [...text.split('\n'), ''] }
const stampHead = (head: string[], today: string, counts?: string) => {
  const i = head.findIndex(l => l.startsWith('Built '))
  if (i < 0) return
  let l = head[i]!.replace(/ Refreshed \d{4}-\d\d-\d\d\./, '')
  if (counts) l = l.replace(/\(\d+ messages, \S+ to \S+\)/, counts)
  head[i] = l.includes(' Private:') ? l.replace(' Private:', ` Refreshed ${today}. Private:`) : `${l} Refreshed ${today}.`
}
const GROUPS_LINE = /^- Groups in common\b/

/** Apply a cleaned patch to a person's page. Only the named lines and sections change. */
export function applyPersonPatch(md: string, p: PersonPatch, ctx: PersonCtx): string {
  const page = splitPage(md)
  stampHead(page.head, ctx.today, ctx.chat && `(${ctx.chat.messages} messages, ${ctx.chat.first} to ${ctx.chat.last})`)
  const glance = findSec(page, 'At a glance')
  if (glance) {
    const put = (prefix: string, value: string | null) => {
      if (!value) return
      const i = glance.body.findIndex(l => l.startsWith(prefix))
      if (i >= 0) glance.body[i] = `${prefix} ${value}`
    }
    put('- Who they are to him:', p.who)
    put('- Work:', p.work)
    put('- Where:', p.where)
    if (ctx.chat) put('- Last contact:', `${ctx.chat.last}, ${ctx.chat.lastFrom}${p.about ? `, ${p.about}` : ''}`)
  }
  for (const [title, text] of Object.entries(p.sections)) {
    const s = findSec(page, title)
    if (!s) continue
    // a line the model carried over comes back exactly as it stood (models re-type quotation marks and dashes)
    const stood = new Map(s.body.filter(l => l.trim()).map(l => [norm(l), l]))
    setBody(s, text.split('\n').map(l => stood.get(norm(l)) ?? l).join('\n'))
    if (title === 'Open loops') s.title = `Open loops (as of ${ctx.last})`
  }
  const gl = findSec(page, 'In group chats')
  if (gl && ctx.groupsLine) { // the code's own line: which groups they share (no model)
    const i = gl.body.findIndex(l => GROUPS_LINE.test(l))
    if (i >= 0) gl.body[i] = ctx.groupsLine
  }
  if (p.groupNotes.length) {
    let s = findSec(page, 'In group chats')
    if (!s) {
      s = { title: 'In group chats', body: [''] }
      const at = page.secs.findIndex(x => x.title.startsWith('Evidence'))
      page.secs.splice(at < 0 ? page.secs.length : at, 0, s)
    }
    const all = [...s.body.filter(l => l.trim() && !/^- (nothing|none)\b/i.test(l)), ...p.groupNotes.map(n => `- ${n}`)]
    // the build's own lines stay; of the dated lines later nights added (dated after the build), the oldest make room
    const built = builtOn(page)
    while (all.length > 24) {
      const i = all.findIndex(l => (/^- [^:]{1,80} \((\d{4}-\d\d-\d\d)\): /.exec(l)?.[1] ?? '') > built)
      if (i < 0) break
      all.splice(i, 1)
    }
    setBody(s, all.join('\n'))
  }
  if (p.evidence.length) {
    const s = findSec(page, 'Evidence')
    if (s) {
      const kept = s.body.filter(l => l.trim() && !/^- (none|nothing)\b/i.test(l))
      const have = new Set(kept.map(norm))
      const all = [...kept, ...p.evidence.map(q => `- ${q}`).filter(q => !have.has(norm(q)))]
      // The quotes the page was built on always stay. Of the ones later nights added (dated after the build), the newest 8.
      const built = builtOn(page)
      const later = all.filter(l => (/^- (\d{4}-\d\d-\d\d) /.exec(l)?.[1] ?? '') > built)
      const drop = new Set(later.slice(0, Math.max(0, later.length - 8)))
      setBody(s, all.filter(l => !drop.has(l)).join('\n'))
    }
  }
  return joinPage(page)
}
const builtOn = (p: Page) => /^Built (\d{4}-\d\d-\d\d)/.exec(p.head.find(l => l.startsWith('Built ')) ?? '')?.[1] ?? '9999'

/** What must never change in a refresh. Returns what is wrong ([] = fine). */
export function guardPage(before: string, after: string): string[] {
  const a = splitPage(before), b = splitPage(after)
  const problems: string[] = []
  const strip = (t: string) => t.replace(/\s*\(as of [^)]*\)/, '')
  const titlesB = b.secs.map(s => strip(s.title)).filter(t => t !== 'In group chats' || a.secs.some(s => s.title === 'In group chats'))
  if (a.secs.map(s => strip(s.title)).join('|') !== titlesB.join('|')) problems.push('the sections changed')
  const fixed = (p: Page) => (findSec(p, 'At a glance')?.body ?? []).filter(l => /^- Chat ref:/.test(l)).join('\n')
  if (fixed(a) !== fixed(b)) problems.push('the chat ref line changed')
  if (a.head[0] !== b.head[0]) problems.push('the title changed')
  if (after.length < before.length * 0.6) problems.push('the page lost more than a third of its text')
  if (after.split('```').length > before.split('```').length) problems.push('a code fence got in')
  if (hasNumber(after) && !hasNumber(before)) problems.push('a phone number got in')
  const built = /^Built (\d{4}-\d\d-\d\d)/.exec(a.head.find(l => l.startsWith('Built ')) ?? '')?.[1] ?? ''
  const evB = new Set(findSec(b, 'Evidence')?.body ?? [])
  if ((findSec(a, 'Evidence')?.body ?? []).some(l => l.trim() && (/^- (\d{4}-\d\d-\d\d) /.exec(l)?.[1] ?? '') <= built && /^- \d{4}/.test(l) && !evB.has(l))) problems.push('a quote the page was built on is gone')
  return problems
}

export function applyCardPatch(card: any, p: PersonPatch, ctx: PersonCtx): any {
  const out = { ...card }
  for (const k of ['one_line', 'relationship', 'company', 'role', 'city'] as const) if (p.card[k] != null) out[k] = p.card[k]
  // how close someone is decides where they stand in the list the assistant reads: one night's messages move it one step at most
  if (p.card.closeness != null) {
    const was = Math.min(5, Math.max(1, Number(card.closeness) || 1))
    out.closeness = Math.min(was + 1, Math.max(was - 1, p.card.closeness))
  }
  if (p.card.open_loops) out.open_loops = p.card.open_loops
  if (ctx.chat) {
    out.last_contact = ctx.chat.last
    out.last_from = ctx.chat.lastFrom
    out.messages = ctx.chat.messages
  } else if (!out.last_contact || String(out.last_contact) < ctx.last) {
    out.last_contact = ctx.last
  }
  out.refreshed = ctx.today
  return out
}

// ---------------------------------------------------------------------------- a first page for a person

export type NewPersonFacts = {
  name: string; chat: number; slug: string; messages: number; first: string; last: string; lastFrom: 'me' | 'them'; today: string
  /** the code's own "Groups in common" line ("- Groups in common: none" when none) */
  groupsLine: string
}
export type NewPage = { profile: string; card: any; quotesKept: number; quotesDropped: number }

/**
 * A page for someone he really talks to, from the model's whole-page answer. null = unusable (a section is
 * missing). The frame comes from the code: the title line, the "Built" line, the chat ref, the last contact,
 * the "Groups in common" line. Every quote under Evidence is checked against `lines` (the messages the model
 * was shown): one not found word for word is dropped, and the page says so.
 */
export function newPersonPage(raw: any, f: NewPersonFacts, lines: QuoteLine[]): NewPage | null {
  const text = str(raw?.profile, 20000)
  if (!text) return null
  const page = splitPage(text)
  const secs: Sec[] = []
  for (const t of PAGE_SECTIONS) { // each section once (the first), in the fixed order, under its own plain title
    const s = findSec(page, t)
    if (!s) return null
    secs.push({ title: t, body: [...s.body.filter(l => !/^\s*#/.test(l)).join('\n').trim().split('\n'), ''] })
  }
  page.secs = secs
  const title = (page.head.find(l => l.startsWith('# ')) ?? `# ${f.name}`).slice(0, 120)
  const glance = findSec(page, 'At a glance')!
  const keep = glance.body.filter(l => l.trim() && !/^- (Number|Phone|Chat ref|LinkedIn|Last contact):/i.test(l))
  const about = oneLine(raw?.last_contact_about, 200)
  const get = (prefix: string, fallback: string) => keep.find(l => l.startsWith(prefix)) ?? `${prefix} ${fallback}`
  glance.body = [
    get('- Who they are to him:', 'not known'),
    get('- Work:', 'not known'),
    get('- Where:', 'not known'),
    `- Last contact: ${f.last}, ${f.lastFrom}${about ? `, ${about}` : ''}`,
    `- Chat ref: c${f.chat} (read it with read_chat)`,
    '',
  ]
  const groups = findSec(page, 'In group chats')!
  const gbody = groups.body.filter(l => l.trim() && !GROUPS_LINE.test(l))
  groups.body = [f.groupsLine, ...(gbody.length ? gbody : ['- nothing from group chats']), '']
  const ev = findSec(page, 'Evidence')!
  let kept = 0, dropped = 0
  const evLines = ev.body.filter(l => l.trim()).filter(l => {
    if (!/^- \d{4}-\d\d-\d\d /.test(l)) { dropped++; return false } // not a dated quote
    if (quoteFound(l, lines)) { kept++; return true }
    dropped++; return false
  })
  ev.body = [...(evLines.length ? evLines : ['- none kept (no quote could be matched word for word with the chat)']), '']
  page.head = [title, `Built ${f.today} from his WhatsApp chat (${f.messages} messages, ${f.first} to ${f.last}). Private: stays on this Mac.`, '']
  const c = raw?.card ?? {}
  const rel = oneLine(c.relationship, 40)
  const close = Number(c.closeness)
  const card = {
    slug: f.slug, name: oneLine(c.name, 80) ?? f.name, chat: `c${f.chat}`,
    relationship: rel && RELS.includes(rel) ? rel : 'unknown', one_line: oneLine(c.one_line, 140) ?? '',
    company: oneLine(c.company, 80) ?? '', role: oneLine(c.role, 80) ?? '', city: oneLine(c.city, 60) ?? '',
    closeness: Number.isInteger(close) && close >= 1 && close <= 5 ? close : 1,
    last_contact: f.last, last_from: f.lastFrom, open_loops: bullets(c.open_loops, 8, 160), messages: f.messages, refreshed: f.today,
  }
  const profile = joinPage(page).replace(/\n*$/, '\n')
  return { profile, card, quotesKept: kept, quotesDropped: dropped }
}

/** Does a page have every section, in order, under its plain title? (what the checks report) */
export function pageProblems(md: string, sections = PAGE_SECTIONS): string[] {
  const p = splitPage(md)
  const titles = p.secs.map(s => s.title.replace(/\s*\(as of [^)]*\)/, ''))
  const problems: string[] = []
  for (const t of sections) if (!titles.some(x => x.startsWith(t))) problems.push(`no "${t}" section`)
  if (!p.head[0]?.startsWith('# ')) problems.push('no title')
  if (!p.head.some(l => l.startsWith('Built '))) problems.push('no "Built" line')
  return problems
}

// ---------------------------------------------------------------------------- deeper (hand-made) folders

export const RECENT_SECTIONS = ['What is going on', 'Open between them', 'Dates and plans mentioned', 'Mood and tone lately', 'Last exchange']

/**
 * `recent.md` beside a hand-made folder's own files (which the nightly job never edits): the last
 * days of the chat, rewritten each night there was something new. null = the answer is unusable.
 */
export function recentPage(text: string, f: { name: string; today: string; from: string; to: string; lines: number }): string | null {
  const page = splitPage(breaks(String(text ?? '')).replace(/```(?:markdown|md)?/gi, ''))
  const secs: Sec[] = []
  for (const t of RECENT_SECTIONS) {
    const s = findSec(page, t)
    if (!s) return null
    const body = s.body.filter(l => !/^\s*#/.test(l)).join('\n').trim().split('\n').slice(0, 30)
    secs.push({ title: t, body: [...body, ''] })
  }
  return redactNumbers(joinPage({
    head: [
      `# Recent with ${f.name} (${f.from} to ${f.to})`,
      `Rewritten ${f.today} by the nightly people notes from the last ${f.lines} messages of the 1:1 chat. Private: stays on this Mac. The other files in this folder were made by hand and are never touched by the nightly job.`,
      '',
    ],
    secs,
  }))
}

// ---------------------------------------------------------------------------- group pages

export type GroupPatch = { what_it_is: string | null; kind: string | null; his_role: string | null; topics_add: string[]; for_him: string[] | null }
export function cleanGroupPatch(raw: any): GroupPatch {
  return {
    what_it_is: oneLine(raw?.what_it_is, 500), kind: oneLine(raw?.kind, 40), his_role: oneLine(raw?.his_role, 200),
    topics_add: bullets(raw?.topics_add, 3, 300), for_him: Array.isArray(raw?.for_him) ? bullets(raw.for_him, 12, 400) : null,
  }
}
export type GroupCounts = { lines: number; first: string; last: string; members: number; mine: number }
const groupHead = (head: string[], c: GroupCounts, today?: string) => {
  const i = head.findIndex(l => l.startsWith('Built '))
  if (i < 0) return
  let l = head[i]!.replace(/\(\d+ messages, \S+ to \S+; \d+ members; he wrote \d+\)/, `(${c.lines} messages, ${c.first} to ${c.last}; ${c.members} members; he wrote ${c.mine})`)
  if (today) {
    l = l.replace(/ Refreshed \d{4}-\d\d-\d\d\./, '')
    l = l.includes(' Private:') ? l.replace(' Private:', ` Refreshed ${today}. Private:`) : `${l} Refreshed ${today}.`
  }
  head[i] = l
}
/** Counts only (no model): the first line of a group page stays true every night. */
export function touchGroupPage(md: string, c: GroupCounts): string {
  const page = splitPage(md)
  groupHead(page.head, c)
  return joinPage(page)
}
export function applyGroupPatch(md: string, p: GroupPatch, c: GroupCounts, today: string): string {
  const page = splitPage(md)
  groupHead(page.head, c, today)
  const what = findSec(page, 'What it is')
  if (what) {
    const i = what.body.findIndex(l => l.startsWith('- ') && !l.startsWith('- Kind:'))
    if (p.what_it_is && i >= 0) what.body[i] = `- ${p.what_it_is}`
    const k = what.body.findIndex(l => l.startsWith('- Kind:'))
    if (k >= 0 && (p.kind || p.his_role)) {
      const m = /^- Kind: (.*?)\. His part in it: (.*)$/.exec(what.body[k]!)
      what.body[k] = `- Kind: ${p.kind ?? m?.[1] ?? 'other'}. His part in it: ${p.his_role ?? m?.[2] ?? 'not clear'}`
    }
  }
  const topics = findSec(page, 'What gets discussed')
  if (topics && p.topics_add.length) {
    const kept = topics.body.filter(l => l.trim() && !/^- nothing noted$/.test(l))
    const have = new Set(kept.map(norm))
    const all = [...kept, ...p.topics_add.map(t => `- ${t}`).filter(t => !have.has(norm(t)))]
    setBody(topics, all.slice(Math.max(0, all.length - 16)).join('\n'))
  }
  const open = findSec(page, 'Open or important for him')
  if (open && p.for_him) {
    const stood = new Map(open.body.filter(l => l.trim()).map(l => [norm(l), l])) // a line carried over comes back exactly as it stood
    setBody(open, p.for_him.length ? p.for_him.map(t => stood.get(norm(`- ${t}`)) ?? `- ${t}`).join('\n') : '- nothing noted')
  }
  return joinPage(page)
}
export function guardGroupPage(before: string, after: string): string[] {
  const a = splitPage(before), b = splitPage(after)
  const problems: string[] = []
  if (a.secs.map(s => s.title).join('|') !== b.secs.map(s => s.title).join('|')) problems.push('the sections changed')
  for (const keep of ['People in it he deals with']) {
    if ((findSec(a, keep)?.body ?? []).join('\n') !== (findSec(b, keep)?.body ?? []).join('\n')) problems.push(`"${keep}" changed`)
  }
  if (a.head[0] !== b.head[0]) problems.push('the title changed')
  if (after.length < before.length * 0.6) problems.push('the page lost more than a third of its text')
  if (hasNumber(after) && !hasNumber(before)) problems.push('a phone number got in')
  return problems
}
/** A first page for a group. `people` = the code's own list of members with a page (no model). */
export function newGroupPage(p: GroupPatch, g: { name: string; chat: number } & GroupCounts, today: string, people: string[] = []): string | null {
  if (!p.what_it_is) return null
  const page = [
    `# ${oneLine(g.name, 100) ?? 'Unnamed group'}`,
    `Built ${today} from the group chat (${g.lines} messages, ${g.first} to ${g.last}; ${g.members} members; he wrote ${g.mine}). Private: stays on this Mac. Chat ref c${g.chat}.`,
    '',
    '## What it is',
    `- ${p.what_it_is}`,
    `- Kind: ${p.kind ?? 'other'}. His part in it: ${p.his_role ?? 'not clear'}`,
    '',
    '## What gets discussed',
    ...(p.topics_add.length ? p.topics_add.map(t => `- ${t}`) : ['- nothing noted']),
    '',
    '## Open or important for him',
    ...(p.for_him?.length ? p.for_him.map(t => `- ${t}`) : ['- nothing noted']),
    '',
    '## People in it he deals with',
    ...(people.length ? people.map(x => `- ${x}`) : ['- nobody noted']),
    '',
  ].join('\n')
  return redactNumbers(page)
}

const cell = (s: unknown, n: number) => String(s ?? '').replace(/[\n|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
/**
 * One line of groups/INDEX.md: "- slug | name | kind | what it is | N members | N msgs (his M) | last DATE | cNN".
 * The line is found by its chat ref (the last cell). With `fresh`, kind and "what it is" change too; a group not
 * listed yet is added at the end.
 */
export function updateGroupIndex(index: string, g: { gslug: string; name: string; chat: number } & GroupCounts, fresh?: { kind: string | null; what_it_is: string | null }): string {
  const lines = index.split('\n')
  const tail = `${g.members} members | ${g.lines} msgs (his ${g.mine}) | last ${g.last} | c${g.chat}`
  const i = lines.findIndex(l => l.startsWith('- ') && l.endsWith(` | c${g.chat}`))
  if (i < 0) {
    const row = `- ${g.gslug} | ${cell(g.name, 60)} | ${cell(fresh?.kind ?? 'other', 30)} | ${cell(fresh?.what_it_is ?? '', 140)} | ${tail}`
    while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop()
    if (!lines.some(l => l.startsWith('- '))) lines.push('') // the first row: one blank line under the header
    return [...lines, row, ''].join('\n')
  }
  const cells = lines[i]!.split(' | ')
  if (cells.length < 8) return index
  const lead = cells.slice(0, cells.length - 4) // slug, name, kind, what it is (which may itself hold " | ")
  if (fresh?.kind) lead[2] = cell(fresh.kind, 30)
  if (fresh?.what_it_is) lead.splice(3, lead.length - 3, cell(fresh.what_it_is, 140))
  lines[i] = `${lead.join(' | ')} | ${tail}`
  return lines.join('\n')
}
