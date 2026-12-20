// Haiku picks the reaction for his message (the first user's ask: "reactions for haiku
// and replies with sonnet and actual tasks by opus"). The bridge reacts 👀 at once, then
// swaps in Haiku's pick ~3 s later; the Sonnet session no longer reacts by default.
//
// Runs `claude -p --model haiku` on his Claude subscription: the long-lived token from
// `claude setup-token` if he saved one in the state folder (see ClaudeAuth below), otherwise
// his normal Claude Code login. The token only ever goes into the child's environment:
// never argv, never logs.

import { execFileSync, spawn as nodeSpawn } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { type CcdState, ccdAccount, ccdEnv, ccdState } from './ccd.ts'
import { refusedTokenPrint, tokenPrint } from './claude-blocked.ts'
import { TOKEN_KEYCHAIN, TOKEN_KEYCHAIN_FILE } from './paths.ts'

export type PickInput = { text?: string; mediaType?: string; transcript?: string }
export type Picker = (input: PickInput) => Promise<string | null>

/** ✅ means "done/approved" in his chat; only the bridge (on "go") or the session (task done) sets it. */
const RESERVED = new Set(['✅', '☑️', '✔️'])

/**
 * One emoji, nothing else. Whitespace is trimmed; anything with letters, digits, punctuation
 * or more than one grapheme cluster is rejected.
 */
export function validEmoji(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || s.length > 16) return null
  if (/[\p{L}\p{N}\p{P}\s]/u.test(s.replace(/[‍️⃣]/g, ''))) return null
  const graphemes = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)]
  if (graphemes.length !== 1) return null
  if (!/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s)) return null
  if (RESERVED.has(s) || RESERVED.has(s.replace(/️/g, ''))) return null
  return s
}

export const SYSTEM_PROMPT = `You choose ONE emoji reaction for a WhatsApp message a busy person sent to their assistant.
Reply with the single emoji only. No words, no quotes, no punctuation.

Guide:
👀 a new task or question the assistant is about to look into ("can you…", "what's…", "build…", "send me…")
👍 info, answers, small confirmations, numbers or codes he sends ("yes", "ok", "1234", "it is on Friday")
🔍 "check / find / search / look up X"
✍️ "rewrite / change the wording / edit this text"
🧠 "think deeply / think about this / what do you think" on something hard
🤍 personal or emotional messages (feeling low, family news, thanks that means something)
Now and then, only when it clearly fits, a topic emoji instead: 🎂 birthday, 🧳 trip, 🌴 holiday, 🍜 food or lunch, 🎮 games, 🔐 logging in, 🎉 good news, 💸 money
Never use ✅.`

export function buildPrompt(input: PickInput): string {
  const media = input.mediaType
  const parts: string[] = []
  if (media === 'ptt' || media === 'audio') {
    parts.push('(He sent a voice note.)')
    if (input.transcript) parts.push(`Transcript: ${input.transcript}`)
  } else if (media && media !== 'text') {
    parts.push(`(He sent a ${media}${input.text ? ' with this caption' : ' with no text'}.)`)
  }
  if (input.text) parts.push(`Message: ${input.text}`)
  if (!parts.length) parts.push('(Empty message.)')
  return parts.join('\n').slice(0, 4000) + '\n\nEmoji:'
}

// ---------------------------------------------------------------------------
export type SpawnResult = { code: number | null; stdout: string; timedOut: boolean; stderr?: string }
export type Spawner = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; stdin: string; timeoutMs: number; cwd: string }) => Promise<SpawnResult>

