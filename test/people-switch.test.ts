// People notes in the chat: on for a new install since 0.6.0 (the welcome says so, test/product.test.ts); for an
// install that has them off, "turn on people notes" says what the first read costs in plain words and that it happens
// tonight; the nightly job tells him through the bridge only while the part is on.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULTS, parseSwitch } from '../src/lib/features.ts'
import { toolsFor } from '../src/channel.ts'
import { selfMsg, startBridge, until } from './helpers.ts'

const texts = (sock: any) => sock.toSelf().map((m: any) => m.content.text as string)

test('people notes: on for a new install; with them off, turning them on says the cost and "tonight"; the ready notice only while on', async () => {
  assert.equal(DEFAULTS.features.people, true, 'on by default since 0.6.0')
  assert.deepEqual(parseSwitch('turn on people notes'), { feature: 'people', on: true })
  const { bridge, sock, http } = await startBridge({ deps: { historyReady: () => true, features: { ...DEFAULTS, features: { ...DEFAULTS.features, people: false } } } })
  try {
    assert.equal((await http('POST', '/people/notice', { text: 'Your people notes are ready.' })).status, 403, 'off: the job cannot message him')
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('P1', 'turn on people notes')] })
    await until(() => texts(sock).some((t: string) => /tonight/.test(t)), 40_000)
    const said = texts(sock).find((t: string) => /People notes are on/.test(t))!
    assert.match(said, /week's Claude plan/, 'the cost in plain words')
    assert.match(said, /I'll read them tonight and tell you when they're ready\./)
    assert.equal(bridge.settings.features.people, true)
    assert.equal((await http('POST', '/people/notice', { text: 'Your people notes are ready: 5 people and 2 groups.' })).status, 200)
    assert.equal(texts(sock).at(-1), '⚛️ Your people notes are ready: 5 people and 2 groups.')
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('P2', 'turn off people notes')] })
    await until(() => /People notes are off/.test(texts(sock).at(-1) ?? ''))
    assert.match(texts(sock).at(-1), /notes already made stay on this Mac/)
  } finally { await bridge.stop() }
  assert.ok(!toolsFor(DEFAULTS).some(t => /people/.test(t.name)), 'no tool of its own: the session reads the notes as files')
})
