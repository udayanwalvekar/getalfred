// ccd for the main session (src/lib/ccd.ts has the why). Called by scripts/run-session.sh just before it starts Claude.
//
//   node scripts/ccd.ts session [--own-token]
//     ccd on this Mac: asks it which account it would start on (a dry run: nothing starts, the accounts are checked),
//     passing over the Mac's login when Alfred has its own saved token (--own-token), any account the session
//     stopped at a usage limit on in the last hour, and any whose sign-in Claude refused in the last hours. An account named = prints "<ccd path><TAB><CCD_SKIP><TAB><chat id>"
//     where CCD_SKIP passes over every other account (so the real start lands on the same one, or starts nothing),
//     and notes the account and chat id in <state>/session-account.json (the watchdog reads it). Otherwise prints
//     nothing and removes that note: the session starts the old way. Two accounts stopped at a limit within the hour
//     (a limit on one model, which ccd's check can't see) = the old way too, so restarts never go round in circles.
//   node scripts/ccd.ts status
//     one line: what Alfred found (for setup status and the logs)

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { SESSION_ACCOUNT_FILE, addedKeys, ccdAccount, ccdEnv, findCcd, limitedNow, refusedNow, writeJson } from '../src/lib/ccd.ts'
import { STATE_DIR } from '../src/lib/paths.ts'

const [cmd, ...rest] = process.argv.slice(2)
const noted = join(STATE_DIR, SESSION_ACCOUNT_FILE)

if (cmd === 'status') {
  const f = findCcd()
  console.log(f.ccd ? `ccd: yes (${f.why}, ${f.ccd.path})` : `ccd: no (${f.why})`)
} else if (cmd === 'session') {
  const f = findCcd()
  const limited = limitedNow(STATE_DIR)
  let line = ''
  if (f.ccd && limited.length >= 2) {
    console.error(`${limited.length} accounts stopped at a limit within the hour: the session starts the old way`)
  } else if (f.ccd) {
    const env = ccdEnv({ ...process.env, CCD_DRY_RUN: '1', CCD_SELF_UPDATE: '0' }, { ownToken: rest.includes('--own-token'), skip: [...limited, ...refusedNow(STATE_DIR)] })
    delete env.CLAUDE_CODE_OAUTH_TOKEN
    const r = spawnSync(f.ccd.path, ['--alfred-session'], { env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] })
    const account = r.status === 0 ? ccdAccount(r.stderr) : null
    if (account) {
      const skip = ['main', ...addedKeys()].filter((k, i, all) => k !== account && all.indexOf(k) === i)
      const sessionId = randomUUID()
      writeJson(noted, { account, at: Date.now(), sessionId })
      line = `${f.ccd.path}\t${skip.join(',')}\t${sessionId}`
    } else {
      console.error(`ccd started nothing (exit ${r.status}): the session starts the old way`)
    }
  }
  if (!line) rmSync(noted, { force: true })
  else console.log(line)
} else {
  console.error('usage: node scripts/ccd.ts session [--own-token] | status')
  process.exit(2)
}
