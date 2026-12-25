// Read and change which parts of the assistant are switched on (<state>/kit-settings.json).
//
//   node scripts/features.ts list                 every part, on or off, and what it does
//   node scripts/features.ts on NAME              switch a part on  (e.g. on sendChecks)
//   node scripts/features.ts off NAME             switch a part off (e.g. off headsUp)
//   node scripts/features.ts prefix "TEXT"        what every reply starts with ("" = nothing)
//   node scripts/features.ts model NAME [EFFORT]  the session's model and effort (e.g. model sonnet medium)
//   node scripts/features.ts tag                  the stamp of the switched-on parts (the keeper uses it)
//
// After a change it re-makes the session's rules and settings, restarts the bridge (a few seconds; nothing
// is lost: messages wait on disk), and the session restarts by itself once it is idle (the watchdog sees its
// stamp or model no longer matches). The watchdog itself is always on.

import { CLI } from '../src/lib/product.ts'
import { appsStamp } from '../src/lib/apps.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CHAT_LABELS, CODE_VERSION, FEATURE_NAMES, FEATURES, type Feature, HEADS_UP_LABEL, NEEDS, isOn, needsAll, partNamed, readSettings, sessionTag, writeSettings } from '../src/lib/features.ts'
import { recordChoice } from '../src/lib/your-changes.ts'
import { STATE_DIR } from '../src/lib/paths.ts'
import { addonsDirFor, addonsStamp } from '../src/lib/addons.ts'
import { connectStamp } from '../src/lib/connect.ts'
import { blockedParts } from '../src/lib/can-work.ts'
import { realVault } from '../src/lib/vault.ts'
import { labels, readConfig, writeFiles } from './kit-config.ts'

const say = (s: string) => console.log(s)

function list(): void {
  const s = readSettings(STATE_DIR)
  for (const f of FEATURE_NAMES) {
    const needs = (NEEDS[f] ?? []).filter(n => !isOn(s, n))
    const state = isOn(s, f) ? 'on ' : s.features[f] ? 'off (needs ' + needs.join(', ') + ')' : 'off'
    say(`  ${state.padEnd(4)} ${f.padEnd(11)} ${FEATURES[f]}`)
  }
  say(`       prefix      every reply starts with ${s.replyPrefix ? `"${s.replyPrefix}"` : 'nothing'}`)
  say(`       model       the session runs ${s.model} at ${s.effort} effort`)
  say('       watchdog    always on')
}

