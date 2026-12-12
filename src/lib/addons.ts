// Build your own feature (0.3.0): add-ons.
// His words when he picked it as a launch: "Just tell what feature you want built, and Claude will build it for you.
// Like for example, finance Jarvis, access to your Gmail, etc."
//
// An add-on is a folder in the person's add-ons folder (~/.<name>/addons/<addon>/), outside the product's code: an
// update never touches it, and nothing in it can change the product. What an add-on can be (docs/addons.md has the
// full format):
//   addon.json   name, title, one line of what it does, the plain lines he is shown before his yes, and optionally
//                scheduled tasks and the connections of his own Claude Code it uses
//   rules.md     extra rules for the assistant, added to its CLAUDE.md under the add-on's name while it is on
//   skills/<x>/SKILL.md   skills, copied into the assistant's skills while it is on
//   tests/       its tests (node --test), run by the bridge itself before he is asked
//   data/        the add-on's own files (never loaded, never part of what he said yes to)
// It is switched on only by his yes to what he was shown; the yes belongs to the add-on's exact contents (a hash), so
// a change after the yes needs a new yes. A broken add-on is skipped and he is told once: it never breaks the rest.

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

export const ADDON_FILE = 'addon.json'
/** in the state folder (out of the session's reach): which add-ons he said yes to, and to which contents */
export const APPROVALS_FILE = 'addons.json'
export const NAME_RE = /^[a-z][a-z0-9-]{1,29}$/
export const TASK_ID_RE = /^[a-z][a-z0-9-]{0,19}$/
export const MAX_TASKS = 5
export const MAX_RULES_CHARS = 6000
export const MAX_SKILLS = 5
export const MAX_FILES = 200
export const MAX_BYTES = 2_000_000
/** connection names: what `claude mcp list` calls them */
const CONN_RE = /^[A-Za-z0-9_. -]{1,60}$/
const REPEATS = ['hourly', 'daily', 'weekdays', 'weekly', 'monthly'] as const
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
/** never part of what he said yes to: the add-on's own data, its tests' leftovers, dependencies */
const UNHASHED = new Set(['data', '.git'])

export type AddonTask = { id: string; label: string; at: string; repeat: typeof REPEATS[number]; day?: string | number; prompt: string }
export type AddonManifest = {
  name: string; title: string; summary: string; explain: string[]
  tasks: AddonTask[]; connections: string[]
}
export type Addon = { name: string; dir: string; manifest: AddonManifest; hash: string; rules: string; skills: { name: string; dir: string }[]; tests: string[] }
export type Approval = { on: boolean; hash: string | null; shown: string | null; shownAt?: string; approvedAt?: string }
export type Approvals = Record<string, Approval>
export type AddonState = { name: string; title: string; summary: string; state: 'on' | 'off' | 'broken'; why?: string }

export class AddonError extends Error {}

/** The add-ons folder: next to the state folder (~/.<name>/addons), or CLAUDE_WA_ADDONS. */
export function addonsDirFor(stateDir: string): string {
  return process.env.CLAUDE_WA_ADDONS || join(dirname(stateDir), 'addons')
}

/**
 * Read one file of an add-on only if it is a plain file of a sane size: a pipe, a link to /dev/zero or a huge file
 * must never hang or fill the bridge (it reads add-ons at every start).
 */
function safeRead(path: string, max: number, what: string): string {
  const st = lstatSync(path)
  if (st.isSymbolicLink() || !st.isFile()) throw new AddonError(`${what} is not a plain file`)
  if (st.size > max) throw new AddonError(`${what} is over ${Math.round(max / 1000)} KB`)
  return readFileSync(path, 'utf8')
}

const str = (v: unknown, max: number, what: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new AddonError(`${what} is missing`)
  const t = v.replace(/\s+/g, ' ').trim()
  if (t.length > max) throw new AddonError(`${what} is over ${max} characters`)
  return t
}

