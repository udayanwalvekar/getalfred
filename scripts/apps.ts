// Apps from her Claude account (claude.ai connectors) in Alfred's session: only the ones she keeps (src/lib/apps.ts).
//
//   node scripts/apps.ts refresh <settings.json> --source login|token|ccd [--session-env]
//                                                  scan the account, then write the deny list into Alfred's session
//                                                  settings (scripts/run-session.sh, before every session start);
//                                                  prints {"ok","applied",...}; notes it in <state>/apps-last.json
//   node scripts/apps.ts scan                      what the account has now -> <state>/apps.json; prints what's new
//   node scripts/apps.ts apply <settings.json>     the deny list into that settings file (nothing else in it changes)
//   node scripts/apps.ts list [--json] [--told]    each app, on or off (--told: she has seen it, WhatsApp won't repeat it)
//   node scripts/apps.ts on|off <name>             her choice (WhatsApp says it with "let Alfred use Slack")
//   node scripts/apps.ts stamp                     changes whenever what the session may load changes
//
// The scan is `claude mcp list` run from the state folder (an untrusted folder: Claude Code lists her stdio servers
// as "Not checked" there instead of starting them; seen on 2.1.346) with the account the session will use, and
// without Alfred's own settings (so it sees every connector). At most SCAN_MS. A scan that names no claude.ai
// connector, fails or times out is not a scan: that session loads no connector at all (fail closed).

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_BIN, ClaudeAuth, TOKEN_FILE, childEnv } from '../src/lib/reactpick.ts'
import { STATE_DIR } from '../src/lib/paths.ts'
import { appsListText, appsStamp, choose, denyEntries, findApp, LAST_FILE, mergeScan, parseMcpList, readLast, rows, shownRows, writeTold } from '../src/lib/apps.ts'

const SCAN_MS = Number(process.env.CLAUDE_WA_APPS_SCAN_MS ?? 25_000)

function scan(sessionEnv: boolean): Promise<{ ok: boolean; added: string[]; why?: string }> {
  return new Promise(resolve => {
    // run-session.sh (--session-env): the session's own environment, its token (if any) already in it. Anywhere else
    // (setup, a Claude chat, which may itself run on a ccd token): the account the session will use, the way the
    // talker finds it (Alfred's saved token, else the Mac's Claude login); an inherited token never counts.
    const env = sessionEnv ? process.env : childEnv(new ClaudeAuth({ path: join(STATE_DIR, TOKEN_FILE) }).token())
    execFile(CLAUDE_BIN, ['mcp', 'list'], { cwd: STATE_DIR, env, timeout: SCAN_MS, encoding: 'utf8', maxBuffer: 4 << 20 }, (e, out) => {
      const text = String(out ?? '')
      // a list that came back (servers that fail their health check still make it exit non-zero) is a scan; a timeout
      // or no answer is not
      const found = parseMcpList(text)
      // no claude.ai connector named = not a scan (claude.ai's list may not have loaded); with none there is nothing to lose
      if ((e as any)?.killed || !found.length) return resolve({ ok: false, added: [], why: (e as any)?.killed ? 'timed out' : 'no claude.ai connector listed' })
      try {
        const { added } = mergeScan(STATE_DIR, found)
        resolve({ ok: true, added })
      } catch (err) { resolve({ ok: false, added: [], why: String((err as Error).message).slice(0, 160) }) }
    })
  })
}

/**
 * Only `deniedMcpServers` (and `disableClaudeAiConnectors`) change; anything else in the file stays as it was. A file
 * that isn't JSON is left alone. `scanFailed`: the account could not be listed now, so a connector added since might
 * be unknown: this session loads none (fail closed); the next start scans again.
 */
function apply(settingsPath: string, scanFailed = false): boolean {
  if (!existsSync(settingsPath)) return false
  let s: any
  try { s = JSON.parse(readFileSync(settingsPath, 'utf8')) } catch { return false }
  const deny = denyEntries(STATE_DIR)
  if (deny.length) s.deniedMcpServers = deny
  else delete s.deniedMcpServers
  if (scanFailed) s.disableClaudeAiConnectors = true
  else delete s.disableClaudeAiConnectors
  writeFileSync(settingsPath + '.tmp', JSON.stringify(s, null, 2) + '\n')
  renameSync(settingsPath + '.tmp', settingsPath)
  return true
}

/** The last start's apps check, for `<name> status` and the bridge's words (no connector names in it). */
function writeLast(o: object): void {
  try {
    const p = join(STATE_DIR, LAST_FILE)
    writeFileSync(p + '.tmp', JSON.stringify({ at: new Date().toISOString(), ...o }) + '\n')
    renameSync(p + '.tmp', p)
  } catch { /* best effort */ }
}

const [cmd, ...rest] = process.argv.slice(2)
switch (cmd) {
  case 'scan': { const r = await scan(false); console.log(JSON.stringify(r)); break }
  case 'apply': if (!apply(rest[0] ?? '')) { console.error('apps: no settings file to write'); process.exit(1) } break
  case 'refresh': {
    const at = rest.indexOf('--source'), source = at >= 0 ? rest[at + 1] : 'login'
    // on ccd's accounts or a saved token Claude Code loads no connector: nothing to scan, none loaded
    const r = source === 'login' ? await scan(rest.includes('--session-env')) : { ok: false, added: [], why: `${source}: no connectors on this sign-in` }
    const applied = apply(rest[0] ?? '', !r.ok)
    const out = { ...r, applied, source, denied: denyEntries(STATE_DIR).length }
    writeLast({ ok: r.ok, why: r.why, applied, source, added: r.added.length, denied: out.denied })
    console.log(JSON.stringify(out))
    break
  }
  case 'list':
    if (rest[0] === '--json') console.log(JSON.stringify(rows(STATE_DIR)))
    else console.log(appsListText(shownRows(STATE_DIR), readLast(STATE_DIR).source))
    // shown to her (setup, a Claude chat): WhatsApp doesn't say the first-start line again
    if (rest.includes('--told')) writeTold(STATE_DIR, rows(STATE_DIR).map(r => r.name))
    break
  case 'on': case 'off': {
    const a = findApp(STATE_DIR, rest.join(' '))
    if (!a) { console.error(`apps: no app called "${rest.join(' ')}" on the Claude account (${rows(STATE_DIR).map(r => r.label).join(', ') || 'none seen yet'})`); process.exit(1) }
    choose(STATE_DIR, a.name, cmd === 'on')
    console.log(`${a.label}: ${cmd} (from the next fresh session)`)
    break
  }
  case 'stamp': console.log(appsStamp(STATE_DIR)); break
  default:
    console.error('usage: apps.ts refresh <settings.json> | scan | apply <settings.json> | list [--json] | on|off <name> | stamp')
    process.exit(2)
}
