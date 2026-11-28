// The morning heads-up: one repeating task for the session, every day at 9:00 in this Mac's local time.
// At that time the bridge hands the session the task as a turn of its own (never into running work);
// the session follows home/roundup-prompt.md and sends him the heads-up. He changes or stops it from
// WhatsApp ("stop the morning brief", "make it 8", "weekdays only"): the session cancels it and, for a
// change, sets it again with the same words.
//
//   node scripts/heads-up.ts seed [HH:MM]   set it once (setup does this; a second run changes nothing)
//   node scripts/heads-up.ts show           is it set, and when does it go next

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isMain, PORT, STATE_DIR } from '../src/lib/paths.ts'
import { HEADS_UP_LABEL } from '../src/lib/features.ts'

export { HEADS_UP_LABEL }
export const HEADS_UP_TEXT = 'Write his morning heads-up and send it to him with reply: follow roundup-prompt.md in this folder (home/roundup-prompt.md). '
  + 'Read-only: do not send, draft, label, delete or change anything anywhere. If nothing needs him today, say so in one line.'
/** Seeded once: if he cancels it, a later setup run must not bring it back. */
export const SEEDED_MARK = 'heads-up-seeded'

/** "2026-11-28T09:00:00+05:30": the next hh:mm on this Mac's wall clock, with its offset. */
export function nextAt(hour: number, minute: number, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0)
  if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1)
  const off = -d.getTimezoneOffset()
  const pad = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00${off >= 0 ? '+' : '-'}${pad(off / 60)}:${pad(off % 60)}`
}

type Http = (method: string, path: string, body?: unknown) => Promise<any>

/** Set the daily task unless it was seeded before. Returns what happened, in words. */
export async function seed(http: Http, o: { stateDir: string; hour?: number; minute?: number; now?: Date }): Promise<string> {
  const mark = join(o.stateDir, SEEDED_MARK)
  if (existsSync(mark)) return 'already set up once (if he cancelled it, it stays cancelled)'
  const list = await http('GET', '/reminders')
  if ((list.reminders ?? []).some((r: any) => r.label === HEADS_UP_LABEL && r.kind === 'task')) {
    writeFileSync(mark, new Date().toISOString() + '\n')
    return 'already set'
  }
  const at = nextAt(o.hour ?? 9, o.minute ?? 0, o.now)
  const r = await http('POST', '/reminders', { at, text: HEADS_UP_TEXT, kind: 'task', repeat: 'daily', label: HEADS_UP_LABEL })
  writeFileSync(mark, new Date().toISOString() + '\n')
  return `set: every day at ${String(o.hour ?? 9).padStart(2, '0')}:${String(o.minute ?? 0).padStart(2, '0')}, first one ${r.when}`
}

function bridgeHttp(): Http {
  const token = readFileSync(join(STATE_DIR, 'token'), 'utf8').trim()
  return async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
      method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    })
    const j = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(j?.error ?? `bridge ${r.status}`)
    return j
  }
}

if (isMain(import.meta.url)) {
  const [mode, hhmm] = process.argv.slice(2)
  try {
    if (mode === 'seed') {
      const m = (hhmm ?? '09:00').match(/^(\d{1,2}):(\d{2})$/)
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error('time must be HH:MM')
      console.log(`morning heads-up ${await seed(bridgeHttp(), { stateDir: STATE_DIR, hour: Number(m[1]), minute: Number(m[2]) })}`)
    } else if (mode === 'show') {
      const r = (await bridgeHttp()('GET', '/reminders')).reminders.filter((x: any) => x.label === HEADS_UP_LABEL)
      console.log(r.length ? `morning heads-up: next ${new Date(r[0].dueAt).toString()}, repeats ${r[0].repeat}` : 'morning heads-up: not set')
    } else {
      console.error('usage: heads-up.ts seed [HH:MM] | show'); process.exit(2)
    }
  } catch (e) {
    console.error(`heads-up: ${(e as Error).message}`); process.exit(1)
  }
}
