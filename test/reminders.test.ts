// Reminders and scheduled tasks: on time without a model, never lost over a restart or a dropped
// link, never in the way of a draft he is approving, and a timed task never cuts into running work.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { ReminderError, Reminders, nextDue, renderReminders, sayWhen } from '../src/lib/reminders.ts'
import { callTool } from '../src/channel.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'

const NOW = Date.parse('2026-11-13T10:00:00+05:30') // a Friday
const iso = (ms: number) => new Date(ms).toISOString()
const local = (y: number, m: number, d: number, h = 9, min = 0) => new Date(y, m - 1, d, h, min).getTime()

test('a reminder needs words, a time with its offset, and a time that has not passed', () => {
  const r = new Reminders(new DatabaseSync(':memory:'))
  assert.throws(() => r.add({ at: '2026-11-13T17:00:00', text: 'call Theo' }, NOW), /offset/)
  assert.throws(() => r.add({ at: 'at 5', text: 'call Theo' }, NOW), ReminderError)
  assert.throws(() => r.add({ at: '2026-11-13T09:00:00+05:30', text: 'call Theo' }, NOW), /already passed/)
  assert.throws(() => r.add({ at: '2026-11-13T17:00:00+05:30', text: '   ' }, NOW), /words/)
  assert.throws(() => r.add({ at: '2026-11-13T17:00:00+05:30', text: 'x', repeat: 'fortnightly' }, NOW), /repeat/)
  // a date that does not exist is refused, not quietly moved to another day
  assert.throws(() => r.add({ at: '2027-02-30T10:00:00+05:30', text: 'x' }, NOW), /not a real date/)
  assert.throws(() => r.add({ at: '2026-11-31T10:00:00+05:30', text: 'x' }, NOW), /not a real date/)
  assert.throws(() => r.add({ at: '2026-11-13T24:00:00+05:30', text: 'x' }, NOW), /not a real date/)
  // a mistyped kind must not turn a task's instructions into a message to him
  assert.throws(() => r.add({ at: '2026-11-13T17:00:00+05:30', text: 'x', kind: 'Task' }, NOW), /kind must be/)
  const ok = r.add({ at: '2026-11-13T17:00:00+0530', text: '  call   Theo  ' }, NOW)
  assert.equal(ok.dueAt, Date.parse('2026-11-13T17:00:00+05:30'))
  assert.equal(ok.text, 'call Theo'); assert.equal(ok.kind, 'remind'); assert.equal(ok.repeat, '')
  assert.equal(r.add({ at: '2026-11-13T11:30:00Z', text: 'utc is fine' }, NOW).dueAt, Date.parse('2026-11-13T11:30:00Z'))
})

test('reminders are on disk: a new process sees what the old one set', () => {
  const file = join(tmp(), 'r.sqlite3')
  const a = new Reminders(new DatabaseSync(file))
  const id = a.add({ at: iso(NOW + 3600_000), text: 'pay the plumber' }, NOW).id
  const b = new Reminders(new DatabaseSync(file))
  assert.deepEqual(b.pending().map(x => [x.id, x.text]), [[id, 'pay the plumber']])
  assert.equal(b.due(NOW).length, 0)
  assert.equal(b.due(NOW + 3600_000).length, 1)
})

test('a single reminder is done once sent; a repeating one moves to its next time after now', () => {
  const r = new Reminders(new DatabaseSync(':memory:'))
  const one = r.add({ at: iso(NOW + 60_000), text: 'once' }, NOW)
  assert.equal(r.fired(one.id, NOW + 60_000)!.state, 'done')
  assert.equal(r.fired(one.id, NOW + 61_000), null) // not twice
  const daily = r.add({ at: local(2026, 11, 14, 9), text: 'heads-up', kind: 'task', repeat: 'daily' }, NOW)
  // the Mac slept through three mornings: one heads-up when it wakes, and the next one is tomorrow, not three in a row
  const after = r.fired(daily.id, local(2026, 11, 17, 11))!
  assert.equal(after.state, 'pending')
  assert.equal(after.dueAt, local(2026, 11, 18, 9))
  assert.equal(after.fires, 1)
  assert.equal(r.cancel(daily.id)!.id, daily.id)
  assert.equal(r.cancel(daily.id), null)
  assert.equal(r.pending().length, 0)
})

