// A made-up WhatsApp for Mac database for the people notes: invented people, invented groups, a few weeks of
// invented messages. Same tables and columns as WhatsApp Desktop's ChatStorage.sqlite (and as test/helpers.ts).
// Nothing here is anyone's real chat.

import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export const APPLE = 978307200
/** [days ago, "HH:MM", from him?, text] */
export type M = [number, string, boolean, string]

export const PEOPLE: { chat: number; name: string; jid: string; msgs: M[] }[] = [
  { chat: 1, name: 'Maya Fernandes', jid: '15550100001@s.whatsapp.net', msgs: [
    [27, '09:12', false, 'Morning! Are we still on for the climbing gym on Thursday?'],
    [27, '09:20', true, 'Yes! 7pm at Boulder Barn, I booked two passes'],
    [27, '09:21', false, 'Amazing, I will bring the chalk bag you lent me last time'],
    [24, '20:05', false, 'That was so fun. My forearms are dead lol'],
    [24, '20:07', true, 'Same here. Next time we try the orange route'],
    [21, '13:40', false, 'Random q: do you know a good tax person? My freelance stuff is a mess this year'],
    [21, '13:52', true, 'My cousin Arjun does this, I will send you his contact tonight'],
    [20, '10:15', false, 'No rush but did you find the tax guy contact?'],
    [20, '10:30', true, 'Sorry! Sending it after my 11 o clock call'],
    [18, '19:00', false, 'Also my birthday dinner is on the 14th of December, keep it free please'],
    [18, '19:02', true, 'Locked in. Where are we going?'],
    [18, '19:05', false, 'Thinking that Lebanese place near the lake, Cedar House'],
    [14, '08:45', false, 'Ugh my landlord is raising the rent again, might have to move by February'],
    [14, '08:50', true, 'Oof. Want me to ask around for flats near the park?'],
    [14, '08:51', false, 'Yes please, 1BHK under 30k would be perfect'],
    [10, '21:10', true, 'Found one through Jun, sending pics tomorrow'],
    [10, '21:12', false, 'You are the best'],
    [7, '18:30', false, 'Running club this Saturday? Jun says the route is 10k'],
    [7, '18:35', true, 'I am in, but I will do the 5k loop, knee still sore'],
    [3, '12:00', false, 'Did you get a chance to send the flat pics?'],
    [2, '22:40', false, 'Also can you bring the board game on the 14th'],
  ] },
  { chat: 2, name: 'Theo Lindqvist', jid: '15550100002@s.whatsapp.net', msgs: [
    [26, '10:00', false, 'Hi, Theo here from Northwind. Great meeting you at the product meetup yesterday'],
    [26, '10:30', true, 'Hey Theo, likewise! Happy to chat about the onboarding work'],
    [25, '15:00', false, 'Could we do a call next week? I want to show you our activation numbers'],
    [25, '15:10', true, 'Sure, Tuesday 4pm works for me'],
    [19, '16:55', false, 'Thanks for the call today. I will send the deck by Friday'],
    [16, '11:20', false, 'Here is the deck, the activation funnel is on slide 7'],
    [16, '11:45', true, 'Thanks, I will review and send notes by Monday'],
    [12, '09:05', false, 'Any thoughts on the deck?'],
    [12, '09:40', true, 'Yes, the drop after step 2 is the big one. Sending detailed notes tonight'],
    [11, '23:10', true, 'Sent the notes by email. TLDR: cut the second form and add a progress bar'],
    [9, '10:12', false, 'Super useful, the team loved it. Would you be open to advising us for a few hours a month?'],
    [9, '10:40', true, 'Possibly, let me think about it and get back to you this week'],
    [4, '14:00', false, 'Just checking in on the advisor idea, no pressure'],
  ] },
  { chat: 3, name: 'Priya', jid: '15550100003@s.whatsapp.net', msgs: [
    [28, '07:30', false, 'Bhai did you call Ma today?'],
    [28, '08:10', true, 'Calling her in the evening, she was at the temple'],
    [23, '19:45', false, 'Ma wants us both home for Pongal in January, can you take leave?'],
    [23, '20:00', true, 'Should be ok, I will block 13 to 16 Jan'],
    [17, '12:12', false, 'Booked my train for 12 Jan. You are flying right?'],
    [17, '12:30', true, 'Yes, will book flights this weekend'],
    [8, '18:00', false, 'Did you book the flights? Prices are going up'],
    [8, '18:20', true, 'Not yet, doing it tonight for sure'],
    [5, '09:00', false, 'Ma is asking again about the flights'],
    [1, '20:15', false, 'Also Appa birthday is on 2 December, I am ordering the cake, you get the gift ok'],
  ] },
  { chat: 4, name: 'Omar Carpenter', jid: '15550100004@s.whatsapp.net', msgs: [
    [22, '11:00', true, 'Hi Omar, can you come see the bookshelf job this week?'],
    [22, '11:30', false, 'Yes sir, Wednesday 10am ok?'],
    [22, '11:31', true, 'Perfect'],
    [20, '13:00', false, 'Quote for the bookshelf is 18000 with teak finish, half advance'],
    [20, '14:00', true, 'Ok go ahead, I will transfer the advance today'],
    [13, '17:00', false, 'Bookshelf ready, installing on Saturday morning'],
    [6, '10:00', false, 'Remaining payment 9000 please when you can'],
  ] },
  { chat: 5, name: 'Jun Park', jid: '15550100005@s.whatsapp.net', msgs: [
    [25, '06:10', false, 'You joining the Saturday run? We start at 6:30 from the north gate'],
    [25, '06:40', true, 'Next week for sure, travelling this weekend'],
    [15, '21:00', true, 'Hey, does your friend still have that flat near the park?'],
    [15, '21:20', false, 'Yes, 1BHK, 28k, available from January. Want the number?'],
    [15, '21:22', true, 'Yes please, it is for my friend Maya'],
    [11, '07:00', false, 'Sent you the photos of the flat'],
    [11, '07:30', true, 'Thanks Jun!'],
  ] },
  { chat: 6, name: 'QuickCart Deliveries', jid: '15550100006@s.whatsapp.net', msgs: [
    [9, '12:00', false, 'Your order #4411 is out for delivery'],
    [9, '13:00', false, 'Your order #4411 has been delivered'],
    [4, '12:00', false, 'Your order #4502 is out for delivery'],
    [4, '13:00', false, 'Your order #4502 has been delivered'],
    [1, '12:00', false, 'Rate your last delivery!'],
  ] },
  { chat: 7, name: 'Sam', jid: '15550100007@s.whatsapp.net', msgs: [
    [30, '10:00', false, 'hey is this still your number?'],
    [30, '11:00', true, 'yes it is, who is this?'],
  ] },
]

