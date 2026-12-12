// People notes, the run: the first build (closest first, resumable), the nightly top-up (patches only, each
// reader with its own mark), the guards around both, and nothing at all while the part is off.
// Stand-in chats only (test/people-fixture.ts) and a stand-in model (test/people-fake-model.ts).

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { tmp } from './helpers.ts'
import { NEW_1TO1, NEW_GROUP, addGroupMessages, addMessages, makePeopleChats } from './people-fixture.ts'
import { fakeModel, firstPage } from './people-fake-model.ts'
import { type RunOpts, peopleOn, progressText, readyText, runPeople, statusLines } from '../src/lib/people-run.ts'
import { guardPage, hasNumber, pageProblems, splitPage, findSec } from '../src/lib/people-pages.ts'
import { estimateInChild, estimateLines, estimatePeople, peopleOnText } from '../src/lib/people-estimate.ts'
import { PEOPLE_JOB, peopleLabel, peoplePlist } from '../src/lib/people-job.ts'
import { FEATURE_NAMES, allOnDue, allOnUntold, markAllOnTold, normalize, readSettings, writeSettings } from '../src/lib/features.ts'

const DAY = 86_400_000
const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

function setup() {
  const base = tmp()
  const db = makePeopleChats(base)
  const dir = join(base, 'people')
  const notices: string[] = []
  const opts = (o: Partial<RunOpts> = {}): RunOpts => ({
    mode: 'build', dir, db, ask: fakeModel(), enabled: () => true, tzOffsetMin: 0,
    freshen: async () => true, // the bridge made a fresh copy (the stand-in database is the copy)
    notify: async t => { notices.push(t); return true }, ...o,
  })
  return { base, db, dir, notices, opts }
}
const read = (f: string) => readFileSync(f, 'utf8')
/** every file under a folder, with its text (to prove nothing changed) */
function snapshot(d: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(d)) return out
  const walk = (x: string) => { for (const f of readdirSync(x, { withFileTypes: true })) { const p = join(x, f.name); if (f.isDirectory()) walk(p); else out[p.slice(d.length)] = read(p) } }
  walk(d)
  return out
}
/** pages made a while ago, as on a real night (a page edited in the last 10 minutes is the assistant's, and waits) */
function ageFiles(d: string, ms = 3600_000) {
  const t = (Date.now() - ms) / 1000
  const walk = (x: string) => { for (const f of readdirSync(x, { withFileTypes: true })) { const p = join(x, f.name); if (f.isDirectory()) walk(p); else utimesSync(p, t, t) } }
  walk(d)
}

test('people run: with the part off nothing at all happens: nothing read, written, asked or said', async () => {
  const s = setup()
  const ask = fakeModel()
  let freshened = 0
  const r = await runPeople(s.opts({ ask, enabled: () => false, freshen: async () => { freshened++; return true } }))
  assert.equal(r.ran, false)
  assert.equal(existsSync(s.dir), false, 'not even a folder')
  assert.equal(ask.calls.length, 0)
  assert.equal(freshened, 0)
  assert.deepEqual(s.notices, [])
  // and the switch itself: off while it is off in the settings file
  const state = tmp()
  writeSettings(state, normalize({ features: { people: false, history: true } }))
  assert.equal(peopleOn(state), false)
})

test('people run: the switch is the settings file\'s, and needs old chats (once features.ts knows the part)', { skip: !FEATURE_NAMES.includes('people' as any) && 'features.ts does not list the part yet' }, () => {
  const state = tmp()
  assert.equal(peopleOn(state), true, 'a new install (no settings file yet): on since 0.6.0')
  // a file from before 0.6.1 (version 1), people notes off: on since 0.6.1 (existing installs got every part switched on once)
  writeFileSync(join(state, 'kit-settings.json'), JSON.stringify({ version: 1, features: { history: true, people: false } }))
  assert.equal(peopleOn(state), true, 'an install from before 0.6.1: on')
  // saved by 0.6.1 or later: his switch wins
  writeFileSync(join(state, 'kit-settings.json'), JSON.stringify({ version: 2, features: { history: true, people: false } }))
  assert.equal(peopleOn(state), false, 'his "turn off people notes" since then: off')
  writeSettings(state, normalize({ features: { people: true, history: true } }))
  assert.equal(peopleOn(state), true)
  writeSettings(state, normalize({ features: { people: true, history: false } }))
  assert.equal(peopleOn(state), false, 'it reads old chats: without them it is off')
})

test('people run: the command, with the part off, says so and leaves everything alone', () => {
  const state = tmp(), home = tmp()
  writeSettings(state, normalize({ features: { people: false } }))
  for (const mode of ['build', 'refresh']) {
    const r = spawnSync(process.execPath, [join(REPO, 'scripts', 'people.ts'), mode, '--no-fetch'], {
      env: { ...process.env, CLAUDE_WA_STATE: state, CLAUDE_WA_HOME: home, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_CLAUDE_BIN: '/nonexistent/claude', CLAUDE_WA_PORT: '1' },
      encoding: 'utf8', timeout: 30_000,
    })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /switched off: nothing was read, written or sent/)
  }
  assert.deepEqual(readdirSync(home), [])
  assert.deepEqual(readdirSync(state).sort(), ['kit-settings.json'])
})