test('repeats keep the wall-clock time: weekdays skip the weekend, the 31st falls back to a month\'s last day', () => {
  assert.equal(nextDue(local(2026, 11, 13, 9), 'weekdays', local(2026, 11, 13, 9, 1)), local(2026, 11, 16, 9)) // Fri -> Mon
  assert.equal(nextDue(local(2026, 11, 13, 9), 'weekly', local(2026, 11, 13, 10)), local(2026, 11, 20, 9))
  assert.equal(nextDue(local(2026, 11, 13, 9, 30), 'hourly', local(2026, 11, 13, 12)), local(2026, 11, 13, 12, 30))
  assert.equal(nextDue(local(2027, 1, 31, 9), 'monthly', local(2027, 1, 31, 10)), local(2027, 2, 28, 9))
  // ...and March is the 31st again: a short month does not pull the later ones down with it
  const r = new Reminders(new DatabaseSync(':memory:'))
  const m = r.add({ at: local(2027, 1, 31, 9), text: 'rent', repeat: 'monthly' }, local(2027, 1, 30))
  const days: number[] = []
  let t = local(2027, 1, 31, 9, 1)
  for (let i = 0; i < 5; i++) { const x = r.fired(m.id, t)!; days.push(new Date(x.dueAt).getDate()); t = x.dueAt + 60_000 }
  assert.deepEqual(days, [28, 31, 30, 31, 30])
  // "weekdays" set on a Saturday starts on the Monday
  assert.equal(r.add({ at: local(2026, 11, 14, 9), text: 'standup', repeat: 'weekdays' }, NOW).dueAt, local(2026, 11, 16, 9))
  assert.equal(nextDue(local(2026, 11, 13, 9), '', NOW), null)
})

test('where the clocks change (not India): hourly runs every 60 minutes the night they go back, and a daily time the spring skips comes back the next day', () => {
  const was = process.env.TZ
  process.env.TZ = 'America/New_York' // Node reads the zone again when TZ is set
  try {
    // 1 Nov 2026, 2:00 EDT -> 1:00 EST: 1:30 happens twice, and an hourly task (EA mode's sweep) runs at both
    let t = Date.parse('2026-11-01T00:30:00-04:00')
    const hourly: string[] = []
    for (let i = 0; i < 4; i++) hourly.push(iso(t = nextDue(t, 'hourly', t)!))
    assert.deepEqual(hourly, ['2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z', '2026-11-01T07:30:00.000Z', '2026-11-01T08:30:00.000Z'])
    // 8 Mar 2026, 2:00 EST -> 3:00 EDT: a daily 2:30 has no 2:30 that day, so it runs at 3:30; the next day it is 2:30 again
    const r = new Reminders(new DatabaseSync(':memory:'))
    const d = r.add({ at: '2026-03-07T02:30:00-05:00', text: 'night job', kind: 'task', repeat: 'daily' }, Date.parse('2026-03-07T00:00:00-05:00'))
    const days: string[] = []
    for (let i = 0; i < 3; i++) { const x = r.get(d.id)!; days.push(iso(x.dueAt)); r.fired(d.id, x.dueAt) }
    assert.deepEqual(days, ['2026-03-07T07:30:00.000Z', '2026-03-08T07:30:00.000Z', '2026-03-09T06:30:00.000Z'], '2:30 EST, 3:30 EDT, 2:30 EDT')
    // a weekly 2:30 too: 3:30 the week of the change, 2:30 the week after
    const w = Date.parse('2026-03-01T02:30:00-05:00'), w2 = nextDue(w, 'weekly', w)!
    assert.deepEqual([iso(w2), iso(nextDue(w2, 'weekly', w2, w)!)], ['2026-03-08T07:30:00.000Z', '2026-03-15T06:30:00.000Z'])
    // a Mac that changed time zone (set in New York, now in Brisbane): the next round is a day after the last, never an
    // hour (a round twice) or two days (one skipped), whatever the anchor's hour reads there
    process.env.TZ = 'Australia/Brisbane'
    for (const [anchor, last] of [['2026-07-01T09:00:00-04:00', '2026-12-01T09:00:00-05:00'], ['2026-12-01T09:00:00-05:00', '2026-04-01T09:00:00-04:00']]) {
      const l = Date.parse(last!)
      assert.equal(nextDue(l, 'daily', l, Date.parse(anchor!))! - l, 24 * 3_600_000, `anchor ${anchor}, last ${last}`)
    }
  } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was }
})