async function bridge(method: string, path: string, body?: unknown): Promise<any> {
  const { readFileSync } = await import('node:fs')
  const c = readConfig()
  const token = readFileSync(join(c.CLAUDE_WA_STATE, 'token'), 'utf8').trim()
  const r = await fetch(`http://127.0.0.1:${c.CLAUDE_WA_PORT}${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error ?? `bridge ${r.status}`)
  return j
}

/** Re-make the files, restart the bridge if it runs; the session follows by itself when idle. */
async function apply(changed: string): Promise<boolean> {
  let c
  try { c = readConfig() } catch { say(`${changed}. (Setup has not run yet: it takes effect when the services start.)`); return false }
  writeFiles(c)
  const domain = `gui/${process.getuid!()}`
  let restarted = false
  try {
    execFileSync('/bin/launchctl', ['print', `${domain}/${labels(c).bridge}`], { stdio: 'ignore' })
    execFileSync('/bin/launchctl', ['kickstart', '-k', `${domain}/${labels(c).bridge}`], { stdio: 'ignore' })
    restarted = true
  } catch { /* not installed as a service (yet) */ }
  say(`${changed}. ${restarted ? 'The bridge restarted (a few seconds); the session restarts by itself within a few minutes once it is idle.' : 'It takes effect when the services start.'}`)
  return restarted
}

async function headsUp(on: boolean): Promise<void> {
  // The daily task lives in the bridge's reminder list: off cancels it, on sets it again (the bridge also
  // ignores it while the part is off, so this is belt and braces).
  try {
    // the bridge is restarting: wait for it to answer (up to 30 s), not a fixed pause
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000))
      try { await bridge('GET', '/ping'); break } catch { /* not up yet */ }
    }
    const list = (await bridge('GET', '/reminders')).reminders ?? []
    const mine = list.filter((r: any) => r.label === HEADS_UP_LABEL)
    if (!on) for (const r of mine) await bridge('POST', '/reminders', { action: 'cancel', id: r.id })
    if (on && !mine.length) {
      rmSync(join(STATE_DIR, 'heads-up-seeded'), { force: true })
      const { seed } = await import('./heads-up.ts')
      say(`morning heads-up ${await seed(bridge, { stateDir: STATE_DIR })}`)
    }
  } catch (e) {
    say(`(could not reach the bridge to ${on ? 'set' : 'cancel'} the daily heads-up: ${(e as Error).message})`)
  }
}

const [mode, a, b] = process.argv.slice(2)
try {
  const s = readSettings(STATE_DIR)
  if (!mode || mode === 'list') list()
  // a connector he just connected (src/lib/connect.ts) changes the stamp too: the session starts again to load its tools
  // the apps from her Claude account she lets the session use (src/lib/apps.ts) join the stamp: a change restarts an idle session
  else if (mode === 'tag') say(sessionTag(s, undefined, [(isOn(s, 'addons') ? addonsStamp(addonsDirFor(STATE_DIR), STATE_DIR) : '') + appsStamp(STATE_DIR), connectStamp(STATE_DIR) ? `c:${connectStamp(STATE_DIR)}` : ''].filter(Boolean).join('|')))
  else if (mode === 'chat') {
    // the same truth as "settings" in the chat: parts that need old chats wait for the laptop switch
    const helper = existsSync(join(STATE_DIR, 'history-helper.sock'))
    // and parts that can't work on this Mac (email on a token sign-in, Vault where it can't run): ⬜ and their line
    const blocked = blockedParts(s, { stateDir: STATE_DIR, vault: realVault({ stateDir: STATE_DIR }), tokenKeychain: process.env.CLAUDE_WA_TOKEN_KEYCHAIN })
    for (const [f, label] of CHAT_LABELS) {
      const works = isOn(s, f) && !blocked[f] && (helper || !(f === 'history' || needsAll(f).includes('history')))
      say(`  ${works ? '✅' : '⬜'} ${label}`)
    }
    for (const line of Object.values(blocked)) say(`  ${line}`)
  }
  else if (mode === 'on' || mode === 'off') {
    // a part's own name (headsUp), or what he calls it in the chat ("morning brief", "the people notes")
    const said = process.argv.slice(3).join(' ').trim()
    const f = (FEATURE_NAMES.includes(said as Feature) ? said : partNamed(said)) as Feature | null
    if (!f) throw new Error(`no part called "${said}". Parts: ${CHAT_LABELS.map(([, l]) => `"${l.toLowerCase()}"`).join(', ')}`)
    s.features[f] = mode === 'on'
    writeSettings(STATE_DIR, s)
    recordChoice(STATE_DIR, `part:${f}`, mode === 'on', 'terminal', CODE_VERSION) // his own: an update never undoes it
    const missing = (NEEDS[f] ?? []).filter(n => !isOn(s, n))
    const running = await apply(`${f} is ${mode}${mode === 'on' && missing.length ? `, but it stays off until ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} on too` : ''}`)
    // the daily task lives in the bridge: only while it runs (a stopped bridge ignores the task of a part that is off,
    // and starting the services sets it again)
    if (running && (f === 'headsUp' || f === 'reminders' || f === 'history')) await headsUp(isOn(s, 'headsUp'))
    if (f === 'history' && mode === 'on' && !existsSync(join(STATE_DIR, 'history-helper.sock'))) say(`Chat history also needs the helper: ${CLI()} history`)
  } else if (mode === 'prefix') {
    if (a === undefined) throw new Error('usage: prefix "TEXT" (use "" for none)')
    s.replyPrefix = a === '' ? '' : a.endsWith(' ') ? a : a + ' '
    writeSettings(STATE_DIR, s)
    recordChoice(STATE_DIR, 'prefix', s.replyPrefix, 'terminal', CODE_VERSION)
    await apply(`every reply now starts with ${s.replyPrefix ? `"${s.replyPrefix.trim()}"` : 'nothing'}`)
  } else if (mode === 'model') {
    if (!a) throw new Error('usage: model NAME [EFFORT], e.g. model sonnet medium')
    const next = { ...s, model: a, effort: b ?? s.effort }
    writeSettings(STATE_DIR, next)
    const saved = readSettings(STATE_DIR)
    if (saved.model !== a || (b && saved.effort !== b)) throw new Error('that model or effort name is not usable (plain names like sonnet, opus, opus[1m]; low, medium, high, xhigh, max)')
    recordChoice(STATE_DIR, 'model', saved.model, 'terminal', CODE_VERSION)
    if (b) recordChoice(STATE_DIR, 'effort', saved.effort, 'terminal', CODE_VERSION)
    await apply(`the session will run ${saved.model} at ${saved.effort} effort`)
  } else {
    throw new Error('usage: features.ts list | on NAME | off NAME | prefix "TEXT" | model NAME [EFFORT] | tag')
  }
} catch (e) {
  console.error(`features: ${(e as Error).message}`)
  process.exit(1)
}