test('people run: switched on by 0.6.1 for an install from before, the command reads nothing until he has been told', () => {
  const state = tmp(), home = tmp()
  writeFileSync(join(state, 'kit-settings.json'), JSON.stringify({ version: 1, features: { history: true, people: false } }))
  writeSettings(state, readSettings(state), allOnDue(state, true)) // the bridge's first start on 0.6.1 (commitAllOn)
  assert.ok(allOnUntold(state, 'people'))
  const run = () => spawnSync(process.execPath, [join(REPO, 'scripts', 'people.ts'), 'build', '--no-fetch'], {
    env: { ...process.env, CLAUDE_WA_STATE: state, CLAUDE_WA_HOME: home, CLAUDE_WA_NO_CONFIG: '1', CLAUDE_WA_CLAUDE_BIN: '/nonexistent/claude', CLAUDE_WA_PORT: '1' },
    encoding: 'utf8', timeout: 30_000,
  })
  const r = run()
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /has not been told yet: nothing was read/)
  assert.deepEqual(readdirSync(home), [])
  markAllOnTold(state, new Date())
  assert.doesNotMatch(run().stdout, /has not been told yet/, 'told: it runs')
})

test('people run: the first build makes a page for each person he really talks to, closest first, and tells him once', async () => {
  const s = setup()
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask }))
  assert.equal(r.ok, true, r.health)
  const slugs = readdirSync(s.dir).filter(f => existsSync(join(s.dir, f, 'profile.md'))).sort()
  assert.deepEqual(slugs, ['jun-park', 'maya-fernandes', 'omar-carpenter', 'priya', 'theo-lindqvist'])
  // closest first: Maya (most messages, recent) before Omar (few, older)
  const order = ask.calls.filter(c => c.system.includes('writing the page for ONE person')).map(c => /^# (.*)$/m.exec(c.input)![1])
  assert.equal(order[0], 'Maya Fernandes')
  assert.ok(order.indexOf('Maya Fernandes') < order.indexOf('Omar Carpenter'))
  for (const slug of slugs) {
    const md = read(join(s.dir, slug, 'profile.md'))
    assert.deepEqual(pageProblems(md), [], slug)
    assert.ok(!hasNumber(md), `${slug}: no phone number (the model wrote one; the code took it out)`)
    assert.ok(!/1555\d{5}/.test(md))
    assert.match(md, /^- Chat ref: c\d+ \(read it with read_chat\)$/m)
    assert.ok(JSON.parse(read(join(s.dir, slug, 'card.json'))).chat.startsWith('c'))
  }
  assert.match(read(join(s.dir, 'maya-fernandes', 'profile.md')), /## In group chats\n- Groups in common: Saturday Runners \(5 members\)\n/)
  // the one-sided and tiny chats are listed, not paged; his own chat is neither
  const others = read(join(s.dir, 'others.md'))
  assert.match(others, /QuickCart Deliveries \| 5 /)
  assert.match(others, /^- Sam \| 2 /m)
  assert.ok(!/^- You /m.test(others))
  const index = read(join(s.dir, 'INDEX.md'))
  assert.equal(index.split('\n').filter(l => /^- [a-z-]+ \| /.test(l)).length, 5)
  // groups he takes part in get a page; the big group he never writes in does not
  assert.deepEqual(readdirSync(join(s.dir, 'groups')).sort(), ['INDEX.md', 'northwind-x-advisors.md', 'saturday-runners.md'])
  assert.match(read(join(s.dir, 'groups', 'saturday-runners.md')), /## People in it he deals with\n- (Jun Park|Maya Fernandes) \(page: \.\.\/[a-z-]+\/profile\.md\)\n/)
  assert.ok(!ask.calls.some(c => c.input.includes('Lakeview')))
  // told once, in plain words, with a name the build found
  assert.equal(s.notices.length, 1)
  assert.match(s.notices[0]!, /^Your people notes are ready: 5 people and 2 groups\. Ask me "who is (Maya|Theo|Priya|Omar|Jun) to me\?"$/)
  const last = JSON.parse(read(join(s.dir, '_build', 'refresh-last.json')))
  assert.equal(last.ok, true); assert.equal(last.health, 'ok')
  assert.equal(last.firstBuild.finished.length > 0, true)
  // the next night has nothing new: no model call, no second notice
  const again = fakeModel()
  await runPeople(s.opts({ ask: again, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(again.calls.length, 0)
  assert.equal(s.notices.length, 1)
})

test('people run: a quote the model made up is dropped from a first page; one found in the chat stays', async () => {
  const s = setup()
  const ask = fakeModel({ answer: c => (c.system.includes('writing the page for ONE person') ? firstPage(c.input, { badQuote: true }) : null) })
  const r = await runPeople(s.opts({ ask }))
  assert.equal(r.quotesDropped, 5)
  assert.ok(r.quotesKept >= 10)
  for (const slug of r.newPageSlugs) {
    const md = read(join(s.dir, slug, 'profile.md'))
    assert.ok(!md.includes('never written by anyone'), slug)
    assert.ok((findSec(splitPage(md), 'Evidence')!.body.filter(l => /^- \d{4}/.test(l))).length >= 1)
  }
})

test('people run: a page the model gets wrong is not written; three runs in a row and it is left as a short chat', async () => {
  const s = setup()
  const bad = () => fakeModel({ answer: c => (c.input.startsWith('# Omar Carpenter') ? firstPage(c.input, { drop: 'Not known' }) : null) })
  for (let night = 1; night <= 3; night++) {
    const r = await runPeople(s.opts({ ask: bad(), now: () => Date.now() + night * DAY }))
    assert.deepEqual(r.failed, ['omar-carpenter'])
    assert.equal(existsSync(join(s.dir, 'omar-carpenter')), false)
    if (night < 3) assert.equal(r.firstBuild.finished, undefined, 'not finished while a page is still to come')
  }
  const st = JSON.parse(read(join(s.dir, '_build', 'state.json')))
  assert.equal(st.gaveUp['4'], true)
  assert.ok(st.build.doneAt, 'the first build counts as finished once the rest is done')
  assert.match(read(join(s.dir, 'others.md')), /^- Omar Carpenter \| 7 /m)
  assert.match(s.notices.at(-1)!, /^Your people notes are ready: 4 people/)
})

test('people run: a first build cut off by its cap carries on the next night, and he hears "ready" once', async () => {
  const s = setup()
  const caps = { buildPeople: 2, buildGroups: 1 }
  const r1 = await runPeople(s.opts({ caps }))
  assert.equal(r1.newPageSlugs.length, 2)
  assert.deepEqual(r1.firstBuild, { peopleLeft: 3, groupsLeft: 1, note: 'carries on at the next run' })
  assert.deepEqual(s.notices, [progressText(2, 5)])
  const r2 = await runPeople(s.opts({ caps, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(r2.newPageSlugs.length, 2)
  assert.equal(s.notices.length, 2)
  const r3 = await runPeople(s.opts({ caps, mode: 'refresh', now: () => Date.now() + 2 * DAY }))
  assert.equal(r3.newPageSlugs.length, 1)
  assert.ok(r3.firstBuild.finished)
  assert.match(s.notices.at(-1)!, /^Your people notes are ready: 5 people and 2 groups\./)
  await runPeople(s.opts({ caps, mode: 'refresh', now: () => Date.now() + 3 * DAY }))
  assert.equal(s.notices.filter(n => n.startsWith('Your people notes are ready')).length, 1)
})

test('people run: a first build killed half-way (the Mac slept, the job was stopped) carries on where it stopped', async () => {
  const s = setup()
  const child = `
    const { runPeople } = await import(${JSON.stringify(new URL('../src/lib/people-run.ts', import.meta.url).href)})
    const { fakeModel } = await import(${JSON.stringify(new URL('./people-fake-model.ts', import.meta.url).href)})
    const inner = fakeModel()
    const slow = async (s, i) => { await new Promise(r => setTimeout(r, 250)); return inner(s, i) }
    await runPeople({ mode: 'build', dir: process.argv[1], db: process.argv[2], ask: slow, enabled: () => true, tzOffsetMin: 0, concurrency: 1, freshen: async () => true })`
  const { spawn } = await import('node:child_process')
  const p = spawn(process.execPath, ['--input-type=module', '-e', child, s.dir, s.db], { stdio: 'ignore' })
  const pagesNow = () => (existsSync(s.dir) ? readdirSync(s.dir).filter(f => existsSync(join(s.dir, f, 'card.json'))).length : 0)
  const end = Date.now() + 20_000
  while (pagesNow() < 2 && Date.now() < end) await new Promise(r => setTimeout(r, 50))
  p.kill('SIGKILL')
  await new Promise(r => p.once('close', r))
  const made = pagesNow()
  assert.ok(made >= 2 && made < 5, `killed after ${made} pages`)
  assert.ok(existsSync(join(s.dir, '_build', 'run.lock')), 'the killed run left its lock behind')
  // no half-made folder that would look hand-made
  for (const f of readdirSync(s.dir).filter(f => !f.startsWith('_') && f !== 'groups' && !f.endsWith('.md') && !f.endsWith('.json'))) assert.ok(existsSync(join(s.dir, f, 'profile.md')) && existsSync(join(s.dir, f, 'card.json')), f)
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask }))
  assert.equal(r.ok, true, r.health)
  assert.equal(r.newPageSlugs.length, 5 - made, 'only the pages still missing')
  assert.ok(r.firstBuild.finished)
  assert.equal(s.notices.filter(n => n.startsWith('Your people notes are ready')).length, 1)
  assert.ok(!existsSync(join(s.dir, '_build', 'run.lock')))
})

test('people run: one run at a time', async () => {
  const s = setup()
  mkdirSync(join(s.dir, '_build'), { recursive: true })
  writeFileSync(join(s.dir, '_build', 'run.lock'), JSON.stringify({ pid: process.pid, at: Date.now() }))
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask }))
  assert.equal(r.ran, false)
  assert.equal(ask.calls.length, 0)
})

test('people run: when the model stops answering, nothing is counted against a page and the next run finishes the job', async () => {
  const s = setup()
  // answers the first two pages, then nothing (no network, or the plan's limit)
  const cut = fakeModel({ down: (_c, n) => n > 2 })
  const r1 = await runPeople(s.opts({ ask: cut, concurrency: 1 }))
  assert.equal(r1.ok, false)
  assert.match(r1.health, /Claude stopped answering part-way/)
  assert.equal(r1.newPageSlugs.length, 2)
  assert.deepEqual(r1.failed, [])
  assert.ok(cut.calls.length <= 2 + 2 * 6 + 1, 'Claude answered before, so six items in a row with no answer stop the run (each tried twice, then one tiny check)')
  const st = JSON.parse(read(join(s.dir, '_build', 'state.json')))
  assert.deepEqual(st.fails, {})
  assert.deepEqual(s.notices, [progressText(2, 5)])
  const r2 = await runPeople(s.opts({ now: () => Date.now() + DAY }))
  assert.equal(r2.ok, true, r2.health)
  assert.equal(r2.newPageSlugs.length, 3)
  assert.match(s.notices.at(-1)!, /^Your people notes are ready: 5 people and 2 groups/)
})

test('people run: the nightly refresh patches only what new messages change, keeps its own marks, and backs pages up', async () => {
  const s = setup()
  await runPeople(s.opts())
  ageFiles(s.dir)
  const before = snapshot(s.dir)
  for (const n of NEW_1TO1) addMessages(s.db, n.chat, n.msgs)
  for (const g of NEW_GROUP) addGroupMessages(s.db, g.chat, g.msgs)
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(r.ok, true, r.health)
  assert.deepEqual([...r.refreshedSlugs].sort(), ['jun-park', 'maya-fernandes', 'priya'])
  // Maya: her new 1:1 messages and the group's; Jun: only the group's; Theo and Omar: nothing new, untouched
  for (const slug of ['theo-lindqvist', 'omar-carpenter']) assert.equal(read(join(s.dir, slug, 'profile.md')), before[`/${slug}/profile.md`])
  for (const slug of r.refreshedSlugs) {
    const was = before[`/${slug}/profile.md`]!, now = read(join(s.dir, slug, 'profile.md'))
    assert.deepEqual(guardPage(was, now), [], slug)
    const a = splitPage(was), b = splitPage(now)
    // sections a refresh may not write stay as they were, except what the code itself adds
    for (const t of ['How they know each other', 'What they talk about', 'How they talk', 'Dates and facts', 'Not known']) assert.deepEqual(findSec(b, t)!.body, findSec(a, t)!.body, `${slug}: ${t}`)
    assert.equal(findSec(b, 'At a glance')!.body.find(l => l.startsWith('- Chat ref:')), findSec(a, 'At a glance')!.body.find(l => l.startsWith('- Chat ref:')))
    assert.ok(!now.includes('words that are not in any message at all'), 'the made-up quote is dropped')
    assert.equal(read(join(s.dir, '_build', 'backup', r.today, slug, 'profile.md')), was, 'the page as it was is kept')
  }
  const maya = read(join(s.dir, 'maya-fernandes', 'profile.md'))
  assert.match(maya, /^## Open loops \(as of \d{4}-\d\d-\d\d\)\n- He owes them an answer on the newest plan\.$/m)
  assert.match(maya, /- Saturday Runners \(\d{4}-\d\d-\d\d\): said something new there/)
  // one quote added, and its words are in tonight's new messages (the made-up one was dropped)
  const ev = (md: string) => findSec(splitPage(md), 'Evidence')!.body.filter(l => /^- \d{4}/.test(l))
  const added = ev(maya).filter(l => !ev(before['/maya-fernandes/profile.md']!).includes(l))
  assert.equal(added.length, 1)
  const newWords = [...NEW_1TO1, ...NEW_GROUP].flatMap(n => n.msgs.map(m => m.at(-1) as string))
  assert.ok(newWords.some(w => added[0]!.endsWith(w.slice(0, 40))), added[0])
  assert.equal(JSON.parse(read(join(s.dir, 'maya-fernandes', 'card.json'))).closeness, 4, 'one step a night at most')
  const jun = read(join(s.dir, 'jun-park', 'profile.md'))
  assert.equal(findSec(splitPage(jun), 'At a glance')!.body.join('\n'), findSec(splitPage(before['/jun-park/profile.md']!), 'At a glance')!.body.join('\n'), 'no new 1:1 messages: his line stays')
  // the group page he takes part in got the model; it changed only its own parts
  assert.ok(r.groupPagesUpdated >= 1)
  assert.ok(read(join(s.dir, 'groups', 'saturday-runners.md')).includes('Refreshed '))
  // nothing new the night after: not one model call
  ageFiles(s.dir)
  const quiet = fakeModel()
  await runPeople(s.opts({ ask: quiet, mode: 'refresh', now: () => Date.now() + 2 * DAY }))
  assert.equal(quiet.calls.length, 0)
})

test('people run: a night the model does not answer leaves the same new messages for the next night', async () => {
  const s = setup()
  await runPeople(s.opts())
  ageFiles(s.dir)
  for (const n of NEW_1TO1) addMessages(s.db, n.chat, n.msgs)
  const before = snapshot(s.dir)
  const down = fakeModel({ down: () => true })
  const r = await runPeople(s.opts({ ask: down, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(r.ok, false)
  assert.deepEqual(r.failed, [])
  for (const [f, text] of Object.entries(before)) if (f.endsWith('profile.md')) assert.equal(read(join(s.dir, f)), text, f)
  const next = fakeModel()
  const r2 = await runPeople(s.opts({ ask: next, mode: 'refresh', now: () => Date.now() + 2 * DAY }))
  assert.deepEqual([...r2.refreshedSlugs].sort(), ['maya-fernandes', 'priya'])
  assert.ok(next.calls.find(c => c.input.includes('# Maya Fernandes'))!.input.includes('And yes I found a tax person finally'))
})

test('people run: a history copy that lost a fifth of the chats the notes know changes nothing', async () => {
  const s = setup()
  await runPeople(s.opts())
  ageFiles(s.dir)
  const db = new DatabaseSync(s.db)
  db.exec('DELETE FROM ZWAMESSAGE WHERE ZCHATSESSION IN (1, 2, 6)') // three of the seven 1:1 chats gone
  db.close()
  for (const n of NEW_1TO1) addMessages(s.db, n.chat, n.msgs)
  const before = snapshot(s.dir)
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(r.ok, false)
  assert.match(r.health, /the chat history copy looks wrong .*nothing was changed/)
  assert.equal(ask.calls.length, 0)
  const after = snapshot(s.dir)
  for (const [f, text] of Object.entries(before)) if (!f.startsWith('/_build/')) assert.equal(after[f], text, f)
})

test('people run: a chat row that now belongs to someone else leaves that page alone; a chat that only moved address does not', async () => {
  const s = setup()
  await runPeople(s.opts())
  ageFiles(s.dir)
  const db = new DatabaseSync(s.db)
  // row 3 now holds another conversation (WhatsApp renumbered its chats): another address, other messages
  // (the new holder is a member of the runners' group, whose lines must not land on the old person's page)
  db.prepare('UPDATE ZWACHATSESSION SET ZCONTACTJID=? WHERE Z_PK=3').run('15550100011@s.whatsapp.net')
  db.exec('DELETE FROM ZWAMESSAGE WHERE ZCHATSESSION=3')
  // row 1 moved to a newer kind of address, same conversation
  db.prepare('UPDATE ZWACHATSESSION SET ZCONTACTJID=? WHERE Z_PK=1').run('5550100777@lid')
  db.close()
  addMessages(s.db, 3, [[2, '10:00', false, 'hello who is this, got your number from the society group'], [2, '10:05', true, 'hi! this is about the flat'], [1, '09:00', false, 'ok thanks'], [1, '09:10', true, 'sure'], [0, '08:00', false, 'bye']])
  addGroupMessages(s.db, 20, [[0, '06:00', '15550100011@s.whatsapp.net', 'the new holder of that chat row says this in the group']])
  for (const n of NEW_1TO1.filter(n => n.chat !== 3)) addMessages(s.db, n.chat, n.msgs)
  const was = read(join(s.dir, 'priya', 'profile.md'))
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.ok(!r.refreshedSlugs.includes('priya'))
  assert.ok(r.refreshedSlugs.includes('maya-fernandes'), 'same conversation at a new address: still her page')
  assert.equal(read(join(s.dir, 'priya', 'profile.md')), was)
  assert.ok(!ask.calls.some(c => c.input.includes('# Priya') || (c.system.includes('bringing ONE person') && c.input.includes('the new holder of that chat row'))))
})

test('people run: the copy check counts only chats the last run saw (chats he cleared weeks ago do not pile up)', async () => {
  const s = setup()
  await runPeople(s.opts())
  const drop = (chat: number) => { const db = new DatabaseSync(s.db); db.exec(`DELETE FROM ZWAMESSAGE WHERE ZCHATSESSION=${chat}`); db.close() }
  drop(7) // one of seven gone: fine
  const r1 = await runPeople(s.opts({ mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(r1.ok, true, r1.health)
  drop(6) // a second one a week later: one of the six the last run saw, still fine
  const r2 = await runPeople(s.opts({ mode: 'refresh', now: () => Date.now() + 8 * DAY }))
  assert.equal(r2.ok, true, r2.health)
  assert.match(read(join(s.dir, 'others.md')), /^- Sam \| 2 /m, 'a chat gone from the copy keeps its line')
  drop(1); drop(2) // two of the five at once: that copy looks wrong
  const r3 = await runPeople(s.opts({ mode: 'refresh', now: () => Date.now() + 9 * DAY }))
  assert.equal(r3.ok, false)
  assert.match(r3.health, /looks wrong/)
})

test('people run: a group that is new after the first build still reaches the pages of the people in it', async () => {
  const s = setup()
  await runPeople(s.opts())
  ageFiles(s.dir)
  const db = new DatabaseSync(s.db)
  db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)').run(30, 1, 0, 0, 0, null, '120363000000030@g.us', null, 'Board Game Night', null)
  for (const jid of ['15550100001@s.whatsapp.net', '15550100005@s.whatsapp.net']) db.prepare('INSERT INTO ZWAGROUPMEMBER (ZCHATSESSION, ZMEMBERJID) VALUES (?,?)').run(30, jid)
  db.close()
  addGroupMessages(s.db, 30, [[-1, '18:00', '15550100001@s.whatsapp.net', 'I made a group for the board game nights, first one on Friday'], [-1, '18:05', 'me', 'I will bring Catan'],
    [-1, '18:06', '15550100005@s.whatsapp.net', 'count me in'], [-1, '18:07', '15550100001@s.whatsapp.net', 'snacks are on me'], [-1, '18:09', 'me', 'great']])
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.ok(r.newGroupPages.includes('board-game-night'))
  const mayaCall = ask.calls.find(c => c.system.includes('bringing ONE person') && c.input.startsWith('THE PAGE AS IT IS:\n# Maya'))
  assert.ok(mayaCall?.input.includes('NEW IN THE GROUP "Board Game Night"'), 'her lines in the new group are handed to her page')
  assert.match(read(join(s.dir, 'maya-fernandes', 'profile.md')), /- Board Game Night \(\d{4}-\d\d-\d\d\): said something new there/)
})

test('people run: a page that never gets an answer while others do is stepped over after three runs, and the first build finishes', async () => {
  const s = setup()
  const omarNever = () => fakeModel({ down: c => c.input.startsWith('# Omar Carpenter') })
  for (let night = 1; night <= 3; night++) await runPeople(s.opts({ ask: omarNever(), now: () => Date.now() + night * DAY }))
  const st = JSON.parse(read(join(s.dir, '_build', 'state.json')))
  assert.equal(st.gaveUp['4'], true)
  assert.ok(st.build.doneAt)
  assert.match(s.notices.at(-1)!, /^Your people notes are ready: 4 people and 2 groups/)
})

test('people run: switched off while it runs, it stops asking and says nothing', async () => {
  const s = setup()
  let on = true
  const ask = fakeModel({ answer: c => { if (ask.calls.length >= 2) on = false; return null } })
  const r = await runPeople(s.opts({ ask, enabled: () => on, concurrency: 1 }))
  assert.equal(ask.calls.length, 2)
  assert.equal(r.ok, false)
  assert.match(r.health, /switched off part-way/)
  assert.deepEqual(s.notices, [])
})

test('people run: an unreadable record of its own stops the run instead of starting over', async () => {
  const s = setup()
  await runPeople(s.opts())
  writeFileSync(join(s.dir, '_build', 'state.json'), '{"slugs": {"1": "maya-fer')
  const before = snapshot(s.dir)
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask, mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(r.ok, false)
  assert.match(r.health, /own record cannot be read/)
  assert.equal(ask.calls.length, 0)
  for (const [f, text] of Object.entries(before)) if (!f.endsWith('refresh-last.json')) assert.equal(read(join(s.dir, f)), text, f)
  assert.equal(s.notices.length, 1, 'no second "ready"')
})

test('people run: a group page or a recent.md made by hand is never written', async () => {
  const s = setup()
  mkdirSync(join(s.dir, 'groups'), { recursive: true })
  writeFileSync(join(s.dir, 'groups', 'saturday-runners.md'), '# Runners\nmy own notes about the runners\n')
  mkdirSync(join(s.dir, 'maya-fernandes'), { recursive: true })
  writeFileSync(join(s.dir, 'maya-fernandes', 'INDEX.md'), '# Maya\n')
  writeFileSync(join(s.dir, 'maya-fernandes', 'recent.md'), '# what Maya and I are up to\nwritten by hand\n')
  const hand = snapshot(s.dir)
  await runPeople(s.opts())
  for (const g of NEW_GROUP) addGroupMessages(s.db, g.chat, g.msgs)
  for (const n of NEW_1TO1) addMessages(s.db, n.chat, n.msgs)
  ageFiles(s.dir)
  await runPeople(s.opts({ mode: 'refresh', now: () => Date.now() + DAY }))
  for (const [f, text] of Object.entries(hand)) assert.equal(read(join(s.dir, f)), text, f)
})

test('people run: updates to close people never take the whole night: a quarter is kept for pages still to be made', async () => {
  const s = setup()
  const r1 = await runPeople(s.opts({ caps: { buildPeople: 4 } }))
  const left = ['maya-fernandes', 'theo-lindqvist', 'priya', 'omar-carpenter', 'jun-park'].find(x => !r1.newPageSlugs.includes(x))!
  ageFiles(s.dir)
  // all four people with a page have something new: on their own they would fill the night
  const more = (chat: number) => ({ chat, msgs: [[-1, '11:00', false, 'any news?'], [-1, '11:30', true, 'yes, will tell you tomorrow']] as any })
  for (const n of [more(1), more(2), more(3), more(4), more(5)]) addMessages(s.db, n.chat, n.msgs)
  const r = await runPeople(s.opts({ mode: 'refresh', caps: { buildPeople: 4 }, now: () => Date.now() + DAY }))
  assert.deepEqual(r.newPageSlugs, [left], 'the page still to be made got its place')
  assert.equal(r.refreshedSlugs.length, 3)
})

test('people run: a number written into a saved name stays out of the notes', async () => {
  const s = setup()
  const db = new DatabaseSync(s.db)
  db.prepare("UPDATE ZWACHATSESSION SET ZPARTNERNAME='Omar Carpenter 5550100 4567' WHERE Z_PK=4").run()
  db.close()
  await runPeople(s.opts())
  for (const f of ['INDEX.md', 'others.md', 'people.json', 'omar-carpenter/profile.md', 'omar-carpenter/card.json']) {
    assert.ok(!read(join(s.dir, f)).includes('4567'), f)
  }
  assert.match(read(join(s.dir, 'INDEX.md')), /^- omar-carpenter \| Omar Carpenter \|/m)
})

test('people run: folders made by hand are never written into; one with its own INDEX.md gets recent.md beside it', async () => {
  const s = setup()
  mkdirSync(join(s.dir, 'maya-fernandes'), { recursive: true })
  writeFileSync(join(s.dir, 'maya-fernandes', 'INDEX.md'), '# Maya (May), my climbing partner\n- how-they-talk.md\n')
  writeFileSync(join(s.dir, 'maya-fernandes', 'how-they-talk.md'), 'Short, teasing.\n')
  mkdirSync(join(s.dir, 'theo-lindqvist'), { recursive: true })
  writeFileSync(join(s.dir, 'theo-lindqvist', 'profile.md'), '# Theo\nwritten by the assistant by hand\n')
  const hand = snapshot(s.dir)
  const r = await runPeople(s.opts())
  assert.equal(r.ok, true, r.health)
  for (const [f, text] of Object.entries(hand)) assert.equal(read(join(s.dir, f)), text, f)
  assert.ok(!existsSync(join(s.dir, 'maya-fernandes', 'profile.md')))
  assert.ok(!existsSync(join(s.dir, 'theo-lindqvist', 'card.json')))
  assert.match(read(join(s.dir, 'maya-fernandes', 'recent.md')), /^# Recent with Maya Fernandes \(/)
  assert.ok(!existsSync(join(s.dir, 'theo-lindqvist', 'recent.md')))
  const index = read(join(s.dir, 'INDEX.md'))
  assert.match(index, /## Made by hand \(read these folders as they are\)\n- maya-fernandes \| Maya \(May\), my climbing partner \| made by hand: read `maya-fernandes\/INDEX\.md` first/)
  assert.match(index, /- theo-lindqvist \| Theo \| made by hand/)
  assert.ok(r.firstBuild.finished, 'a hand-made person is not waiting for a page')
})

test('people run: a page the assistant is editing right now waits for the next run', async () => {
  const s = setup()
  await runPeople(s.opts())
  for (const n of NEW_1TO1) addMessages(s.db, n.chat, n.msgs)
  ageFiles(s.dir)
  const t = Date.now() / 1000
  utimesSync(join(s.dir, 'priya', 'profile.md'), t, t) // touched a minute ago
  const r = await runPeople(s.opts({ mode: 'refresh', now: () => Date.now() + 60_000 }))
  assert.deepEqual(r.skippedBusy, ['priya'])
  assert.deepEqual(r.refreshedSlugs, ['maya-fernandes'])
})

test('people run: the nightly caps hold; what waits is counted, closest first', async () => {
  const s = setup()
  await runPeople(s.opts())
  ageFiles(s.dir)
  for (const n of NEW_1TO1) addMessages(s.db, n.chat, n.msgs)
  for (const g of NEW_GROUP) addGroupMessages(s.db, g.chat, g.msgs)
  const r = await runPeople(s.opts({ mode: 'refresh', caps: { people: 1, groups: 0 }, now: () => Date.now() + DAY }))
  assert.equal(r.refreshedSlugs.length, 1)
  assert.equal(r.waitingForNextRun, 2)
  assert.equal(r.groupsWaitingForNextRun, 1)
})

test('people run: a dry run says what it would do and writes nothing', async () => {
  const s = setup()
  const ask = fakeModel()
  const r = await runPeople(s.opts({ ask, dryRun: true }))
  assert.equal(r.dryRun, true)
  assert.equal(r.wouldDo.length, 5)
  assert.equal(ask.calls.length, 0)
  assert.equal(existsSync(s.dir), false)
  assert.deepEqual(s.notices, [])
})

test('people run: a week of backups is kept, older ones go', async () => {
  const s = setup()
  await runPeople(s.opts())
  for (let d = 1; d <= 9; d++) mkdirSync(join(s.dir, '_build', 'backup', `2026-10-${String(d).padStart(2, '0')}`), { recursive: true })
  await runPeople(s.opts({ mode: 'refresh', now: () => Date.now() + DAY }))
  assert.equal(readdirSync(join(s.dir, '_build', 'backup')).length, 7)
})

test('people run: refresh-last.json and the status lines say how it went, in plain words', async () => {
  const s = setup()
  assert.deepEqual(statusLines(s.dir, false), ['People notes are off.', 'Nothing has been read.'])
  assert.deepEqual(statusLines(s.dir, true), ['People notes are on.', 'They have not been read yet: the first read runs tonight.'])
  await runPeople(s.opts())
  const lines = statusLines(s.dir, true)
  assert.match(lines[1]!, /^Last run less than an hour ago: it went well\.$/)
  assert.match(lines[2]!, /^The first read finished \d{4}-\d\d-\d\d; 5 people and 2 groups have pages\.$/)
  assert.match(statusLines(s.dir, true, Date.now() + 3 * DAY).at(-1)!, /more than two days ago/)
  // a copy the bridge could not freshen, and that is a day old: the run goes on, and says how old the notes may be
  const stale = await runPeople(s.opts({ mode: 'refresh', freshen: async () => false, now: () => Date.now() + DAY }))
  assert.equal(stale.ok, false)
  assert.match(stale.health, /^the chat history copy could not be brought up to date and is 2\d(\.\d)? hours old; the notes are only as new as that copy$/)
  // no history copy at all: said plainly, nothing invented
  const t = tmp()
  const r = await runPeople({ ...s.opts(), dir: join(t, 'people'), db: join(t, 'missing.sqlite') })
  assert.equal(r.ok, false)
  assert.match(r.health, /there is no chat history copy/)
})

test('people run: the "ready" words', () => {
  assert.equal(readyText(42, 6, 'Maya'), 'Your people notes are ready: 42 people and 6 groups. Ask me "who is Maya to me?"')
  assert.equal(readyText(1, 0, null), 'Your people notes are ready: 1 person. Ask me "who have I not talked to in a while?"')
  assert.match(readyText(0, 0, null), /found nobody you talk to enough for a page yet/)
})

test('people estimate: counts what the first read would read, and says the cost in plain words', async () => {
  const s = setup()
  const e = estimatePeople(s.db, { tzOffsetMin: 0 })
  assert.equal(e.people, 5)
  assert.equal(e.groups, 2)
  assert.equal(e.messages, 58 + 15)
  assert.equal(e.size, 'small')
  assert.equal(e.lines.length, 2)
  assert.equal(e.lines[0], 'The first read covers 5 people and 2 groups, about 73 messages.')
  assert.equal(e.lines[1], 'It uses a small part of a week\'s Claude plan, once; after that each night reads only what\'s new.')
  assert.ok(e.tokens > 5_000 && e.tokens < 60_000)
  assert.equal(estimateLines({ people: 420, groups: 90, messages: 310_000, size: 'large', nights: 2 })[1], 'It uses a large part of a week\'s Claude plan limit, once; after that each night reads only what\'s new. It takes about 2 nights.')
  assert.match(estimateLines({ people: 120, groups: 20, messages: 41_000, size: 'fair', nights: 1 })[0]!, /^The first read covers 120 people and 20 groups, about 41,000 messages\.$/)
  assert.match(estimateLines({ people: 0, groups: 0, messages: 0, size: 'small', nights: 1 })[0]!, /not much to read yet/)
  // the bridge's way: in a child process with a deadline, never on its own main thread
  const viaChild = await estimateInChild(s.db)
  assert.equal(viaChild?.people, 5)
  assert.equal(await estimateInChild(join(s.base, 'missing.sqlite')), null)
  // nothing written anywhere by an estimate
  assert.deepEqual(readdirSync(s.base).sort(), ['ChatStorage.sqlite'])
  // what the bridge says when he turns the part on
  assert.equal(peopleOnText(e.lines), 'People notes are on. The first read covers 5 people and 2 groups, about 73 messages. It uses a small part of a week\'s Claude plan, once; after that each night reads only what\'s new.\n\nI\'ll read them tonight and tell you when they\'re ready.')
  assert.match(peopleOnText(null), /^People notes are on\. I couldn't count your chats just now; a long WhatsApp history can use a large part of a week's Claude plan limit, once\.\n\nI'll read them tonight/)
})

test('people estimate: a heavy WhatsApp history is "a large part of a week\'s plan limit", over more than one night', () => {
  const dir = tmp()
  const people = Array.from({ length: 450 }, (_, i) => ({
    chat: 1000 + i, name: `Person ${i}`, jid: `1555010${String(5000 + i).padStart(4, '0')}@s.whatsapp.net`,
    msgs: Array.from({ length: 600 }, (_, k) => [Math.floor((600 - k) / 10), '10:00', k % 2 === 0, `message ${k} about the plan for the weekend, the trip and the dinner after`] as [number, string, boolean, string]),
  }))
  const db = makePeopleChats(dir, { people, groups: [] })
  const e = estimatePeople(db, { tzOffsetMin: 0 })
  assert.equal(e.people, 450)
  assert.equal(e.messages, 270_000)
  assert.equal(e.size, 'large')
  assert.equal(e.nights, 2)
  assert.deepEqual(e.lines, ['The first read covers 450 people, about 270,000 messages.', 'It uses a large part of a week\'s Claude plan limit, once; after that each night reads only what\'s new. It takes about 2 nights.'])
})

test('people job: the nightly launchd job runs the refresh at 02:30 with the services\' environment', () => {
  const c: any = { LABEL_PREFIX: 'local.alfred', NODE_BIN: '/opt/homebrew/bin/node', KIT_DIR: '/Users/someone/.alfred/current', CLAUDE_WA_STATE: '/Users/someone/.alfred/state' }
  const p = peoplePlist(c, { HOME: '/Users/someone', CLAUDE_WA_STATE: '/Users/someone/.alfred/state', CLAUDE_WA_SERVICE: '1', CLAUDE_WA_HOME: '/Users/someone/.alfred/home' })
  assert.equal(peopleLabel(c), 'local.alfred.people')
  assert.equal(PEOPLE_JOB.suffix, 'people')
  assert.match(p, /<key>Label<\/key><string>local\.alfred\.people<\/string>/)
  assert.match(p, /<key>ProgramArguments<\/key><array><string>\/opt\/homebrew\/bin\/node<\/string><string>scripts\/people\.ts<\/string><string>refresh<\/string><\/array>/)
  assert.match(p, /<key>StartCalendarInterval<\/key><dict><key>Hour<\/key><integer>2<\/integer><key>Minute<\/key><integer>30<\/integer><\/dict>/)
  assert.match(p, /<key>WorkingDirectory<\/key><string>\/Users\/someone\/\.alfred\/current<\/string>/)
  assert.match(p, /<key>CLAUDE_WA_HOME<\/key><string>\/Users\/someone\/\.alfred\/home<\/string>/)
  assert.ok(!p.includes('CLAUDE_WA_SERVICE'), 'it is a job that ends, not a service that restarts itself')
  assert.ok(!p.includes('KeepAlive') && !p.includes('RunAtLoad'))
  assert.match(p, /people\.log/)
})

test('people notes: the shipped folder keeps every note out of git', () => {
  assert.equal(read(join(REPO, 'home', 'people', '.gitignore')).split('\n').filter(l => l && !l.startsWith('#')).join(' '), '* !.gitignore')
  // only in a checkout: in the release's self-test on her Mac, git may be Apple's stand-in, which opens its install window
  if (existsSync(join(REPO, '.git'))) {
    const r = spawnSync('git', ['check-ignore', '-q', 'home/people/maya/profile.md'], { cwd: REPO })
    if (r.status !== null) assert.equal(r.status, 0, 'a page in home/people is ignored by git')
  }
  assert.ok(statSync(join(REPO, 'home', 'people')).isDirectory())
})
