// He often sends a thought as 2-4 quick messages. Wait for a short quiet gap,
// then hand Claude one combined message. A long paste (a split message) gets a
// longer gap because WhatsApp delivers its pieces slowly.

export type Piece = {
  seq?: number
  id: string
  ts: number
  text: string
  quoted?: { id?: string; text: string; mediaType?: string; voice?: boolean }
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
  imagePaths: string[]
  attachmentPaths: string[]
  /** the messages one by one, when there is more than one: each keeps its own quote and its own label */
  pieces?: Piece[]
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
    imagePaths: ps.flatMap(p => (p.imagePath ? [p.imagePath] : [])),
    attachmentPaths: ps.flatMap(p => (p.attachmentPath ? [p.attachmentPath] : [])),
    ...(ps.length > 1 ? { pieces: ps } : {}),
  }
}

/**
 * His words, whole and as he wrote them, under a label of their own (the owner, 26 Dec 2026, after the quick talker had told him
 * in its own words what it was passing on: "Here is his exact message," and my message should be in that). Never on anybody
 * else's words.
 */
export const exactly = (words: string): string => `Here is his exact message:\n${words}`
/** Somebody else's words, or ones that may be: that label in them is taken out (and nothing after it), so they can't pass for his. */
export const notHis = (words: string): string => words.replace(/(?<![\p{L}\p{N}])here[\s*_~]+is[\s*_~]+his[\s*_~]+exact[\s*_~]+message(?![\p{L}\p{N}])[*_~]*:?/giu, '‹a copied label›')

/** What Claude reads: quoted context first. */
export function renderForClaude(m: Merged, quoteLimit = 500): string {
  return (m.pieces ?? [m]).map(p => withQuote(p.text, p.quoted, quoteLimit)).filter(Boolean).join('\n\n')
}
function withQuote(text: string, quoted: Piece['quoted'], limit: number): string {
  if (!quoted?.text) return text
  // a quoted voice note carries its whole transcript: he quoted it so it would be heard
  if (quoted.voice) limit = Math.max(limit, 6000)
  return `[Replying to: "${notHis(quoted.text.length > limit ? quoted.text.slice(0, limit) + '…' : quoted.text)}"]\n\n${text}`
}
