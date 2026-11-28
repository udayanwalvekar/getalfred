// Fixes from the fresh review of the people notes pull request (28 Nov 2026), each failing before its fix.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RECENT_SECTIONS, recentPage } from '../src/lib/people-pages.ts'
import { readChats } from '../src/lib/people-chats.ts'
import { GROUPS, PEOPLE, makePeopleChats } from './people-fixture.ts'
import { tmp } from './helpers.ts'

test('a recent.md never carries a phone number', () => {
  const sec = (t: string) => `## ${t}\n- call him on +1 555 0100 777 tomorrow\n`
  const raw = RECENT_SECTIONS.map(sec).join('\n')
  const out = recentPage(raw, { name: 'Maya', today: '2026-11-28', from: '2026-11-14', to: '2026-11-28', lines: 40 })
  assert.ok(out, 'a well-formed page')
  assert.ok(!/0100 777/.test(out!), out!)
})

test('a group called "Index" gets a folder name that is not INDEX.md on a Mac disk', () => {
  const groups = GROUPS.map((g, i) => (i === 0 ? { ...g, name: 'Index' } : g))
  const db = makePeopleChats(tmp(), { groups })
  const c = readChats(db, { tzOffsetMin: 330 })
  const g = c.groups.find(x => x.name === 'Index')!
  assert.notEqual(g.gslug, 'index')
})

test('a stranger whose own WhatsApp name matches a hand-made folder never joins it', async () => {
  // an unsaved one-to-one chat whose own WhatsApp name is "Maya"
  const people = [...PEOPLE, { chat: 40, name: '', jid: '15550100040@s.whatsapp.net', msgs: PEOPLE[0]!.msgs.slice(0, 6) }]
  const db = makePeopleChats(tmp(), { people: people as any })
  const { DatabaseSync } = await import('node:sqlite')
  const d = new DatabaseSync(db)
  d.prepare('UPDATE ZWACHATSESSION SET ZPARTNERNAME = NULL WHERE Z_PK = 40').run()
  d.prepare('INSERT INTO ZWAPROFILEPUSHNAME (ZJID, ZPUSHNAME) VALUES (?,?)').run('15550100040@s.whatsapp.net', 'Maya')
  d.close()
  const all = readChats(db, { tzOffsetMin: 330 })
  const stranger = all.people.find(p => p.chat === 40 && !p.savedName && p.pushName)
  assert.ok(stranger, 'the fixture has an unsaved chat with a WhatsApp name')
  const folder = stranger!.slug
  const c = readChats(db, { tzOffsetMin: 330, existing: [folder] })
  assert.notEqual(c.people.find(p => p.chat === stranger!.chat)!.slug, folder)
  // a chat saved under that name in his contacts may
  const saved = all.people.find(p => p.savedName)!
  const c2 = readChats(db, { tzOffsetMin: 330, existing: [saved.slug] })
  assert.equal(c2.people.find(p => p.chat === saved.chat)!.slug, saved.slug)
  assert.ok(PEOPLE.length > 0)
})