test('times are said the way he reads them', () => {
  const n = local(2026, 11, 13, 10)
  assert.equal(sayWhen(local(2026, 11, 13, 17), n), '5:00 pm')
  assert.equal(sayWhen(local(2026, 11, 14, 9), n), 'tomorrow 9:00 am')
  assert.match(sayWhen(local(2026, 11, 20, 9, 30), n), /^Fri,? 20 Nov, 9:30 am$/)
  assert.match(renderReminders([], n), /No reminders/)
})

// ---------------------------------------------------------------------------- in the bridge
const FAST = { burstMs: 30, slowMs: 120, steerWaitMs: 80, holdMaxMs: 150, pumpMs: 20, progressMs: 60_000, stopAgainMs: 60_000, boardTickMs: 3_600_000, unknownHoldMs: 150, interruptRetryMs: 100, hardStopSettleMs: 20, verdictWaitMs: 200, talkGapMs: 0, maxQuietLines: 2, remindTickMs: 3_600_000, taskSettleMs: 60 }
const texts = (sock: any) => sock.toSelf().map((m: any) => m.content.text as string)
const events = async (http: any) => (await http('GET', '/events?after=0&wait=0')).body.events as any[]

test('a reminder goes out at its time, once, and the thinker hears about it with his next message', async () => {
  let now = NOW
  const s = { turn: false as boolean | null, interrupts: 0 }
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: {
    timings: FAST, turnRunning: async () => s.turn, interrupt: async () => { s.interrupts++; return true }, hardStop: async () => true,
    talk: async () => ({ emoji: '👍', route: 'new' as const, say: '' }),
  } })
  try {
    const set = await http('POST', '/reminders', { at: iso(NOW + 5 * 60_000), text: 'Call Theo about the trip' })
    assert.equal(set.status, 200); assert.equal(set.body.when, sayWhen(NOW + 5 * 60_000, NOW))
    await bridge.remindTick()
    assert.deepEqual(texts(sock), []) // not yet
    now = NOW + 5 * 60_000 + 1000
    await bridge.remindTick()
    assert.deepEqual(texts(sock), ['⚛️ ⏰ Call Theo about the trip'])
    await bridge.remindTick()
    assert.equal(texts(sock).length, 1) // once
    assert.match((await http('GET', '/reminders')).body.text, /No reminders/)
    // he answers it: the thinker is told what the bridge said
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M1', 'snooze 20 min')] })
    await until(() => false, 400)
    const m = (await events(http)).find(e => e.kind === 'message')
    assert.ok(m, 'his answer reached the thinker')
    assert.match(String(m.payload.notes?.[0]), /reminder he had set went out.*Call Theo about the trip.*snooze/s)
  } finally { await bridge.stop() }
})

test('while the link is down a reminder stays due; when it is back it goes out and says when it was due', async () => {
  let now = NOW
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  try {
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'Leave for the airport' })
    now = NOW + 61_000
    ;(bridge as any).status = 'reconnecting'
    await bridge.remindTick()
    assert.deepEqual(texts(sock), [])
    assert.equal(bridge.reminders.pending().length, 1)
    now = NOW + 45 * 60_000
    ;(bridge as any).status = 'connected'
    await bridge.remindTick()
    assert.equal(texts(sock).length, 1)
    assert.equal(texts(sock)[0], `⚛️ ⏰ Leave for the airport (was due ${sayWhen(NOW + 60_000, now)})`)
  } finally { await bridge.stop() }
})

