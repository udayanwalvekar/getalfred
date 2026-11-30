// Writes his own recent intros next to the session's rules before the session starts (scripts/run-session.sh).
//   node scripts/intros.ts <home>/intros.md
// Never fails the start: a bridge that is not up leaves the file as it was.

import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { PORT, STATE_DIR } from '../src/lib/paths.ts'
import { readSettings, isOn } from '../src/lib/features.ts'
import { refreshIntros } from '../src/lib/intros.ts'

const file = process.argv[2]
if (!file) { console.error('usage: intros.ts <file>'); process.exit(2) }
// group intro off: no intros of his lying next to the rules either
if (!isOn(readSettings(STATE_DIR), 'groupIntro')) { rmSync(file, { force: true }); process.exit(0) }
let token = ''
try { token = readFileSync(join(STATE_DIR, 'token'), 'utf8').trim() } catch { process.exit(0) }
const get = async (path: string) => {
  const res = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) })
  if (!res.ok) throw new Error(`bridge ${res.status}`)
  return res.json()
}
await refreshIntros(get, file)
