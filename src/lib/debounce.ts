// He often sends a thought as 2-4 quick messages. Wait for a short quiet gap,
// then hand Claude one combined message. A long paste (a split message) gets a
// longer gap because WhatsApp delivers its pieces slowly.

export type Piece = {
  seq?: number
  id: string
  ts: number
  text: string
  quoted?: { id?: string; text: string; mediaType?: string; voice?: boolean }
  /** a message he passed on (WhatsApp's Forwarded label) */
  forwarded?: boolean
  /** the bridge's own note on a forwarded piece, kept out from under its label */
  note?: string
  imagePath?: string
  attachmentPath?: string
  mediaType?: string
}

export type Merged = {
  seqs: number[]
  ids: string[]
  lastId: string
  ts: number
  text: string
  quoted?: { id?: string; text: string; mediaType?: string; voice?: boolean }
  /** each piece's own words with its quote and Forwarded label, in order */
  parts: Pick<Piece, 'text' | 'quoted' | 'forwarded' | 'note'>[]
  imagePaths: string[]
  attachmentPaths: string[]
}

type Timers = {
  set: (fn: () => void, ms: number) => unknown
  clear: (h: unknown) => void
}

export class Debouncer {
  private pending: Piece[] = []
  private handle: unknown = null
  private delayMs: number
  private longDelayMs: number
  private longThreshold: number
  private onFlush: (m: Merged) => void
  private timers: Timers

  constructor(
    opts: { delayMs: number; longDelayMs: number; longThreshold: number },
    onFlush: (m: Merged) => void,
    timers: Timers = { set: (f, ms) => setTimeout(f, ms), clear: h => clearTimeout(h as any) },
  ) {
    this.delayMs = opts.delayMs
    this.longDelayMs = opts.longDelayMs
    this.longThreshold = opts.longThreshold
    this.onFlush = onFlush
    this.timers = timers
  }

  /** quickMs: this piece already waited elsewhere (the bridge held it for the talker), so only a short gap is needed */
  push(p: Piece, quickMs?: number): void {
    this.pending.push(p)
    if (this.handle !== null) this.timers.clear(this.handle)
    const wait = p.text.length >= this.longThreshold ? this.longDelayMs : quickMs != null ? Math.min(quickMs, this.delayMs) : this.delayMs
    this.handle = this.timers.set(() => this.flush(), wait)
  }

  flush(): void {
    if (this.handle !== null) this.timers.clear(this.handle)
    this.handle = null
    if (!this.pending.length) return
    const ps = this.pending
    this.pending = []
    this.onFlush(merge(ps))
  }

  get size(): number {
    return this.pending.length
  }
}

export function merge(ps: Piece[]): Merged {
  return {
    seqs: ps.flatMap(p => (p.seq == null ? [] : [p.seq])),
    ids: ps.map(p => p.id),
    lastId: ps[ps.length - 1]!.id,
    ts: ps[ps.length - 1]!.ts,
    text: ps.map(p => p.text).filter(Boolean).join('\n'),
    quoted: ps.find(p => p.quoted)?.quoted,
    parts: ps.map(p => ({ text: p.text, ...(p.quoted ? { quoted: p.quoted } : {}), ...(p.forwarded ? { forwarded: true } : {}), ...(p.note ? { note: p.note } : {}) })),
    imagePaths: ps.flatMap(p => (p.imagePath ? [p.imagePath] : [])),
    attachmentPaths: ps.flatMap(p => (p.attachmentPath ? [p.attachmentPath] : [])),
  }
}

/** What Claude reads: quoted context first. A burst with a forward or several quotes keeps each label above its own words. */
export function renderForClaude(m: Merged, quoteLimit = 500): string {
  const quotes = new Set(m.parts.flatMap(p => (p.quoted?.text ? [p.quoted.id ?? p.quoted.text] : [])))
  if (!m.parts.some(p => p.forwarded) && quotes.size <= 1) return m.quoted?.text ? `${replyingTo(m.quoted, quoteLimit)}\n\n${m.text}` : m.text
  return m.parts
    .filter(p => p.text || p.quoted?.text)
    .map(p => [p.forwarded ? FORWARDED : '', p.quoted?.text ? replyingTo(p.quoted, quoteLimit) : '', p.text].filter(Boolean).join('\n') + (p.note ? `\n\n${p.note}` : ''))
    .join('\n\n')
}

const FORWARDED = '[Forwarded: a message he passed on, not words he typed]'

function replyingTo(quoted: NonNullable<Piece['quoted']>, quoteLimit: number): string {
  // a quoted voice note carries its whole transcript: he quoted it so it would be heard
  const limit = quoted.voice ? Math.max(quoteLimit, 6000) : quoteLimit
  const q = quoted.text.length > limit ? quoted.text.slice(0, limit) + '…' : quoted.text
  return `[Replying to: "${q}"]`
}