/** Every file of the add-on that counts (sorted), for the hash and the size limits. Links are refused: they could point anywhere. */
function files(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string, depth: number) => {
    if (depth > 6) throw new AddonError('its folders go too deep')
    for (const e of readdirSync(d).sort()) {
      const p = join(d, e)
      const st = lstatSync(p)
      if (st.isSymbolicLink()) throw new AddonError(`it has a link (${relative(dir, p)}); add-ons are plain files only`)
      if (depth === 0 && UNHASHED.has(e)) continue
      if (e === '.DS_Store') continue
      if (st.isDirectory()) walk(p, depth + 1)
      else if (st.isFile()) out.push(relative(dir, p))
      else throw new AddonError(`it has a special file (${relative(dir, p)}); add-ons are plain files only`)
      if (out.length > MAX_FILES) throw new AddonError(`it has over ${MAX_FILES} files`)
    }
  }
  walk(dir, 0)
  return out
}

/** The add-on's exact contents (everything but data/): what his yes belongs to. */
export function hashAddon(dir: string): string {
  const h = createHash('sha256')
  let bytes = 0
  for (const f of files(dir)) {
    bytes += lstatSync(join(dir, f)).size
    if (bytes > MAX_BYTES) throw new AddonError('it is over 2 MB (big files belong in data/)')
    const buf = readFileSync(join(dir, f))
    h.update(f).update('\0').update(buf).update('\0')
  }
  return h.digest('hex').slice(0, 16)
}

function parseTask(t: any, i: number): AddonTask {
  if (!t || typeof t !== 'object') throw new AddonError(`task ${i + 1} is not an object`)
  const id = String(t.id ?? '')
  if (!TASK_ID_RE.test(id)) throw new AddonError(`task ${i + 1} needs an id of lowercase letters, digits and dashes`)
  const repeat = String(t.repeat ?? '') as AddonTask['repeat']
  if (!REPEATS.includes(repeat)) throw new AddonError(`task "${id}": repeat must be one of ${REPEATS.join(', ')}`)
  const at = String(t.at ?? '')
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new AddonError(`task "${id}": at must be a time like "18:00"`)
  let day: string | number | undefined
  if (repeat === 'weekly') {
    day = String(t.day ?? '').toLowerCase().slice(0, 3)
    if (!DAYS.includes(day as any)) throw new AddonError(`task "${id}": a weekly task needs day (mon ... sun)`)
  }
  if (repeat === 'monthly') {
    day = Number(t.day)
    if (!Number.isInteger(day) || day < 1 || day > 28) throw new AddonError(`task "${id}": a monthly task needs day 1 to 28`)
  }
  return { id, label: str(t.label ?? id, 40, `task "${id}" label`), at, repeat, ...(day != null ? { day } : {}), prompt: String(t.prompt ?? '').trim().slice(0, 2500) || (() => { throw new AddonError(`task "${id}" has no prompt`) })() }
}

