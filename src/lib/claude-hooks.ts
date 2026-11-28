// "Message from your Claude": the two small hooks the product adds to the person's own Claude Code settings
// (~/.claude/settings.json, or the folder CLAUDE_CONFIG_DIR named at setup). Stop shows a check's exact words
// under the reply in that chat; UserPromptSubmit reads the person's next prompt there as the answer. Both run
// scripts/terminal-hook.sh of the version in use, which exits at once in every chat with nothing waiting.
//
// Adding and removing touch only our two entries: every other key, hook and setting stays exactly as it was. Claude
// Code writes the file as JSON with two-space indents and a newline at the end, so a file it wrote comes back byte
// for byte after add + remove (test/terminal.test.ts checks that). A file that is not plain JSON is never touched.

import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

export const HOOK_SCRIPT = 'terminal-hook.sh'
const EVENTS = { Stop: 'stop', UserPromptSubmit: 'prompt' } as const
const TIMEOUTS = { Stop: 20, UserPromptSubmit: 15 } as const
type Event = keyof typeof EVENTS

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
/** The script of the version in use, through the `current` link (an update needs no new hooks). */
export const hookScript = (appDir: string) => join(appDir, 'current', 'scripts', HOOK_SCRIPT)

/**
 * What Claude Code runs. If the product's folder is gone (deleted by hand), it does nothing and exits 0, so a
 * leftover hook never shows an error in his chats.
 */
export function hookCommand(appDir: string, event: Event): string {
  return `f=${sq(hookScript(appDir))}; [ -f "$f" ] && exec /bin/sh "$f" ${EVENTS[event]}; exit 0`
}

/** One of ours: it runs this product's hook script (from this folder). */
export function isOurs(command: unknown, appDir: string): boolean {
  return typeof command === 'string' && command.includes(hookScript(appDir))
}

export type HookResult = 'added' | 'already' | 'removed' | 'none' | 'unreadable'

/** Tests and an update's self-test run with CLAUDE_WA_NO_CONFIG=1: then only a file in a temporary folder may change. */
export function guard(path: string): void {
  if (process.env.CLAUDE_WA_NO_CONFIG !== '1') return
  let dir = path, rest = ''
  while (!existsSync(dir)) { rest = rest ? join(basename(dir), rest) : basename(dir); const up = dirname(dir); if (up === dir) break; dir = up }
  const real = join(realpathSync(dir), rest)
  const tmp = realpathSync(tmpdir())
  if (!real.startsWith(tmp + '/')) throw new Error(`refusing to change ${path} while testing (only files in ${tmp} may change)`)
}

function read(path: string): { obj: Record<string, any>; indent: string | number; newline: boolean } | null | 'missing' {
  if (!existsSync(path)) return 'missing'
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return null }
  if (!text.trim()) return { obj: {}, indent: 2, newline: true }
  let obj: unknown
  try { obj = JSON.parse(text) } catch { return null }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const m = text.match(/^\{\r?\n([ \t]+)"/)
  return { obj: obj as Record<string, any>, indent: m ? (m[1]!.includes('\t') ? '\t' : m[1]!.length) : 2, newline: text.endsWith('\n') }
}

function write(link: string, obj: Record<string, any>, indent: string | number, newline: boolean): void {
  // a settings file kept elsewhere behind a link (a dotfiles folder): the file it points at changes, the link stays
  let path = link
  try { path = realpathSync(link) } catch {}
  guard(path)
  mkdirSync(dirname(path), { recursive: true })
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, indent) + (newline ? '\n' : ''), { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  } catch (e) { try { unlinkSync(tmp) } catch {} throw e }
}

/** Our two hooks in this settings file. Idempotent; an older entry of ours with another command is replaced. */
export function addHooks(settingsPath: string, appDir: string): HookResult {
  const r = read(settingsPath)
  if (r === null) return 'unreadable'
  const { obj, indent, newline } = r === 'missing' ? { obj: {} as Record<string, any>, indent: 2, newline: true } : r
  if (obj.hooks != null && (typeof obj.hooks !== 'object' || Array.isArray(obj.hooks))) return 'unreadable'
  const hooks: Record<string, any> = obj.hooks ?? {}
  let changed = false
  for (const ev of Object.keys(EVENTS) as Event[]) {
    if (hooks[ev] != null && !Array.isArray(hooks[ev])) return 'unreadable'
    const groups: any[] = hooks[ev] ?? []
    const want = hookCommand(appDir, ev)
    const mine = groups.flatMap(g => (Array.isArray(g?.hooks) ? g.hooks : [])).filter((h: any) => isOurs(h?.command, appDir))
    if (mine.length === 1 && mine[0].command === want) continue
    // drop any older or doubled entry of ours, then add the one
    const kept = stripOurs(groups, appDir)
    kept.push({ hooks: [{ type: 'command', command: want, timeout: TIMEOUTS[ev] }] })
    hooks[ev] = kept
    changed = true
  }
  if (!changed) return 'already'
  obj.hooks = hooks
  write(settingsPath, obj, indent, newline)
  return 'added'
}

/** Takes our entries out, and only them. A group or event that held only ours goes too; the rest stays as it was. */
export function removeHooks(settingsPath: string, appDir: string): HookResult {
  const r = read(settingsPath)
  if (r === 'missing') return 'none'
  if (r === null) return 'unreadable'
  const { obj, indent, newline } = r
  const hooks = obj.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return 'none'
  let changed = false
  for (const ev of Object.keys(hooks)) {
    const groups = hooks[ev]
    if (!Array.isArray(groups)) continue
    const had = groups.some(g => Array.isArray(g?.hooks) && g.hooks.some((h: any) => isOurs(h?.command, appDir)))
    if (!had) continue
    const kept = stripOurs(groups, appDir)
    if (kept.length) hooks[ev] = kept
    else delete hooks[ev]
    changed = true
  }
  if (!changed) return 'none'
  if (!Object.keys(hooks).length) delete obj.hooks
  write(settingsPath, obj, indent, newline)
  return 'removed'
}

function stripOurs(groups: any[], appDir: string): any[] {
  const out: any[] = []
  for (const g of groups) {
    if (!Array.isArray(g?.hooks) || !g.hooks.some((h: any) => isOurs(h?.command, appDir))) { out.push(g); continue }
    const rest = g.hooks.filter((h: any) => !isOurs(h?.command, appDir))
    if (rest.length) out.push({ ...g, hooks: rest })
  }
  return out
}

/** Are both of ours in this file now? */
export function hasHooks(settingsPath: string, appDir: string): boolean {
  const r = read(settingsPath)
  if (!r || r === 'missing') return false
  return (Object.keys(EVENTS) as Event[]).every(ev => Array.isArray(r.obj.hooks?.[ev])
    && r.obj.hooks[ev].some((g: any) => Array.isArray(g?.hooks) && g.hooks.some((h: any) => h?.command === hookCommand(appDir, ev))))
}
