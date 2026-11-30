// Agents that run in a Terminal.app tab and have no messaging of their own (Antigravity, Gemini CLI, Cursor's
// CLI): how the bridge finds them, and how it passes one his message. This is terminal typing, not A2A: none of
// these tools speaks A2A, and none takes a message from outside while it runs (checked 30 Nov 2026: no agent card
// on any of their ports, no outside command). Terminal.app's own scripting can type into the tab where one runs,
// the way he would: `do script "<words>" in <tab>` types the words and presses Return. Measured on the build Mac
// with agy 1.5.20 in Terminal.app (the agent took the line and answered in about a minute).
//
// The rules (30 Nov 2026):
//  - only on his ask ("tell <name> to …"), and only his words, on one line, with no control characters
//  - only into the tab whose tty the agent's own process is on, and only while that process is the tab's
//    foreground job (its process group is the terminal's): checked with ps before, and again inside the script right
//    before typing (after any macOS question), and the tab must still list that program. Never into a plain shell: if the agent has
//    exited, the shell is in front and nothing is typed
//  - never while it may be asking him something: an agent mid-turn (Antigravity's RUNNING) is not typed into, and
//    when the tab's screen shows a permission menu or a yes/no ("Allow once", "(y/n)", "Do you want to" …), nothing
//    is typed, since the Return could pick an answer for him. The end of the tab's text is read by Terminal at that
//    moment, for that check only, inside the script: never kept, logged or sent anywhere
//  - never opens Terminal: if Terminal.app is not running, nothing happens
//  - Terminal.app only. iTerm2 has scripting of its own (`write text`) but is not on the build Mac, so it is not
//    done here; tmux panes inside a tab are not found either (the tab's tty is tmux's, not the agent's)
//  - the first time, macOS asks once whether Alfred may control Terminal ("… wants access to control
//    Terminal"); until he says yes, nothing is typed and he is told so

import { execFile, spawnSync } from 'node:child_process'

export type ProcInfo = { pid: number; pgid: number; tpgid: number; tty: string; comm: string; args: string }
export type Run = (bin: string, args: string[], timeoutMs?: number) => { status: number | null; stdout: string; stderr: string }

export const run: Run = (bin, args, timeoutMs = 3000) => {
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })
  return { status: r.status, stdout: typeof r.stdout === 'string' ? r.stdout : '', stderr: typeof r.stderr === 'string' ? r.stderr : (r.error ? String(r.error.message) : '') }
}

export type RunAsync = (bin: string, args: string[], timeoutMs?: number) => Promise<{ status: number | null; stdout: string; stderr: string }>