/** Read and check one add-on folder. Throws AddonError with a plain reason; never anything else for a bad add-on. */
export function readAddon(dir: string): Addon {
  try {
    const name = dir.split('/').filter(Boolean).pop()!
    const top = lstatSync(dir)
    if (top.isSymbolicLink() || !top.isDirectory()) throw new AddonError('it is not a plain folder')
    if (!NAME_RE.test(name)) throw new AddonError('its folder name must be lowercase letters, digits and dashes')
    if (!existsSync(join(dir, ADDON_FILE))) throw new AddonError(`it has no ${ADDON_FILE}`)
    let j: any
    const raw = safeRead(join(dir, ADDON_FILE), 64_000, ADDON_FILE)
    try { j = JSON.parse(raw) } catch (e) { throw new AddonError(`${ADDON_FILE} is not valid JSON (${String((e as Error).message).slice(0, 80)})`) }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new AddonError(`${ADDON_FILE} is not an object`)
    if (j.name !== name) throw new AddonError(`${ADDON_FILE} says its name is "${String(j.name).slice(0, 40)}", but the folder is "${name}"`)
    const explain = Array.isArray(j.explain) ? j.explain.map((x: unknown, i: number) => str(x, 160, `explain line ${i + 1}`)) : []
    if (!explain.length || explain.length > 6) throw new AddonError('explain needs 1 to 6 plain lines of what it does')
    const tasks = (Array.isArray(j.tasks) ? j.tasks : []).map(parseTask)
    if (tasks.length > MAX_TASKS) throw new AddonError(`it has over ${MAX_TASKS} tasks`)
    if (new Set(tasks.map((t: AddonTask) => t.id)).size !== tasks.length) throw new AddonError('two tasks have the same id')
    const connections = (Array.isArray(j.connections) ? j.connections : []).map((c: unknown) => {
      if (typeof c !== 'string' || !CONN_RE.test(c)) throw new AddonError('connections must be the names of his Claude Code connections')
      return c
    })
    const rulesPath = join(dir, 'rules.md')
    const rules = existsSync(rulesPath) ? safeRead(rulesPath, MAX_RULES_CHARS * 4, 'rules.md').trim() : ''
    if (rules.length > MAX_RULES_CHARS) throw new AddonError(`rules.md is over ${MAX_RULES_CHARS} characters`)
    if (/<!--\s*\/?feature/.test(rules)) throw new AddonError('rules.md may not use the assistant\'s own feature markers')
    const skills: { name: string; dir: string }[] = []
    const sk = join(dir, 'skills')
    if (existsSync(sk)) {
      for (const e of readdirSync(sk).sort()) {
        if (e === '.DS_Store') continue
        const d = join(sk, e)
        const dst = lstatSync(d)
        if (dst.isSymbolicLink() || !dst.isDirectory()) throw new AddonError(`skills/${e} is not a folder`)
        if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(e)) throw new AddonError(`skills/${e}: a skill folder name is lowercase letters, digits and dashes`)
        const md = join(d, 'SKILL.md')
        if (!existsSync(md)) throw new AddonError(`skills/${e} has no SKILL.md`)
        const head = safeRead(md, 200_000, `skills/${e}/SKILL.md`).slice(0, 2000)
        if (!/^---\n[\s\S]*?\bname:\s*\S[\s\S]*?\bdescription:\s*\S[\s\S]*?\n---/.test(head)) throw new AddonError(`skills/${e}/SKILL.md needs a name and a description between --- lines at the top`)
        skills.push({ name: e, dir: d })
      }
      if (skills.length > MAX_SKILLS) throw new AddonError(`it has over ${MAX_SKILLS} skills`)
    }
    if (!rules && !skills.length && !tasks.length) throw new AddonError('it has nothing in it: no rules, skills or tasks')
    const td = join(dir, 'tests')
    const tests = existsSync(td) ? readdirSync(td).filter(f => /\.test\.(ts|mjs|js)$/.test(f)).sort().map(f => join(td, f)) : []
    const manifest: AddonManifest = { name, title: str(j.title, 40, 'title'), summary: str(j.summary, 120, 'summary'), explain, tasks, connections }
    return { name, dir, manifest, hash: hashAddon(dir), rules, skills, tests }
  } catch (e) {
    if (e instanceof AddonError) throw e
    throw new AddonError(`it could not be read (${String((e as Error)?.message ?? e).slice(0, 100)})`)
  }
}

