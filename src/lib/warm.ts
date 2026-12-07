// A Haiku process kept warm for the quick talker (the first user's ask: "I want the fastest
// agent possible"). Starting `claude -p` per message costs ~3.3 s; the same process fed one
// message at a time over stream-json answers in ~0.9 s (measured on Claude Code 2.1.322, four
// messages: 934, 895, 862 ms after the first).
//
// One process, one question at a time. It is replaced after a few calls (its conversation would
// otherwise keep growing with old job boards), when the chosen account changes, and after any
// timeout or crash. The replacement is started right after a call finishes, so it is already up
// when his next message comes. Any failure returns null: the caller falls back to a fresh
// one-shot call. The token only ever goes into the child's environment.

import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { type CcdState, ccdAccount, ccdEnv, ccdState } from './ccd.ts'
import { CLAUDE_BIN, childEnv, haikuArgs } from './reactpick.ts'

export type WarmChild = Pick<ChildProcess, 'stdin' | 'stdout' | 'kill' | 'on'> & { stderr?: ChildProcess['stderr'] }
export type WarmSpawn = (cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv; cwd: string }) => WarmChild

export type WarmOpts = {
  /** the long-lived token, or null = his normal Claude Code login */
  token: () => string | null
  systemPrompt: string
  claudeBin?: string
  spawn?: WarmSpawn
  /** replace the process after this many answers (its history grows with every call) */
  maxCalls?: number
  maxAgeMs?: number
  timeoutMs?: number
  now?: () => number
  log?: (event: string, data?: Record<string, unknown>) => void
  /**
   * A first question asked of every process started ahead of time, its answer thrown away: the first real call on a
   * fresh process was 1.6-1.8 s against ~1.0 s for later ones (measured 28 Nov 2026), and after a restart that first
   * call was the one his "hey" waited on.
   */
  prime?: () => string
  /** ccd's finding (tests); the process-wide one otherwise. With ccd, each process starts through it (src/lib/ccd.ts). */
  ccd?: CcdState
}

type Proc = {
  child: WarmChild; token: string | null; calls: number; startedAt: number; dead: boolean; buf: string; waiter: ((s: string | null) => void) | null
  /** started through ccd: what it said on stderr (`ccd-account=<key>` once it has started Claude) */
  viaCcd: boolean; err: string
}

