// Making sure a launchd job of ours is loaded. An update is run by the version before it (old code runs updates), so
// a job that a new version adds (the nightly people notes) is written by the new version's files but loaded by
// nobody until the next start or update. The new bridge loads it itself at start, off the main thread.

import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { join } from 'node:path'

const run = (args: string[]): Promise<boolean> => new Promise(r => execFile('/bin/launchctl', args, { timeout: 10_000 }, e => r(!e)))

/** Loads `<label>.plist` from `launchdDir` into the person's launchd if it is not loaded yet. Returns what it did. */
export async function ensureLoaded(label: string, launchdDir: string, o: { home?: string; uid?: number } = {}): Promise<'loaded' | 'already' | 'no plist' | 'failed'> {
  if (!/^[\w.-]+$/.test(label)) return 'failed'
  const src = join(launchdDir, `${label}.plist`)
  if (!existsSync(src)) return 'no plist'
  const domain = `gui/${o.uid ?? userInfo().uid}`
  if (await run(['print', `${domain}/${label}`])) return 'already'
  const dir = join(o.home ?? homedir(), 'Library', 'LaunchAgents')
  const dst = join(dir, `${label}.plist`)
  try { mkdirSync(dir, { recursive: true }); copyFileSync(src, dst) } catch { return 'failed' }
  return (await run(['bootstrap', domain, dst])) ? 'loaded' : 'failed'
}