/** The same, without holding up the bridge while it waits (osascript can wait on a macOS question). */
export const runAsync: RunAsync = (bin, args, timeoutMs = 3000) => new Promise(ok => {
  execFile(bin, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (e, stdout, stderr) => {
    ok({ status: e ? ((e as any).killed ? null : typeof (e as any).code === 'number' ? (e as any).code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
  })
})

/** Every process with what we need to know (one ps call). */
export function psAll(r: Run = run): ProcInfo[] {
  const out: ProcInfo[] = []
  for (const line of r('/bin/ps', ['-axww', '-o', 'pid=,pgid=,tpgid=,tty=,comm=,args=']).stdout.split('\n')) {
    // comm is a path with no spaces in practice; args is the rest of the line
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)
    if (m) out.push({ pid: +m[1]!, pgid: +m[2]!, tpgid: +m[3]!, tty: m[4]!, comm: m[5]!, args: m[6]! })
  }
  return out
}

/**
 * The same list for the agents' list, shared by its parts (Antigravity and the CLIs ask within one look): at most
 * one ps a second with the real ps. Typing always looks again (psAll), right before it types.
 */
let psCache: { at: number; procs: ProcInfo[] } | null = null
export function psRecent(r: Run = run, maxAgeMs = 1000): ProcInfo[] {
  if (r !== run) return psAll(r)
  const now = Date.now()
  if (!psCache || now - psCache.at > maxAgeMs) psCache = { at: now, procs: psAll(r) }
  return psCache.procs
}

/** On a terminal, and the job in front of it (what he would be typing into). */
export const inFront = (p: ProcInfo) => p.tty !== '??' && p.tty !== '-' && p.pgid > 0 && p.pgid === p.tpgid

export const progName = (comm: string) => comm.split('/').pop() ?? comm

/**
 * Gemini CLI and Cursor's CLI, by program and script: Gemini CLI is node running its own script (Homebrew's
 * bin/gemini or the package's gemini.js); Cursor's CLI is the program cursor-agent, or node running a script in its
 * versions folder. A program that only names them (vim ~/bin/cursor-agent, node ./gemini.js) is neither.
 */
export function cliOf(p: ProcInfo): 'gemini' | 'cursor' | null {
  const prog = progName(p.comm)
  const script = prog === 'node' ? (p.args.replace(/^\S*node\s+(?:-\S+\s+)*/, '').split(/\s+/)[0] ?? '') : ''
  if (prog === 'node' && (/\/@google\/gemini-cli\/(?:bundle|dist)\/[\w.-]*\.js$/.test(script) || /\/(?:gemini-cli\/[^/]+\/)?bin\/gemini$/.test(script))) return 'gemini'
  if (prog === 'cursor-agent' || (prog === 'node' && /\/cursor-agent\/versions\/[^/]+\/[\w.-]+\.js$/.test(script))) return 'cursor'
  return null
}

/** The working folders of these processes (lsof), by pid. */
export function cwdsOf(pids: number[], r: Run = run): Map<number, string> {
  const out = new Map<number, string>()
  if (!pids.length) return out
  let pid = 0
  for (const line of r('/usr/sbin/lsof', ['-n', '-P', '-a', '-d', 'cwd', '-p', pids.join(','), '-Fpn']).stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid) out.set(pid, line.slice(1))
  }
  return out
}

/** His words as one typed line: no line breaks (each would be a Return), no control characters, at most 2000 characters. */
export function oneTypedLine(text: string): string {
  return String(text ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 2000)
}

export const TYPE_SCRIPT = `on run argv
  set wantTty to item 1 of argv
  set wantProc to item 2 of argv
  set msg to item 3 of argv
  set wantPid to item 4 of argv
  if application "Terminal" is not running then return "no-terminal"
  set found to missing value
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if (tty of t) is wantTty then
          -- the tab itself, not the loop's reference to it (else "contents of" would mean the reference's contents)
          set found to contents of t
          exit repeat
        end if
      end repeat
      if found is not missing value then exit repeat
    end repeat
  end tell
  if found is missing value then return "no-tab"
  -- again, right before typing (macOS may have kept us waiting on its question): the agent is still the job in front
  try
    set fg to words of (do shell script "/bin/ps -o pgid=,tpgid=,tty= -p " & quoted form of wantPid)
  on error
    return "not-agent"
  end try
  if (count of fg) < 3 then return "not-agent"
  if (item 1 of fg) is not (item 2 of fg) then return "not-agent"
  if ("/dev/" & (item 3 of fg)) is not wantTty then return "not-agent"
  tell application "Terminal"
    if not (busy of found) then return "not-agent"
    if (processes of found) does not contain wantProc then return "not-agent"
    -- an agent asking him something (a permission menu, a yes/no): a typed Return could answer it
    -- the end of what the tab shows (its history; AppleScript's own "contents of" would mean something else here)
    set screen to (history of found) as text
    if (length of screen) > 1200 then set screen to text -1200 thru -1 of screen
    repeat with q in {"Allow once", "Allow always", "Allow for this", "Always allow", "(y/n)", "[y/n]", "[Y/n]", "[y/N]", "Do you want to", "Do you trust", "Waiting for your", "Waiting for approval", "Approve", "1. Yes", "(y)es"}
      if screen contains (q as text) then return "asking"
    end repeat
    -- a dry run (checks only, nothing typed): for checking this script on a real Mac
    if (count of argv) > 4 then
      if item 5 of argv is "dry" then return "would-type"
    end if
    do script msg in found
  end tell
  return "typed"
end run`

export type TypeResult = { ok: true; typed: string } | { ok: false; why: string }

/**
 * Type his message into the Terminal.app tab where the agent process `pid` runs, and press Return. Every check
 * that fails says why, in words for him; nothing is typed then.
 */
export async function typeIntoTab(pid: number, text: string, label: string, r: Run = run, osa: RunAsync = runAsync): Promise<TypeResult> {
  const line = oneTypedLine(text)
  if (!line) return { ok: false, why: 'there are no words to type' }
  const p = psAll(r).find(x => x.pid === pid)
  if (!p) return { ok: false, why: `${label} is not running any more` }
  if (p.tty === '??' || p.tty === '-') return { ok: false, why: `${label} is not running in a terminal` }
  if (!inFront(p)) return { ok: false, why: `${label} is not the program in front of its terminal right now` }
  const tty = p.tty.startsWith('/dev/') ? p.tty : `/dev/${p.tty}`
  const res = await osa('/usr/bin/osascript', ['-e', TYPE_SCRIPT, tty, progName(p.comm), line, String(p.pid)], 20_000)
  const said = res.stdout.trim()
  if (said === 'typed') return { ok: true, typed: line }
  if (said === 'no-terminal' || said === 'no-tab') return { ok: false, why: `${label} is not in a Terminal.app tab (I can type only into Terminal.app, not other terminal apps or tmux)` }
  if (said === 'not-agent') return { ok: false, why: `${label}'s tab is not running it in front any more` }
  if (said === 'asking') return { ok: false, why: `${label} looks like it is asking you something on its screen, and a typed Return could answer that for you. Answer it there first` }
  if (/-1743|not authori[sz]ed|not allowed/i.test(res.stderr)) return { ok: false, why: 'macOS has not let me control Terminal yet: on your Mac, in System Settings, Privacy & Security, Automation, allow node (the program Alfred runs as) to control Terminal, then ask me again' }
  if (res.status === null) return { ok: false, why: 'Terminal did not answer in time (macOS may be asking on your Mac whether I may control Terminal)' }
  return { ok: false, why: `Terminal said no (${res.stderr.trim().slice(0, 120) || 'no reason given'})` }
}
