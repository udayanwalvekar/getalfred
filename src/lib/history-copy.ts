// Child process that touches WhatsApp Desktop's own files, so the bridge never does.
//
// Why a separate process (incident 10 Nov 2026): macOS holds any file call into another
// app's data ("node would like to access data from other apps", TCC service
// kTCCServiceSystemPolicyAppData) until someone answers the prompt on the Mac. The bridge
// opened ChatStorage.sqlite on its main thread, so one prompt froze the whole bridge
// (replies, his incoming messages, health) from 13:54 to 17:04 UTC. Here only this child
// waits; the bridge kills it after a timeout and keeps serving.
//
//   node src/lib/history-copy.ts <source> <destination.tmp> [<previous stamp>]
// Prints one JSON line: {stamp, unchanged?} | {missing: true} | {error}.

import { DatabaseSync, backup } from 'node:sqlite'
import { existsSync, rmSync, statSync } from 'node:fs'

const [src, tmp, prev] = process.argv.slice(2)
const out = (o: Record<string, unknown>) => { process.stdout.write(JSON.stringify(o) + '\n') }

try {
  if (!src || !tmp) throw new Error('usage: history-copy.ts <source> <tmp> [stamp]')
  if (!existsSync(src)) {
    out({ missing: true })
  } else {
    const stamp = ['', '-wal'].map(s => (existsSync(src + s) ? statSync(src + s).mtimeMs : 0)).join(':')
    if (prev && stamp === prev) {
      out({ stamp, unchanged: true })
    } else {
      rmSync(tmp, { force: true })
      const db = new DatabaseSync(src, { readOnly: true })
      try {
        await backup(db, tmp)
      } finally {
        db.close()
      }
      out({ stamp })
    }
  }
} catch (e) {
  out({ error: String((e as Error)?.message ?? e).slice(0, 300) })
}
