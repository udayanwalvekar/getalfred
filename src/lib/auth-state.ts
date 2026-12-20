// WhatsApp's login on this Mac: creds.json and the signal key files in <state>/session, in the same files and format as
// Baileys' own useMultiFileAuthState (so a link made by any version, and a version rolled back to, read them), written so
// that Alfred stopping at any moment leaves every file whole.
//
// Why (20 Dec 2026, reports of linked Macs logged out by WhatsApp): Baileys 7.0.0-rc13's writer truncates a file and
// then writes it, and reads an unparsable creds.json as "no login" and makes a brand-new identity. Alfred stops the
// bridge at every update, watchdog restart and switch, and launchd kills it 5 s after asking (measured on macOS 26.6),
// while the bridge exited at once without waiting for Baileys' writes. A cut write can leave this Mac with keys that no
// longer match what WhatsApp and the phone hold for it. Upstream fixed the same in 7.2.x ("a crash mid-write never
// replaces the previous file with a truncated one"; "a torn write surfaces as a loud error rather than as a silent
// fresh-install on next boot"). Here:
//   - each file is written to <file>.tmp and renamed over it (whole or not at all); creds.json is also synced to disk
//     and the one before it kept as creds.json.bak
//   - an unreadable creds.json is read from creds.json.bak; with neither, the bridge gets AuthLost, never a new identity
//   - flush() waits for every write started so far, so a stop can finish them before the process ends
//   - one auth state per process, kept across reconnects (Baileys: "create a new socket with the same auth state"), so a
//     reconnect never reads back a creds.json that a late write of the last socket is about to replace

