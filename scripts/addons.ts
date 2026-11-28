// Build your own feature: check an add-on the way the bridge will, before he is asked (docs/addons.md has the format).
//
//   node scripts/addons.ts check NAME     read it, run its tests; exit 0 only if both are fine
//   node scripts/addons.ts list           every add-on, on or off
//   node scripts/addons.ts dir            where add-ons live on this Mac
//
// It never switches anything on: only his yes in the chat does.

import { join } from 'node:path'
import { addonsDirFor, loadAddons, readAddon, runTests } from '../src/lib/addons.ts'
import { STATE_DIR, isMain } from '../src/lib/paths.ts'

export async function check(name: string, dir = addonsDirFor(STATE_DIR)): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = []
  let a
  try { a = readAddon(join(dir, name)) } catch (e) { return { ok: false, lines: [`not ready: the add-on ${(e as Error).message}`] } }
  lines.push(`read: ${a.manifest.title} (${a.rules ? 'rules, ' : ''}${a.skills.length} skill(s), ${a.manifest.tasks.length} task(s))`)
  const r = await runTests(a)
  lines.push(r.ok ? `tests: ${r.passed} passed` : `tests: NOT passed (${r.passed} passed, ${r.failed} failed)\n${r.tail}`)
  return { ok: r.ok, lines }
}

if (isMain(import.meta.url)) {
  const [mode, name] = process.argv.slice(2)
  const dir = addonsDirFor(STATE_DIR)
  if (mode === 'check' && name) {
    const r = await check(name, dir)
    for (const l of r.lines) console.log(l)
    process.exit(r.ok ? 0 : 1)
  } else if (mode === 'list') {
    for (const a of loadAddons(dir, STATE_DIR).all) console.log(`${a.state.padEnd(6)} ${a.name}  ${a.title}${a.why ? ` (${a.why})` : ''}`)
  } else if (mode === 'dir') {
    console.log(dir)
  } else {
    console.error('usage: addons.ts check NAME | list | dir')
    process.exit(2)
  }
}
