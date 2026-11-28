// Session-replacement mechanics, used by scripts/session-keeper.sh (the decisions are
// made by scripts/watchdog.ts every tick; rules in src/lib/idle.ts and src/lib/watchdog.ts).
//
//   node scripts/idle-check.ts check
//       manual: prints "roll <queued> <reason>" (exit 0) or "keep <reason>" (exit 1); exit 2 on error
//   node scripts/idle-check.ts finish <queued> [--restart]
//       after the keeper killed the old tmux session: make sure the old channel
//       process is gone (it holds the relay lock), move the channel's saved
//       position back to <queued> so nothing that arrived mid-replacement is lost,
//       and (unless --restart, i.e. a watchdog repair) record the rollover for the
//       crash-loop guard.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IDLE_ROLLOVER_MS, cursorAfterRollover, decideRollover, type Signals } from '../src/lib/idle.ts'
import {
  ROLLOVERS, STATE_DIR, TRANSCRIPTS, bridgeDb, bridgeHealth, capturePane, newestJsonl, processList, readCursor, readRollovers, run, tmuxSession,
} from './signals.ts'

// Manual live tests only (e.g. CLAUDE_WA_IDLE_MS=120000); the keeper always uses IDLE_ROLLOVER_MS.
const IDLE_MS = Number(process.env.CLAUDE_WA_IDLE_MS ?? IDLE_ROLLOVER_MS)
const EXIT_WAIT_MS = Number(process.env.CLAUDE_WA_EXIT_WAIT_MS ?? 10_000) // how long the old channel gets to exit by itself

async function check(): Promise<number> {
  const now = Date.now()
  const tmux = tmuxSession()
  const cursor = readCursor()
  const db = bridgeDb(cursor)
  const { health } = await bridgeHealth()
  const s: Signals = {
    sessionStartedAt: tmux?.startedAt ?? null,
    rootPid: tmux?.rootPid ?? null,
    lastInboundAt: db?.lastInboundAt ?? null,
    lastOutboundAt: db?.lastOutboundAt ?? null,
    pane: capturePane(),
    processes: processList(),
    newestTranscriptWriteAt: newestJsonl(TRANSCRIPTS),
    recentRollovers: readRollovers(),
    channelCursor: cursor,
    queued: db?.queued ?? null,
    bridgeResponding: !!health,
    bridgeStatus: health?.status ?? null,
    bridgeStatusSince: health?.statusSinceMs ?? null,
    lastHisMessageAt: db?.lastHisMessageAt ?? null,
    lastReplyAt: db?.lastReplyAt ?? null,
  }
  const d = decideRollover(s, now, IDLE_MS)
  if (d.roll && db) {
    console.log(`roll ${db.queued} ${d.reason}`)
    return 0
  }
  console.log(`keep ${d.roll ? 'missing: queue position' : d.reason}`)
  return 1
}

const alive = (pid: number) => {
  try { process.kill(pid, 0) } catch { return false }
  return !(run('/bin/ps', ['-p', String(pid), '-o', 'stat=']) ?? '').includes('Z') // an exited, unreaped process is gone
}
const pause = (ms: number) => new Promise(r => setTimeout(r, ms))

async function finish(queued: number, isRestart: boolean): Promise<number> {
  // 1) The old channel must be gone, or the new session's channel would start "tools only"
  //    and his messages would go nowhere.
  const lock = join(STATE_DIR, 'relay.lock')
  const holder = existsSync(lock) ? Number(readFileSync(lock, 'utf8')) : 0
  let note = 'old channel exited'
  // Only ever signal our own channel process (a stale lock's pid may now be something else).
  const isChannel = (pid: number) => (run('/bin/ps', ['-p', String(pid), '-o', 'command=']) ?? '').includes('src/channel.ts')
  if (holder > 0 && isChannel(holder)) {
    for (let i = 0; i < EXIT_WAIT_MS / 250 && alive(holder); i++) await pause(250)
    if (alive(holder) && isChannel(holder)) {
      try { process.kill(holder, 'SIGTERM') } catch { /* gone */ }
      for (let i = 0; i < 10 && alive(holder); i++) await pause(500)
      note = 'old channel stopped with SIGTERM'
      if (alive(holder) && isChannel(holder)) {
        try { process.kill(holder, 'SIGKILL') } catch { /* gone */ }
        for (let i = 0; i < 10 && alive(holder); i++) await pause(200)
        note = alive(holder) ? 'OLD CHANNEL STILL RUNNING' : 'old channel stopped with SIGKILL'
      }
    }
  }
  // 2) Anything queued after the decision goes to the new session.
  const cursorPath = join(STATE_DIR, 'channel-cursor')
  const current = existsSync(cursorPath) ? Number(readFileSync(cursorPath, 'utf8')) : null
  const next = cursorAfterRollover(current, queued)
  if (next !== current) writeFileSync(cursorPath, String(next))
  // 3) Crash-loop guard input (keep the last 50). Watchdog repairs have their own limit.
  if (!isRestart) {
    appendFileSync(ROLLOVERS, `${Date.now()}\n`)
    const all = readRollovers()
    if (all.length > 50) writeFileSync(ROLLOVERS, all.slice(-50).join('\n') + '\n')
  }
  console.log(`${note}; channel position ${current ?? 'none'} -> ${next}`)
  return note.startsWith('OLD') ? 1 : 0
}

const [mode, arg, flag] = process.argv.slice(2)
try {
  if (mode === 'check') process.exit(await check())
  if (mode === 'finish' && arg && /^\d+$/.test(arg)) process.exit(await finish(Number(arg), flag === '--restart'))
  console.error('usage: idle-check.ts check | finish <queued> [--restart]')
  process.exit(2)
} catch (e) {
  console.log(`error ${(e as Error).message}`)
  process.exit(2)
}
