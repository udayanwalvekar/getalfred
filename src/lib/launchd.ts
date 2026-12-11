// Making sure a launchd job of ours is loaded. An update is run by the version before it (old code runs updates), so
// a job that a new version adds (the nightly people notes) is written by the new version's files but loaded by
// nobody until the next start or update. The new bridge loads it itself at start, off the main thread.

import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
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

/** Stops a job of ours and takes its file out of LaunchAgents (a part switched off). */
export async function ensureUnloaded(label: string, o: { home?: string; uid?: number } = {}): Promise<'unloaded' | 'already' | 'failed'> {
  if (!/^[\w.-]+$/.test(label)) return 'failed'
  const domain = `gui/${o.uid ?? userInfo().uid}`
  const dst = join(o.home ?? homedir(), 'Library', 'LaunchAgents', `${label}.plist`)
  const was = await run(['print', `${domain}/${label}`])
  if (was && !(await run(['bootout', `${domain}/${label}`]))) return 'failed'
  try { rmSync(dst, { force: true }) } catch {}
  return was ? 'unloaded' : 'already'
}

/** Restarts a loaded job (its process ends; launchd starts it again at once). */
export function kickstart(label: string, o: { uid?: number } = {}): Promise<boolean> {
  if (!/^[\w.-]+$/.test(label)) return Promise.resolve(false)
  return run(['kickstart', '-k', `gui/${o.uid ?? userInfo().uid}/${label}`])
}