/** Spawns the child, feeds the prompt on stdin, and SIGKILLs it on timeout. */
export const realSpawn: Spawner = (cmd, args, opts) => new Promise(resolve => {
  let out = ''
  let err = ''
  let done = false
  let timedOut = false
  const child = nodeSpawn(cmd, args, { env: opts.env, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, opts.timeoutMs)
  const finish = (code: number | null) => {
    if (done) return
    done = true
    clearTimeout(timer)
    resolve({ code, stdout: out, timedOut, stderr: err })
  }
  child.stdout!.on('data', d => { if (out.length < 10_000) out += d })
  child.stderr!.on('data', d => { if (err.length < 4000) err += d }) // ccd says which account it started on here
  child.on('error', () => finish(null))
  child.on('close', code => finish(code))
  child.stdin!.on('error', () => {})
  child.stdin!.end(opts.stdin)
})

/**
 * The claude program. Setup finds it (`command -v claude`) and writes it into the launchd files as
 * CLAUDE_WA_CLAUDE_BIN; without that, the native installer's place, then the usual Homebrew/npm places.
 */
export const CLAUDE_BIN = process.env.CLAUDE_WA_CLAUDE_BIN
  || [join(homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'].find(p => existsSync(p))
  || 'claude'
const CHILD_PATH = [...new Set([dirname(CLAUDE_BIN), dirname(process.execPath), join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])]
  .filter(d => d && d !== '.').join(':')

/** A bare one-shot Haiku call: no tools, no settings, no saved session. */
export function haikuArgs(systemPrompt: string): string[] {
  return ['-p', '--model', 'haiku', '--tools', '', '--no-session-persistence', '--strict-mcp-config',
    '--setting-sources', '', '--disable-slash-commands', '--system-prompt', systemPrompt]
}
export function pickArgs(): string[] {
  return haikuArgs(SYSTEM_PROMPT)
}

/**
 * The child's environment: his subscription only, never pay-per-use billing or another server.
 * token = the long-lived token from `claude setup-token`; null = no token saved, so the child uses his
 * normal Claude Code login (any token inherited from the bridge's own environment is removed, so the
 * choice is always the one ClaudeAuth made).
 */
export function childEnv(token: string | null): NodeJS.ProcessEnv {
  // USER matters: Claude Code finds his login in the macOS keychain under his user name, and a process
  // started by launchd may not have it set (measured: without USER, "Not logged in").
  const user = process.env.USER || userInfo().username
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: CHILD_PATH, HOME: process.env.HOME ?? homedir(), USER: user, LOGNAME: process.env.LOGNAME || user }
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[k]
  if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token
  return env
}

export type PickerOpts = {
  /** the long-lived token, or null = his normal Claude Code login */
  token: () => string | null
  spawn?: Spawner
  claudeBin?: string
  timeoutMs?: number
  /** told when a call fails (logged by the bridge) */
  onFailure?: (why: 'timeout' | 'exit' | 'garbage') => void
  /** ccd's finding (tests); the process-wide one otherwise */
  ccd?: CcdState
}

/**
 * One short Claude call: through ccd when this Mac has it (src/lib/ccd.ts), else claude itself, the way it always was.
 * ccd starting nothing (no account with room, or it could not check) = the same call the old way, in the time left,
 * and ccd rests for a while. A call ccd did start is never repeated: its failure is the call's.
 */
export async function spawnClaude(spawn: Spawner, args: string[],
  o: { token: string | null; stdin: string; timeoutMs: number; claudeBin?: string; ccd?: CcdState }): Promise<SpawnResult> {
  const env = childEnv(o.token)
  const state = o.ccd ?? ccdState
  const ccd = state.current()
  const direct = (timeoutMs: number) => spawn(o.claudeBin ?? CLAUDE_BIN, args, { env, stdin: o.stdin, timeoutMs, cwd: tmpdir() })
  if (!ccd) return direct(o.timeoutMs)
  const t0 = Date.now()
  const r = await spawn(ccd.path, args, { env: ccdEnv(env, { ownToken: !!o.token }), stdin: o.stdin, timeoutMs: o.timeoutMs, cwd: tmpdir() })
  if (r.code === 0 || ccdAccount(r.stderr)) return r
  state.rest(r.code) // started nothing: no room, could not check, or still checking when the time ran out
  if (r.timedOut) return r
  const left = o.timeoutMs - (Date.now() - t0)
  return left >= 1000 ? direct(left) : r
}

export function makePicker(o: PickerOpts): Picker {
  const spawn = o.spawn ?? realSpawn
  return async input => {
    const r = await spawnClaude(spawn, pickArgs(), { token: o.token(), stdin: buildPrompt(input), timeoutMs: o.timeoutMs ?? 8000, claudeBin: o.claudeBin, ccd: o.ccd })
    if (r.timedOut) { o.onFailure?.('timeout'); return null }
    if (r.code !== 0) { o.onFailure?.('exit'); return null }
    const e = validEmoji(r.stdout)
    if (!e) o.onFailure?.('garbage')
    return e
  }
}

// ---------------------------------------------------------------------------
// Which Claude account: the token he saved, or his normal login.

/** The file in the state folder that holds the token from `claude setup-token` (mode 600). */
export const TOKEN_FILE = 'claude-token'

/** A token from `claude setup-token` looks like sk-ant-oat01-…; anything else in the file is refused. */
export function cleanToken(raw: string): string | null {
  const t = raw.trim()
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(t) ? t : null
}

/**
 * A token kept in the Mac's keychain instead of a file: `service/account` of a generic password item, and
 * optionally the keychain file (a sandbox with its own HOME cannot find the login keychain by itself).
 * Read with /usr/bin/security at use, passed in the child's environment only, never written anywhere.
 */
export type KeychainItem = { service: string; account: string; file?: string }
export function keychainItem(spec: string | undefined, file?: string): KeychainItem | null {
  const m = (spec ?? '').match(/^([\w.@-]{1,80})\/([\w.@-]{1,80})$/)
  return m ? { service: m[1]!, account: m[2]!, ...(file ? { file } : {}) } : null
}
export function readKeychain(k: KeychainItem): string | null {
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', k.service, '-a', k.account, '-w', ...(k.file ? [k.file] : [])],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })
    return cleanToken(out)
  } catch { return null }
}

/**
 * The long-lived token from `claude setup-token`, read from <state>/claude-token, else from the keychain item
 * in TOKEN_KEYCHAIN (config.env or the environment), else null: then every Claude call uses his normal Claude
 * Code login. Re-read at most once a minute, so a token he saves (or removes) is picked up without a restart.
 * The file is kept private (mode 600). Never logged, never in argv.
 * A token Claude refused in the session (the watchdog noted its print in claude-token-refused.json) is set aside the
 * same way the session's start does (scripts/run-session.sh): the calls use his normal login until a new token is saved.
 */
export class ClaudeAuth {
  private path: string
  private ttlMs: number
  private now: () => number
  private log: (event: string, data: Record<string, unknown>) => void
  private cached: { at: number; token: string | null } | null = null
  private lastSource: string | null = null
  private keychain: KeychainItem | null
  private readKc: (k: KeychainItem) => string | null
  private refused: () => string | null
  constructor(o: { path: string; ttlMs?: number; now?: () => number; log?: (event: string, data: Record<string, unknown>) => void; keychain?: KeychainItem | null; readKeychain?: (k: KeychainItem) => string | null; refusedPrint?: () => string | null }) {
    this.path = o.path
    this.keychain = o.keychain === undefined ? keychainItem(TOKEN_KEYCHAIN, TOKEN_KEYCHAIN_FILE) : o.keychain
    this.readKc = o.readKeychain ?? readKeychain
    this.refused = o.refusedPrint ?? (() => refusedTokenPrint(dirname(o.path), this.now()))
    this.ttlMs = o.ttlMs ?? 60_000
    this.now = o.now ?? Date.now
    this.log = o.log ?? (() => {})
  }

  token(): string | null {
    const now = this.now()
    if (this.cached && now - this.cached.at < this.ttlMs) return this.cached.token
    let token: string | null = null
    let why = 'no token file: using his Claude Code login'
    try {
      if (existsSync(this.path)) {
        if ((statSync(this.path).mode & 0o077) !== 0) chmodSync(this.path, 0o600)
        token = cleanToken(readFileSync(this.path, 'utf8'))
        why = token ? 'token file' : 'token file does not hold a token from claude setup-token: using his Claude Code login'
      }
    } catch (e) {
      why = `token file unreadable (${(e as NodeJS.ErrnoException).code ?? 'error'}): using his Claude Code login`
    }
    if (!token && this.keychain) {
      token = this.readKc(this.keychain)
      why = token ? 'keychain' : 'keychain item not readable: using his Claude Code login'
    }
    if (token) {
      const refused = this.refused()
      if (refused && refused === tokenPrint(token)) { token = null; why = 'saved token refused by Claude: using his Claude Code login' }
    }
    this.cached = { at: now, token }
    if (why !== this.lastSource) { this.lastSource = why; this.log('claude_account', { source: why }) }
    return token
  }

  /** for /health and setup: which account the Claude calls use (never the token itself) */
  get source(): 'token file' | 'keychain' | 'Claude Code login' {
    const t = this.token()
    return !t ? 'Claude Code login' : this.lastSource === 'keychain' ? 'keychain' : 'token file'
  }
}
