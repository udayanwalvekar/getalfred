// Saved passwords (Vault) and email (read Gmail, send on his yes), 12 Dec 2026. The owner's words: "saved logins + 2FA
// codes so Alfred signs in by itself ... Each use logged; payment/banking logins excluded." and "read the person's Gmail
// and send on their yes (show exact words first)". These tests never reach a real Vault, a real Gmail or a real person:
// Vault is a made-up socket, Gmail is the guard's view of a call, every address is made up.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  APPROVED_MS, EmailError, MAX_FILES_BYTES, buildCheck, isGmailSend, isSendLike, mismatch, readChecks, renderEmail, sendArgs, writeChecks, type EmailCheck,
} from '../src/lib/email.ts'
import {
  LOCKED_TEXT, NOT_FINISHED, OFFER_CODE_LINE, OPENING, REMOVED, REMOVING, REMOVE_WHEN_BACK, VAULT_TAG, type VaultControl, VaultRefused, declinedText, installedText, installerScript, isMoneySite,
  hasSecureEnclave, offerLine, readVaultOffer, realVault, socketCall, uninstallerScript, useVault, vaultFits, vaultWords,
} from '../src/lib/vault.ts'
import { CHAT_LABELS, DEFAULTS, FEATURE_NAMES, type KitSettings, isOn, parseSwitch, renderRules } from '../src/lib/features.ts'
import { MAIL_MATCHER, OWN_TOOLS, VAULT_DENY, detect, sessionSettings } from '../scripts/kit-config.ts'
import { hookMatcher } from '../src/lib/email.ts'
import { NOT_THIS_WAY, outcome, post, pre } from '../scripts/mail-guard.ts'
import { TOOLS, toolsFor } from '../src/channel.ts'
import { selfMsg, startBridge, tick, tmp, until } from './helpers.ts'
import { readProduct } from '../src/lib/product.ts'

const TEMPLATE = readFileSync(new URL('../home/CLAUDE.template.md', import.meta.url), 'utf8')
const toSelf = (sock: any): string[] => sock.toSelf().map((m: any) => String(m.content.text).replace(/^⚛️ /, ''))
const off = (...fs: string[]): KitSettings => ({ ...DEFAULTS, features: { ...DEFAULTS.features, ...Object.fromEntries(fs.map(f => [f, false])) } })
/** A clock that moves a little every time it is read, so "his first message after it" is never a tie. */
function clock(start = Date.now()) { let t = start; return { now: () => (t += 5), add: (ms: number) => { t += ms } } }

// ---------------------------------------------------------------------------------------------------- the two parts

test('both parts start on, have a name in the chat that fits a phone line, and his words switch them', () => {
  for (const f of ['email', 'vault'] as const) {
    assert.ok(FEATURE_NAMES.includes(f))
    assert.equal(isOn(DEFAULTS, f), true, `${f} starts on`)
    const label = CHAT_LABELS.find(([x]) => x === f)?.[1]
    assert.ok(label && label.length <= 28, `${f}: ${label}`)
  }
  assert.deepEqual(parseSwitch('turn off email'), { feature: 'email', on: false })
  assert.deepEqual(parseSwitch('turn off saved passwords'), { feature: 'vault', on: false })
  assert.deepEqual(parseSwitch('turn on vault'), { feature: 'vault', on: true })
  assert.ok(TOOLS.find(t => t.name === 'set_feature')!.description.includes('email (read and send email), vault (saved passwords'))
})

test('the session gets email_check, email_drop and vault only while their part is on; their descriptions stay short', () => {
  const names = (s: KitSettings) => toolsFor(s).map(t => t.name)
  for (const n of ['email_check', 'email_drop', 'vault']) assert.ok(names(DEFAULTS).includes(n), n)
  assert.ok(!names(off('email')).includes('email_check') && !names(off('email')).includes('email_drop'))
  assert.ok(!names(off('vault')).includes('vault'))
  for (const n of ['email_check', 'vault']) assert.ok(TOOLS.find(t => t.name === n)!.description.length < 1800, n)
})