/** Group chats: [chat, name, members (jid -> contact name or null), messages: [days ago, HH:MM, sender jid or 'me', text]] */
export const GROUPS: { chat: number; name: string; jid: string; members: [string, string | null][]; msgs: [number, string, string, string][] }[] = [
  { chat: 20, name: 'Saturday Runners', jid: '120363000000020@g.us',
    members: [['15550100005@s.whatsapp.net', 'Jun Park'], ['15550100001@s.whatsapp.net', 'Maya Fernandes'], ['15550100011@s.whatsapp.net', null], ['15550100012@s.whatsapp.net', null], ['15550100013@s.whatsapp.net', null]],
    msgs: [
      [20, '19:00', '15550100005@s.whatsapp.net', 'Route for Saturday: north gate, lake loop, 10k. Coffee after at Bean There'],
      [20, '19:05', '15550100011@s.whatsapp.net', 'In!'],
      [20, '19:10', 'me', 'I will do the 5k loop and meet you all for coffee'],
      [18, '07:45', '15550100001@s.whatsapp.net', 'Great run today everyone, new 10k record for me'],
      [13, '20:00', '15550100005@s.whatsapp.net', 'Who can help carry the water table for the charity run on 7 December?'],
      [13, '20:10', 'me', 'I can bring my car and carry the table'],
      [13, '20:15', '15550100005@s.whatsapp.net', 'Legend, thanks. Pick up from my place at 5:45am'],
      [6, '08:00', '15550100001@s.whatsapp.net', 'Who is doing the charity run? I signed up for the 5k'],
      [6, '08:30', '15550100012@s.whatsapp.net', 'Me too'],
    ] },
  { chat: 21, name: 'Northwind x Advisors', jid: '120363000000021@g.us',
    members: [['15550100002@s.whatsapp.net', 'Theo Lindqvist'], ['15550100021@s.whatsapp.net', null], ['15550100022@s.whatsapp.net', null]],
    msgs: [
      [10, '12:00', '15550100002@s.whatsapp.net', 'Made this group so we can keep the onboarding thread in one place'],
      [10, '12:05', '15550100021@s.whatsapp.net', 'Hi all, Lena from Northwind design'],
      [10, '12:20', 'me', 'Hi Lena, looking forward to it'],
      [8, '16:00', '15550100002@s.whatsapp.net', 'Draft of the new signup flow is in the shared folder'],
      [8, '16:30', '15550100021@s.whatsapp.net', 'Would love your eyes on screen 3 especially'],
      [7, '09:00', 'me', 'Will look at screen 3 by Thursday'],
    ] },
  { chat: 22, name: 'Lakeview Residents', jid: '120363000000022@g.us',
    members: Array.from({ length: 40 }, (_, i) => [`15550104${String(i).padStart(3, '0')}@s.whatsapp.net`, null] as [string, string | null]),
    msgs: [
      [15, '10:00', '15550104001@s.whatsapp.net', 'Water supply off tomorrow 10 to 2'],
      [15, '10:05', '15550104002@s.whatsapp.net', 'Thanks for the update'],
      [12, '18:00', '15550104003@s.whatsapp.net', 'Lost cat near block C, grey with white paws'],
      [9, '09:00', '15550104001@s.whatsapp.net', 'Society meeting on Sunday 11am'],
      [5, '20:00', '15550104004@s.whatsapp.net', 'Parking stickers available at the office'],
      [2, '08:00', '15550104005@s.whatsapp.net', 'Lift in block A under maintenance'],
    ] },
]