import { existsSync, mkdirSync, statSync } from 'node:fs'
import { copyFile, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

export type AuthProblem = 'unreadable' | 'not_linked'

/** The saved WhatsApp login can't be used: unreadable (and no backup), or holding no login at all. Never a new identity. */
export class AuthLost extends Error {
  readonly why: AuthProblem
  constructor(why: AuthProblem) {
    super(why === 'unreadable' ? 'the saved WhatsApp login (creds.json) is unreadable and has no backup' : 'the saved WhatsApp login holds no linked account')
    this.name = 'AuthLost'
    this.why = why
  }
}

/** What the store needs from Baileys (injected, so tests need no WhatsApp). */
export type AuthLib = { initAuthCreds: () => any; BufferJSON: { replacer: any; reviver: any }; proto?: any }

export type AuthStore = {
  state: { creds: any; keys: { get: (type: string, ids: string[]) => Promise<Record<string, any>>; set: (data: Record<string, Record<string, any>>) => Promise<void> } }
  saveCreds: () => Promise<void>
  /** waits for every write started so far, at most `ms`; true when none is left */
  flush: (ms?: number) => Promise<boolean>
  /** writes still running */
  pending: () => number
  /** ms; when the last write finished (0 = none yet) */
  lastWriteAt: () => number
  /** creds.json held a linked account when it was read */
  linked: boolean
  /** creds.json could not be read and creds.json.bak was used */
  fromBackup: boolean
}

/** Baileys rc13's own file names (useMultiFileAuthState fixFileName): the same files, whichever writer made them */
export const authFileName = (file: string) => file.replace(/\//g, '__').replace(/:/g, '-')

type Read = { kind: 'ok'; value: any } | { kind: 'missing' } | { kind: 'bad' }

/**
 * Opens the login in `dir`. No creds.json (and no backup) = a fresh one (`linked` false), as Baileys does. An unreadable
 * creds.json with no readable backup throws AuthLost('unreadable'), unless `allowFresh` (the link step, which starts
 * over anyway).
 */
export async function openAuthState(dir: string, lib: AuthLib, opts: { allowFresh?: boolean; now?: () => number } = {}): Promise<AuthStore> {
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`not a folder: ${dir}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const now = opts.now ?? Date.now
  const path = (file: string) => join(dir, authFileName(file))
  // one queue per file: a read waits for the writes before it, and writes to one file never overlap
  const chains = new Map<string, Promise<unknown>>()
  const running = new Set<Promise<unknown>>()
  let lastWrite = 0
  const queue = <T>(p: string, op: () => Promise<T>): Promise<T> => {
    const before = chains.get(p) ?? Promise.resolve()
    const run = before.then(op, op)
    const settled = run.then(() => {}, () => {})
    chains.set(p, settled)
    running.add(settled)
    void settled.then(() => { running.delete(settled); if (chains.get(p) === settled) chains.delete(p) })
    return run
  }

  const readJson = async (p: string): Promise<Read> => {
    let raw: string
    try { raw = await readFile(p, 'utf8') } catch (e: any) {
      if (e?.code === 'ENOENT') return { kind: 'missing' }
      throw e
    }
    try { return { kind: 'ok', value: JSON.parse(raw, lib.BufferJSON.reviver) } } catch { return { kind: 'bad' } }
  }

  /** whole or not at all: <file>.tmp, then renamed over the file; `keep` = the file before it goes to <file>.bak first */
  const writeWhole = async (p: string, value: any, o: { sync?: boolean; keep?: boolean } = {}) => {
    const text = JSON.stringify(value, lib.BufferJSON.replacer)
    const tmp = `${p}.tmp`
    const fh = await open(tmp, 'w', 0o600)
    try {
      await fh.writeFile(text)
      if (o.sync) await fh.sync()
    } finally { await fh.close() }
    if (o.keep) {
      // the one before stays readable as .bak (copied, so the file itself is never missing, even for a moment)
      try { await copyFile(p, `${p}.bak.tmp`); await rename(`${p}.bak.tmp`, `${p}.bak`) } catch (e: any) { if (e?.code !== 'ENOENT') throw e }
    }
    await rename(tmp, p)
    lastWrite = now()
  }

  const remove = async (p: string) => {
    for (const f of [p, `${p}.tmp`]) {
      try { await unlink(f) } catch (e: any) { if (e?.code !== 'ENOENT') throw e }
    }
    lastWrite = now()
  }

  // creds.json, else its backup, else nothing (a fresh login); unreadable with no backup = lost, never a new identity
  const credsPath = path('creds.json')
  let creds: any = null
  let fromBackup = false
  // a file that parses to something other than a login object (null, a list) is as unreadable as a torn one
  const whole = (r: Read): Read => (r.kind === 'ok' && (!r.value || typeof r.value !== 'object' || Array.isArray(r.value)) ? { kind: 'bad' } : r)
  const main = whole(await readJson(credsPath))
  if (main.kind === 'ok') creds = main.value
  else {
    const bak = whole(await readJson(`${credsPath}.bak`))
    if (bak.kind === 'ok') {
      creds = bak.value
      fromBackup = true
      await queue(credsPath, () => writeWhole(credsPath, creds, { sync: true }))
    } else if (main.kind === 'bad' || (main.kind === 'missing' && bak.kind === 'bad')) {
      if (!opts.allowFresh) throw new AuthLost('unreadable')
    }
  }
  creds ??= lib.initAuthCreds()

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out: Record<string, any> = {}
          await Promise.all(ids.map(async id => {
            const p = path(`${type}-${id}.json`)
            const r = await queue(p, () => readJson(p)).catch(() => ({ kind: 'missing' }) as Read)
            let value = r.kind === 'ok' ? r.value : null
            if (type === 'app-state-sync-key' && value && lib.proto) value = lib.proto.Message.AppStateSyncKeyData.fromObject(value)
            out[id] = value
          }))
          return out
        },
        set: async data => {
          const tasks: Promise<unknown>[] = []
          for (const type in data) {
            for (const id in data[type]) {
              const p = path(`${type}-${id}.json`)
              const value = data[type]![id]
              tasks.push(queue(p, () => (value ? writeWhole(p, value) : remove(p))))
            }
          }
          await Promise.all(tasks)
        },
      },
    },
    saveCreds: () => queue(credsPath, () => writeWhole(credsPath, creds, { sync: true, keep: true })),
    flush: async (ms = 3000) => {
      const until = now() + ms
      // writes can start more writes (a key set after a creds save): wait until none is left or the time is up
      while (running.size && now() < until) {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([Promise.all([...running]), new Promise(r => { timer = setTimeout(r, Math.max(1, until - now())) })])
        if (timer) clearTimeout(timer)
      }
      return running.size === 0
    },
    pending: () => running.size,
    lastWriteAt: () => lastWrite,
    linked: !!creds?.me?.id,
    fromBackup,
  }
}