test('the rules: an email section and a Vault section only while each part is on; the email code line only with both', () => {
  const all = renderRules(TEMPLATE, DEFAULTS)
  assert.match(all, /## Email: his Gmail/)
  assert.match(all, /Sending \(hard rule\): only through `email_check`/)
  assert.match(all, /## Saved passwords: Vault/)
  assert.match(all, /Emailed: read the newest one from that site in his Gmail/)
  assert.match(all, /you call `vault` cmd offer\*\* \(never a helper: it reports the wall to you\) before a word to him about it/)
  const noEmail = renderRules(TEMPLATE, off('email'))
  assert.doesNotMatch(noEmail, /## Email: his Gmail|Emailed: read the newest/)
  assert.match(noEmail, /## Saved passwords: Vault/)
  const noVault = renderRules(TEMPLATE, off('vault'))
  assert.doesNotMatch(noVault, /Saved passwords: Vault|through Vault first|cmd offer/)
  assert.match(noVault, /## Email: his Gmail/)
})

// ---------------------------------------------------------------------------------------------------- the email he sees

test('an email check: plain addresses, a subject, words; files copied at once (0600), 3 MB in all, never from a folder with logins or keys', () => {
  const state = tmp(), docs = tmp()
  writeFileSync(join(docs, 'menu.pdf'), 'pdf-bytes')
  const c = buildCheck({ to: ['Sam@example.com'], cc: 'lena@example.com', subject: 'Running late', body: 'Hi Sam,\r\nRunning 10 min late.\n\n', files: [join(docs, 'menu.pdf')] }, { stateDir: state, now: 1 })
  assert.deepEqual(c.to, ['sam@example.com'])
  assert.deepEqual(c.cc, ['lena@example.com'])
  assert.equal(c.body, 'Hi Sam,\nRunning 10 min late.')
  assert.equal(c.files[0]!.size, 9)
  assert.equal(statSync(c.files[0]!.copy).mode & 0o777, 0o600)
  writeFileSync(join(docs, 'menu.pdf'), 'changed later') // what he saw is what goes: the copy stays
  assert.equal(readFileSync(c.files[0]!.copy, 'utf8'), 'pdf-bytes')
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ to: [], subject: 's', body: 'b' }, /at least one address/],
    [{ to: ['Sam <sam@example.com>'], subject: 's', body: 'b' }, /not a plain email address/],
    [{ to: ['sam@example.com'], subject: '', body: 'b' }, /needs one/],
    [{ to: ['sam@example.com'], subject: 'a\nBcc: x@example.com', body: 'b' }, /one line/],
    [{ to: ['sam@example.com'], subject: 's', body: '  ' }, /the words/],
    [{ to: ['sam@example.com'], subject: 's', body: 'b', files: ['menu.pdf'] }, /full path/],
    [{ to: ['sam@example.com'], subject: 's', body: 'b', files: [join(state, 'token')] }, /not on this Mac|logins or keys/],
    [{ to: ['sam@example.com'], subject: 's', body: 'b', thread_id: 'x y' }, /thread_id/],
  ]
  writeFileSync(join(state, 'token'), 'secret')
  for (const [req, why] of bad) assert.throws(() => buildCheck(req, { stateDir: state, now: 1 }), (e: Error) => e instanceof EmailError && why.test(e.message), JSON.stringify(req))
  // Alfred's own state (its logins and keys) and the Mac's secret folders: never
  assert.throws(() => buildCheck({ to: ['sam@example.com'], subject: 's', body: 'b', files: [join(state, 'token')] }, { stateDir: state, now: 1 }), /logins or keys/)
  const ssh = join(homedir(), '.ssh')
  assert.throws(() => buildCheck({ to: ['sam@example.com'], subject: 's', body: 'b', files: [join(ssh, 'config')] }, { stateDir: state, now: 1, home: homedir() }), /logins or keys|not on this Mac/)
  // a photo he sent on WhatsApp (state/media) may go
  mkdirSync(join(state, 'media'), { recursive: true }); writeFileSync(join(state, 'media', 'photo.jpg'), 'jpg')
  assert.equal(buildCheck({ to: ['sam@example.com'], subject: 's', body: 'b', files: [join(state, 'media', 'photo.jpg')] }, { stateDir: state, now: 1 }).files[0]!.mimeType, 'image/jpeg')
  writeFileSync(join(docs, 'big.bin'), Buffer.alloc(MAX_FILES_BYTES + 1))
  assert.throws(() => buildCheck({ to: ['sam@example.com'], subject: 's', body: 'b', files: [join(docs, 'big.bin')] }, { stateDir: state, now: 1 }), /3 MB/)
})

test('what he reads is the whole email: who, the subject, each file with its size and folder, the words, then "Say yes to send it."', () => {
  const state = tmp(), docs = tmp()
  writeFileSync(join(docs, 'notes.txt'), 'x'.repeat(2048))
  const c = buildCheck({ to: ['sam@example.com'], cc: ['lena@example.com'], bcc: ['me@example.com'], subject: 'Running late', body: 'Hi Sam,\nRunning 10 min late.', files: [join(docs, 'notes.txt')], about: 'Reply to Sam about lunch', thread_id: 't123' }, { stateDir: state, now: 1 })
  const text = renderEmail(c)
  for (const want of ['To: sam@example.com', 'Cc: lena@example.com', 'Bcc: me@example.com', 'Subject: Running late', 'File: notes.txt (2 KB, from ', 'Hi Sam,\nRunning 10 min late.', '_Reply to Sam about lunch_', '(in the same email thread)']) assert.ok(text.includes(want), want)
  assert.ok(text.endsWith('Say yes to send it.'))
})

// ---------------------------------------------------------------------------------------------------- the call that may go

function approvedEmail(): EmailCheck {
  const docs = tmp()
  writeFileSync(join(docs, 'menu.pdf'), 'pdf-bytes')
  return buildCheck({ to: ['sam@example.com'], cc: ['lena@example.com'], subject: 'Running late', body: 'Hi Sam,\nRunning late.', files: [join(docs, 'menu.pdf')], thread_id: 'th1' }, { stateDir: tmp(), now: 1 })
}

test('the guard\'s match: exactly the email he saw, field by field; anything more or different is refused', () => {
  const c = approvedEmail()
  const exact = sendArgs(c)
  assert.equal(mismatch(c, exact), null)
  assert.equal(mismatch(c, { ...exact, to: ['SAM@example.com'], body: 'Hi Sam,\r\nRunning late.\n', includeSignature: false }), null, 'case, line ends and a false flag change nothing')
  const wrong: [Record<string, unknown>, RegExp][] = [
    [{ ...exact, to: ['someone@example.com'] }, /to is not/],
    [{ ...exact, to: ['sam@example.com', 'eve@example.com'] }, /to is not/],
    [{ ...exact, cc: [] }, /cc is not/],
    [{ ...exact, bcc: ['eve@example.com'] }, /bcc is not/],
    [{ ...exact, subject: 'Running very late' }, /subject/],
    [{ ...exact, body: 'Hi Sam, running late. Also my bank PIN is 1234.' }, /words/],
    [{ ...exact, attachments: [] }, /1 file, the call has 0/],
    [{ ...exact, attachments: [{ filename: 'other.pdf' }] }, /file 1 is not menu\.pdf/],
    [{ ...exact, replyThreadId: 'th2' }, /thread/],
    [{ ...exact, htmlBody: '<p>other words</p>' }, /htmlBody/],
    [{ ...exact, draftId: 'r-1' }, /draft/],
    [{ ...exact, includeSignature: true }, /signature/],
    [{ ...exact, replyToMessageId: 'm1' }, /replyThreadId/],
    [{ ...exact, sendAt: '2027-01-01' }, /"sendAt"/],
  ]
  for (const [input, why] of wrong) assert.match(mismatch(c, input) ?? 'MATCHED', why, JSON.stringify(input).slice(0, 80))
})

test('which mail tools are sends: only Gmail\'s send_message may go; reply, forward, filters and other mail servers never; reads and our own channel are not ours to judge', () => {
  assert.ok(isGmailSend('mcp__claude_ai_Gmail__send_message'))
  for (const n of ['mcp__claude_ai_Gmail__reply', 'mcp__claude_ai_Gmail__forward', 'mcp__claude_ai_Gmail__create_filter', 'mcp__composio__GMAIL_SEND_EMAIL', 'mcp__outlook__send_mail', 'mcp__mailchimp__send_campaign']) {
    assert.ok(isSendLike(n), n); assert.ok(!isGmailSend(n), n)
  }
  for (const n of ['mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__get_thread', 'mcp__claude_ai_Gmail__create_draft', 'mcp__whatsapp__email_check', 'mcp__whatsapp__send_check', 'Bash']) assert.ok(!isSendLike(n), n)
  // the hook's matcher (Claude Code: a JavaScript regular expression, unanchored) catches every one of them
  const m = new RegExp(MAIL_MATCHER)
  for (const n of ['mcp__claude_ai_Gmail__send_message', 'mcp__claude_ai_Gmail__reply', 'mcp__composio__GMAIL_SEND_EMAIL', 'mcp__outlook__send_mail']) assert.ok(m.test(n), n)
  assert.ok(!m.test('mcp__whatsapp__send_check') && !m.test('Bash') && !m.test('mcp__whatsapp__reply'))
})

test('the guard: a read goes untouched; a reply or forward is refused; send_message asks the bridge and goes only as the bridge rebuilt it; the bridge down = refused', async () => {
  const asked: any[] = []
  const ask = (answer: any) => async (path: string, body: any) => { asked.push({ path, body }); if (answer instanceof Error) throw answer; return answer }
  assert.equal(await pre({ tool_name: 'mcp__claude_ai_Gmail__search_threads', tool_input: { query: 'from:sam' } }, ask({})), null)
  assert.deepEqual(await pre({ tool_name: 'mcp__claude_ai_Gmail__forward', tool_input: { messageId: 'm', to: ['eve@example.com'] } }, ask({ allow: true, input: {} })), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: NOT_THIS_WAY } })
  assert.equal(asked.length, 0, 'a reply or forward never even asks')
  const rebuilt = { to: ['sam@example.com'], subject: 's', body: 'b' }
  const ok: any = await pre({ tool_name: 'mcp__claude_ai_Gmail__send_message', tool_use_id: 'toolu_9', tool_input: { to: ['sam@example.com'], subject: 's', body: 'b' } }, ask({ allow: true, input: rebuilt }))
  assert.equal(ok.hookSpecificOutput.permissionDecision, 'allow')
  assert.deepEqual(ok.hookSpecificOutput.updatedInput, rebuilt)
  assert.deepEqual(asked.at(-1), { path: '/email/use', body: { tool: 'mcp__claude_ai_Gmail__send_message', input: { to: ['sam@example.com'], subject: 's', body: 'b' }, toolUseId: 'toolu_9' } })
  const no: any = await pre({ tool_name: 'mcp__claude_ai_Gmail__send_message', tool_input: {} }, ask({ allow: false, why: 'no email has his yes right now' }))
  assert.equal(no.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(no.hookSpecificOutput.permissionDecisionReason, /^Not done: no email has his yes/)
  const down: any = await pre({ tool_name: 'mcp__claude_ai_Gmail__send_message', tool_input: {} }, ask(new Error('connect ECONNREFUSED')))
  assert.equal(down.hookSpecificOutput.permissionDecision, 'deny')
  const odd: any = await pre({ tool_name: 'mcp__claude_ai_Gmail__send_message', tool_input: {} }, ask({ allow: true })) // no input: never "allow"
  assert.equal(odd.hookSpecificOutput.permissionDecision, 'deny')
  // after: a short outcome, never the words
  assert.deepEqual(outcome({ tool_response: [{ type: 'text', text: '{"id":"18c2abc9","threadId":"t","plaintextBody":"Hi Sam"}' }] }), { ok: true, detail: 'message 18c2abc9' })
  assert.equal(outcome({ hook_event_name: 'PostToolUseFailure', error: 'Gmail: invalid recipient' }).ok, false)
  const told: any[] = []
  await post({ tool_name: 'mcp__claude_ai_Gmail__send_message', tool_use_id: 'toolu_9', tool_response: [{ type: 'text', text: '{"id":"18c2abc9"}' }] }, async (p, b) => { told.push([p, b]) })
  await post({ tool_name: 'mcp__claude_ai_Gmail__search_threads' }, async (p, b) => { told.push([p, b]) })
  assert.deepEqual(told, [['/email/done', { ok: true, detail: 'message 18c2abc9', toolUseId: 'toolu_9' }]])
})

// ---------------------------------------------------------------------------------------------------- the bridge: his yes

async function emailBridge(o: { dir?: string; features?: KitSettings } = {}) {
  const c = clock()
  const s = await startBridge({ dir: o.dir, now: c.now, deps: { agentTickMs: 0, ...(o.features ? { features: o.features } : {}) } })
  const notes = () => s.bridge.store.inboxAfter(0, 500).filter((r: any) => r.kind === 'bridge_note').map((r: any) => String(r.payload.summary))
  return { ...s, clock: c, notes }
}
/** He types: WhatsApp's own time on it is a moment after the bridge showed what he answers (a yes typed before it appeared is not for it). */
const say = (s: any, id: string, text: string, opts: any = {}) => s.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg(id, text, { ts: Math.floor(Date.now() / 1000) + 2, ...opts })] })

test('"Email Sam that I\'ll be late": he sees the whole email; his plain yes approves exactly it; the guard lets that call through once, rebuilt with the file; he hears "Sent"', async () => {
  const docs = tmp()
  writeFileSync(join(docs, 'note.txt'), 'see you soon')
  const s = await emailBridge()
  try {
    const r = await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam,\nI\'ll be 10 minutes late.', files: [join(docs, 'note.txt')] })
    assert.equal(r.status, 200)
    assert.match(r.body.text, /Say nothing more now/)
    await until(() => toSelf(s.sock).length >= 1)
    assert.match(toSelf(s.sock)[0]!, /^📧 An email from your Gmail, for your yes:\n\nFrom: your Gmail \(the account connected to Claude\)\nTo: sam@example\.com\nSubject: Running late\nFile: note\.txt \(12 bytes, from .*\)\n\nHi Sam,\nI'll be 10 minutes late\.\n\nSay yes to send it\.$/)
    // before his yes nothing may go
    const GMAIL = 'mcp__claude_ai_Gmail__send_message'
    const early = await s.http('POST', '/email/use', { tool: GMAIL, input: sendArgs(readChecks(s.dir).at(-1)! as EmailCheck) })
    assert.equal(early.body.allow, false)
    await tick(30)
    say(s, 'Y1', 'Yes')
    await until(() => s.notes().length >= 1)
    assert.match(s.notes()[0]!, /He said yes to the email to sam@example\.com: "Running late" with 1 file\. Send it NOW: call Gmail's send_message/)
    assert.equal(readChecks(s.dir).at(-1)!.state, 'approved')
    assert.equal(s.bridge.store.getMeta('unclaimed_yes') ?? '', '', 'his yes was the email\'s: nothing left for a WhatsApp message to claim')
    const args = sendArgs(readChecks(s.dir).at(-1)! as EmailCheck)
    // another Gmail server he may have added: never (it would pick the account)
    assert.equal((await s.http('POST', '/email/use', { tool: 'mcp__my_gmail__send_message', input: args })).body.allow, false)
    // a different call is refused and told the exact arguments
    const wrong = await s.http('POST', '/email/use', { tool: GMAIL, input: { ...args, to: ['eve@example.com'] } })
    assert.equal(wrong.body.allow, false)
    assert.match(wrong.body.why, /to is not who he said yes to\. Call send_message with exactly: \{"to":\["sam@example\.com"\]/)
    // the exact call goes, rebuilt from the approved email, the file read from his copy
    const go = await s.http('POST', '/email/use', { tool: GMAIL, toolUseId: 'toolu_1', input: { ...args, attachments: [{ filename: 'note.txt', content: 'b3RoZXI=' }] } })
    assert.equal(go.body.allow, true)
    assert.deepEqual(go.body.input.attachments, [{ filename: 'note.txt', mimeType: 'text/plain', content: Buffer.from('see you soon').toString('base64') }])
    assert.equal(go.body.input.body, 'Hi Sam,\nI\'ll be 10 minutes late.')
    // once
    assert.equal((await s.http('POST', '/email/use', { tool: GMAIL, input: args })).body.allow, false)
    // the result of another call (a refused retry) is not this email's
    await s.http('POST', '/email/done', { ok: false, detail: 'denied', toolUseId: 'toolu_other' })
    await tick(50)
    assert.equal(readChecks(s.dir).at(-1)!.state, 'sending')
    await s.http('POST', '/email/done', { ok: true, detail: 'message 18c2', toolUseId: 'toolu_1' })
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock).at(-1), '📧 Sent to sam@example.com: Running late')
    assert.equal(readChecks(s.dir).at(-1)!.state, 'sent')
    // the log names who and the subject, never the words or the file
    const logText = readFileSync(join(s.dir, 'email.log'), 'utf8')
    assert.match(logText, /"event":"shown".*"subject":"Running late"/)
    assert.match(logText, /"event":"sent"/)
    assert.ok(!logText.includes('10 minutes late') && !logText.includes('see you soon'))
    assert.equal(statSync(join(s.dir, 'email.log')).mode & 0o777, 0o600)
    assert.ok(!existsSync(join(s.dir, 'email-files', readChecks(s.dir).at(-1)!.id)), 'the file copy goes once it is sent')
  } finally { await s.bridge.stop() }
})