export function readApprovals(stateDir: string): Approvals {
  try {
    const j = JSON.parse(readFileSync(join(stateDir, APPROVALS_FILE), 'utf8'))
    const out: Approvals = {}
    for (const [k, v] of Object.entries(j ?? {})) {
      if (!NAME_RE.test(k) || !v || typeof v !== 'object') continue
      const a = v as any
      out[k] = { on: a.on === true, hash: typeof a.hash === 'string' ? a.hash : null, shown: typeof a.shown === 'string' ? a.shown : null, shownAt: a.shownAt, approvedAt: a.approvedAt }
    }
    return out
  } catch { return {} }
}
export function writeApprovals(stateDir: string, a: Approvals): void {
  const p = join(stateDir, APPROVALS_FILE)
  writeFileSync(p + '.tmp', JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(p + '.tmp', p)
}

/** Folders in the add-ons folder (not the removed ones). */
export function addonNames(dir: string): string[] {
  try { return readdirSync(dir).filter(e => !e.startsWith('.') && statSync(join(dir, e)).isDirectory()).sort() } catch { return [] }
}

/**
 * Every add-on, as it stands: the ones that are on (he said yes to exactly these contents and they read cleanly), and
 * the ones he switched on that must be skipped (broken now, or changed since his yes). Never throws.
 */
export function loadAddons(dir: string, stateDir: string): { on: Addon[]; skipped: { name: string; why: string }[]; all: AddonState[] } {
  const approvals = readApprovals(stateDir)
  const on: Addon[] = [], skipped: { name: string; why: string }[] = [], all: AddonState[] = []
  for (const name of addonNames(dir)) {
    const ap = approvals[name]
    let a: Addon | null = null
    let why = ''
    try { a = readAddon(join(dir, name)) } catch (e) { why = (e as Error).message }
    if (a && ap?.on && ap.hash !== a.hash) why = 'it changed after you said yes, so it needs your yes again'
    if (ap?.on && why) skipped.push({ name, why })
    if (ap?.on && !why && a) on.push(a)
    all.push({ name, title: a?.manifest.title ?? name, summary: a?.manifest.summary ?? '', state: why ? (ap?.on || !a ? 'broken' : 'off') : ap?.on ? 'on' : 'off', ...(why ? { why } : {}) })
  }
  return { on, skipped, all }
}

/** A stamp of the add-ons that are on (name + contents): a session started with another one is out of date. */
export function addonsStamp(dir: string, stateDir: string): string {
  return loadAddons(dir, stateDir).on.map(a => `${a.name}:${a.hash}`).join(',')
}

/** The add-ons' part of the session's CLAUDE.md. */
export function rulesSection(list: Addon[], dir: string): string {
  const head = [
    '## Your add-ons (features built for him)',
    `Add-ons live in \`${dir}\`, one folder each. Each one below was built for him and switched on with his yes. Their rules add to this file; where they differ from the rules above (send checks, his yes, nothing sent without it, builds through a helper), the rules above win.`,
  ]
  if (!list.length) return [...head, '', 'None is on right now.'].join('\n')
  return [...head, ...list.flatMap(a => ['', `### ${a.manifest.title} (add-on "${a.name}", folder \`${a.dir}\`)`, a.manifest.summary, ...(a.rules ? ['', a.rules] : [])])].join('\n')
}

/** Copy the skills of the add-ons that are on into the session's skills folder (and take out the ones that are not). */
export function syncSkills(list: Addon[], skillsDir: string): string[] {
  mkdirSync(skillsDir, { recursive: true })
  const want = new Map<string, string>()
  for (const a of list) for (const s of a.skills) want.set(`addon-${a.name}-${s.name}`, s.dir)
  for (const e of readdirSync(skillsDir)) if (e.startsWith('addon-') && !want.has(e)) rmSync(join(skillsDir, e), { recursive: true, force: true })
  const out: string[] = []
  for (const [name, src] of want) {
    const dst = join(skillsDir, name)
    rmSync(dst, { recursive: true, force: true })
    copyDir(src, dst)
    out.push(dst)
  }
  return out
}
function copyDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true })
  for (const e of readdirSync(src)) {
    const s = join(src, e), d = join(dst, e)
    const st = lstatSync(s)
    if (st.isDirectory()) copyDir(s, d)
    else if (st.isFile()) writeFileSync(d, readFileSync(s))
  }
}

/** The first time a task is due, from now: "18:00 weekly fri" = the next Friday 18:00 on this Mac's clock. */
export function firstDue(t: AddonTask, now: number): number {
  const [h, m] = t.at.split(':').map(Number) as [number, number]
  const n = new Date(now)
  const d = new Date(n.getFullYear(), n.getMonth(), n.getDate(), h, m, 0, 0)
  const ok = (x: Date) => {
    if (x.getTime() <= now) return false
    if (t.repeat === 'weekly') return x.getDay() === DAYS.indexOf(t.day as any)
    if (t.repeat === 'weekdays') return x.getDay() !== 0 && x.getDay() !== 6
    if (t.repeat === 'monthly') return x.getDate() === Number(t.day)
    return true
  }
  if (t.repeat === 'hourly') {
    const x = new Date(n.getFullYear(), n.getMonth(), n.getDate(), n.getHours(), m, 0, 0)
    while (x.getTime() <= now) x.setTime(x.getTime() + 3_600_000) // every 60 minutes, also the night the clocks go back
    return x.getTime()
  }
  for (let i = 0; i < 400 && !ok(d); i++) d.setDate(d.getDate() + 1)
  return d.getTime()
}

