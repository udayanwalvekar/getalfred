// The warm Haiku process behind the quick talker: one process, one question at a time,
// replaced when used up, on a new account, and after any timeout or crash.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { WarmHaiku, warmArgs } from '../src/lib/warm.ts'
import { tick } from './helpers.ts'

class FakeChild extends EventEmitter {
  written: string[] = []
  killed = false
  stdout = new EventEmitter()
  stdin = Object.assign(new EventEmitter(), {
    write: (s: string) => { this.written.push(s); this.onWrite?.(JSON.parse(s).message.content); return true },
    end: () => {},
  })
  onWrite?: (q: string) => void
  kill() { this.killed = true; setImmediate(() => this.emit('close', null)); return true }
  answer(text: string) { this.stdout.emit('data', JSON.stringify({ type: 'system', subtype: 'init' }) + '\n' + JSON.stringify({ type: 'result', result: text }) + '\n') }
}

function rig(o: Partial<ConstructorParameters<typeof WarmHaiku>[0]> = {}, auto = true) {
  const children: FakeChild[] = []
  const spawns: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = []
  let token: string | null = 'TOKEN-A'
  const warm = new WarmHaiku({
    token: () => token, systemPrompt: 'SYS', timeoutMs: 80,
    spawn: (cmd, args, opts) => {
      const c = new FakeChild()
      if (auto) c.onWrite = q => setImmediate(() => c.answer(`re:${q}`))
      children.push(c)
      spawns.push({ cmd, args, env: opts.env })
      return c as any
    },
    ...o,
  })
  return { warm, children, spawns, setToken: (t: string | null) => { token = t } }
}

test('warm: one process answers many questions, in order; the token is only in the environment', async () => {
  const r = rig()
  r.warm.prewarm()
  assert.equal(r.children.length, 1, 'started before the first message')
  const got = await Promise.all([r.warm.ask('a'), r.warm.ask('b'), r.warm.ask('c')])
  assert.deepEqual(got, ['re:a', 're:b', 're:c'])
  assert.equal(r.children.length, 1)
  assert.deepEqual(r.children[0]!.written.map(w => JSON.parse(w).message.content), ['a', 'b', 'c'])
  assert.equal(r.spawns[0]!.args.join(' ').includes('TOKEN-A'), false)
  assert.equal(r.spawns[0]!.env.CLAUDE_CODE_OAUTH_TOKEN, 'TOKEN-A')
  assert.equal(r.spawns[0]!.env.ANTHROPIC_API_KEY, undefined)
  assert.deepEqual(warmArgs('SYS').slice(-5), ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'])
  r.warm.stop()
})

test('warm: replaced after maxCalls, and the next one is already running before the next question', async () => {
  const r = rig({ maxCalls: 2 })
  await r.warm.ask('a')
  assert.equal(r.children.length, 1)
  await r.warm.ask('b')
  assert.equal(r.children.length, 2, 'the replacement starts as soon as the old one is used up')
  assert.equal(r.children[0]!.killed, true)
  assert.equal(await r.warm.ask('c'), 're:c')
  assert.equal(r.children[1]!.written.length, 1)
  r.warm.stop()
})

test('warm: a new account or an old process = a new process', async () => {
  let now = 1_000_000
  const r = rig({ now: () => now, maxAgeMs: 60_000 })
  await r.warm.ask('a')
  r.setToken('TOKEN-B')
  assert.equal(await r.warm.ask('b'), 're:b')
  assert.equal(r.children.length, 2)
  assert.equal(r.spawns[1]!.env.CLAUDE_CODE_OAUTH_TOKEN, 'TOKEN-B')
  now += 61_000
  await r.warm.ask('c')
  assert.equal(r.children.length, 3)
  r.warm.stop()
})

test('warm: a timeout or a crash gives no answer and the process is never reused', async () => {
  const r = rig({}, false) // never answers by itself
  assert.equal(await r.warm.ask('a'), null)
  assert.equal(r.children[0]!.killed, true)
  const p = r.warm.ask('b')
  await tick(10)
  r.children[1]!.emit('close', 1) // crashes mid-question
  assert.equal(await p, null)
  r.children.at(-1)!.onWrite = q => setImmediate(() => r.children.at(-1)!.answer(`re:${q}`))
  assert.equal(await r.warm.ask('c'), 're:c')
  r.warm.stop()
})

test('warm: no token = his normal login (no token in the environment); an error result or stopped = null (the caller falls back)', async () => {
  const r = rig()
  r.setToken(null)
  assert.equal(await r.warm.ask('a'), 're:a')
  assert.equal(r.spawns[0]!.env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
  r.setToken('TOKEN-A')
  const p = r.warm.ask('b')
  await tick(5)
  r.children[0]!.onWrite = undefined
  const bad = rig({}, false)
  const q = bad.warm.ask('x')
  await tick(5)
  bad.children[0]!.stdout.emit('data', JSON.stringify({ type: 'result', is_error: true, result: 'rate limited' }) + '\n')
  assert.equal(await q, null)
  assert.equal(await p, 're:b')
  r.warm.stop()
  assert.equal(await r.warm.ask('c'), null)
  bad.warm.stop()
})

test('warm: a process started ahead of time is asked its first question at once; a real question never gets the primer\'s answer (28 Nov 2026: the first call on a fresh process was the slow one his "hey" waited on)', async () => {
  const r = rig({ prime: () => 'PRIMER' }, false)
  r.warm.prewarm()
  assert.equal(r.children.length, 1)
  await tick(5)
  assert.deepEqual(r.children[0]!.written.map(w => JSON.parse(w).message.content), ['PRIMER'], 'primed right after start')
  const real = r.warm.ask('hey')
  await tick(5)
  assert.equal(r.children[0]!.written.length, 1, 'the real question waits behind the primer')
  r.children[0]!.answer('primer answer')
  await tick(5)
  assert.equal(r.children[0]!.written.length, 2)
  r.children[0]!.answer('real answer')
  assert.equal(await real, 'real answer')
  r.warm.stop()
})

test('warm: a primer that fails does not start another process at once (a broken login must not spin)', async () => {
  const r = rig({ prime: () => 'PRIMER' }, false)
  r.warm.prewarm()
  await tick(150) // past the 80 ms timeout: no answer to the primer
  assert.equal(r.children.length, 1, 'no new process right away')
  r.warm.prewarm() // the minute's prewarm tries again
  assert.equal(r.children.length, 2)
  r.warm.stop()
})

test('warm: a primer whose turn comes while a real question waits is skipped (review of 28 Nov 2026)', async () => {
  const r = rig({ prime: () => 'PRIMER' }, false)
  // a question already in the queue when the process is started ahead of time
  r.warm.prewarm()
  r.warm.stop()
  const r2 = rig({ prime: () => 'PRIMER', maxCalls: 1 }, false)
  const first = r2.warm.ask('first')
  await tick(5)
  r2.children[0]!.answer('one')
  assert.equal(await first, 'one')
  // used up after one call: a new process is started ahead of time; a real question is already waiting for it
  const second = r2.warm.ask('second')
  await tick(5)
  const written = r2.children.at(-1)!.written.map(w => JSON.parse(w).message.content)
  assert.deepEqual(written, ['second'], 'the real question goes first, no primer in front of it')
  r2.children.at(-1)!.answer('two')
  assert.equal(await second, 'two')
  r2.warm.stop()
})
