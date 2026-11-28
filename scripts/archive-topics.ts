// Moves topics untouched for 30 days from home/topics to home/topics/archive
// (page + its .log.md, and the INDEX line). Nothing is ever deleted.
//   node scripts/archive-topics.ts [topicsDir]
// Run by the session keeper a few times a day; safe to run any time.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseIndex, staleTopics, withoutSlugs } from '../src/lib/topics.ts'
import { isMain } from '../src/lib/paths.ts'

export function archiveTopics(dir: string, now = Date.now()): string[] {
  const indexPath = join(dir, 'INDEX.md')
  if (!existsSync(indexPath)) return []
  const text = readFileSync(indexPath, 'utf8')
  const index = parseIndex(text)
  const page = (slug: string) => join(dir, `${slug}.md`)
  const stale = staleTopics(index, s => (existsSync(page(s)) ? statSync(page(s)).mtimeMs : null), now)
  if (!stale.length) return []
  const arch = join(dir, 'archive')
  mkdirSync(arch, { recursive: true })
  const archIndex = join(arch, 'INDEX.md')
  if (!existsSync(archIndex)) writeFileSync(archIndex, '# Archived topics\nMoved here after 30 days untouched. To reopen one, move its files back to topics/ and its line back to topics/INDEX.md.\n\n')
  for (const slug of stale) {
    for (const f of [`${slug}.md`, `${slug}.log.md`]) {
      if (!existsSync(join(dir, f))) continue
      const target = existsSync(join(arch, f)) ? join(arch, f.replace(/\.md$/, `.${now}.md`)) : join(arch, f)
      renameSync(join(dir, f), target)
    }
    appendFileSync(archIndex, index.find(t => t.slug === slug)!.line + '\n')
  }
  writeFileSync(indexPath, withoutSlugs(text, stale))
  return stale
}

if (isMain(import.meta.url)) {
  const dir = process.argv[2] ?? new URL('../home/topics', import.meta.url).pathname
  const moved = archiveTopics(dir)
  if (moved.length) console.log(`archived topics: ${moved.join(', ')}`)
}