test('a reminder does not land between a draft preview and his "go"', async () => {
  let now = NOW
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    assert.equal(d.status, 200)
    await http('POST', '/drafts/show', { code: d.body.code })
    const before = texts(sock).length
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'Stretch' })
    now = NOW + 2 * 60_000
    await bridge.remindTick()
    assert.equal(texts(sock).length, before, 'held back while the preview is the last message')
    assert.equal((await http('GET', '/drafts/pending')).body.isLastMessage, true)
    now = NOW + 12 * 60_000 // ten minutes on, the preview has had its chance
    await bridge.remindTick()
    assert.match(texts(sock).at(-1)!, /⏰ Stretch \(was due/)
  } finally { await bridge.stop() }
})

test('a timed task waits for the thinker to finish, never interrupts, and does not block his own messages', async () => {
  let now = NOW
  const s = { turn: true as boolean | null, interrupts: 0 }
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: {
    timings: FAST, turnRunning: async () => s.turn, interrupt: async () => { s.interrupts++; s.turn = false; return true }, hardStop: async () => true,
    talk: async () => ({ emoji: '👍', route: 'new' as const, say: '' }),
  } })
  try {
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'Follow roundup-prompt.md', kind: 'task', repeat: 'daily', label: 'morning heads-up' })
    now = NOW + 61_000
    await bridge.remindTick()
    assert.deepEqual(texts(sock), []) // nothing is sent to him by a task
    now += 400 // well past the cap that would interrupt for one of HIS messages
    await tick(300)
    assert.equal(s.interrupts, 0, 'a timed task never cuts into running work')
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 0)
    assert.equal((await http('GET', '/health')).body.held, 1)
    // his own message behind it still gets its turn: at the cap the running turn is ended for it
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M1', 'what is on today')] })
    await tick(100); now += 1000
    await until(() => s.interrupts > 0, 2000)
    assert.ok(s.interrupts > 0)
    await until(() => false, 200)
    now += 1000 // his message went first; the task follows once that hand-over has settled
    await until(() => false, 300)
    const ev = await events(http)
    const task = ev.find(e => e.kind === 'scheduled')
    assert.ok(task, 'handed over once the thinker is free')
    assert.equal(task.payload.label, 'morning heads-up')
    assert.match(task.payload.text, /^Follow roundup-prompt\.md\n\n\(Scheduled task #1, repeats daily; to stop it use cancel_reminder\.\)$/)
    assert.ok(ev.some(e => e.kind === 'message'))
    // it repeats: still waiting, for tomorrow
    const left = bridge.reminders.pending()
    assert.equal(left.length, 1); assert.ok(left[0]!.dueAt > now)
  } finally { await bridge.stop() }
})