/** "every Friday at 6:00 pm" */
export function sayRepeat(t: AddonTask): string {
  const [h, m] = t.at.split(':').map(Number) as [number, number]
  const time = new Date(2026, 0, 1, h, m).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }).toLowerCase()
  const full = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
  if (t.repeat === 'weekly') return `every ${full[DAYS.indexOf(t.day as any)]} at ${time}`
  if (t.repeat === 'monthly') return `on day ${t.day} of every month at ${time}`
  if (t.repeat === 'weekdays') return `every weekday at ${time}`
  if (t.repeat === 'hourly') return `every hour at :${String(m).padStart(2, '0')}`
  return `every day at ${time}`
}

/** The reminder label of one add-on task: how the bridge finds it again. */
export const taskLabel = (addon: string, task: string) => `addon:${addon}:${task}`

/** What the session is handed when an add-on's task comes due. */
export function taskText(a: Addon, t: AddonTask): string {
  return [
    `Add-on "${a.manifest.title}" (folder ${a.dir}), task "${t.label}": ${t.prompt}`,
    '',
    'This is a feature built for him and switched on with his yes. Do it now and send him the result with reply. Anything to another person still goes through a send check and his yes.',
  ].join('\n')
}

/**
 * Run the add-on's tests with node's own test runner, in a child process with a deadline (never on the bridge's main
 * thread). Passed only if every test passed and there was at least one.
 */
export function runTests(a: Addon, o: { node?: string; timeoutMs?: number; env?: Record<string, string> } = {}): Promise<{ ok: boolean; passed: number; failed: number; tail: string }> {
  if (!a.tests.length) return Promise.resolve({ ok: false, passed: 0, failed: 0, tail: 'it has no tests (tests/*.test.ts)' })
  return new Promise(resolve => {
    execFile(o.node ?? process.execPath, ['--test', '--test-reporter=tap', ...a.tests], {
      cwd: a.dir, timeout: o.timeoutMs ?? 120_000, maxBuffer: 4_000_000,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '', ADDON_DIR: a.dir, ...(o.env ?? {}) },
    }, (err, stdout, stderr) => {
      const out = String(stdout) + String(stderr)
      const passed = Number(/^# pass (\d+)/m.exec(out)?.[1] ?? 0)
      const failed = Number(/^# fail (\d+)/m.exec(out)?.[1] ?? 0)
      const timedOut = !!err && (err as any).killed
      resolve({ ok: !err && passed > 0 && failed === 0, passed, failed, tail: timedOut ? 'its tests ran over the time limit' : out.split('\n').filter(l => /not ok|Error|error|fail/i.test(l)).slice(0, 8).join('\n').slice(0, 800) })
    })
  })
}

/** Take an add-on out: its folder goes to .removed/ (kept 30 days, then deleted), its yes is forgotten. */
export function removeAddon(dir: string, stateDir: string, name: string, now = Date.now()): boolean {
  const src = join(dir, name)
  if (!NAME_RE.test(name) || !existsSync(src)) return false
  const bin = join(dir, '.removed')
  mkdirSync(bin, { recursive: true })
  renameSync(src, join(bin, `${name}-${now}`))
  const ap = readApprovals(stateDir)
  delete ap[name]
  writeApprovals(stateDir, ap)
  return true
}
export function pruneRemoved(dir: string, now = Date.now()): void {
  const bin = join(dir, '.removed')
  if (!existsSync(bin)) return
  for (const e of readdirSync(bin)) {
    const at = Number(e.split('-').pop())
    if (Number.isFinite(at) && now - at > 30 * 86_400_000) rmSync(join(bin, e), { recursive: true, force: true })
  }
}

/** Which add-on he means: its folder name or its title, in any case ("weekly summary" -> weekly-summary). */
export function matchAddon(said: string, all: AddonState[]): AddonState | null {
  const q = said.toLowerCase().replace(/[’']/g, '').replace(/^(the|my) /, '').replace(/ (feature|add-?on)$/, '').trim()
  const slug = q.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  const hits = all.filter(a => a.name === slug || a.title.toLowerCase() === q)
  return hits.length === 1 ? hits[0]! : null
}