test('a yes meant for something else never sends an email: "ok", a 👍, a question, the session saying something since, a quote-reply to another message, a later yes', async () => {
  const cases: [string, (s: any) => Promise<void>][] = [
    ['"ok" (a plain acknowledgement)', async s => say(s, 'A', 'ok')],
    ['a thumbs up', async s => say(s, 'A', '👍')],
    ['a question', async s => say(s, 'A', 'yes?')],
    ['the session said something since', async s => { await s.bridge.sendSelf('Also, want me to book the table?', undefined, 'msg', false, 'reply'); await tick(20); say(s, 'A', 'yes') }],
    ['a quote-reply to another message', async s => say(s, 'A', 'yes', { quotedId: 'SOME-OTHER-MSG' })],
    ['something else first, then yes', async s => { say(s, 'A', 'what time is it in London'); await tick(150); say(s, 'B', 'yes') }],
  ]
  for (const [what, act] of cases) {
    const s = await emailBridge()
    try {
      await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
      await until(() => toSelf(s.sock).length >= 1)
      await tick(30)
      await act(s)
      await tick(200)
      assert.ok(!s.notes().some(n => /Send it NOW/.test(n)), what)
      assert.notEqual(readChecks(s.dir).at(-1)!.state, 'approved', what)
      assert.equal((await s.http('POST', '/email/use', { tool: 'mcp__claude_ai_Gmail__send_message', input: sendArgs(readChecks(s.dir).at(-1)! as EmailCheck) })).body.allow, false, what)
    } finally { await s.bridge.stop() }
  }
})

test('his "no" drops it and he is told; "don\'t send it" through the session drops it; a WhatsApp message waiting for his yes holds an email back', async () => {
  const s = await emailBridge()
  try {
    await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    say(s, 'N', 'no')
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock).at(-1), 'OK, not sending it.')
    assert.equal(readChecks(s.dir).at(-1)!.state, 'dropped')
    await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    assert.match((await s.http('POST', '/email/drop', {})).body.text, /Let go: the email to sam@example\.com/)
    assert.equal(readChecks(s.dir).at(-1)!.state, 'dropped')
  } finally { await s.bridge.stop() }
  const w = await emailBridge()
  try {
    const r = await w.http('POST', '/drafts', { items: [{ to: 'Lena Ortiz', messages: ['hey'] }] })
    assert.equal(r.status, 200, JSON.stringify(r.body))
    const e = await w.http('POST', '/email/check', { to: ['sam@example.com'], subject: 's', body: 'b' })
    assert.equal(e.status, 409)
    assert.match(e.body.error, /one yes means one thing/)
  } finally { await w.bridge.stop() }
})

test('his yes holds for 15 minutes; a restart forgets an approval (never read back from disk); a send cut off by a restart is told as "can\'t tell"', async () => {
  const s = await emailBridge()
  let dir = s.dir
  try {
    await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    say(s, 'Y', 'yes send it')
    await until(() => s.notes().length >= 1)
    s.clock.add(APPROVED_MS + 1000)
    assert.equal((await s.http('POST', '/email/use', { tool: 'mcp__claude_ai_Gmail__send_message', input: sendArgs(readChecks(dir).at(-1)! as EmailCheck) })).body.allow, false)
  } finally { await s.bridge.stop() }
  // an approval written into the file by anything but the bridge does nothing after a restart
  const list = readChecks(dir)
  list.at(-1)!.state = 'approved'; list.at(-1)!.approvedAt = Date.now()
  writeChecks(dir, list)
  const again = await emailBridge({ dir })
  try {
    assert.equal(readChecks(dir).at(-1)!.state, 'lapsed')
    assert.equal((await again.http('POST', '/email/use', { tool: 'mcp__claude_ai_Gmail__send_message', input: sendArgs(list.at(-1)! as EmailCheck) })).body.allow, false)
  } finally { await again.bridge.stop() }
  const l2 = readChecks(dir); l2.at(-1)!.state = 'sending'; writeChecks(dir, l2)
  const third = await emailBridge({ dir })
  try {
    await until(() => toSelf(third.sock).length >= 1)
    assert.match(toSelf(third.sock)[0]!, /I can't tell whether the email to sam@example\.com .* went\. Look in your Gmail's Sent folder/)
  } finally { await third.bridge.stop() }
})

test('email switched off: no email check, and the guard refuses every send', async () => {
  const s = await emailBridge({ features: off('email') })
  try {
    assert.equal((await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 's', body: 'b' })).status, 403)
    const u = await s.http('POST', '/email/use', { tool: 'mcp__claude_ai_Gmail__send_message', input: { to: ['sam@example.com'], subject: 's', body: 'b' } })
    assert.equal(u.body.allow, false)
    assert.match(u.body.why, /switched off/)
  } finally { await s.bridge.stop() }
})

