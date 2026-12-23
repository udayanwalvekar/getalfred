// The Mac around Alfred, read without any window or permission prompt (fresh-user stories, 12 Dec 2026):
//   - is she at it? (FB-19) A yes on her phone that opens something needing a click on the Mac (the keychain prompt
//     for her Chrome logins, a sign-in window) waits on a screen nobody sees. So those run only when she is at the
//     Mac: her login is the one on the screen, the screen is unlocked, and the keyboard or mouse moved in the last
//     two minutes. ioreg reads all three; nothing is shown and nothing asks.
//   - a notification when WhatsApp has logged Alfred out (FB-21), or was never linked: WhatsApp can't carry that news.
//   - keep-awake while plugged in (FB-3): `caffeinate -s` (no password; only on AC power; the lid shut still sleeps),
//     held for as long as the bridge runs.
//   - WhatsApp for Mac opened hidden once after each Mac start, so old chats stay fresh (FR-17), on her yes.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const run = (cmd: string, args: string[], timeoutMs = 5000): Promise<string | null> => new Promise(r => {
  execFile(cmd, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 << 20 }, (e, out) => r(e ? null : out))
})

/** at the Mac = the keyboard or mouse moved within this long, on her unlocked screen (a prompt then waits 10 minutes for her) */
export const AT_MAC_IDLE_S = 300

/** HIDIdleTime (nanoseconds) from `ioreg -c IOHIDSystem`, in seconds; null = not found */
export function parseIdle(ioreg: string): number | null {
  const m = ioreg.match(/"HIDIdleTime"\s*=\s*(\d+)/)
  return m ? Math.floor(Number(m[1]) / 1e9) : null
}

/**
 * Her login's entry in IOConsoleUsers (`ioreg -n Root -d1`): is it the one on the screen, and is the screen locked?
 * null = her login has no entry (nobody, or another account, at the screen).
 */
export function parseConsole(ioreg: string, uid: number): { onConsole: boolean; locked: boolean } | null {
  const m = ioreg.match(/"IOConsoleUsers"\s*=\s*\((.*)\)/)
  if (!m) return null
  for (const part of m[1]!.split(/\}\s*,\s*\{/)) {
    if (!new RegExp(`"kCGSSessionUserIDKey"\\s*=\\s*${uid}\\b`).test(part)) continue
    return { onConsole: /"kCGSSessionOnConsoleKey"\s*=\s*Yes/.test(part), locked: /"CGSSessionScreenIsLocked"\s*=\s*Yes/.test(part) }
  }
  return null
}

export type AtMac = { at: boolean; why: string }

/** Is she at this Mac right now? CLAUDE_WA_AT_MAC=1/0 decides instead (tests, the stand-in proof). */
export async function atMac(env: NodeJS.ProcessEnv = process.env): Promise<AtMac> {
  if (env.CLAUDE_WA_AT_MAC === '1') return { at: true, why: 'set' }
  if (env.CLAUDE_WA_AT_MAC === '0') return { at: false, why: 'set' }
  const uid = process.getuid?.() ?? -1
  const [hid, root] = await Promise.all([run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4', '-r', '-k', 'HIDIdleTime']), run('/usr/sbin/ioreg', ['-n', 'Root', '-d1'])])
  const c = root ? parseConsole(root, uid) : null
  if (!c || !c.onConsole) return { at: false, why: 'another login is on the screen, or none' }
  if (c.locked) return { at: false, why: 'the screen is locked' }
  const idle = hid ? parseIdle(hid) : null
  if (idle == null) return { at: false, why: 'idle time unknown' }
  return idle <= AT_MAC_IDLE_S ? { at: true, why: `idle ${idle} s` } : { at: false, why: `idle ${Math.round(idle / 60)} min` }
}

/** One notification on the Mac (osascript's own; it controls no other app, so macOS asks nothing). */
export function notifyMac(title: string, text: string): Promise<boolean> {
  return run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text], 10_000).then(o => o != null)
}

// ---------------------------------------------------------------------------------------------------- her two switches

/** keep-awake.json: { on, at }. open-whatsapp.json: { on, at, boot } (boot = the Mac start it was last opened in). */
export const KEEP_AWAKE_FILE = 'keep-awake.json'
export const OPEN_WHATSAPP_FILE = 'open-whatsapp.json'

export function readSwitch(stateDir: string, file: string): { on: boolean; at?: string; boot?: number } {
  try { const d = JSON.parse(readFileSync(join(stateDir, file), 'utf8')); return { ...d, on: d?.on === true } } catch { return { on: false } }
}
export function writeSwitch(stateDir: string, file: string, v: { on: boolean; at?: string; boot?: number }): void {
  const p = join(stateDir, file)
  writeFileSync(p + '.tmp', JSON.stringify({ ...v, at: v.at ?? new Date().toISOString() }))
  renameSync(p + '.tmp', p)
}

/**
 * Holds "don't sleep while plugged in" for as long as this process lives (`caffeinate -s -w <pid>`: it ends by itself
 * when the bridge ends, however it ends). sync() starts or stops it to match the switch.
 */