const ts = (now: number, daysAgo: number, hhmm: string) => {
  const d = new Date(now - daysAgo * 86_400_000)
  const [h, m] = hhmm.split(':').map(Number)
  d.setUTCHours(h!, m!, 0, 0)
  return d.getTime() / 1000 - APPLE
}

/** The made-up database. `now` is the moment "days ago" counts back from (times are UTC). */
export function makePeopleChats(dir: string, o: { now?: number; people?: typeof PEOPLE; groups?: typeof GROUPS } = {}): string {
  const now = o.now ?? Date.now()
  const path = join(dir, 'ChatStorage.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, ZSESSIONTYPE INTEGER, ZREMOVED INTEGER, ZARCHIVED INTEGER,
      ZUNREADCOUNT INTEGER, ZLASTMESSAGEDATE TIMESTAMP, ZCONTACTJID VARCHAR, ZLASTMESSAGETEXT VARCHAR, ZPARTNERNAME VARCHAR, ZLASTMESSAGE INTEGER);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, ZISFROMME INTEGER, ZMESSAGETYPE INTEGER, ZCHATSESSION INTEGER,
      ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER, ZMESSAGEDATE TIMESTAMP, ZFROMJID VARCHAR, ZPUSHNAME VARCHAR, ZSTANZAID VARCHAR, ZTEXT VARCHAR);
    CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZCONTACTNAME VARCHAR, ZFIRSTNAME VARCHAR, ZMEMBERJID VARCHAR);
    CREATE TABLE ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID VARCHAR, ZPUSHNAME VARCHAR);
    CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZMESSAGE INTEGER, ZMEDIALOCALPATH VARCHAR, ZTITLE VARCHAR);
  `)
  const chat = db.prepare('INSERT INTO ZWACHATSESSION VALUES (?,?,?,?,?,?,?,?,?,?)')
  // his own "Message yourself" chat: never a page
  chat.run(99, 0, 0, 0, 0, null, '15550100300@s.whatsapp.net', null, 'You', null)
  for (const p of o.people ?? PEOPLE) chat.run(p.chat, 0, 0, 0, 0, null, p.jid, null, p.name, null)
  for (const g of o.groups ?? GROUPS) chat.run(g.chat, 1, 0, 0, 0, null, g.jid, null, g.name, null)
  const member = db.prepare('INSERT INTO ZWAGROUPMEMBER (ZCHATSESSION, ZCONTACTNAME, ZFIRSTNAME, ZMEMBERJID) VALUES (?,?,?,?)')
  for (const g of o.groups ?? GROUPS) for (const [jid, name] of g.members) member.run(g.chat, name, name, jid)
  db.prepare('INSERT INTO ZWAPROFILEPUSHNAME (ZJID, ZPUSHNAME) VALUES (?,?)').run('15550100021@s.whatsapp.net', 'Lena')
  db.close()
  for (const p of o.people ?? PEOPLE) addMessages(path, p.chat, p.msgs, now)
  for (const g of o.groups ?? GROUPS) addGroupMessages(path, g.chat, g.msgs, now)
  return path
}

/** Append 1:1 messages to a chat (as WhatsApp would after new messages came in). */
export function addMessages(path: string, chatPk: number, msgs: M[], now = Date.now()): void {
  const db = new DatabaseSync(path)
  const m = db.prepare('INSERT INTO ZWAMESSAGE (ZISFROMME, ZMESSAGETYPE, ZCHATSESSION, ZMESSAGEDATE, ZSTANZAID, ZTEXT) VALUES (?,?,?,?,?,?)')
  db.exec('BEGIN')
  for (const [days, hhmm, me, text] of msgs) m.run(me ? 1 : 0, 0, chatPk, ts(now, days, hhmm), `S${Math.random().toString(36).slice(2)}`, text)
  db.exec('COMMIT')
  db.close()
}

/** Append group messages; the sender is a member's address, or 'me'. */
export function addGroupMessages(path: string, chatPk: number, msgs: [number, string, string, string][], now = Date.now()): void {
  const db = new DatabaseSync(path)
  const member = db.prepare('SELECT Z_PK pk FROM ZWAGROUPMEMBER WHERE ZCHATSESSION=? AND ZMEMBERJID=?')
  const m = db.prepare('INSERT INTO ZWAMESSAGE (ZISFROMME, ZMESSAGETYPE, ZCHATSESSION, ZGROUPMEMBER, ZMESSAGEDATE, ZSTANZAID, ZTEXT) VALUES (?,?,?,?,?,?,?)')
  db.exec('BEGIN')
  for (const [days, hhmm, from, text] of msgs) {
    const pk = from === 'me' ? null : (member.get(chatPk, from) as any)?.pk ?? null
    m.run(from === 'me' ? 1 : 0, 0, chatPk, pk, ts(now, days, hhmm), `G${Math.random().toString(36).slice(2)}`, text)
  }
  db.exec('COMMIT')
  db.close()
}

/** The new messages the refresh proof adds (a day later). */
export const NEW_1TO1: { chat: number; msgs: M[] }[] = [
  { chat: 1, msgs: [
    [0, '09:00', true, 'Sending the flat pics now, sorry for the delay'],
    [0, '09:05', false, 'Got them! The second one looks perfect, visiting on Sunday'],
    [0, '09:06', false, 'And yes I found a tax person finally, so no need for Arjun'],
  ] },
  { chat: 3, msgs: [
    [0, '10:00', true, 'Booked the flights: 12 Jan out, 17 Jan back'],
    [0, '10:10', false, 'Finally! Ma is so happy. Did you get the gift for Appa?'],
  ] },
]
export const NEW_GROUP: { chat: number; msgs: [number, string, string, string][] }[] = [
  { chat: 20, msgs: [
    [0, '07:00', '15550100005@s.whatsapp.net', 'Reminder: charity run is this Sunday, pick up at 5:45am from my place'],
    [0, '07:10', 'me', 'Will be there with the car'],
    [0, '07:20', '15550100001@s.whatsapp.net', 'I will bring bananas for everyone after the run'],
  ] },
]
