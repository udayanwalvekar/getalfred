// Email: his Gmail through Claude's own Gmail connector (Google's Gmail MCP server, which Claude Code loads when it runs
// on his claude.ai login), and an email sent ONLY on his one yes to exactly the email he was shown.
//
// How the yes binds to the email (the owner's words, 12 Dec 2026: "send on their yes (show exact words first)"):
//   1. The session puts the email up with `email_check` (to, cc, bcc, subject, words, files, the thread it answers).
//      The bridge copies the files at once, shows him the email and "Say yes to send it."
//   2. His plain yes, as his first message after it, while it is still the last thing he got, approves exactly that
//      email, once, for 15 minutes. The session is told to call the connector's send_message now.
//   3. A Claude Code hook in the session (scripts/mail-guard.ts) sees every mail tool call first. It lets only
//      send_message through, only when the call matches the approved email field by field, and it rebuilds the call
//      from the approved email itself (the files from the copies he was shown). Every other way to send mail (reply,
//      forward, a draft sent by its id, a filter, another mail server) is refused. The bridge down = refused.
//   4. After the call, the hook reports the result and the bridge tells him "Sent to …" (or that it was not sent).
//
// Measured 12 Dec 2026 on Claude Code 2.1.345, permission prompts off: the hook's deny stops an MCP call; its
// replaced arguments are what the tool gets; a 3 MB file passed through it, 10 MB closed the connection.

import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'

export const EMAIL_FILES = { checks: 'email-checks.json', files: 'email-files', log: 'email.log' } as const
/** Files in one email, in all (measured: 3 MB reached the tool through the hook, 10 MB did not). */
export const MAX_FILES_BYTES = 3 * 1024 * 1024
export const MAX_FILES = 10
export const MAX_BODY = 20_000
export const MAX_SUBJECT = 300
export const MAX_PEOPLE = 30
/** How long after his yes the session may make the call. */
export const APPROVED_MS = 15 * 60_000
/** An email nobody answers is let go after this (quietly: the session put it up and he moved on). */
export const SHOWN_MS = 6 * 3600_000
/** No report from the hook this long after the call started: he is told it may or may not have gone. */
export const REPORT_MS = 3 * 60_000
/** What the bridge tags the message that shows an email: his yes counts only while it is the last thing he got. */
export const EMAIL_TAG = 'email-check'
export const EMAIL_MARK = '📧'

export type EmailFile = { name: string; from: string; copy: string; size: number; sha256: string; mimeType: string }
export type EmailState = 'shown' | 'approved' | 'sending' | 'sent' | 'failed' | 'dropped' | 'lapsed' | 'unknown'
export type EmailCheck = {
  kind?: 'email'
  id: string
  to: string[]; cc: string[]; bcc: string[]
  subject: string; body: string
  files: EmailFile[]
  threadId?: string
  /** the session's one line for him: which email this answers (shown, not sent) */
  about?: string
  state: EmailState
  at: number
  /** the ids of the WhatsApp message(s) that showed it: a quote-reply to one of them is an answer to it */
  shownIds?: string[]
  /** when its last piece went: his yes must be written after this */
  shownAt?: number
  /** the Claude Code tool call that used the approval: only its result counts */
  toolUseId?: string
  approvedAt?: number
  usedAt?: number
  doneAt?: number
  result?: string
}

/**
 * Another outward act through one of his connectors, held for his yes the same way (12 Dec 2026, the owner's "connectors
 * first class": a calendar invite emails its guests, a Drive share reaches people): the exact tool call he approves.
 */
export type ActionCheck = {
  kind: 'action'
  id: string
  tool: string
  args: Record<string, unknown>
  /** the session's one line for him (shown in italics; the call itself is shown in full under it) */
  what?: string
  state: EmailState
  at: number
  shownIds?: string[]
  shownAt?: number
  toolUseId?: string
  approvedAt?: number
  usedAt?: number
  doneAt?: number
  result?: string
}
export type Check = EmailCheck | ActionCheck
export const isAction = (c: Check): c is ActionCheck => c.kind === 'action'

export class EmailError extends Error {}