export function warmArgs(systemPrompt: string): string[] {
  return [...haikuArgs(systemPrompt), '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
}

export class WarmHaiku {
  private o: WarmOpts
  private cur: Proc | null = null
  private chain: Promise<unknown> = Promise.resolve()
  private stopped = false
  /** real questions asked and not yet answered: a primer whose turn comes while one waits is skipped */
  private pending = 0
  constructor(o: WarmOpts) { this.o = o }

  /** Start the process now (and ask it its first question) so his first message doesn't pay for start-up. */
  prewarm(): void {
    if (!this.stopped && !this.usable()) this.startAhead()
  }

  /** A process started before anyone needs it: primed in the queue, so a real question never gets the primer's answer. */
  private startAhead(): void {
    const p = this.start()
    if (!p || !this.o.prime) return
    const prompt = this.o.prime()
    const run = this.chain.then(() => this.cur === p && !this.pending ? this.askNow(prompt, true) : null, () => null)
    this.chain = run.catch(() => {})
  }

  private now(): number { return (this.o.now ?? Date.now)() }

  private usable(): Proc | null {
    const p = this.cur
    if (!p || p.dead) return null
    if (p.token !== this.o.token()) return null
    if (p.calls >= (this.o.maxCalls ?? 12)) return null
    if (this.now() - p.startedAt > (this.o.maxAgeMs ?? 20 * 60_000)) return null
    return p
  }

  private start(): Proc | null {
    this.retire()
    const token = this.o.token()
    const state = this.o.ccd ?? ccdState
    const ccd = state.current()
    let child: WarmChild
    try {
      child = (this.o.spawn ?? realWarmSpawn)(ccd ? ccd.path : (this.o.claudeBin ?? CLAUDE_BIN), warmArgs(this.o.systemPrompt),
        { env: ccd ? ccdEnv(childEnv(token), { ownToken: !!token }) : childEnv(token), cwd: tmpdir() })
    } catch {
      return null
    }
    const p: Proc = { child, token, calls: 0, startedAt: this.now(), dead: false, buf: '', waiter: null, viaCcd: !!ccd, err: '' }
    child.stderr?.on('data', (d: Buffer | string) => { if (p.err.length < 4000) p.err += String(d) })
    const died = (code?: number | null) => {
      if (p.dead) return
      p.dead = true
      // ccd started nothing (no account with room, or it could not check): the next ones go the old way for a while
      if (p.viaCcd && typeof code === 'number' && code !== 0 && !ccdAccount(p.err)) state.rest(code)
      const w = p.waiter
      p.waiter = null
      w?.(null)
    }
    child.on('error', () => died(null))
    child.on('close', (code: number | null) => died(code))
    child.stdin?.on('error', () => {})
    child.stdout?.on('data', (d: Buffer | string) => {
      p.buf += String(d)
      if (p.buf.length > 2_000_000) p.buf = p.buf.slice(-100_000)
      let i: number
      while ((i = p.buf.indexOf('\n')) >= 0) {
        const line = p.buf.slice(0, i)
        p.buf = p.buf.slice(i + 1)
        if (!line.includes('"result"')) continue
        let j: any
        try { j = JSON.parse(line) } catch { continue }
        if (j?.type !== 'result') continue
        const w = p.waiter
        p.waiter = null
        w?.(j.is_error || typeof j.result !== 'string' ? null : j.result)
      }
    })
    this.cur = p
    return p
  }

  private retire(): void {
    const p = this.cur
    this.cur = null
    if (!p) return
    p.dead = true
    try { p.child.stdin?.end() } catch { /* already closed */ }
    try { p.child.kill('SIGKILL') } catch { /* already gone */ }
  }

  /** The model's answer to one prompt, or null (timeout, crash, error result): the caller falls back. */
  ask(prompt: string): Promise<string | null> {
    this.pending++
    const run = this.chain.then(() => this.askNow(prompt), () => this.askNow(prompt)).finally(() => { this.pending-- })
    this.chain = run.catch(() => {})
    return run
  }

  private askNow(prompt: string, priming = false): Promise<string | null> {
    if (this.stopped) return Promise.resolve(null)
    const p = this.usable() ?? this.start()
    if (!p) return Promise.resolve(null)
    return new Promise<string | null>(resolve => {
      const timer = setTimeout(() => {
        // The stream's state is unknown after a timeout: never reuse this process.
        p.waiter = null
        this.o.log?.(priming ? 'warm_prime_timeout' : 'warm_talk_timeout', { calls: p.calls })
        // still picking an account when the time ran out: ccd rests, the next ones go the old way for a while
        if (p.viaCcd && !ccdAccount(p.err)) (this.o.ccd ?? ccdState).rest(null)
        if (this.cur === p) this.retire()
        resolve(null)
      }, this.o.timeoutMs ?? 6000)
      timer.unref?.()
      p.waiter = s => {
        clearTimeout(timer)
        p.calls++
        if (s == null && this.cur === p) this.retire()
        // Used up (or just died): have the next one ready before his next message. A primer that failed does not start
        // another one at once (a broken login would spin); the minute's prewarm tries again.
        if (!this.stopped && !this.usable() && !(priming && s == null)) this.startAhead()
        resolve(s)
      }
      try {
        p.child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) + '\n')
      } catch {
        const w = p.waiter
        p.waiter = null
        w?.(null)
      }
    })
  }

  stop(): void {
    this.stopped = true
    this.retire()
  }
}

const realWarmSpawn: WarmSpawn = (cmd, args, opts) =>
  nodeSpawn(cmd, args, { env: opts.env, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
