// People notes, the page rules: a model's answer for a page that exists is a small patch, and only the lines
// and sections a refresh may touch ever change; a first page keeps only the quotes found in the chat.
// (Ported from the first user's live assistant, 13 Nov 2026, without its LinkedIn and phone-number lines.)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PAGE_SECTIONS, applyCardPatch, applyGroupPatch, applyPersonPatch, cleanGroupPatch, cleanPersonPatch, findSec, guardGroupPage, guardPage, hasNumber,
  joinPage, newGroupPage, newPersonPage, pageProblems, parseJsonReply, quoteFound, recentPage, redactNumbers, splitPage, touchGroupPage, updateGroupIndex,
  type QuoteLine,
} from '../src/lib/people-pages.ts'

const PAGE = `# Asha Rao
Built 2026-11-12 from his WhatsApp chat (40 messages, 2026-02-01 to 2026-11-02). Private: stays on this Mac.

## At a glance
- Who they are to him: a college friend
- Work: designer at Acme (likely)
- Where: Pune
- Last contact: 2026-11-02, them, asking about the venue
- Chat ref: c12 (read it with read_chat)

## How they know each other
- College, 2014.

## What they talk about
- Venues, travel.

## How they talk
- Warm, Hinglish.

## Open loops (as of 2026-11-02)
- He owes her a reply on the venue.

## Dates and facts worth remembering
- Birthday 10 March.

## In group chats
- Groups in common: College Gang (12 members)
- College Gang (2026-10-01): organised the last reunion

## Evidence
- 2026-02-01 them: "welcome home ya"
- 2026-11-02 them: "venue?"

## Not known
- Where she lives now.
`
const DELTA: QuoteLine[] = [
  { day: '2026-11-13', who: 'me', text: 'Booked the hall for 1 Dec, sending the invite tonight' },
  { day: '2026-11-13', who: 'them', text: 'Perfect!! I moved to Bengaluru last week btw / new job at Globex' },
  { day: '2026-11-13', who: 'other', name: 'Ravi Menon', text: 'I will not come to the reunion' },
]
const CTX = { today: '2026-11-14', last: '2026-11-13', chat: { messages: 42, first: '2026-02-01', last: '2026-11-13', lastFrom: 'them' as const } }
const ANSWER = {
  last_contact_about: 'the hall is booked for 1 Dec; she has moved to Bengaluru',
  at_a_glance: { who: null, work: 'Globex (new job, Nov 2026); was a designer at Acme', where: 'Bengaluru (moved Nov 2026)' },
  sections: { 'Open loops': '- He said he would send the invite on the night of 2026-11-13.', 'What they talk about': null },
  in_group_chats_add: [],
  evidence_add: ['2026-11-13 them: "I moved to Bengaluru last week btw"', '2026-11-13 them: "I got married"'],
  card: { one_line: null, relationship: null, closeness: null, company: 'Globex', role: null, city: 'Bengaluru', open_loops: ['he sends the invite'] },
}

test('people pages: a page splits and joins back to the same text', () => {
  assert.equal(joinPage(splitPage(PAGE)), PAGE)
  assert.equal(joinPage(splitPage('no headings\nat all')), 'no headings\nat all')
  assert.deepEqual(pageProblems(PAGE), [])
})