test('the tools: set, list, cancel; a wrong id or a bad time comes back in words', async () => {
  const { bridge, http } = await startBridge({ deps: { timings: FAST } })
  const b = {
    get: async (p: string) => { const r = await http('GET', p); if (r.status !== 200) throw new Error(r.body.error); return r.body },
    post: async (p: string, body: any) => { const r = await http('POST', p, body); if (r.status !== 200) throw new Error(r.body.error); return r.body },
  }
  try {
    const at = iso(Date.now() + 3600_000)
    assert.match(await callTool(b, 'remind', { at, text: 'Send the deck to Nora' }), /^#1 set for .*the bridge sends him the words then/)
    assert.match(await callTool(b, 'remind', { at, text: 'Check if Theo replied; tell him if so, then cancel this task', kind: 'task', repeat: 'hourly', label: 'watch for Theo' }), /^#2 set for .*repeating hourly.*you will be handed the task/)
    const list = await callTool(b, 'reminders', {})
    assert.match(list, /#1 .*reminder to him \| Send the deck to Nora/)
    assert.match(list, /#2 .*\(repeats hourly\) \| task for you \| watch for Theo/)
    assert.match(await callTool(b, 'cancel_reminder', { id: 2 }), /cancelled #2 \(watch for Theo\)/)
    await assert.rejects(callTool(b, 'cancel_reminder', { id: 9 }), /no waiting reminder #9; waiting now:\n#1 /)
    await assert.rejects(callTool(b, 'remind', { at: 'tomorrow', text: 'x' }), /offset/)
  } finally { await bridge.stop() }
})

test('a send that WhatsApp never confirmed is not sent again', async () => {
  let now = NOW
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  try {
    bridge.sendTimeoutMs = 40
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'Leave for the airport' })
    now = NOW + 61_000
    const real = sock.sendMessage.bind(sock)
    let calls = 0
    sock.sendMessage = async (...a: any[]) => { calls++; await tick(200); return (real as any)(...a) } // goes through, but late
    for (let i = 0; i < 4; i++) { await bridge.remindTick(); now += 20_000 }
    await tick(300)
    assert.equal(calls, 1, 'one attempt, however many ticks follow')
    assert.equal(bridge.reminders.pending().length, 0)
  } finally { await bridge.stop() }
})

test('one reminder that cannot go out does not hold up the others; a stale preview holds nothing back', async () => {
  let now = NOW
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: FAST } })
  try {
    const d = await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    await http('POST', '/drafts/show', { code: d.body.code }) // shown at 10:00 and never answered
    const before = texts(sock).length
    await http('POST', '/reminders', { at: iso(NOW + 3 * 3600_000), text: 'Evening walk' })
    now = NOW + 3 * 3600_000 + 5000
    await bridge.remindTick()
    assert.equal(texts(sock).length, before + 1, 'words shown three hours ago do not delay a reminder')
    assert.equal(texts(sock).at(-1), '⚛️ ⏰ Evening walk')
    // the first of two fails to send for a reason other than a time-out: it stays due, the second still goes
    await http('POST', '/reminders', { at: iso(now + 60_000), text: 'First' })
    await http('POST', '/reminders', { at: iso(now + 61_000), text: 'Second' })
    now += 120_000
    const real = sock.sendMessage.bind(sock)
    sock.sendMessage = async (jid: string, content: any, ...a: any[]) => { if (String(content?.text).includes('First')) throw new Error('boom'); return (real as any)(jid, content, ...a) }
    await bridge.remindTick()
    assert.equal(texts(sock).at(-1), '⚛️ ⏰ Second')
    assert.deepEqual(bridge.reminders.pending().map(r => r.text), ['First'])
    sock.sendMessage = real
    await bridge.remindTick()
    assert.equal(texts(sock).at(-1), '⚛️ ⏰ First')
  } finally { await bridge.stop() }
})

test('a repeating task never piles up: while one copy waits, later rounds are skipped', async () => {
  let now = NOW
  const s = { turn: true as boolean | null }
  const { bridge, http } = await startBridge({ now: () => now, deps: { timings: FAST, turnRunning: async () => s.turn, interrupt: async () => false, hardStop: async () => true, talk: async () => null } })
  try {
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'Has Theo replied?', kind: 'task', repeat: 'hourly', label: 'watch Theo' })
    for (let h = 0; h < 4; h++) { now = NOW + 61_000 + h * 3600_000; await bridge.remindTick(); await tick(30) }
    assert.equal((await http('GET', '/health')).body.held, 1, 'one copy held through a four-hour turn')
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 0)
    s.turn = false
    await until(() => false, 300)
    const got = (await events(http)).filter(e => e.kind === 'scheduled')
    assert.equal(got.length, 1)
    assert.equal(got[0].payload.quiet, true) // an hourly watcher does not count as chat activity
    // handed to the queue but no session has taken it yet (nothing wrote a cursor): still one copy
    for (let h = 4; h < 7; h++) { now = NOW + 61_000 + h * 3600_000; await bridge.remindTick(); await until(() => false, 150) }
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 1)
    assert.equal(bridge.reminders.pending().length, 1)
  } finally { await bridge.stop() }
})