const EMAIL_RE = /^[^\s@<>",;:()[\]\\]+@[^\s@<>",;:()[\]\\]+\.[^\s@<>",;:()[\]\\]+$/
const THREAD_RE = /^[A-Za-z0-9_-]{1,64}$/

/** A plain address, lower case; null when it is not one ("Sam <sam@example.com>" is not: the connector wants plain ones). */
export function address(raw: unknown): string | null {
  const a = String(raw ?? '').trim().toLowerCase()
  return a.length <= 254 && EMAIL_RE.test(a) ? a : null
}

function people(raw: unknown, what: string): string[] {
  if (raw == null) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const out: string[] = []
  for (const r of list) {
    const a = address(r)
    if (!a) throw new EmailError(`${what}: "${String(r).slice(0, 80)}" is not a plain email address (like sam@example.com)`)
    if (!out.includes(a)) out.push(a)
  }
  return out
}

/**
 * What he reads is what goes: no characters he can't see (zero-width, right-to-left overrides that turn
 * "invoice\u202Efdp.exe" into "invoiceexe.pdf"), none of the bridge's own marks (📧 📤 🛡), no runs of blank lines that
 * push words below WhatsApp's "Read more". Applied to everything shown, and so to everything sent.
 */
export const clean = (s: unknown): string => String(s ?? '')
  .replace(/[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  .split('📧').join('').split('📤').join('').split('🛡').join('')
/** Words as they go: cleaned, Windows line ends made plain, at most one blank line in a row, nothing trailing. */
export const plainBody = (s: string): string => clean(s).replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')

/** Folders no email may take a file from: Alfred's own (its logins and keys), and the Mac's usual secret places. */
export function closedFolders(o: { stateDir: string; appDir?: string; home?: string }): string[] {
  const home = o.home ?? homedir()
  return [
    o.stateDir, o.appDir || '',
    join(home, '.ssh'), join(home, '.gnupg'), join(home, '.aws'), join(home, '.config'), join(home, '.claude'), join(home, '.codex'),
    join(home, '.netrc'), join(home, '.npmrc'), join(home, '.docker'), join(home, '.kube'), join(home, '.agent-chrome'), join(home, '.agent-vault'),
    join(home, 'Library', 'Keychains'), join(home, 'Library', 'Cookies'),
    join(home, 'Library', 'Application Support', 'Google', 'Chrome'), join(home, 'Library', 'Application Support', 'Firefox'),
    join(home, 'Library', 'Application Support', 'BraveSoftware'), join(home, 'Library', 'Application Support', 'Arc'),
    join(home, 'Library', 'Application Support', 'Microsoft Edge'), join(home, 'Library', 'Safari'),
    join(home, 'Library', 'Group Containers'), join(home, 'Library', 'Containers'),
    join(home, '.claude.json'), join(home, '.zsh_history'), join(home, '.bash_history'), join(home, '.git-credentials'), join(home, '.gitconfig'),
    join(home, 'Library', 'Messages'), join(home, 'Library', 'Mail'), join(home, 'Library', 'Application Support', 'Claude'),
    '/Library/AgentVault', '/Library/AgentVault-data', '/Library/AgentVault-run', '/etc', '/private/etc', '/var/root',
  ].filter(Boolean).map(p => { try { return realpathSync(p) } catch { return resolve(p) } })
}

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep)

const MIME: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.heic': 'image/heic', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.html': 'text/html', '.json': 'application/json',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.ics': 'text/calendar',
}
export const mimeOf = (name: string): string => MIME[extname(name).toLowerCase()] ?? 'application/octet-stream'

export type EmailRequest = { to?: unknown; cc?: unknown; bcc?: unknown; subject?: unknown; body?: unknown; files?: unknown; thread_id?: unknown; about?: unknown }

/**
 * The email he will be shown, checked, with its files copied into the state folder (0600) at this moment: what he sees
 * is what goes, even if the file changes afterwards. Throws EmailError with a plain reason the session can act on.
 */
export function buildCheck(req: EmailRequest, o: { stateDir: string; appDir?: string; home?: string; now: number; id?: string }): EmailCheck {
  const to = people(req.to, 'to'), cc = people(req.cc, 'cc'), bcc = people(req.bcc, 'bcc')
  if (!to.length) throw new EmailError('to: at least one address')
  if (to.length + cc.length + bcc.length > MAX_PEOPLE) throw new EmailError(`at most ${MAX_PEOPLE} people in one email`)
  const subject = clean(req.subject).trim()
  if (!subject) throw new EmailError('subject: an email needs one')
  if (subject.length > MAX_SUBJECT || /[\r\n]/.test(subject)) throw new EmailError(`subject: one line, at most ${MAX_SUBJECT} characters`)
  const body = plainBody(String(req.body ?? ''))
  if (!body.trim()) throw new EmailError('body: the words of the email')
  if (body.length > MAX_BODY) throw new EmailError(`body: at most ${MAX_BODY} characters`)
  let threadId: string | undefined
  if (req.thread_id != null && req.thread_id !== '') {
    threadId = String(req.thread_id)
    if (!THREAD_RE.test(threadId)) throw new EmailError('thread_id: the threadId from get_thread or search_threads')
  }
  const about = req.about == null ? undefined : clean(req.about).replace(/\s+/g, ' ').trim().slice(0, 200) || undefined
  const paths = req.files == null ? [] : Array.isArray(req.files) ? req.files.map(String) : [String(req.files)]
  if (paths.length > MAX_FILES) throw new EmailError(`at most ${MAX_FILES} files`)
  const id = o.id ?? `e${randomBytes(4).toString('hex')}`
  const closed = closedFolders(o)
  // photos and files he sent on WhatsApp may go out again: the bridge saves those for the session in media/
  const media = (() => { try { return realpathSync(join(o.stateDir, 'media')) } catch { return resolve(o.stateDir, 'media') } })()
  const files: EmailFile[] = []
  let total = 0
  const dir = join(o.stateDir, EMAIL_FILES.files, id)
  try {
    for (const raw of paths) {
      if (!raw.startsWith('/')) throw new EmailError(`files: "${basename(raw)}" needs its full path`)
      let real: string
      try { real = realpathSync(raw) } catch { throw new EmailError(`files: ${basename(raw)} is not on this Mac`) }
      if (closed.some(c => inside(real, c) || inside(resolve(raw), c)) && !inside(real, media)) throw new EmailError(`files: ${basename(raw)} is in a folder that holds logins or keys; an email never takes a file from there`)
      if (/^\.env(\..*)?$|\.(pem|key|p12|pfx|keychain-db|kdbx|sqlite3?)$|^id_(rsa|ed25519|ecdsa)/i.test(basename(real))) throw new EmailError(`files: ${basename(raw)} looks like a key or a secrets file; an email never takes one`)
      // read through one open file (not a symlink), so what was checked is what is copied
      let bytes: Buffer
      const fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
      try {
        const st = fstatSync(fd)
        if (!st.isFile()) throw new EmailError(`files: ${basename(raw)} is not a file`)
        if (total + st.size > MAX_FILES_BYTES) throw new EmailError('files: at most 3 MB in all. For bigger files, put a link in the words (Google Drive, iCloud)')
        bytes = readFileSync(fd)
      } finally { closeSync(fd) }
      total += bytes.length
      if (total > MAX_FILES_BYTES) throw new EmailError('files: at most 3 MB in all. For bigger files, put a link in the words (Google Drive, iCloud)')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const name = clean(basename(raw)).replace(/[\u0000-\u001f]/g, '').slice(0, 120) || 'file'
      const copy = join(dir, `${files.length}-${name}`)
      writeFileSync(copy, bytes, { mode: 0o600, flag: 'wx' })
      files.push({ name, from: raw, copy, size: bytes.length, sha256: sha(bytes), mimeType: mimeOf(name) })
    }
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e }
  return { id, to, cc, bcc, subject, body, files, ...(threadId ? { threadId } : {}), ...(about ? { about } : {}), state: 'shown', at: o.now }
}

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

export function sizeText(n: number): string {
  if (n < 1024) return `${n} bytes`
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** "~/Documents" for a file's folder (he sees where each file comes from). */
function folderOf(p: string, home = homedir()): string {
  const d = dirname(p)
  return d === home ? '~' : d.startsWith(home + '/') ? '~' + d.slice(home.length) : d
}

/** What he reads: the whole email, exactly as it goes, then "Say yes to send it." */
export function renderEmail(c: EmailCheck, home = homedir()): string {
  const lines = [`${EMAIL_MARK} An email from your Gmail, for your yes:`]
  if (c.about) lines.push(`_${c.about}_`)
  lines.push('', 'From: your Gmail (the account connected to Claude)', `To: ${c.to.join(', ')}`)
  if (c.cc.length) lines.push(`Cc: ${c.cc.join(', ')}`)
  if (c.bcc.length) lines.push(`Bcc: ${c.bcc.join(', ')}`)
  lines.push(`Subject: ${c.subject}`)
  if (c.threadId) lines.push('(in the same email thread)')
  for (const f of c.files) lines.push(`File: ${f.name} (${sizeText(f.size)}, from ${folderOf(f.from, home)})`)
  lines.push('', c.body, '', 'Say yes to send it.')
  return lines.join('\n')
}

/** One line for logs and notes: who and what, never the words. */
export const summaryOfEmail = (c: EmailCheck): string =>
  `to ${[...c.to, ...c.cc, ...c.bcc].join(', ')}: "${c.subject.slice(0, 80)}"${c.files.length ? ` with ${c.files.length} file${c.files.length === 1 ? '' : 's'}` : ''}`

/** The arguments the session passes to send_message after his yes (the hook fills in the files' contents). */
export function sendArgs(c: EmailCheck): Record<string, unknown> {
  return {
    to: c.to, ...(c.cc.length ? { cc: c.cc } : {}), ...(c.bcc.length ? { bcc: c.bcc } : {}),
    subject: c.subject, body: c.body,
    ...(c.files.length ? { attachments: c.files.map(f => ({ filename: f.name, mimeType: f.mimeType })) } : {}),
    ...(c.threadId ? { replyThreadId: c.threadId } : {}),
  }
}

// -------------------------------------------------------------------------------------------- which tool is a send

/** `mcp__claude_ai_Gmail__send_message` -> { server: 'claude_ai_Gmail', tool: 'send_message' } */
export function splitTool(name: string): { server: string; tool: string } | null {
  const m = String(name).match(/^mcp__(.+?)__(.+)$/)
  return m ? { server: m[1]!, tool: m[2]! } : null
}

/**
 * Every connector's tools go through the guard: any MCP tool but Alfred's own channel and its browser (those have their
 * own checks). On a claude.ai login every connector on the account loads into the session with no step, work ones too
 * (Slack, company admin tools: the fresh-Mac run, 12 Dec 2026), so the guard holds back every tool that changes
 * something, whichever connector it is. The session's hook matcher is this pattern as a string (Claude Code reads a
 * matcher with such characters as a JavaScript regular expression).
 */
export const MAIL_MATCHER = '^mcp__(?!whatsapp__|browser__browser_)'
export const MAIL_TOOL = /^mcp__/
/**
 * The hook's matcher with Alfred's own tools named exactly (review, 12 Dec 2026: a server of his own called "whatsapp"
 * or "browser" must not skip the guard): every MCP tool but Alfred's channel tools by name and the Playwright browser's
 * browser_* tools. kit-config builds it from the channel's own list, so a new tool of Alfred's never lands in the guard.
 */
export function hookMatcher(own: Iterable<string>): string {
  const names = [...new Set(own)].filter(n => /^[a-z0-9_]+$/.test(n)).sort()
  return `^mcp__(?!whatsapp__(?:${names.join('|')})$|browser__browser_[a-z_]+$)`
}
/** Alfred's own tools: its channel's tools by name, and its browser's (Playwright: browser_*). */
export function isOwnTool(name: string, own?: Set<string>): boolean {
  const t = splitTool(name)
  if (!t) return false
  if (t.server === 'browser') return /^browser_[a-z_]+$/.test(t.tool)
  if (t.server === 'whatsapp') return own ? own.has(t.tool) : true
  return false
}
const MAILISH = /mail|outlook/i
const CATCH_ALL = /composio|zapier|pipedream|rube|n8n|make_com|ifttt/i

/**
 * Verbs in a tool's name that change something, and words that only read. A name with a change verb, or with neither,
 * counts as a change (held for his yes); only a name that says it reads, and nothing else, goes untouched.
 */
const CHANGE_WORDS = new Set(['send', 'post', 'create', 'update', 'delete', 'remove', 'write', 'share', 'invite', 'add', 'set', 'upload', 'publish', 'cancel',
  'approve', 'reject', 'reply', 'react', 'archive', 'unarchive', 'move', 'edit', 'schedule', 'start', 'stop', 'trigger', 'run', 'execute', 'exec', 'assign',
  'merge', 'comment', 'mark', 'unmark', 'submit', 'book', 'buy', 'pay', 'transfer', 'grant', 'revoke', 'rename', 'insert', 'patch', 'put', 'save', 'import',
  'deploy', 'enable', 'disable', 'toggle', 'pin', 'unpin', 'mute', 'unmute', 'leave', 'join', 'kick', 'ban', 'forward', 'respond', 'rsvp', 'trash', 'untrash',
  'unlabel', 'apply', 'copy', 'restore', 'resolve', 'reopen', 'complete', 'notify', 'tweet', 'follow', 'unfollow', 'subscribe', 'unsubscribe', 'register',
  'signup', 'login', 'logout', 'reset', 'change', 'modify', 'replace', 'clear', 'empty', 'purge', 'drop', 'kill', 'restart', 'install', 'uninstall', 'connect',
  'disconnect', 'unlink', 'attach', 'detach', 'untag', 'unstar', 'vote', 'claim', 'release', 'refund', 'charge', 'mint', 'sign', 'accept', 'decline', 'block',
  'unblock', 'report', 'flag', 'convert', 'generate', 'duplicate', 'clone', 'fork', 'push', 'commit', 'upsert', 'sync', 'migrate', 'provision', 'allocate',
  'manage'])
/** Verbs that only read (nouns never count: "messages_label" is not a read). */
const READ_VERBS = new Set(['get', 'list', 'search', 'read', 'find', 'fetch', 'query', 'describe', 'show', 'view', 'lookup', 'count', 'preview', 'download',
  'retrieve', 'browse', 'summarize', 'summarise', 'explain', 'analyze', 'analyse', 'suggest', 'compare', 'inspect', 'who', 'whoami', 'diff'])
/** Changes hidden inside a longer word ("listanddelete", "ANDSEND", "checkout"): held on sight, even if that holds a read now and then. */
const CHANGE_INSIDE = ['send', 'post', 'delete', 'remove', 'create', 'update', 'write', 'share', 'invite', 'publish', 'upload', 'cancel', 'approve', 'reject',
  'reply', 'forward', 'transfer', 'execute', 'merge', 'submit', 'checkout', 'checkin', 'purchase', 'append', 'insert', 'broadcast', 'archive', 'trash', 'grant',
  'revoke', 'rename', 'upsert', 'mutat', 'refund', 'charge', 'deploy', 'install', 'signup', 'subscribe', 'follow', 'remind', 'label', 'close', 'like', 'react']
/**
 * Does this tool only read? Yes only when its name has a read verb, no change verb as a word or inside a word, and, for
 * a query or fetch tool, nothing in its input that writes (a GraphQL or SQL mutation, a POST). Anything else is a change.
 */
export function readsOnly(tool: string, input: Record<string, unknown> = {}): boolean {
  const low = tool.toLowerCase()
  if (CHANGE_INSIDE.some(w => low.includes(w))) return false
  const words = tool.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  if (words.some(w => CHANGE_WORDS.has(w))) return false
  const verb = words.find(w => READ_VERBS.has(w))
  if (!verb) return false
  // two acts in one name ("lookup_and_dm"): the second must read too
  for (let i = 0; i < words.length - 1; i++) if (['and', 'then', 'or', 'plus'].includes(words[i]!) && !READ_VERBS.has(words[i + 1]!)) return false
  if (['query', 'fetch', 'graphql', 'sql', 'request', 'http', 'api', 'call'].some(w => words.includes(w))) {
    const text = canonical(input)
    if (/\b(mutation|insert|update|delete|drop|create|alter|grant|truncate|merge|upsert|replace)\b/i.test(text) || /"method":"(post|put|patch|delete)"/i.test(text)) return false
  }
  return true
}

export function gateOf(name: string, input: Record<string, unknown> = {}, own?: Set<string>): 'email' | 'action' | 'refuse' | null {
  const t = splitTool(name)
  if (!t || !MAIL_TOOL.test(name) || isOwnTool(name, own)) return null
  if (isGmailSend(name)) return 'email'
  // mail: it leaves only through Gmail's send_message after email_check; a draft stays in his drafts; reading is free
  if (MAILISH.test(t.server) || /mail/i.test(t.tool)) {
    if (isSendLike(name)) return 'refuse'
    if (/^create_?draft$/i.test(t.tool) || readsOnly(t.tool, input)) return null
    return 'action' // labels, trash, spam: his mailbox changes only on his yes to the exact call
  }
  // catch-all connectors (one tool runs any app's action): anything that names a send, a share or an invite is refused
  if (CATCH_ALL.test(t.server)) {
    if (/send|reply|forward|share|invite|post|publish|mail|message/i.test(`${t.tool} ${canonical(input)}`)) return 'refuse'
    return readsOnly(t.tool, input) ? null : 'action'
  }
  // Claude's Google Calendar and Drive connectors, by their exact names (an app that only has "calendar" or "drive" in its name goes by the general rule)
  if (/^claude_ai_google_calendar$/i.test(t.server)) {
    // a new event with guests emails them; changing, deleting or answering an event can reach its guests or organizer
    if (/^(create|insert|add|quick_?add)_?event$/i.test(t.tool)) return guestsIn(input) ? 'action' : null
    return readsOnly(t.tool, input) ? null : 'action'
  }
  // his own files: a new file or a copy is his; a change, a move, a delete or a share waits for his yes
  if (/^claude_ai_google_drive$/i.test(t.server)) return /^(create|copy)_file$/i.test(t.tool) || readsOnly(t.tool, input) ? null : 'action'
  // every other connector (Slack, Notion, Linear, company admin tools, ...): reading is free; anything else waits for
  // his yes to the exact call, by default (a name that doesn't say it only reads counts as a change)
  return readsOnly(t.tool, input) ? null : 'action'
}
const guestsIn = (input: Record<string, unknown>): boolean =>
  ['attendees', 'attendeeEmails', 'guests', 'invitees', 'participants'].some(k => !empty(input[k]))

/** A mail tool that makes something leave his mailbox: a send, a reply, a forward, a draft sent, a filter (it can forward). */
export function isSendLike(name: string): boolean {
  const t = splitTool(name)
  if (!t || isOwnTool(name) || !(MAILISH.test(t.server) || /mail/i.test(t.tool))) return false
  return /send|reply|forward|filter|deliver|dispatch|schedule/i.test(t.tool)
}

/**
 * The one send the guard lets through: send_message of Claude's own Gmail connector ("claude.ai Gmail", one account),
 * never another Gmail server he may have added (then the session would pick which account sends).
 */
export function isGmailSend(name: string): boolean {
  const t = splitTool(name)
  return !!t && /^claude_ai_gmail$/i.test(t.server) && t.tool === 'send_message'
}

/** Every key send_message takes that we know; anything else in a call is refused (it could change what goes). */
const KNOWN = new Set(['to', 'cc', 'bcc', 'subject', 'body', 'attachments', 'replyThreadId', 'includeSignature', 'htmlBody', 'draftId', 'replyToMessageId'])

const sameList = (a: unknown, b: string[]) => {
  const x = (Array.isArray(a) ? a : a == null ? [] : [a]).map(v => address(v) ?? `!${String(v)}`).sort()
  const y = [...b].sort()
  return x.length === y.length && x.every((v, i) => v === y[i])
}
const empty = (v: unknown) => v == null || v === '' || v === false || (Array.isArray(v) && !v.length)

/** Does this send_message call carry exactly the approved email? null = yes; else why not (said to the session). */
export function mismatch(c: EmailCheck, input: Record<string, unknown>): string | null {
  for (const k of Object.keys(input)) if (!KNOWN.has(k) && !empty(input[k])) return `the call has "${k}", which the email he saw did not`
  if (!empty(input.draftId)) return 'a draft is sent by its id, so he would not see its words: put the email up with email_check instead'
  if (!empty(input.htmlBody)) return 'htmlBody: only the plain words he saw (body) go'
  if (!empty(input.includeSignature)) return 'includeSignature: his signature was not in what he saw; leave it out'
  if (!empty(input.replyToMessageId)) return 'replyToMessageId: use replyThreadId (thread_id in email_check)'
  if (!sameList(input.to, c.to)) return 'to is not who he said yes to'
  if (!sameList(input.cc, c.cc)) return 'cc is not who he said yes to'
  if (!sameList(input.bcc, c.bcc)) return 'bcc is not who he said yes to'
  if (clean(input.subject).trim() !== c.subject) return 'the subject is not the one he said yes to'
  if (plainBody(String(input.body ?? '')) !== c.body) return 'the words are not the ones he said yes to'
  const att = Array.isArray(input.attachments) ? input.attachments as any[] : empty(input.attachments) ? [] : null
  if (!att) return 'attachments must be a list'
  if (att.length !== c.files.length) return `he said yes to ${c.files.length} file${c.files.length === 1 ? '' : 's'}, the call has ${att.length}`
  for (let i = 0; i < att.length; i++) {
    if (att[i]?.inline) return 'no inline files'
    if (String(att[i]?.filename ?? '') !== c.files[i]!.name) return `file ${i + 1} is not ${c.files[i]!.name}`
  }
  if (String(input.replyThreadId ?? '') !== String(c.threadId ?? '')) return 'replyThreadId is not the thread he said yes to'
  return null
}

/**
 * The call that goes: rebuilt from the approved email itself (never from what the session passed), the files read from
 * the copies he was shown. Throws when a copy changed or went missing.
 */
export function approvedInput(c: EmailCheck): Record<string, unknown> {
  const out = sendArgs(c)
  if (c.files.length) {
    out.attachments = c.files.map(f => {
      const bytes = readFileSync(f.copy)
      if (sha(bytes) !== f.sha256) throw new EmailError(`the copy of ${f.name} changed since he saw it`)
      return { filename: f.name, mimeType: f.mimeType, content: bytes.toString('base64') }
    })
  }
  return out
}

// -------------------------------------------------------------------------------------------- other acts (calendar, Drive)

/** Same JSON, whatever the key order. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') return `{${Object.keys(v as object).filter(k => (v as any)[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(',')}}`
  return JSON.stringify(v ?? null)
}

/** An act he will be shown: the exact tool call (it must be one the guard holds back), checked. */
export function buildAction(req: { tool?: unknown; args?: unknown; what?: unknown }, o: { now: number; id?: string }): ActionCheck {
  const tool = String(req.tool ?? '')
  const args = req.args && typeof req.args === 'object' && !Array.isArray(req.args) ? req.args as Record<string, unknown> : null
  if (!args) throw new EmailError('args: the exact arguments of the call, as an object')
  // what he sees must be all of it, in one WhatsApp message
  if (canonical(args).length > 3000) throw new EmailError('args: too long to show him whole in one message (3,000 characters at most): make it shorter, or send a link')
  if (clean(canonical(args)) !== canonical(args)) throw new EmailError('args: a value has characters he could not see (zero-width, right-to-left marks) or the bridge\'s own marks: take them out')
  const g = gateOf(tool, args)
  if (g === 'email') throw new EmailError('an email goes up with email_check')
  if (g === 'refuse') throw new EmailError('that tool is never used: it sends mail or shares in a way he cannot check here')
  if (g !== 'action') throw new EmailError(`${tool || 'that tool'} reaches nobody: no yes needed, just call it`)
  const what = req.what == null ? undefined : clean(req.what).replace(/\s+/g, ' ').trim().slice(0, 200) || undefined
  return { kind: 'action', id: o.id ?? `a${randomBytes(4).toString('hex')}`, tool, args, ...(what ? { what } : {}), state: 'shown', at: o.now }
}

// every value of the call is shown (cleaned of what he couldn't see; a value with hidden characters is refused below)
/** A value shown whole (review, 12 Dec 2026: a cut value let his yes approve words he never saw); a secret's value hidden. */
const SECRET_KEY = /pass(word)?|secret|token|cookie|api_?key|private_?key|credential|otp|pin$/i
const whole = (v: unknown): string => clean(typeof v === 'string' ? v : canonical(v)).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
const shown = (k: string, v: unknown): string => SECRET_KEY.test(k) ? `(hidden: ${whole(v).length} characters)` : whole(v)
function when(v: unknown): string {
  const o = v && typeof v === 'object' ? v as any : {}
  return whole(o.dateTime ?? o.date ?? v)
}
function guestList(v: unknown): string {
  const list = Array.isArray(v) ? v : v == null ? [] : [v]
  return list.map(x => (x && typeof x === 'object' ? (x as any).email ?? (x as any).emailAddress ?? canonical(x) : String(x))).join(', ')
}

/** What he reads: the act in plain lines, every argument of the call included, then "Say yes to do it." */
export function renderAction(a: ActionCheck): string {
  const t = splitTool(a.tool)!, args = { ...a.args }
  const lines: string[] = []
  const take = (k: string) => { const v = args[k]; delete args[k]; return v }
  const calendar = /calendar/i.test(t.server)
  if (calendar) {
    const verb = /^(create|insert|add|quick_?add)/i.test(t.tool) ? 'New calendar event' : /delete|remove|cancel/i.test(t.tool) ? 'Delete a calendar event' : /respond|rsvp/i.test(t.tool) ? 'Answer a calendar invite' : 'Change a calendar event'
    lines.push(`📅 ${verb}, for your yes:`)
    if (a.what) lines.push(`_${a.what}_`)
    lines.push('')
    const title = take('summary') ?? take('title'); if (title != null) lines.push(`Title: ${whole(title)}`)
    const start = take('start'), end = take('end'); if (start != null) lines.push(`When: ${when(start)}${end != null ? ` to ${when(end)}` : ''}`)
    const where = take('location'); if (where != null) lines.push(`Where: ${whole(where)}`)
    const guests = [take('attendees'), take('attendeeEmails'), take('guests'), take('invitees')].filter(x => !empty(x)).map(guestList).join(', ')
    if (guests) lines.push(`Guests: ${guests}`, '(Google Calendar emails them)')
    const notes = take('description'); if (notes != null) lines.push(`Notes: ${whole(notes)}`)
  } else {
    const app = t.server.replace(/^claude_ai_/i, '').replace(/_/g, ' ')
    lines.push(`🔗 ${/share|permission/i.test(t.tool) ? 'Share a file' : `${t.tool.replace(/[_-]+/g, ' ')} in ${app}`}, for your yes:`)
    if (a.what) lines.push(`_${a.what}_`)
    lines.push('')
  }
  const rest = Object.keys(args).filter(k => args[k] !== undefined)
  if (rest.length) { lines.push(calendar ? 'Also:' : 'Details:'); for (const k of rest) lines.push(`${k}: ${shown(k, args[k])}`) }
  lines.push('', 'Say yes to do it.')
  return lines.join('\n')
}

/** One line for logs and notes: the tool, never the details. */
export const summaryOfAction = (a: ActionCheck): string => `${splitTool(a.tool)?.tool.replace(/_/g, ' ') ?? a.tool}${a.what ? ` (${a.what.slice(0, 200)})` : ''}`

/** Is this call exactly the act he said yes to? null = yes; else why not. */
export function actionMismatch(a: ActionCheck, tool: string, input: Record<string, unknown>): string | null {
  if (tool !== a.tool) return `he said yes to ${a.tool}, not ${tool}`
  return canonical(input) === canonical(a.args) ? null : 'the arguments are not the ones he said yes to'
}

// -------------------------------------------------------------------------------------------- the list on disk

export function readChecks(stateDir: string): Check[] {
  try { const j = JSON.parse(readFileSync(join(stateDir, EMAIL_FILES.checks), 'utf8')); return Array.isArray(j) ? j : [] } catch { return [] }
}

/** Saved whole (0600); only the 20 newest are kept, and the file copies of the ones that are done go. */
export function writeChecks(stateDir: string, list: Check[]): void {
  const keep = list.slice(-20)
  const p = join(stateDir, EMAIL_FILES.checks)
  writeFileSync(p + '.tmp', JSON.stringify(keep, null, 1) + '\n', { mode: 0o600 })
  renameSync(p + '.tmp', p)
  const live = new Set(keep.filter(c => ['shown', 'approved', 'sending'].includes(c.state)).map(c => c.id))
  for (const c of list) if (!live.has(c.id)) rmSync(join(stateDir, EMAIL_FILES.files, c.id), { recursive: true, force: true })
}

/** One line per event in <state>/email.log (0600): who, the subject, what happened. Never the words or a file's contents. */
export function logEmail(stateDir: string, rec: Record<string, unknown>, now = new Date()): void {
  const p = join(stateDir, EMAIL_FILES.log)
  try {
    if (existsSync(p) && lstatSync(p).size > 5 * 1024 * 1024) renameSync(p, p + '.1')
    writeFileSync(p, JSON.stringify({ ts: now.toISOString(), ...rec }) + '\n', { flag: 'a', mode: 0o600 })
  } catch { /* a log that can't be written never stops an email */ }
}

// -------------------------------------------------------------------------------------------- what he and the session read

export const doneText = (a: ActionCheck): string => `✅ Done: ${summaryOfAction(a)}`
export const notDoneText = (a: ActionCheck, why: string): string => `Not done: ${summaryOfAction(a)}: ${why.slice(0, 200)}`
export const sentText = (c: EmailCheck): string => `${EMAIL_MARK} Sent to ${[...c.to, ...c.cc, ...c.bcc].join(', ')}: ${c.subject}`
export const notSentText = (c: EmailCheck, why: string): string => `${EMAIL_MARK} The email to ${c.to.join(', ')} was not sent: ${why.slice(0, 200)}`
export const unknownText = (c: EmailCheck): string => `${EMAIL_MARK} I can't tell whether the email to ${c.to.join(', ')} ("${c.subject.slice(0, 60)}") went. Look in your Gmail's Sent folder before asking again. I won't retry on my own.`
export const EMAIL_NO = 'OK, not sending it.'