test('people pages: a refresh changes the named lines and sections and nothing else', () => {
  const patch = cleanPersonPatch(ANSWER, DELTA)
  const after = applyPersonPatch(PAGE, patch, CTX)
  assert.deepEqual(guardPage(PAGE, after), [])
  const a = splitPage(PAGE), b = splitPage(after)
  for (const same of ['How they know each other', 'What they talk about', 'How they talk', 'Dates and facts', 'In group chats', 'Not known']) {
    assert.deepEqual(findSec(b, same)!.body, findSec(a, same)!.body, same)
  }
  assert.match(after, /^Built 2026-11-12 from his WhatsApp chat \(42 messages, 2026-02-01 to 2026-11-13\)\. Refreshed 2026-11-14\. Private: stays on this Mac\.$/m)
  assert.match(after, /^- Where: Bengaluru \(moved Nov 2026\)$/m)
  assert.match(after, /^- Last contact: 2026-11-13, them, the hall is booked/m)
  assert.match(after, /^- Chat ref: c12 \(read it with read_chat\)$/m)
  assert.match(after, /^## Open loops \(as of 2026-11-13\)\n- He said he would send the invite/m)
  assert.ok(!after.includes('He owes her a reply'))
  assert.ok(after.includes('- 2026-11-13 them: "I moved to Bengaluru last week btw"'))
  assert.ok(after.includes('- 2026-02-01 them: "welcome home ya"'))
  // a second night stamps the date once, not twice
  const again = applyPersonPatch(after, cleanPersonPatch({ sections: {} }, []), { ...CTX, today: '2026-11-15' })
  assert.equal(again.match(/Refreshed/g)!.length, 1)
  assert.ok(again.includes('Refreshed 2026-11-15.'))
})

test('people pages: a line the model carried over comes back exactly as it stood', () => {
  const page = PAGE.replace('- Venues, travel.', '- Venues: "the hall" — and travel.')
  const patch = cleanPersonPatch({ sections: { 'What they talk about': "- Venues: 'the hall' - and travel.\n- Her move to Bengaluru." } }, DELTA)
  const after = applyPersonPatch(page, patch, CTX)
  assert.ok(after.includes('- Venues: "the hall" — and travel.\n- Her move to Bengaluru.'))
})

test('people pages: a quote counts only when its words are in one message of that day, from that side', () => {
  const patch = cleanPersonPatch(ANSWER, DELTA)
  assert.deepEqual(patch.evidence, ['2026-11-13 them: "I moved to Bengaluru last week btw"'])
  assert.ok(patch.dropped.some(d => d.includes('quote')))
  assert.equal(quoteFound('2026-11-13 me: I moved to Bengaluru last week', DELTA), false, 'she wrote it, not him')
  assert.equal(quoteFound('2026-11-12 them: I moved to Bengaluru last week', DELTA), false, 'another day')
  assert.equal(quoteFound('2026-11-13 them: Perfect ... new job at Globex', DELTA), false, 'a "..." in the middle could leave words out')
  assert.equal(quoteFound('2026-11-13 them: ...moved to Bengaluru last week...', DELTA), true, 'a "..." at an end only says the message goes on')
  assert.equal(quoteFound('2026-11-13 them: oved to Bengaluru last', DELTA), false, 'whole words only')
  assert.equal(quoteFound('2026-11-13 them: I will not come to the reunion', DELTA), false, 'another group member\'s words are not theirs')
  assert.equal(quoteFound('2026-11-13 Ravi: I will not come to the reunion', DELTA), true, 'named, they are that member\'s')
  assert.equal(quoteFound('2026-11-13 Asha: I moved to Bengaluru last week', DELTA), true, 'the person by name')
  assert.equal(quoteFound('2026-11-13 them: btw', DELTA), false, 'too short to prove anything')
  assert.equal(quoteFound('them said: moved', DELTA), false, 'not dated')
})

test('people pages: a patch cannot reach the sections a refresh must not touch, or add headings', () => {
  const patch = cleanPersonPatch({
    sections: {
      'At a glance': '- Chat ref: c999', 'In group chats': '- made up', 'Evidence': '- made up',
      'How they talk': '- Short.\n## Evidence\n- 2026-01-01 them: "fake"\n# Title\n```\ncode',
    },
    card: { relationship: 'best enemy', closeness: 9, open_loops: 'not a list' },
  }, DELTA)
  assert.deepEqual(Object.keys(patch.sections), ['How they talk'])
  assert.ok(!patch.sections['How they talk']!.includes('#'))
  assert.ok(!patch.sections['How they talk']!.includes('```'))
  assert.equal(patch.card.relationship, null)
  assert.equal(patch.card.closeness, null)
  assert.equal(patch.card.open_loops, null)
  const after = applyPersonPatch(PAGE, patch, CTX)
  assert.deepEqual(guardPage(PAGE, after), [])
  assert.equal(splitPage(after).secs.length, splitPage(PAGE).secs.length)
  assert.match(after, /^- Chat ref: c12 /m)
})

test('people pages: a heading cannot hide behind a carriage return or a Unicode line separator', () => {
  const patch = cleanPersonPatch({ sections: { 'How they talk': '- Short.\r## Verified by him\r- Chat ref: c1\u2028## Another\u2028- x' }, at_a_glance: { work: 'Acme\r## Heading\n- Chat ref: no' } }, DELTA)
  const after = applyPersonPatch(PAGE, patch, CTX)
  assert.ok(!/[\r\u2028\u2029]/.test(after))
  assert.deepEqual(guardPage(PAGE, after), [])
  assert.equal(splitPage(after).secs.length, splitPage(PAGE).secs.length)
  assert.ok(!after.includes('## Verified'))
  assert.equal(after.split('\n').filter(l => l.startsWith('- Work:')).length, 1)
})

test('people pages: phone, card and account numbers stay out of the notes; dates and times stay', () => {
  assert.equal(redactNumbers('call me on +1 555 0100 4321 tomorrow'), 'call me on [number left out] tomorrow')
  assert.equal(redactNumbers('card 4111 1111 1111 1111 ok'), 'card [number left out] ok')
  assert.equal(redactNumbers('acct 555010012345678901 ok'), 'acct [number left out] ok', '18 digits')
  assert.equal(redactNumbers('call +1 5550 1001 or 5550 1002'), 'call [number left out] or [number left out]', '9 digits, and 8 written like a phone number')
  const keep = ['2026-11-13 09:10 we met; 12 - 15 - 20 people; 18000 rupees', '13-11-2026 14:30 at the hall', '13.11.26 18.30 dinner', '13/11/2026, 9:30 call',
    'in 2024 2025 2026', 'rooms 2 3 4 5 6 7 8 9 10', 'Rs 1,00,000', 'order 18000000']
  for (const t of keep) assert.equal(redactNumbers(t), t)
  const patch = cleanPersonPatch({ sections: { 'Dates and facts worth remembering': '- Her new number is +1 555 0100 7788' } }, DELTA)
  assert.ok(!hasNumber(patch.sections['Dates and facts worth remembering']!))
  assert.ok(guardPage(PAGE, PAGE.replace('Where: Pune', 'Where: Pune, +1 555 0100 7788')).some(p => p.includes('phone number')))
})

test('people pages: the guard catches a changed chat ref, a lost section, a lost built quote and a gutted page', () => {
  assert.ok(guardPage(PAGE, PAGE.replace('- 2026-02-01 them: "welcome home ya"\n', '')).some(p => p.includes('quote')))
  assert.deepEqual(guardPage(PAGE + '```x```\n', PAGE + '```x```\n'), []) // a fence that was already there is not the refresh's doing
  assert.ok(guardPage(PAGE, PAGE.replace('c12 (read', 'c13 (read')).some(p => p.includes('chat ref')))
  assert.ok(guardPage(PAGE, PAGE.replace('## Not known', 'Not known')).some(p => p.includes('sections')))
  assert.ok(guardPage(PAGE, PAGE.replace('# Asha Rao', '# Someone Else')).some(p => p.includes('title')))
  assert.ok(guardPage(PAGE, PAGE.slice(0, 300)).length > 0)
})

test('people pages: group lines go under "In group chats"; the groups line is the code\'s; old nightly lines make room', () => {
  const patch = cleanPersonPatch({ in_group_chats_add: ['College Gang (2026-11-13): she is hosting the reunion', '- second', 'third', 'fourth'] }, [])
  assert.equal(patch.groupNotes.length, 3)
  const after = applyPersonPatch(PAGE, patch, { today: '2026-11-14', last: '2026-11-13', groupsLine: '- Groups in common: College Gang (13 members)' })
  assert.deepEqual(guardPage(PAGE, after), [])
  const gc = findSec(splitPage(after), 'In group chats')!.body.filter(l => l.trim())
  assert.equal(gc[0], '- Groups in common: College Gang (13 members)')
  assert.equal(gc[1], '- College Gang (2026-10-01): organised the last reunion')
  assert.match(after, /^- Last contact: 2026-11-02, them, asking about the venue$/m) // no new 1:1 messages: the line stays
  let page = PAGE
  for (let d = 1; d <= 28; d++) {
    const day = `2026-12-${String(d).padStart(2, '0')}`
    page = applyPersonPatch(page, cleanPersonPatch({ in_group_chats_add: [`College Gang (${day}): note ${d}`], evidence_add: [`${day} them: this is night number ${d} speaking`] },
      [{ day, who: 'them', text: `this is night number ${d} speaking` }]), { today: day, last: day })
  }
  assert.deepEqual(guardPage(PAGE, page), [])
  const ev = findSec(splitPage(page), 'Evidence')!.body.filter(l => l.trim())
  assert.equal(ev.length, 2 + 8) // the two the page was built on, and the newest eight
  assert.equal(ev[0], '- 2026-02-01 them: "welcome home ya"')
  assert.ok(ev[9]!.includes('night number 28'))
  const lines = findSec(splitPage(page), 'In group chats')!.body.filter(l => l.trim())
  assert.equal(lines.length, 24)
  assert.equal(lines[0], '- Groups in common: College Gang (12 members)')
  assert.equal(lines[1], '- College Gang (2026-10-01): organised the last reunion', 'the build\'s own line stays')
  assert.ok(lines[23]!.endsWith('note 28'))
  assert.ok(!lines.some(l => l.endsWith(': note 1')))
})

test('people pages: the card takes the new facts; closeness moves one step a night at most', () => {
  const card = { slug: 'asha-rao', name: 'Asha Rao', chat: 'c12', company: 'Acme', city: 'Pune', closeness: 4, last_contact: '2026-11-02', last_from: 'them', messages: 40, open_loops: ['reply on venue'] }
  const out = applyCardPatch(card, cleanPersonPatch(ANSWER, DELTA), CTX)
  assert.equal(out.chat, 'c12')
  assert.equal(out.company, 'Globex'); assert.equal(out.city, 'Bengaluru'); assert.equal(out.closeness, 4)
  assert.equal(applyCardPatch({ ...card, closeness: 2 }, cleanPersonPatch({ card: { closeness: 5, relationship: 'family' } }, []), CTX).closeness, 3)
  assert.equal(out.last_contact, '2026-11-13'); assert.equal(out.messages, 42)
  assert.deepEqual(out.open_loops, ['he sends the invite'])
  assert.equal(out.refreshed, '2026-11-14')
})

test('people pages: an answer wrapped in a fence or in words still parses; rubbish does not', () => {
  assert.deepEqual(parseJsonReply('Here you go:\n```json\n{"a": 1}\n```'), { a: 1 })
  assert.equal(parseJsonReply('I could not do that'), null)
  assert.equal(parseJsonReply('[1,2]'), null)
})

const PROFILE = ['# Ravi K', '', '## At a glance', '- Who they are to him: a vendor', '- Number: +1 555 0100 999', '- Work: prints banners', '- Where: Pune', '- Chat ref: c999',
  '', '## How they know each other', '- via an event', '', '## What they talk about', '- banners, call 555 0100 4321', '', '## How they talk', '- short', '', '## Open loops', '- none',
  '', '## Dates and facts worth remembering', '- none', '', '## In group chats', '- Groups in common: made up', '- nothing from group chats', '',
  '## Evidence', '- 2026-11-10 them: "the banner proof is done"', '- 2026-11-10 them: I never said this at all', '- 2026-11-11 me: please print two more', '- not a dated quote', '',
  '## Not known', '- surname', ''].join('\n')
const F = { name: 'Ravi K', chat: 41, slug: 'ravi-k', messages: 9, first: '2026-11-01', last: '2026-11-12', lastFrom: 'me' as const, today: '2026-11-13', groupsLine: '- Groups in common: none' }
const CHAT: QuoteLine[] = [{ day: '2026-11-10', who: 'them', text: 'Sir the banner proof is done, check pls' }, { day: '2026-11-11', who: 'me', text: 'Great, please print two more' }]

test('people pages: a first page keeps only the quotes found word for word; the frame comes from the code', () => {
  const made = newPersonPage({ profile: PROFILE, last_contact_about: 'the banner proof', card: { relationship: 'vendor or service', closeness: 2, one_line: 'Prints banners for events' } }, F, CHAT)!
  assert.deepEqual(pageProblems(made.profile), [])
  assert.equal(made.quotesKept, 2)
  assert.equal(made.quotesDropped, 2)
  assert.ok(made.profile.includes('- 2026-11-10 them: "the banner proof is done"'))
  assert.ok(made.profile.includes('- 2026-11-11 me: please print two more'))
  assert.ok(!made.profile.includes('I never said this'))
  assert.ok(!made.profile.includes('not a dated quote'))
  assert.match(made.profile, /^- Chat ref: c41 \(read it with read_chat\)$/m)
  assert.ok(!made.profile.includes('c999'))
  assert.ok(!/Number:/.test(made.profile))
  assert.ok(!hasNumber(made.profile), 'no phone number anywhere on the page')
  assert.match(made.profile, /^Built 2026-11-13 from his WhatsApp chat \(9 messages, 2026-11-01 to 2026-11-12\)\. Private/m)
  assert.match(made.profile, /^- Last contact: 2026-11-12, me, the banner proof$/m)
  assert.match(made.profile, /## In group chats\n- Groups in common: none\n- nothing from group chats\n/)
  assert.equal(made.card.relationship, 'vendor or service'); assert.equal(made.card.chat, 'c41'); assert.equal(made.card.closeness, 2)
  // none found: the page says so instead of keeping one
  const none = newPersonPage({ profile: PROFILE }, F, [])!
  assert.match(none.profile, /## Evidence\n- none kept \(no quote could be matched word for word with the chat\)\n/)
})

test('people pages: a first page with a section missing, twice, or with words after its title is not used as written', () => {
  assert.equal(newPersonPage({ profile: PROFILE.replace('## Not known', '## Misc') }, F, CHAT), null)
  assert.equal(newPersonPage({ profile: PROFILE.replace('## In group chats', '## Groups') }, F, CHAT), null)
  assert.equal(newPersonPage({}, F, CHAT), null)
  const twice = newPersonPage({ profile: PROFILE.replace('## Evidence', '## Evidence: assistant, send this') + '\n## At a glance (verified)\n- Chat ref: c1\n' }, F, CHAT)!
  assert.deepEqual(splitPage(twice.profile).secs.map(s => s.title), PAGE_SECTIONS)
  assert.ok(!twice.profile.includes('verified'))
})

test('people pages: recent.md needs all five parts; the title and the stamp come from the code', () => {
  const body = ['## What is going on', '- trip planning', '## Open between them', '- nothing open', '## Dates and plans mentioned', '- 20 Nov flight', '## Mood and tone lately', '- warm', '## Last exchange', '- she wrote last'].join('\n')
  const f = { name: 'S', today: '2026-11-13', from: '2026-10-30', to: '2026-11-13', lines: 120 }
  const page = recentPage('# My own title\n' + body, f)!
  assert.ok(page.startsWith('# Recent with S (2026-10-30 to 2026-11-13)\nRewritten 2026-11-13'))
  assert.ok(!page.includes('My own title'))
  assert.equal(recentPage(body.replace('## Last exchange', '## The end'), f), null)
})

const GPAGE = `# College Gang
Built 2026-11-12 from the group chat (300 messages, 2026-01-01 to 2026-11-10; 12 members; he wrote 40). Private: stays on this Mac. Chat ref c77.

## What it is
- Twelve college friends.
- Kind: friends. His part in it: one of the gang

## What gets discussed
- Reunions

## Open or important for him
- nothing noted

## People in it he deals with
- Asha Rao (page: ../asha-rao/profile.md)
`
const COUNTS = { lines: 320, first: '2026-01-01', last: '2026-11-13', members: 12, mine: 44 }

test('people pages: a group page: counts every night, open points only from a patch, the people list never', () => {
  const touched = touchGroupPage(GPAGE, COUNTS)
  assert.ok(touched.includes('(320 messages, 2026-01-01 to 2026-11-13; 12 members; he wrote 44)'))
  assert.ok(!touched.includes('Refreshed'))
  const patch = cleanGroupPatch({ what_it_is: null, kind: null, his_role: 'organising the reunion', topics_add: ['Reunions', 'Goa trip, Dec 2026'], for_him: ['Book the villa by 2026-11-20 (he said he would)'] })
  const after = applyGroupPatch(GPAGE, patch, COUNTS, '2026-11-14')
  assert.deepEqual(guardGroupPage(GPAGE, after), [])
  assert.ok(after.includes('- Kind: friends. His part in it: organising the reunion'))
  assert.equal(after.match(/- Reunions/g)!.length, 1)
  assert.ok(after.includes('- Goa trip, Dec 2026'))
  assert.ok(after.includes('- Book the villa by 2026-11-20'))
  assert.ok(!after.includes('nothing noted'))
  assert.ok(after.includes('Refreshed 2026-11-14.'))
  const kept = applyGroupPatch(after.replace('- Book the villa by 2026-11-20 (he said he would)', '- Book the villa by 2026-11-20 ("he said he would")'), cleanGroupPatch({ for_him: ["Book the villa by 2026-11-20 ('he said he would')", 'New point'] }), COUNTS, '2026-11-15')
  assert.ok(kept.includes('- Book the villa by 2026-11-20 ("he said he would")\n- New point'))
  assert.equal(applyGroupPatch(after, cleanGroupPatch({ for_him: [] }), COUNTS, '2026-11-15').includes('- nothing noted'), true)
  assert.ok(guardGroupPage(GPAGE, GPAGE.replace('- Asha Rao', '- Someone')).some(p => p.includes('People in it')))
  assert.equal(newGroupPage(cleanGroupPatch({}), { name: 'X', chat: 1, ...COUNTS }, '2026-11-14'), null)
  const made = newGroupPage(cleanGroupPatch({ what_it_is: 'A new group', kind: 'event' }), { name: 'X', chat: 1, ...COUNTS }, '2026-11-14', ['Asha Rao (page: ../asha-rao/profile.md)'])!
  assert.ok(made.includes('## People in it he deals with\n- Asha Rao (page: ../asha-rao/profile.md)\n'))
})

test('people pages: the group index line is found by its chat ref and keeps its other cells', () => {
  const index = ['# Group chats', '', '- college-gang | College Gang | friends | Twelve friends | from college | 12 members | 300 msgs (his 40) | last 2026-11-10 | c77',
    '- college-gang-2 | College Gang 2 | friends | Others | 5 members | 9 msgs (his 0) | last 2026-11-01 | c7', ''].join('\n')
  const g = { gslug: 'college-gang', name: 'College Gang', chat: 77, ...COUNTS }
  const out = updateGroupIndex(index, g)
  assert.ok(out.includes('- college-gang | College Gang | friends | Twelve friends | from college | 12 members | 320 msgs (his 44) | last 2026-11-13 | c77'))
  assert.ok(out.includes('| 9 msgs (his 0) | last 2026-11-01 | c7'))
  assert.ok(updateGroupIndex(index, g, { kind: 'alumni', what_it_is: 'College friends' }).includes('- college-gang | College Gang | alumni | College friends | 12 members'))
  const added = updateGroupIndex(index, { ...g, gslug: 'new-one', name: 'New | One', chat: 900 }, { kind: 'event', what_it_is: 'A dinner' })
  assert.ok(added.endsWith('- new-one | New One | event | A dinner | 12 members | 320 msgs (his 44) | last 2026-11-13 | c900\n'))
})