test('two timed tasks due together get a turn each, and a task waits out a fresh preview and a "stop"', async () => {
  let now = NOW
  const s = { turn: false as boolean | null }
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: { timings: { ...FAST, taskSettleMs: 5000 }, turnRunning: async () => s.turn, interrupt: async () => { s.turn = false; return true }, hardStop: async () => true, talk: async () => null } })
  try {
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'task one', kind: 'task' })
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'task two', kind: 'task' })
    now = NOW + 61_000
    await bridge.remindTick()
    await until(() => false, 200)
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 1, 'the second waits: it would land inside the first one\'s turn')
    now += 6000
    await until(() => false, 200)
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 2)
    // "stop" while a turn runs: a task that comes due is kept back five minutes
    s.turn = true
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('S1', 'stop')] })
    await until(() => false, 200)
    assert.equal(s.turn, false, 'the stop ended the turn')
    await http('POST', '/reminders', { at: iso(now + 1000), text: 'task three', kind: 'task' })
    now += 30_000
    await bridge.remindTick()
    await until(() => false, 200)
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 2, 'nothing starts right after he said stop')
    now += 6 * 60_000
    await until(() => false, 300)
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 3)
    // a fresh draft preview: a task holds back so his bare "go" still works
    const d = await http('POST', '/drafts', { items: [{ to: 'c1', messages: ['hi'] }] })
    await http('POST', '/drafts/show', { code: d.body.code })
    await http('POST', '/reminders', { at: iso(now + 1000), text: 'task four', kind: 'task' })
    now += 20_000
    await bridge.remindTick()
    await until(() => false, 200)
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 3)
    assert.equal((await http('GET', '/drafts/pending')).body.isLastMessage, true)
    now += 11 * 60_000 // the preview has had its ten minutes
    await until(() => false, 300)
    assert.equal((await events(http)).filter(e => e.kind === 'scheduled').length, 4)
  } finally { await bridge.stop() }
})

test('the reminder note rides only on a message he sends after it; "cancel this" then is about the reminder', async () => {
  let now = NOW
  const s = { turn: true as boolean | null, interrupts: 0 }
  const { bridge, sock, http } = await startBridge({ now: () => now, deps: {
    timings: { ...FAST, holdMaxMs: 3_600_000 }, turnRunning: async () => s.turn, interrupt: async () => { s.interrupts++; return false }, hardStop: async () => true,
    talk: async () => ({ emoji: '👍', route: 'new' as const, say: '' }),
  } })
  try {
    await http('POST', '/reminders', { at: iso(NOW + 60_000), text: 'Water the plants', repeat: 'daily' })
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M0', 'ok')] }) // typed BEFORE the reminder, held behind the running turn
    await until(() => false, 150)
    now = NOW + 61_000
    await bridge.remindTick()
    assert.equal(texts(sock).at(-1), '⚛️ ⏰ Water the plants')
    now += 30_000
    sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('M1', 'cancel this')] }) // a stop phrase, but it answers the reminder
    await until(() => false, 150)
    assert.equal(s.interrupts, 0, 'not treated as "stop the running work"')
    assert.ok(!texts(sock).some(t => /stopp/i.test(t)))
    s.turn = false
    await until(() => false, 400)
    const msgs = (await events(http)).filter(e => e.kind === 'message')
    assert.deepEqual(msgs.map(m => m.payload.text), ['ok', 'cancel this'])
    assert.equal(msgs[0].payload.notes, undefined)
    assert.match(String(msgs[1].payload.notes?.[0]), /Water the plants.*reminder #1, repeats daily.*cancel_reminder/s)
  } finally { await bridge.stop() }
})
