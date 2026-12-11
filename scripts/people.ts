// People notes: private pages about the people in his chats, kept on this Mac (HOME_DIR/people).
//
//   node scripts/people.ts estimate [--json]          what the first read would cover and cost; no model, nothing written
//   node scripts/people.ts build   [--dry-run]        the first read now (also carries on one that was cut off)
//   node scripts/people.ts refresh [--dry-run]        the nightly run (launchd): what is new since the last run;
//                                                      until the first read is finished it carries that on instead
//   node scripts/people.ts status                     where things stand, in plain words
//
// Options: --dir DIR (default HOME_DIR/people), --db FILE (default <state>/history-copy/ChatStorage.sqlite: the
// bridge's COPY, never WhatsApp's own folder), --no-fetch (don't ask the bridge for a fresh copy first),
// --max-people N, --max-groups N, --model NAME (default sonnet).
//
// With the part switched off, build and refresh do nothing at all: nothing is read, written, asked or sent.
// The model runs on his Claude subscription (`claude -p`, no tools; the token from `claude setup-token` if he
// saved one, else his normal login), never a pay-per-use key. When the first read is finished, he is told once
// on WhatsApp through the bridge.

import { join } from 'node:path'
import { HOME_DIR, PORT, STATE_DIR, isMain } from '../src/lib/paths.ts'
import { ClaudeAuth, TOKEN_FILE } from '../src/lib/reactpick.ts'
import { estimatePeople } from '../src/lib/people-estimate.ts'
import { bridgeFreshen, bridgeNotice, claudeAsk, peopleOn, runPeople, statusLines } from '../src/lib/people-run.ts'
import { allOnUntold } from '../src/lib/features.ts'

const argv = process.argv.slice(2)
const has = (k: string) => argv.includes(k)
const arg = (k: string, d: string) => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d }
const num = (k: string) => { const v = Number(arg(k, '')); return Number.isInteger(v) && v > 0 ? v : undefined }

export async function main(): Promise<number> {
  const mode = argv[0]
  const dir = arg('--dir', join(HOME_DIR, 'people'))
  const db = arg('--db', join(STATE_DIR, 'history-copy', 'ChatStorage.sqlite'))
  const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data }))
  if (mode === 'estimate') {
    try {
      const e = estimatePeople(db)
      console.log(has('--json') ? JSON.stringify(e) : e.lines.join('\n'))
      return 0
    } catch (err) {
      console.error(`people estimate: the chat history copy could not be read (${(err as Error).message})`)
      return 1
    }
  }
  if (mode === 'status') {
    console.log(statusLines(dir, peopleOn(STATE_DIR)).join('\n'))
    return 0
  }
  if (mode !== 'build' && mode !== 'refresh') {
    console.error('usage: people.ts estimate [--json] | build [--dry-run] | refresh [--dry-run] | status')
    return 2
  }
  // 0.6.1 switched people notes on for an install from before: nothing is read until he has been told (the bridge
  // tells him once: the update's line, or its own a while after)
  if (allOnUntold(STATE_DIR, 'people')) { console.log('people notes went on with the update and he has not been told yet: nothing was read'); return 0 }
  const auth = new ClaudeAuth({ path: join(STATE_DIR, TOKEN_FILE) })
  const max = { buildPeople: num('--max-people'), people: num('--max-people'), buildGroups: num('--max-groups'), groups: num('--max-groups') }
  const caps = Object.fromEntries(Object.entries(max).filter(([, v]) => v != null))
  const r = await runPeople({
    mode, dir, db, dryRun: has('--dry-run'), caps, log,
    enabled: () => peopleOn(STATE_DIR),
    ask: claudeAsk({ token: () => auth.token(), model: arg('--model', 'sonnet') }),
    notify: bridgeNotice({ port: PORT, stateDir: STATE_DIR }),
    freshen: has('--no-fetch') || has('--db') ? undefined : bridgeFreshen({ port: PORT, stateDir: STATE_DIR }),
  })
  if (!r.ran) { console.log(r.why); return 0 }
  if (r.dryRun) return 0
  return r.ok ? 0 : 1
}

if (isMain(import.meta.url)) process.exit(await main())