export class KeepAwake {
  private child: ChildProcess | null = null
  private o: { stateDir: string; spawnFn?: typeof spawn; pid?: number }
  constructor(o: { stateDir: string; spawnFn?: typeof spawn; pid?: number }) { this.o = o }
  get holding(): boolean { return !!this.child && this.child.exitCode == null }
  sync(): boolean {
    const on = readSwitch(this.o.stateDir, KEEP_AWAKE_FILE).on
    if (on && !this.holding) {
      try {
        const c = (this.o.spawnFn ?? spawn)('/usr/bin/caffeinate', ['-s', '-w', String(this.o.pid ?? process.pid)], { stdio: 'ignore' })
        c.on('error', () => { if (this.child === c) this.child = null })
        c.on('exit', () => { if (this.child === c) this.child = null })
        this.child = c
      } catch { this.child = null }
    } else if (!on && this.child) {
      try { this.child.kill('SIGTERM') } catch {}
      this.child = null
    }
    return on
  }
  stop(): void { try { this.child?.kill('SIGTERM') } catch {}; this.child = null }
}

/** Her words for the keep-awake switch (exact phrases, no model), or null. */
export function awakeWords(text: string): 'on' | 'off' | null {
  const t = text.trim().toLowerCase().replace(/[.!]+$/, '').replace(/\s+/g, ' ')
  if (/^(please )?(keep|stay) (my |the |this )?(mac|laptop|macbook|computer)? ?awake( please)?$|^keep awake on$|^turn on keep awake$/.test(t)) return 'on'
  if (/^(please )?(let|allow) (my |the |this )?(mac|laptop|macbook|computer) (to )?sleep( again)?( please)?$|^stop keeping (my |the |this )?(mac|laptop|macbook|computer) awake$|^keep awake off$|^turn off keep awake$/.test(t)) return 'off'
  return null
}

/** "copy my logins" from the phone while she is away from the Mac (FB-19): nothing opens. */
export const AWAY_FOR_LOGINS = "Copying your Chrome logins needs your Mac password and one click on your Mac, and your Mac hasn't been used for a few minutes (or it's locked). When you're at it, unlocked, touch the keyboard, then say copy my logins."

/** The Mac notification when WhatsApp logged this Mac out (FB-21). */
export const loggedOutNote = (title: string) => `WhatsApp logged ${title} out, so it can't reach you there. Open the Claude app on this Mac and say: link ${title}'s WhatsApp again.`
/** The saved login on this Mac can't be used (src/lib/auth-state.ts): not WhatsApp's doing, the same next step. */
export const linkLostNote = (title: string) => `${title} lost its WhatsApp link on this Mac, so it can't reach you there. Open the Claude app on this Mac and say: link ${title}'s WhatsApp again.`
/** WhatsApp was never linked on this Mac (the setup's code was skipped, or nobody scanned it in time): the owner's words, 23 Dec 2026. */
export const neverLinkedNote = (title: string) => `${title} isn't linked to WhatsApp yet, so it can't answer you there. Open the Claude app on this Mac and say: link ${title}'s WhatsApp.`

export const AWAKE_ON = 'Done. Your Mac stays awake while it is plugged in, so I can answer any time. The screen can still turn off. With the lid shut it still sleeps. Say let my Mac sleep to stop this.'
export const AWAKE_OFF = 'OK. Your Mac sleeps as usual again, and I answer only while it is awake.'

/** The Mac's start time (seconds), so "once per Mac start" can be told apart from a bridge restart. */
export async function bootTime(): Promise<number | null> {
  const o = await run('/usr/sbin/sysctl', ['-n', 'kern.boottime'])
  const m = o?.match(/sec\s*=\s*(\d+)/)
  return m ? Number(m[1]) : null
}

export const WHATSAPP_APP = '/Applications/WhatsApp.app'

/**
 * Old chats come from WhatsApp for Mac, and are only as new as the last time it was open. On her yes, the bridge opens
 * it hidden (no window comes forward) once after each Mac start, if it isn't running. Returns what it did.
 */
export async function openWhatsAppOnce(stateDir: string, o: { app?: string; boot?: () => Promise<number | null>; running?: () => Promise<boolean>; open?: (app: string) => Promise<boolean> } = {}): Promise<'off' | 'no-app' | 'done-this-boot' | 'running' | 'opened' | 'failed'> {
  const sw = readSwitch(stateDir, OPEN_WHATSAPP_FILE)
  if (!sw.on) return 'off'
  const app = o.app ?? WHATSAPP_APP
  if (!existsSync(app)) return 'no-app'
  const boot = await (o.boot ?? bootTime)()
  if (boot != null && sw.boot === boot) return 'done-this-boot'
  const running = await (o.running ?? (async () => (await run('/usr/bin/pgrep', ['-x', 'WhatsApp'])) != null))()
  if (!running) {
    const ok = await (o.open ?? (async (a: string) => (await run('/usr/bin/open', ['-g', '-j', '-a', a], 15_000)) != null))(app)
    if (!ok) return 'failed'
  }
  writeSwitch(stateDir, OPEN_WHATSAPP_FILE, { on: true, at: sw.at, ...(boot != null ? { boot } : {}) })
  return running ? 'running' : 'opened'
}
