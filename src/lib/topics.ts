// The topic notebook (home/topics): one page per WhatsApp project/thread, listed
// in INDEX.md as `- slug | one-line summary | YYYY-MM-DD` (last touched).
// Topics untouched for STALE_DAYS move to topics/archive/ - moved, never deleted.

export const STALE_DAYS = 30

export type IndexLine = { slug: string; summary: string; date: string; line: string }

const LINE = /^- ([a-z0-9][a-z0-9-]*) \| (.*) \| (\d{4}-\d{2}-\d{2})\s*$/

export function parseIndex(text: string): IndexLine[] {
  const out: IndexLine[] = []
  for (const line of text.split('\n')) {
    const m = line.match(LINE)
    if (m) out.push({ slug: m[1]!, summary: m[2]!, date: m[3]!, line })
  }
  return out
}

/**
 * Topics to archive: INDEX date AND the page's own last edit are both older than
 * `days` (a page edited without its INDEX date being bumped stays put).
 */
export function staleTopics(index: IndexLine[], pageMtimeMs: (slug: string) => number | null, now: number, days = STALE_DAYS): string[] {
  const cutoff = now - days * 86400_000
  return index
    .filter(t => {
      const d = Date.parse(t.date + 'T00:00:00Z')
      const m = pageMtimeMs(t.slug)
      return Number.isFinite(d) && d < cutoff && m != null && m < cutoff
    })
    .map(t => t.slug)
}

/** INDEX text with these slugs' lines removed (everything else, headers included, kept as is). */
export function withoutSlugs(text: string, slugs: string[]): string {
  const drop = new Set(slugs)
  return text.split('\n').filter(l => { const m = l.match(LINE); return !(m && drop.has(m[1]!)) }).join('\n')
}