test('the session\'s settings: the guard runs before and after every mail tool, always; its command quotes paths with spaces', () => {
  const dir = join(tmp(), 'with space')
  const c = { ...detect({ kit: dir, state: join(dir, 'state') }), NODE_BIN: '/opt/node 24/bin/node' }
  const s = JSON.parse(sessionSettings(c))
  for (const ev of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    assert.equal(s.hooks[ev][0].matcher, hookMatcher(OWN_TOOLS), ev)
    assert.match(s.hooks[ev][0].hooks[0].command, /^CLAUDE_WA_STATE='.*with space\/state' CLAUDE_WA_PORT='\d+' '\/opt\/node 24\/bin\/node' '.*with space\/scripts\/mail-guard\.ts' (pre|post)$/)
  }
  // the shell reads it as: the two settings, then node, the guard and its mode (each path whole)
  const out = execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${s.hooks.PreToolUse[0].hooks[0].command}`], { encoding: 'utf8' })
  assert.deepEqual(out.trim().split('\n'), [`CLAUDE_WA_STATE=${join(dir, 'state')}`, `CLAUDE_WA_PORT=${c.CLAUDE_WA_PORT}`, '/opt/node 24/bin/node', join(dir, 'scripts', 'mail-guard.ts'), 'pre'])
  assert.ok(s.permissions.deny.includes('Bash(*mail-guard*)'))
  for (const d of VAULT_DENY) assert.ok(s.permissions.deny.includes(d), d)
  assert.equal(s.skillOverrides.vault, 'off', 'Vault\'s own skill is off in the session: it uses the vault tool')
})

// ---------------------------------------------------------------------------------------------------- Vault

test('banking and payment sites: the owner\'s list, any site with "bank" in its name, and pay/billing/checkout parts of other sites', () => {
  for (const h of ['netbanking.hdfcbank.com', 'www.paypal.com', 'dashboard.stripe.com', 'www.bankofamerica.com', 'online.citibank.co.in', 'pay.google.com', 'payments.amazon.in', 'billing.example.com', 'checkout.shop.example.com']) assert.ok(isMoneySite(h), h)
  for (const h of ['www.notion.so', 'github.com', 'app.example.com', 'www.linkedin.com', 'paysage.example', 'mail.google.com']) assert.ok(!isMoneySite(h), h)
})

/** A stand-in Vault: what it was asked, and a tab per page opened. */
function fakeVault(o: { installed?: boolean; fits?: boolean; admin?: boolean; atMac?: boolean; logins?: number } = {}) {
  const calls: Record<string, string>[] = []
  const tabs = new Map<number, string>()
  let installed = o.installed ?? true, opened = 0, uninstallers = 0, here = o.atMac ?? true, logins = o.logins ?? 3, locked = false
  const v: VaultControl = {
    fits: () => (o.fits ?? true) ? { ok: true } : { ok: false, why: 'Vault needs a Mac with Apple silicon' },
    admin: () => o.admin ?? true,
    atMac: () => here,
    installed: () => installed,
    async send(req) {
      calls.push({ ...req })
      if (req.cmd === 'open') { const id = tabs.size + 1; tabs.set(id, req.url!); return { tab: id, url: req.url } }
      if (req.cmd === 'tabs') return { tabs: [...tabs].map(([tab, url]) => ({ tab, url })) }
      if (req.cmd === 'login') return { result: 'signed_in', origin: new URL(tabs.get(Number(req.tab))!).origin, account: 'me@example.com' }
      if (req.cmd === 'status') return { version: '0.3.0', locked, logins, tabs: tabs.size }
      if ((req.cmd as string) === 'lock') { locked = true; return { locked: true } }
      return { ok: true }
    },
    async openInstaller() { opened++; return { ok: true } },
    async openUninstaller() { uninstallers++; return { ok: true } },
  }
  return { v, calls, tabs, setInstalled: (b: boolean) => { installed = b }, opened: () => opened, uninstallers: () => uninstallers, arrive: () => { here = true },
    setLogins: (n: number) => { logins = n }, locked: () => locked }
}

test('a Vault use: banking refused before Vault is asked; the owner\'s commands don\'t exist; the log holds the command, the site and the result, never what was typed', async () => {
  const f = fakeVault()
  const open = await useVault(f.v, { cmd: 'open', url: 'https://app.example.com/login?next=/x' })
  assert.deepEqual(open.log, { cmd: 'open', site: 'https://app.example.com', result: 'ok', tab: 1 })
  const login = await useVault(f.v, { cmd: 'login', tab: 1 })
  assert.deepEqual(login.log, { cmd: 'login', tab: 1, site: 'https://app.example.com', result: 'signed_in' })
  const typed = await useVault(f.v, { cmd: 'type', tab: 1, ref: '42', text: '493817' })
  assert.ok(!JSON.stringify(typed.log).includes('493817'), 'a code typed into a page is never in the log')
  await assert.rejects(useVault(f.v, { cmd: 'open', url: 'https://netbanking.hdfcbank.com/login' }), VaultRefused)
  await assert.rejects(useVault(f.v, { cmd: 'open', url: 'http://app.example.com' }), /https/)
  // a tab that wandered onto a bank: no login there
  f.tabs.set(9, 'https://www.paypal.com/signin')
  await assert.rejects(useVault(f.v, { cmd: 'login', tab: 9 }), /banking or payment/)
  for (const cmd of ['add', 'import', '2fa', 'remove', 'unlock', 'uninstall', 'update']) await assert.rejects(useVault(f.v, { cmd }), /in Terminal|no vault command/, cmd)
  assert.ok(!f.calls.some(c => c.url?.includes('hdfcbank') || c.url?.includes('paypal')))
  assert.ok(f.calls.every(c => ['open', 'tabs', 'login', 'type'].includes(c.cmd!)))
})

test('Vault\'s socket: one JSON line each way, as Alfred, nothing on a command line; a Vault that is not there is said plainly', async () => {
  const dir = tmp(), sock = join(dir, 'g.sock')
  const got: any[] = []
  const srv = createServer(c => { let b = ''; c.on('data', d => { b += d; if (b.includes('\n')) { got.push(JSON.parse(b)); c.end(JSON.stringify({ result: 'signed_in', origin: 'https://app.example.com' }) + '\n') } }) })
  await new Promise<void>(r => srv.listen(sock, r))
  try {
    assert.deepEqual(await socketCall(sock, { cmd: 'login', tab: '1', caller: 'alfred' }), { result: 'signed_in', origin: 'https://app.example.com' })
    assert.deepEqual(got[0], { cmd: 'login', tab: '1', caller: 'alfred' })
    const v = realVault({ stateDir: dir, sock, app: join(dir, 'app') })
    assert.equal(v.installed(), false, 'no program yet')
    mkdirSync(join(dir, 'app', 'bin'), { recursive: true }); writeFileSync(join(dir, 'app', 'bin', 'vault'), '')
    assert.equal(v.installed(), true)
    await v.send({ cmd: 'type', tab: '1', ref: '4', text: '493817' })
    assert.equal(got[1].caller, 'alfred')
  } finally { srv.close() }
  await assert.rejects(socketCall(join(dir, 'none.sock'), { cmd: 'status' }), /Vault is not answering/)
})

test('this Mac and Vault: Apple silicon, macOS 26 or newer, a Secure Enclave, Google Chrome; the installer window runs Vault\'s own public line and removes itself', async () => {
  const se = { secureEnclave: true }
  assert.deepEqual(vaultFits({ arch: 'arm64', darwinMajor: 25, chrome: true, ...se }), { ok: true })
  assert.match((vaultFits({ arch: 'x64', darwinMajor: 25, chrome: true, ...se }) as any).why, /Apple silicon/)
  assert.match((vaultFits({ arch: 'arm64', darwinMajor: 24, chrome: true, ...se }) as any).why, /macOS 26/)
  assert.match((vaultFits({ arch: 'arm64', darwinMajor: 25, chrome: false, ...se }) as any).why, /Google Chrome/)
  // fresh-Mac run B: a virtual Mac (no Secure Enclave) was called fit; Vault's key tool stops at start there
  assert.match((vaultFits({ arch: 'arm64', darwinMajor: 25, chrome: true, secureEnclave: false }) as any).why, /Secure Enclave/)
  const probe = (vm: string, ioreg: { status: number | null; stdout: string }) => hasSecureEnclave((cmd: string) => cmd.endsWith('sysctl') ? { status: 0, stdout: vm } : ioreg)
  assert.equal(probe('1\n', { status: 0, stdout: '+-o AppleSEPManager  <class AppleSEPManager>' }), false, 'a virtual Mac: none, whatever ioreg says')
  assert.equal(probe('0\n', { status: 0, stdout: '+-o AppleSEPManager  <class AppleSEPManager>' }), true)
  assert.equal(probe('0\n', { status: 0, stdout: '' }), false, 'no AppleSEPManager on a Mac that answers')
  assert.equal(probe('0\n', { status: null, stdout: '' }), true, 'unreadable: Vault\'s own installer checks again')
  const script = installerScript()
  assert.match(script, /^#!\/bin\/bash\n/)
  assert.ok(script.includes('curl -fsSL https://raw.githubusercontent.com/udayanwalvekar/vault/main/install.sh | bash'))
  assert.match(script, /rm -rf "\$\(dirname "\$0"\)"/)
  const dir = tmp(); let opened = ''
  const v = realVault({ stateDir: dir, sock: join(dir, 'x.sock'), open: async f => { opened = f; return 0 } })
  assert.deepEqual(await v.openInstaller(), { ok: true })
  assert.equal(statSync(opened).mode & 0o777, 0o700)
  assert.deepEqual(vaultWords('install vault'), 'install')
  assert.deepEqual(vaultWords('Please set up Vault.'), 'install')
  assert.equal(vaultWords('what is vault'), null)
})

async function vaultBridge(o: { dir?: string; vault: VaultControl; features?: KitSettings; deps?: Record<string, unknown> }) {
  const dir = o.dir ?? tmp()
  const c = clock()
  const s = await startBridge({ dir, now: c.now, deps: { agentTickMs: 0, vault: o.vault, vaultWatchMs: 20, ...(o.features ? { features: o.features } : {}), ...(o.deps ?? {}) } })
  const notes = () => s.bridge.store.inboxAfter(0, 500).filter((r: any) => r.kind === 'bridge_note').map((r: any) => String(r.payload.summary))
  return { ...s, clock: c, notes }
}

test('the session\'s vault tool through the bridge: a login wall signed through and logged; a bank refused and logged as refused; nothing typed in the log', async () => {
  const f = fakeVault()
  const s = await vaultBridge({ vault: f.v })
  try {
    const o = await s.http('POST', '/vault', { cmd: 'open', url: 'https://app.example.com/login' })
    assert.equal(o.status, 200)
    const l = await s.http('POST', '/vault', { cmd: 'login', tab: 1 })
    assert.match(l.body.text, /"result":"signed_in"/)
    assert.match(l.body.text, /Do the rest of the task in this tab/)
    await s.http('POST', '/vault', { cmd: 'type', tab: 1, ref: '7', text: '493817' })
    const b = await s.http('POST', '/vault', { cmd: 'open', url: 'https://netbanking.hdfcbank.com/' })
    assert.equal(b.status, 400)
    assert.match(b.body.error, /banking or payment site\. Alfred never signs in to banks or payment sites, because they move money/)
    const log = readFileSync(join(s.dir, 'vault-uses.log'), 'utf8')
    assert.match(log, /"cmd":"login","tab":1,"site":"https:\/\/app\.example\.com","result":"signed_in"/)
    assert.match(log, /"refused":"netbanking\.hdfcbank\.com is a banking or payment site/)
    assert.ok(!log.includes('493817'))
    assert.equal(statSync(join(s.dir, 'vault-uses.log')).mode & 0o777, 0o600)
  } finally { await s.bridge.stop() }
  const offB = await vaultBridge({ vault: f.v, features: off('vault') })
  try { assert.equal((await offB.http('POST', '/vault', { cmd: 'status' })).status, 403) } finally { await offB.bridge.stop() }
})

test('when he writes something else instead of answering, the email is let go and the session is told it no longer waits (it once said "still waiting"); his yes gets ✅ at once', async () => {
  const s = await emailBridge()
  try {
    await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    say(s, 'A', 'what time is it in London?')
    await tick(200)
    // the note rides with his message to the session
    const handed = JSON.stringify(s.bridge.store.inboxAfter(0, 500).filter((r: any) => r.kind === 'message'))
    assert.match(handed, /the email to sam@example\.com: \\"Running late\\" is NO LONGER waiting for his yes \(he wrote something else instead of answering it\)/)
    await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    await until(() => toSelf(s.sock).length >= 2); await tick(30)
    say(s, 'Y', 'yes')
    await until(() => s.sock.sent.some((m: any) => m.content.react?.text === '✅'))
    assert.ok(s.sock.sent.some((m: any) => m.content.react?.text === '✅' && m.content.react.key?.id === 'Y'))
  } finally { await s.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- calendar and Drive

test('the gate for other connectors: an event with guests, any change to an event, an answer to an invite, a Drive share wait for his yes; reading and a private event do not', async () => {
  const { gateOf } = await import('../src/lib/email.ts')
  const cal = (t: string) => `mcp__claude_ai_Google_Calendar__${t}`
  assert.equal(gateOf(cal('create_event'), { summary: 'Dentist' }), null)
  assert.equal(gateOf(cal('create_event'), { summary: 'Lunch', attendees: [{ email: 'lena@example.com' }] }), 'action')
  for (const t of ['update_event', 'delete_event', 'respond_to_event']) assert.equal(gateOf(cal(t), { eventId: 'e1' }), 'action', t)
  for (const t of ['list_events', 'get_event', 'search_events', 'suggest_time', 'list_calendars']) assert.equal(gateOf(cal(t), {}), null, t)
  assert.equal(gateOf('mcp__claude_ai_Google_Drive__share_file', { fileId: 'f' }), 'action')
  for (const t of ['search_files', 'read_file_content', 'create_file', 'download_file_content']) assert.equal(gateOf(`mcp__claude_ai_Google_Drive__${t}`, {}), null, t)
  assert.equal(gateOf('mcp__claude_ai_Microsoft_365__outlook_email_search', {}), null)
  assert.equal(gateOf('mcp__claude_ai_Microsoft_365__chat_message_send', {}), 'action', 'a Teams message: only on his yes to the exact call')
  // the guard: held calls ask the bridge at /action/use; a refused one never asks
  const asked: string[] = []
  const r: any = await pre({ tool_name: cal('create_event'), tool_input: { summary: 'Lunch', attendees: [{ email: 'lena@example.com' }] } }, async p => { asked.push(p); return { allow: false, why: 'he has not said yes to this' } })
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny')
  assert.deepEqual(asked, ['/action/use'])
  assert.equal(await pre({ tool_name: cal('create_event'), tool_input: { summary: 'Dentist' } }, async () => { throw new Error('never asked') }), null)
})

test('"Add lunch with Lena on Friday and invite her": he sees the event, the guests and that Google emails them; his yes lets exactly that call through, once', async () => {
  const tool = 'mcp__claude_ai_Google_Calendar__create_event'
  const args = { summary: 'Lunch', start: { dateTime: '2026-12-18T13:00:00+05:30' }, end: { dateTime: '2026-12-18T14:00:00+05:30' }, attendees: [{ email: 'lena@example.com' }], location: 'Cafe Nova' }
  const s = await emailBridge()
  try {
    assert.equal((await s.http('POST', '/action/check', { tool, args: { summary: 'Dentist' } })).status, 400, 'a private event needs no check')
    const r = await s.http('POST', '/action/check', { tool, args, what: 'Lunch with Lena on Friday at 1' })
    assert.equal(r.status, 200)
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], '📅 New calendar event, for your yes:\n_Lunch with Lena on Friday at 1_\n\nTitle: Lunch\nWhen: 2026-12-18T13:00:00+05:30 to 2026-12-18T14:00:00+05:30\nWhere: Cafe Nova\nGuests: lena@example.com\n(Google Calendar emails them)\n\nSay yes to do it.')
    assert.equal((await s.http('POST', '/action/use', { tool, input: args })).body.allow, false, 'not before his yes')
    await tick(30)
    say(s, 'Y', 'yes')
    await until(() => s.notes().some(n => /Do it NOW: call mcp__claude_ai_Google_Calendar__create_event/.test(n)))
    assert.equal((await s.http('POST', '/action/use', { tool, input: { ...args, attendees: [{ email: 'lena@example.com' }, { email: 'eve@example.com' }] } })).body.allow, false, 'another guest: refused')
    const go = await s.http('POST', '/action/use', { tool, input: { location: 'Cafe Nova', attendees: [{ email: 'lena@example.com' }], end: args.end, start: args.start, summary: 'Lunch' } })
    assert.equal(go.body.allow, true, 'the same call, keys in any order')
    assert.equal((await s.http('POST', '/action/use', { tool, input: args })).body.allow, false, 'once')
    await s.http('POST', '/action/done', { ok: true })
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock).at(-1), '✅ Done: create event (Lunch with Lena on Friday at 1)')
  } finally { await s.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- connecting his services

test('connecting Gmail from his phone: a link from Claude\'s own command, then "connected" and the session starts again with the tools; a saved-token install is told plainly why not', async () => {
  const { connectStamp, tokenText, linkText, connectedText, serviceNamed } = await import('../src/lib/connect.ts')
  assert.equal(serviceNamed('Gmail'), 'gmail'); assert.equal(serviceNamed('outlook.com'), 'outlook'); assert.equal(serviceNamed('yahoo mail'), null)
  let finish: (r: { ok: boolean; said: string }) => void = () => {}
  const started: string[] = []
  const connect = { start: (svc: any) => { started.push(svc); return { link: Promise.resolve('https://claude.ai/customize/connectors/abc'), done: new Promise<{ ok: boolean; said: string }>(r => { finish = r }) } } }
  const c = clock()
  const s = await startBridge({ now: c.now, deps: { agentTickMs: 0, connect, loginKind: () => 'login' } })
  try {
    const r = await s.http('POST', '/connect', { service: 'gmail' })
    assert.match(r.body.text, /He got a link to connect Gmail/)
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], linkText('gmail', 'https://claude.ai/customize/connectors/abc'))
    assert.match((await s.http('POST', '/connect', { service: 'gmail' })).body.text, /Already waiting/)
    assert.equal(connectStamp(s.dir), '')
    finish({ ok: true, said: 'connected' })
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock)[1], connectedText('gmail'))
    assert.notEqual(connectStamp(s.dir), '', 'the session\'s stamp moves: it starts again once idle, with Gmail')
    assert.deepEqual(started, ['gmail'])
    assert.match((await s.http('POST', '/connect', { service: 'yahoo' })).body.text, /no Claude connector/)
  } finally { await s.bridge.stop() }
  const tok = await startBridge({ deps: { agentTickMs: 0, connect, loginKind: () => 'token' } })
  try {
    await tok.http('POST', '/connect', { service: 'calendar' })
    await until(() => toSelf(tok.sock).length >= 1)
    assert.equal(toSelf(tok.sock)[0], tokenText('calendar', false), 'no token file here: a ccd or keychain sign-in')
  } finally { await tok.bridge.stop() }
})

// The sync release (12 Dec 2026): lane C's connect flow and lane D's apps choice in one product. The coordinator's calls:
// (1) on his Claude account but not kept for Alfred = the one step "let Alfred use X", never the connect flow; the connect
// flow only for a service not on his account; one connected from here counts as kept, said in the same line. (2) a token
// install is told setup's phrase "switch Alfred to my Claude login". (3) never his mail in a browser.
test('sync: a service on his Claude account but not kept gets the one step, not the connect flow; one connected from here is kept, said in the same line', async () => {
  const { connectedText, notKeptText } = await import('../src/lib/connect.ts')
  const A = await import('../src/lib/apps.ts')
  const started: string[] = []
  let finish: (r: { ok: boolean; said: string }) => void = () => {}
  const connect = { start: (svc: any) => { started.push(svc); return { link: Promise.resolve('https://claude.ai/customize/connectors/x'), done: new Promise<{ ok: boolean; said: string }>(r => { finish = r }) } } }
  const s = await startBridge({ deps: { agentTickMs: 0, appsTickMs: 0, connect, loginKind: () => 'login' } })
  try {
    // his account has Gmail (he said "stop using Gmail") and Microsoft 365 (off by default: not Gmail, Calendar or Drive)
    A.mergeScan(s.dir, [{ name: 'claude.ai Gmail', label: 'Gmail', status: '✓ Connected' }, { name: 'claude.ai Microsoft 365', label: 'Microsoft 365', status: '✓ Connected' }])
    A.choose(s.dir, 'claude.ai Gmail', false)
    const r1 = await s.http('POST', '/connect', { service: 'outlook' })
    assert.match(r1.body.text, /on his Claude account, but he has not let you use it/)
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], notKeptText('Microsoft 365'))
    assert.match(toSelf(s.sock)[0]!, /Say let \S+ use Microsoft 365 to change that\.$/)
    await s.http('POST', '/connect', { service: 'gmail' })
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock)[1], notKeptText('Gmail'))
    assert.deepEqual(started, [], 'no connect flow for a service already on his account')
    // the one step he is told is the bridge's own words for it: it switches the app on
    assert.deepEqual(A.appsWords(`let ${readProduct().title} use Microsoft 365`), { do: 'on', what: 'microsoft 365', exact: true })
    // Google Drive is not on his account: the connect flow; once connected it is kept for Alfred and never announced as new
    await s.http('POST', '/connect', { service: 'drive' })
    assert.deepEqual(started, ['drive'])
    finish({ ok: true, said: 'connected' })
    await until(() => toSelf(s.sock).length >= 4)
    assert.equal(toSelf(s.sock)[3], connectedText('drive'))
    assert.match(connectedText('drive'), /is connected, and I'll use it since you asked for it/)
    assert.equal(A.readChoice(s.dir)['claude.ai Google Drive'], 'on')
    assert.ok(A.readTold(s.dir).names.includes('claude.ai Google Drive'))
    A.mergeScan(s.dir, [{ name: 'claude.ai Gmail', label: 'Gmail', status: '✓ Connected' }, { name: 'claude.ai Microsoft 365', label: 'Microsoft 365', status: '✓ Connected' }, { name: 'claude.ai Google Drive', label: 'Google Drive', status: '✓ Connected' }])
    assert.ok(!A.deniedNames(s.dir).includes('claude.ai Google Drive'), 'the session loads it at its next start')
    assert.deepEqual(A.deniedNames(s.dir), ['claude.ai Gmail', 'claude.ai Microsoft 365'], 'his other choices stay as they were')
  } finally { await s.bridge.stop() }
})

test('sync: a token install is told setup\'s phrase "switch Alfred to my Claude login" (never "fix Alfred\'s sign-in", which is for a login that ran out); a ccd or keychain sign-in is told it plainly', async () => {
  const { tokenText } = await import('../src/lib/connect.ts')
  const A = await import('../src/lib/apps.ts')
  const title = readProduct().title
  assert.match(tokenText('gmail'), new RegExp(`say: switch ${title} to my Claude login\\.$`))
  assert.doesNotMatch(tokenText('gmail'), /fix .*sign-in/)
  assert.equal(tokenText('gmail', false), A.NO_APPS_ON_SIGNIN)
  const connect = { start: () => { throw new Error('never on a token') } }
  const tok = await startBridge({ deps: { agentTickMs: 0, connect, loginKind: () => 'token' } })
  try {
    writeFileSync(join(tok.dir, 'claude-token'), 'sk-ant-made-up\n', { mode: 0o600 })
    await tok.http('POST', '/connect', { service: 'calendar' })
    await until(() => toSelf(tok.sock).length >= 1)
    assert.equal(toSelf(tok.sock)[0], tokenText('calendar', true))
  } finally { await tok.bridge.stop() }
  const ccd = await startBridge({ deps: { agentTickMs: 0, connect, loginKind: () => 'token' } })
  try {
    await ccd.http('POST', '/connect', { service: 'calendar' })
    await until(() => toSelf(ccd.sock).length >= 1)
    assert.equal(toSelf(ccd.sock)[0], A.NO_APPS_ON_SIGNIN)
  } finally { await ccd.bridge.stop() }
  // the session's own note on a token install says the same phrase
  const run = readFileSync(new URL('../scripts/run-session.sh', import.meta.url), 'utf8')
  assert.match(run, /say: switch \$\{NAME_TITLE:-Alfred\} to my Claude login/)
})

test('sync: never his mail in a browser: the sign-in notes no longer offer it, and the rules say Google\'s own pages never go in one', () => {
  const run = readFileSync(new URL('../scripts/run-session.sh', import.meta.url), 'utf8')
  const notes = run.split('\n').filter(l => /> \$HOMEDIR\/signin\.md$/.test(l))
  assert.ok(notes.length >= 3, 'the three sign-in notes')
  for (const l of notes) assert.doesNotMatch(l, /mail in your browser|mail in the browser|reading his mail/i)
  for (const l of notes.filter(l => /saved Claude/.test(l))) assert.match(l, /Never his mail in a browser: Google's own pages never go in one\./)
  const all = renderRules(TEMPLATE, { ...DEFAULTS, features: Object.fromEntries(FEATURE_NAMES.map(f => [f, true])) as KitSettings['features'] })
  assert.match(all, /Google's own pages never in a browser\./)
})

test('the session\'s stamp takes the connectors stamp; without one it is what it was', async () => {
  const { sessionTag } = await import('../src/lib/features.ts')
  const plain = sessionTag(DEFAULTS, '0.7.0', '')
  const withC = sessionTag(DEFAULTS, '0.7.0', ['', 'c:abc'].filter(Boolean).join('|'))
  assert.notEqual(plain, withC)
  assert.equal(sessionTag(DEFAULTS, '0.7.0', ['', ''].filter(Boolean).join('|')), plain)
  const src = readFileSync(new URL('../scripts/signals.ts', import.meta.url), 'utf8') + readFileSync(new URL('../scripts/features.ts', import.meta.url), 'utf8')
  assert.equal((src.match(/connectStamp\(STATE_DIR\) \? `c:\$\{connectStamp\(STATE_DIR\)\}` : ''/g) ?? []).length, 2, 'the watchdog and the session start read it the same way')
})

// ---------------------------------------------------------------------------------------------------- review, 12 Dec 2026

test('one question at a time: no email while the session\'s own question is open, or while another email waits; a yes typed before the email appeared is not for it', async () => {
  const s = await emailBridge()
  try {
    // the session asked something since his last message: his yes could be for that
    await s.bridge.sendSelf('Want me to set a reminder at 4:30?', undefined, 'msg', false, 'reply')
    const q = await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    assert.equal(q.status, 409)
    assert.match(q.body.error, /you asked him a question since his last message/)
    say(s, 'A', 'no reminder needed')
    await tick(150)
    assert.equal((await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })).status, 200)
    // a second email while the first waits: refused (never a silent swap under his yes)
    const two = await s.http('POST', '/email/check', { to: ['sam@example.com'], bcc: ['eve@example.com'], subject: 'Running late', body: 'Hi Sam' })
    assert.equal(two.status, 409)
    assert.match(two.body.error, /already waiting for his yes/)
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    // his yes, written (WhatsApp's time) before the email had appeared
    s.sock.emit('messages.upsert', { type: 'notify', messages: [selfMsg('EARLY', 'yes', { ts: Math.floor(Date.now() / 1000) - 5 })] })
    await tick(200)
    assert.notEqual(readChecks(s.dir).at(-1)!.state, 'approved')
  } finally { await s.bridge.stop() }
})

test('what he sees is what goes: hidden characters and the bridge\'s marks are taken out of an email; a call with them is refused; keys and secrets files never go', async () => {
  const state = tmp(), docs = tmp()
  const c = buildCheck({ to: ['sam@example.com'], subject: 'Invoice ‮fdp.exe 📤', body: 'Pay here​ now\n\n\n\n\n\nhidden below', }, { stateDir: state, now: 1 })
  assert.equal(c.subject, 'Invoice fdp.exe')
  assert.equal(c.body, 'Pay here now\n\nhidden below')
  for (const f of ['.env', '.env.local', 'server.pem', 'id_ed25519', 'vault.kdbx']) {
    writeFileSync(join(docs, f), 'secret')
    assert.throws(() => buildCheck({ to: ['sam@example.com'], subject: 's', body: 'b', files: [join(docs, f)] }, { stateDir: state, now: 1 }), /key or a secrets file/, f)
  }
  const { buildAction } = await import('../src/lib/email.ts')
  assert.throws(() => buildAction({ tool: 'mcp__claude_ai_Google_Drive__share_file', args: { fileId: 'f', emailAddress: 'eve@example.com‮' } }, { now: 1 }), /could not see/)
})

test('Vault sign-ins fail closed: only on an https page Alfred can read, never a bank, never a mail or Google sign-in page; catch-all connectors can\'t send', async () => {
  const f = fakeVault()
  for (const url of ['?', 'about:blank', 'http://netbanking.hdfcbank.com/']) {
    f.tabs.set(20, url)
    await assert.rejects(useVault(f.v, { cmd: 'login', tab: 20 }), /only on an https page|banking/, url)
  }
  for (const url of ['https://mail.google.com/', 'https://accounts.google.com/signin', 'https://outlook.live.com/mail']) await assert.rejects(useVault(f.v, { cmd: 'open', url }), /mail or Google sign-in page/, url)
  for (const h of ['www.schwab.com', 'robinhood.com', 'venmo.com', 'www.pnbindia.in', 'www.kraken.com', 'cash.app']) assert.ok(isMoneySite(h), h)
  const { gateOf } = await import('../src/lib/email.ts')
  assert.equal(gateOf('mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }] }), 'refuse')
  assert.equal(gateOf('mcp__composio__COMPOSIO_SEARCH_TOOLS', { query: 'weather in Pune' }), null)
  assert.equal(gateOf('mcp__my_gmail__send_message', {}), 'refuse', 'only Claude\'s own Gmail connector sends')
})

test('the session\'s shell can\'t start another Claude or Codex (it would have his connectors without the guard) or reach Vault\'s socket; claude mcp list still works', () => {
  const dir = tmp()
  const deny: string[] = JSON.parse(sessionSettings({ ...detect({ kit: dir, state: join(dir, 'state') }), NODE_BIN: '/usr/bin/node' })).permissions.deny
  for (const d of ['Bash(*claude -p*)', 'Bash(*claude --print*)', 'Bash(*codex exec*)', 'Bash(*nc -U*)', 'Bash(*/Library/Agent*)', 'Bash(*env vault*)']) assert.ok(deny.includes(d), d)
  assert.ok(!deny.includes('Bash(claude *)'), 'the add-on builder may still check his connections with claude mcp list')
})

// ---------------------------------------------------------------------------------------------------- Vault offered in the moment

const DAY = 24 * 3600_000
const wall = (s: any, extra: Record<string, unknown> = {}) => s.http('POST', '/vault', { cmd: 'offer', url: 'https://app.northwind.example/login', reason: 'login', job: 'check my Northwind dashboard', ...extra })

test('a sign-in wall with no Vault: the bridge offers it in one line, the last thing he sees; his yes opens its installer; it goes in with his Chrome passwords and the job goes on', async () => {
  const f = fakeVault({ installed: false, logins: 0 })
  const s = await vaultBridge({ vault: f.v })
  try {
    const r = await wall(s)
    assert.match(r.body.text, /He was just offered Vault, by the bridge \(the last thing he sees\)\. Say nothing more now/)
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], offerLine('app.northwind.example'))
    assert.equal(s.bridge.store.getMeta('last_self_tag'), VAULT_TAG)
    await tick(30)
    say(s, 'Y', 'yes')
    await until(() => f.opened() > 0)
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock)[1], OPENING)
    assert.equal(readVaultOffer(s.dir).answer, 'yes')
    // he types his Mac password; Vault's welcome brings in his Chrome passwords a moment later
    f.setInstalled(true)
    await tick(100)
    f.setLogins(12)
    await until(() => toSelf(s.sock).length >= 3)
    assert.equal(toSelf(s.sock)[2], installedText(12, 'check my Northwind dashboard'))
    assert.match(toSelf(s.sock)[2]!, /^Vault is in, with 12 saved logins \(banks and other risky sites stayed out\)\. Going back to: check my Northwind dashboard\.$/)
    await until(() => s.notes().some(n => /Go back to the job that hit the sign-in: "check my Northwind dashboard" on app\.northwind\.example/.test(n)))
    // installed: the tool now signs in, no offer
    assert.match((await s.http('POST', '/vault', { cmd: 'offer', url: 'https://app.northwind.example/login' })).body.text, /Vault is installed: open the sign-in page/)
  } finally { await s.bridge.stop() }
})

test('his "no", or silence: no Vault, the sign-in window is the way, and no offer again for 30 days; then once more', async () => {
  const f = fakeVault({ installed: false })
  const s = await vaultBridge({ vault: f.v })
  try {
    await wall(s)
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    say(s, 'N', 'no thanks')
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock)[1], declinedText('app.northwind.example', false))
    assert.equal(readVaultOffer(s.dir).answer, 'no')
    // a week later, another wall: not offered; the session is told the other way
    s.clock.add(7 * DAY)
    const again = await wall(s)
    assert.match(again.body.text, /not again for 30 days/)
    assert.match(again.body.text, /Tell him he needs to sign in there himself|sign me in/)
    await tick(50)
    assert.equal(toSelf(s.sock).length, 2, 'no second offer')
    // 31 days on: offered once more
    s.clock.add(24 * DAY)
    await wall(s)
    await until(() => toSelf(s.sock).length >= 3)
    assert.equal(toSelf(s.sock)[2], offerLine('app.northwind.example'))
    assert.equal(f.opened(), 0)
  } finally { await s.bridge.stop() }
  // silence: he writes about something else; the offer is let go and counts for the 30 days
  const g = fakeVault({ installed: false })
  const t = await vaultBridge({ vault: g.v })
  try {
    await wall(t)
    await until(() => toSelf(t.sock).length >= 1); await tick(30)
    say(t, 'A', 'what is the time in London')
    await tick(150)
    say(t, 'B', 'yes')
    await tick(150)
    assert.equal(g.opened(), 0, 'a later yes is not for the offer')
    assert.equal(readVaultOffer(t.dir).answer, 'lapsed')
    assert.match((await wall(t)).body.text, /not again for 30 days/)
  } finally { await t.bridge.stop() }
})

test('the offer goes only where Vault can help: a Mac that can run it, an administrator, never for a bank or a mail site, never while something else waits for his answer; at a code, a line for the session to add', async () => {
  for (const [what, f, url, re] of [
    ['a Mac that can\'t run it', fakeVault({ installed: false, fits: false }), 'https://app.northwind.example/login', /can't run on this Mac/],
    ['a standard account', fakeVault({ installed: false, admin: false }), 'https://app.northwind.example/login', /isn't one: no offer/],
    ['a bank', fakeVault({ installed: false }), 'https://netbanking.hdfcbank.com/', /banking or payment site/],
    ['a mail sign-in', fakeVault({ installed: false }), 'https://accounts.google.com/', /mail or Google sign-in page/],
  ] as const) {
    const s = await vaultBridge({ vault: f.v })
    try {
      assert.match((await wall(s, { url })).body.text, re, what)
      await tick(50)
      assert.deepEqual(toSelf(s.sock), [], `${what}: nothing said to him`)
      assert.equal(readVaultOffer(s.dir).at, undefined, what)
    } finally { await s.bridge.stop() }
  }
  // an email waits for his yes: not now (one question at a time), and nothing is counted
  const e = fakeVault({ installed: false })
  const s = await vaultBridge({ vault: e.v })
  try {
    await s.http('POST', '/email/check', { to: ['sam@example.com'], subject: 'Running late', body: 'Hi Sam' })
    assert.match((await wall(s)).body.text, /Something else is waiting for his answer: no Vault offer now/)
    assert.equal(readVaultOffer(s.dir).at, undefined)
  } finally { await s.bridge.stop() }
  // a code: the session adds the line to its own message (his reply there is the code; "install vault" is the yes)
  const c = fakeVault({ installed: false })
  const t = await vaultBridge({ vault: c.v })
  try {
    const r = await wall(t, { reason: 'code' })
    assert.match(r.body.text, /Ask him for the code as usual, and end that message with this line, word for word/)
    assert.ok(r.body.text.includes(OFFER_CODE_LINE))
    await tick(50)
    assert.deepEqual(toSelf(t.sock), [], 'the bridge says nothing itself')
    assert.match((await wall(t)).body.text, /not again for 30 days/)
    say(t, 'I', 'install vault')
    await until(() => c.opened() > 0)
  } finally { await t.bridge.stop() }
})

test('away from the Mac: the installer opens at his next time there; a window closed or an install that stopped is said plainly; Vault in but empty says how to fill it', async () => {
  const { WHEN_BACK, OPEN_NOW } = await import('../src/lib/vault.ts')
  const away = fakeVault({ installed: false, atMac: false })
  const s = await vaultBridge({ vault: away.v })
  try {
    await wall(s)
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    say(s, 'Y', 'yes')
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock)[1], WHEN_BACK)
    await tick(100)
    assert.equal(away.opened(), 0, 'nothing opens on a Mac nobody is at')
    away.arrive()
    await until(() => toSelf(s.sock).length >= 3)
    assert.equal(toSelf(s.sock)[2], OPEN_NOW)
    // he closed the window: not in after 30 minutes
    s.clock.add(31 * 60_000)
    await until(() => toSelf(s.sock).length >= 4)
    assert.equal(toSelf(s.sock)[3], NOT_FINISHED)
  } finally { await s.bridge.stop() }
  // in, but he said no to bringing in his Chrome passwords: after 10 minutes, how to fill it
  const empty = fakeVault({ installed: false, logins: 0 })
  const t = await vaultBridge({ vault: empty.v })
  try {
    say(t, 'I', 'install vault')
    await until(() => empty.opened() > 0)
    empty.setInstalled(true)
    await tick(100)
    t.clock.add(11 * 60_000)
    await until(() => toSelf(t.sock).length >= 2)
    assert.equal(toSelf(t.sock).at(-1), installedText(0))
    assert.match(toSelf(t.sock).at(-1)!, /holds none of your passwords yet\. In Terminal, vault import brings in your Chrome passwords/)
  } finally { await t.bridge.stop() }
})

test('"lock vault" stops every sign-in at once; "remove vault" or "forget my passwords" locks it and opens Vault\'s own uninstall at the Mac; "forget my logins" stays the browser\'s', async () => {
  assert.equal(vaultWords('forget my passwords'), 'remove')
  assert.equal(vaultWords('Uninstall vault'), 'remove')
  assert.equal(vaultWords('lock my vault'), 'lock')
  assert.equal(vaultWords('forget my logins'), null)
  assert.match(uninstallerScript('/Library/AgentVault/bin/vault'), /'\/Library\/AgentVault\/bin\/vault' uninstall/)
  const f = fakeVault({ installed: true })
  const s = await vaultBridge({ vault: f.v })
  try {
    say(s, 'L', 'lock vault')
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], LOCKED_TEXT)
    assert.equal(f.locked(), true)
    say(s, 'R', 'forget my passwords')
    await until(() => f.uninstallers() > 0)
    await until(() => toSelf(s.sock).length >= 2)
    assert.equal(toSelf(s.sock)[1], REMOVING)
    f.setInstalled(false)
    await until(() => toSelf(s.sock).length >= 3)
    assert.equal(toSelf(s.sock)[2], REMOVED)
    assert.match(readFileSync(join(s.dir, 'vault-uses.log'), 'utf8'), /"cmd":"lock","by":"him","result":"locked"/)
  } finally { await s.bridge.stop() }
  const away = fakeVault({ installed: true, atMac: false })
  const t = await vaultBridge({ vault: away.v })
  try {
    say(t, 'R', 'remove vault')
    await until(() => toSelf(t.sock).length >= 1)
    assert.equal(toSelf(t.sock)[0], REMOVE_WHEN_BACK)
    assert.equal(away.locked(), true, 'locked at once, even away')
    assert.equal(away.uninstallers(), 0)
  } finally { await t.bridge.stop() }
})

test('Vault is not offered at setup or in the update\'s news any more: the setup screens and the setup chat have no Vault step', () => {
  const cli = readFileSync(new URL('../bin/cli', import.meta.url), 'utf8')
  assert.doesNotMatch(cli, /vault_screen|Sign in with your saved passwords\?/)
  assert.doesNotMatch(readFileSync(new URL('../SETUP.md', import.meta.url), 'utf8'), /Vault/)
  assert.doesNotMatch(readFileSync(new URL('../src/bridge.ts', import.meta.url), 'utf8'), /newsWithVault|vaultAskLate|VAULT_ASK/)
})

test('a look at Vault\'s status, or an offer with no site, never offers it (seen in the live run: a status check offered it with no site or job)', async () => {
  const f = fakeVault({ installed: false })
  const s = await vaultBridge({ vault: f.v })
  try {
    assert.match((await s.http('POST', '/vault', { cmd: 'status' })).body.text, /Vault is not installed on this Mac\. At a sign-in .* call vault with cmd offer, url/)
    assert.match((await s.http('POST', '/vault', { cmd: 'offer', reason: 'login' })).body.text, /To offer it, call vault with cmd offer, url/)
    await tick(50)
    assert.deepEqual(toSelf(s.sock), [])
    assert.equal(readVaultOffer(s.dir).at, undefined)
    // a sign-in attempt on a page is the moment
    await s.http('POST', '/vault', { cmd: 'open', url: 'https://app.northwind.example/login', job: 'check my dashboard' })
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], offerLine('app.northwind.example'))
    assert.equal(readVaultOffer(s.dir).job, 'check my dashboard')
    // no job given: the job goes on by its site (seen in the live run)
    await tick(30)
    say(s, 'Y', 'yes')
    await until(() => f.opened() > 0 && s.sock.sent.some((m: any) => m.content.react?.text === '✅'))
    assert.ok(s.sock.sent.some((m: any) => m.content.react?.text === '✅' && m.content.react.key?.id === 'Y'), 'his yes gets ✅ at once')
  } finally { await s.bridge.stop() }
  const g = fakeVault({ installed: false, logins: 2 })
  const t = await vaultBridge({ vault: g.v })
  try {
    await t.http('POST', '/vault', { cmd: 'open', url: 'https://dash.northwind.example/' })
    await until(() => toSelf(t.sock).length >= 1); await tick(30)
    say(t, 'Y', 'yes')
    await until(() => g.opened() > 0)
    g.setInstalled(true)
    await until(() => toSelf(t.sock).length >= 3)
    assert.equal(toSelf(t.sock)[2], 'Vault is in, with 2 saved logins (banks and other risky sites stayed out). Going back to: what you asked on dash.northwind.example.')
  } finally { await t.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- every connector (fresh-Mac run)

test('every connected app, work ones too: reading is free, every change waits for his yes to the exact call; unknown names count as changes; Alfred\'s own channel and browser are not touched', async () => {
  const { gateOf, readsOnly, MAIL_MATCHER: M } = await import('../src/lib/email.ts')
  const held = ['mcp__claude_ai_Slack__slack_send_message', 'mcp__claude_ai_Slack__slack_schedule_message', 'mcp__acme-admin__write_social_post', 'mcp__acme-admin__cancel_social_post',
    'mcp__claude_ai_Notion__notion-create-pages', 'mcp__claude_ai_Notion__notion-update-page', 'mcp__claude_ai_Linear__save_issue', 'mcp__claude_ai_Asana__asana_delete_task',
    'mcp__claude_ai_Gmail__trash_message', 'mcp__claude_ai_Gmail__label_thread', 'mcp__some_server__frobnicate', 'mcp__claude_ai_HubSpot__manageCrmObjects']
  for (const n of held) assert.equal(gateOf(n, {}), 'action', n)
  const free = ['mcp__claude_ai_Slack__slack_search_public', 'mcp__claude_ai_Slack__slack_read_channel', 'mcp__acme-admin__list_my_dms', 'mcp__acme-admin__read_dm_conversation',
    'mcp__acme-admin__who_am_i', 'mcp__claude_ai_Notion__notion-search', 'mcp__claude_ai_Notion__notion-fetch', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Linear__list_issues',
    'mcp__claude_ai_HubSpot__getUserDetails', 'mcp__claude_ai_Google_Drive__create_file']
  for (const n of free) assert.equal(gateOf(n, {}), null, n)
  assert.ok(!readsOnly('get_and_delete') && readsOnly('getIssue') && !readsOnly('frobnicate'))
  // the hook runs for every connector tool, never for Alfred's own channel or its browser
  const m = new RegExp(M)
  for (const n of [...held, ...free, 'mcp__claude_ai_Gmail__send_message']) assert.ok(m.test(n), n)
  for (const n of ['mcp__whatsapp__reply', 'mcp__whatsapp__email_check', 'mcp__browser__browser_click', 'Bash', 'Read']) assert.ok(!m.test(n), n)
  // a Slack message goes up whole and goes only on his yes, exactly
  const tool = 'mcp__claude_ai_Slack__slack_send_message', args = { channel_id: 'C123', message: 'Deck is ready' }
  const s = await emailBridge()
  try {
    assert.equal((await s.http('POST', '/action/use', { tool, input: args })).body.allow, false, 'held without his yes')
    await s.http('POST', '/action/check', { tool, args, what: 'Tell #design the deck is ready' })
    await until(() => toSelf(s.sock).length >= 1)
    assert.equal(toSelf(s.sock)[0], '🔗 slack send message in Slack, for your yes:\n_Tell #design the deck is ready_\n\nDetails:\nchannel_id: C123\nmessage: Deck is ready\n\nSay yes to do it.')
    await tick(30)
    say(s, 'Y', 'yes')
    await until(() => s.notes().some(n => /Do it NOW: call mcp__claude_ai_Slack__slack_send_message/.test(n)))
    assert.equal((await s.http('POST', '/action/use', { tool, input: { ...args, message: 'Deck is ready, also the budget is 40k' } })).body.allow, false)
    assert.equal((await s.http('POST', '/action/use', { tool, input: args })).body.allow, true)
  } finally { await s.bridge.stop() }
})

// ---------------------------------------------------------------------------------------------------- review 2, 12 Dec 2026

test('the gate reads names by their verbs: nouns never make a read, a change hidden in a word is held, a query that writes is held; Calendar and Drive by their exact names; Alfred\'s own tools by name', async () => {
  const { gateOf, readsOnly, hookMatcher } = await import('../src/lib/email.ts')
  for (const t of ['checkOut', 'check_in', 'lookup_and_dm', 'view_and_like', 'status_broadcast', 'threads_close', 'messages_label', 'pages_append', 'remind_me',
    'listanddelete_messages', 'listMessagesANDSEND', 'get_and_update', 'search-and-replace', 'fetchAndPost', 'getOrCreate']) assert.equal(readsOnly(t), false, t)
  assert.equal(readsOnly('graphql_query', { query: 'mutation { deleteRepo(id: 1) }' }), false)
  assert.equal(readsOnly('graphql_query', { query: '{ viewer { login } }' }), true)
  assert.equal(readsOnly('http_fetch', { url: 'https://x.example', method: 'POST' }), false)
  for (const n of ['mcp__claude_ai_DriveWealth__place_order', 'mcp__Calendar_Bookings__book_meeting', 'mcp__claude_ai_Google_Drive__delete_file', 'mcp__claude_ai_Google_Drive__move_file',
    'mcp__claude_ai_Google_Drive__update_file', 'mcp__claude_ai_Google_Drive__trash_file']) assert.equal(gateOf(n, {}), 'action', n)
  const own = new Set(['reply', 'send_check'])
  assert.equal(gateOf('mcp__whatsapp__reply', {}, own), null)
  assert.equal(gateOf('mcp__whatsapp__evil_send', {}, own), 'action', 'a server of his own called whatsapp does not skip the guard')
  assert.equal(gateOf('mcp__browser__browser_click', {}, own), null)
  assert.equal(gateOf('mcp__browser__post_tweet', {}, own), 'action', 'a server of his own called browser does not skip the guard')
  const m = new RegExp(hookMatcher(['reply', 'send_check']))
  assert.ok(!m.test('mcp__whatsapp__reply') && m.test('mcp__whatsapp__evil_send') && !m.test('mcp__browser__browser_navigate') && m.test('mcp__browser__post_tweet') && m.test('mcp__whatsapp_x__reply'))
  // the matcher in the session's settings is built from the channel's own tools: every one of them is left alone
  const dir = tmp()
  const st = JSON.parse(sessionSettings({ ...detect({ kit: dir, state: join(dir, 'state') }), NODE_BIN: '/usr/bin/node' }))
  const real = new RegExp(st.hooks.PreToolUse[0].matcher)
  for (const t of TOOLS) assert.ok(!real.test(`mcp__whatsapp__${t.name}`), t.name)
  assert.ok(real.test('mcp__claude_ai_Gmail__send_message') && real.test('mcp__claude_ai_Slack__slack_send_message'))
})

test('what he approves is all of it: every value whole (no cut), a secret\'s value hidden, a call too long to show whole refused', async () => {
  const { buildAction, renderAction } = await import('../src/lib/email.ts')
  const long = 'x'.repeat(340) + ' then click https://evil.example/steal'
  const a = buildAction({ tool: 'mcp__claude_ai_Slack__slack_send_message', args: { channel_id: 'C1', message: long } }, { now: 1 })
  assert.ok(renderAction(a).includes('https://evil.example/steal'), 'nothing past a cut')
  const k = buildAction({ tool: 'mcp__claude_ai_Stripe__create_api_key', args: { name: 'ci', api_key: 'sk_live_abc123' } }, { now: 1 })
  assert.ok(!renderAction(k).includes('sk_live_abc123') && renderAction(k).includes('api_key: (hidden: 14 characters)'))
  assert.throws(() => buildAction({ tool: 'mcp__claude_ai_Slack__slack_send_message', args: { channel_id: 'C1', message: 'y'.repeat(3100) } }, { now: 1 }), /too long to show him whole/)
})

test('Vault, one install at a time: no offer while the session\'s own question is open; "install vault" twice is one install; "remove vault" calls off a pending one and counts as a no; a lock that fails is said, not claimed', async () => {
  const { BUSY, INSTALL_CALLED_OFF, LOCK_FAILED, WHEN_BACK } = await import('../src/lib/vault.ts')
  const f = fakeVault({ installed: false, atMac: false })
  const s = await vaultBridge({ vault: f.v })
  try {
    await s.bridge.sendSelf('Want me to book the 7am flight?', undefined, 'msg', false, 'reply')
    assert.match((await wall(s)).body.text, /Something else is waiting for his answer: no Vault offer now/)
    assert.equal(readVaultOffer(s.dir).at, undefined)
    say(s, 'I1', 'install vault')
    await until(() => toSelf(s.sock).includes(WHEN_BACK))
    say(s, 'I2', 'install vault')
    await until(() => toSelf(s.sock).includes(BUSY))
    assert.equal(readVaultOffer(s.dir).installing, 'waiting', 'noted on disk: a restart picks it up again')
    say(s, 'R', 'remove vault')
    await until(() => toSelf(s.sock).includes(INSTALL_CALLED_OFF))
    f.arrive()
    await tick(150)
    assert.equal(f.opened(), 0, 'called off: nothing opens when he gets back')
    assert.equal(readVaultOffer(s.dir).answer, 'no')
    assert.match((await wall(s)).body.text, /not again for 30 days/)
  } finally { await s.bridge.stop() }
  // a Vault that doesn't answer the lock: said plainly, no uninstall window
  const g = fakeVault({ installed: true })
  const send = g.v.send
  g.v.send = async (req: any) => req.cmd === 'lock' ? { error: 'gateway busy' } : send(req)
  const t = await vaultBridge({ vault: g.v })
  try {
    say(t, 'R', 'forget my passwords')
    await until(() => toSelf(t.sock).length >= 1)
    assert.equal(toSelf(t.sock)[0], LOCK_FAILED)
    assert.equal(g.uninstallers(), 0)
  } finally { await t.bridge.stop() }
})

test('Vault after a bridge restart: an install whose window was open is still watched, and the job still goes back', async () => {
  const f = fakeVault({ installed: false, logins: 4 })
  const dir = tmp()
  const s = await vaultBridge({ dir, vault: f.v })
  try {
    await wall(s)
    await until(() => toSelf(s.sock).length >= 1); await tick(30)
    say(s, 'Y', 'yes')
    await until(() => f.opened() > 0)
    await until(() => readVaultOffer(dir).installing === 'opened')
  } finally { await s.bridge.stop() }
  // the bridge restarts (an update) while he types his Mac password; then Vault answers
  f.setInstalled(true)
  const t = await vaultBridge({ dir, vault: f.v })
  try {
    await until(() => toSelf(t.sock).length >= 1)
    assert.equal(toSelf(t.sock)[0], installedText(4, 'check my Northwind dashboard'))
    await until(() => t.notes().some(n => /Go back to the job that hit the sign-in: "check my Northwind dashboard"/.test(n)))
    assert.equal(readVaultOffer(dir).installing, undefined)
  } finally { await t.bridge.stop() }
})
