// Read-only access to his full WhatsApp history via WhatsApp Desktop's local
// database. We never open the live file: we copy it (+ its WAL/SHM journal, so
// the copy is consistent) into our own folder and read the copy.
//
// Chats and messages are referred to as "c<id>" / "m<id>" refs so phone numbers
// and WhatsApp ids never reach Claude's transcript or his chat.

import { CLI, PRODUCT } from './product.ts'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transcribe as localTranscribe } from './transcribe.ts'
import { KIT_DIR } from './paths.ts'

export const DEFAULT_CHATSTORAGE = join(
  homedir(), 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared/ChatStorage.sqlite',
)
const APPLE_EPOCH = 978307200
// 0 = person, 1 = group, 4 = community; 2 broadcast lists, 3 status, 5 channels are excluded.
const CHAT_TYPES = '(0,1,4)'

export type ChatInfo = {
  ref: string
  name: string
  kind: 'person' | 'group' | 'community'
  lastAt: string | null
  lastText: string | null
  unread: number
  archived: boolean
}
export type Msg = {
  ref: string
  chat: string
  at: string
  from: string // "me" or a display name
  text: string
  /** true = the message has a photo/video/voice note/document that get_media can fetch (from this Mac, or from WhatsApp with the key the Mac keeps) */
  file?: boolean
}
/** A message's file, copied out of WhatsApp's folder by the history helper (or downloaded with the key WhatsApp on this Mac keeps) into the bridge's own folder. */
export type MediaResult = { ref: string; kind: string; path: string; title?: string; transcript?: string; transcriptError?: string }
/** `newContact`: not a chat at all but someone saved by number (contact_add, src/lib/new-contacts.ts); `ref` is then "k<n>". */
export type ResolvedChat = { ref: string; name: string; jid: string; isGroup: boolean; newContact?: true }

/**
 * Words that mean his own "Message yourself" chat in any chat argument (read_chat chat "me"). The chat is
 * found from his own WhatsApp id, which the bridge knows once it is connected, so no fixed chat ref is
 * ever needed (refs differ on every Mac).
 */
export const SELF_ALIASES = new Set(['me', 'self', 'myself', 'message yourself', 'my chat', 'my own chat'])

/** Does his message read as introducing people (not "let's meet at 5")? */
export function isIntro(text: string): boolean {
  const t = text.toLowerCase().trim()
  if (t.endsWith('?')) return false // "can someone make an intro to Stripe?" asks for one
  if (/please meet|connecting you\b(?! to the)|make (this|an|the) intro|making (this|an|the) intro|make this introduction/.test(t)) return true
  // "rhea meet omar, omar meet rhea": a name meets a name, both ways
  const pairs = [...t.matchAll(/\b([a-z][a-z'-]+),? meet ([a-z][a-z'-]+)\b/g)].map(m => [m[1], m[2]])
  return pairs.some(([a, b]) => pairs.some(([c, d]) => c === b && d === a))
}

export class HistoryError extends Error {}

function iso(appleSecs: number | null): string | null {
  if (appleSecs == null) return null
  return new Date((appleSecs + APPLE_EPOCH) * 1000).toISOString()
}

/** A message's text as read_chat shows it: its words, or a label like "[image]" for media without words. */
function msgText(r: { text?: unknown; type?: unknown; title?: unknown; mediaPath?: unknown }): string {
  let text = r.text == null ? '' : String(r.text)
  const t = Number(r.type)
  if (!text) {
    // Type 10 rows are system notices (e.g. "messages are end-to-end
    // encrypted"), not voice notes or media.
    if (t === 10) text = '[system notice]'
    else if (t === 8 && r.title) text = `[document: ${r.title}]`
    else text = TYPE_LABEL[t] ?? (r.mediaPath ? '[media]' : '[no text]')
  } else if (t === 1 || t === 2 || t === 8) {
    text = `${TYPE_LABEL[t]} ${text}`
  }
  return text
}

function kindOf(t: number): ChatInfo['kind'] {
  return t === 1 ? 'group' : t === 4 ? 'community' : 'person'
}

/** Message types that carry a file, and what to call them. */
const MEDIA_KIND: Record<number, string> = { 1: 'image', 2: 'video', 3: 'voice note', 8: 'document', 11: 'gif', 15: 'sticker' }

/** What the bridge's live WhatsApp link needs to download a file WhatsApp on this Mac never downloaded. */
export type MediaFetch = {
  kind: string
  /** the 32-byte file key */
  mediaKey: Buffer
  url?: string
  directPath?: string
  mime?: string
  /** the message's WhatsApp key: needed only to ask the sender's phone to upload it again */
  key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }
}
export type MediaFetcher = (m: MediaFetch) => Promise<Buffer>
const MAX_FETCH_BYTES = 100 * 1024 * 1024

/** The bytes of length-delimited field `n` of a protobuf message (WhatsApp keeps media keys and paths this way). */
export function pbBytes(buf: Buffer, n: number): Buffer | null {
  let i = 0
  const varint = (): number => {
    let v = 0, mul = 1, c: number
    do {
      if (i >= buf.length) throw new Error('truncated')
      c = buf[i++]!; v += (c & 0x7f) * mul; mul *= 128
    } while (c & 0x80)
    return v
  }
  try {
    while (i < buf.length) {
      const k = varint(), f = Math.floor(k / 8), w = k % 8
      if (w === 0) varint()
      else if (w === 1) i += 8
      else if (w === 5) i += 4
      else if (w === 2) {
        const len = varint()
        if (i + len > buf.length) return null
        if (f === n) return buf.subarray(i, i + len)
        i += len
      } else return null
    }
  } catch { return null }
  return null
}

const EXT_BY_MIME: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/heic': '.heic',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'audio/ogg': '.opus', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac',
  'application/pdf': '.pdf', 'text/csv': '.csv', 'text/plain': '.txt', 'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
}
/** The name ending for a fetched file: from the document's own name, else its type. Only plain endings. */
function fetchedExt(kind: string, mime?: string, title?: string): string {
  const fromTitle = kind === 'document' && title ? /\.([A-Za-z0-9]{1,8})$/.exec(title)?.[0] : undefined
  if (fromTitle) return fromTitle.toLowerCase()
  const fromMime = mime ? EXT_BY_MIME[mime.split(';')[0]!.trim().toLowerCase()] : undefined
  if (fromMime) return fromMime
  return ({ image: '.jpg', video: '.mp4', gif: '.mp4', 'voice note': '.opus', sticker: '.webp' } as Record<string, string>)[kind] ?? '.bin'
}

const TYPE_LABEL: Record<number, string> = {
  1: '[image]', 2: '[video]', 3: '[voice note]', 4: '[contact]', 5: '[location]',
  8: '[document]', 11: '[gif]', 15: '[sticker]', 14: '[deleted]',
}

/** What the copy child reported; `timedOut` = it was killed because it did not finish in time. */
export type CopyResult = {
  stamp?: string; unchanged?: boolean; missing?: boolean; error?: string; timedOut?: boolean
  /** helper only: where it wrote the copy, its process id, whether it has Full Disk Access, whether macOS refused the file */
  tmp?: string; pid?: number; fda?: boolean; denied?: boolean; needsFda?: boolean
  /** helper "media" answers: where it put the file's copy, or that the file is too big */
  path?: string; tooBig?: boolean
  /** helper only (14 Nov 2026): the job ran past the helper's own deadline and was stopped; treated like a timeout */
  slow?: boolean
}
export type Copier = (src: string, tmp: string, prevStamp: string, timeoutMs: number) => Promise<CopyResult>

const COPY_SCRIPT = fileURLToPath(new URL('./history-copy.ts', import.meta.url))

/**
 * Runs history-copy.ts in a child process and SIGKILLs it on timeout. Every file call into
 * WhatsApp's folder happens there, never on the bridge's main thread (see history-copy.ts).
 */
export const childCopier: Copier = (src, tmp, prevStamp, timeoutMs) => new Promise(resolve => {
  let out = ''
  let done = false
  const child = spawn(process.execPath, [COPY_SCRIPT, src, tmp, prevStamp], { stdio: ['ignore', 'pipe', 'ignore'] })
  const finish = (r: CopyResult) => {
    if (done) return
    done = true
    clearTimeout(timer)
    resolve(r)
  }
  const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ timedOut: true }) }, timeoutMs)
  child.stdout!.on('data', d => { if (out.length < 10_000) out += d })
  child.on('error', e => finish({ error: String(e.message) }))
  child.on('close', code => {
    const line = out.trim().split('\n').pop() ?? ''
    try { finish(JSON.parse(line)) } catch { finish({ error: `copy exited ${code} without a result` }) }
  })
})

/**
 * One request to the history helper (src/native/wa-history-copy.c) over its local socket.
 * We never half-close the socket: the helper reads a closed asker as "gave up" and skips the work.
 */
export function askHelper(socketPath: string, request: string, timeoutMs: number): Promise<CopyResult & { ok?: boolean }> {
  return new Promise(resolve => {
    let out = ''
    let done = false
    const sock = connect(socketPath)
    const finish = (r: CopyResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      sock.destroy()
      resolve(r)
    }
    const parse = () => {
      try { finish(JSON.parse(out.trim().split('\n')[0] ?? '')) } catch { finish({ error: 'the history helper gave no usable answer' }) }
    }
    const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs)
    sock.on('connect', () => sock.write(request + '\n'))
    sock.on('data', d => { if (out.length < 10_000) out += d; if (out.includes('\n')) parse() })
    sock.on('error', e => finish({
      error: `the history helper is not answering (${(e as NodeJS.ErrnoException).code ?? e.message}). launchd restarts it by itself; `
        + 'if this lasts, a macOS pop-up for wa-history-copy may be waiting on the Mac screen for Allow',
    }))
    sock.on('close', parse)
  })
}

/**
 * Asks the history helper for the copy instead of opening WhatsApp's folder from a process
 * the bridge started. macOS's Allow lasts only as long as the asking process lives, and for
 * anything the bridge spawns that process is the bridge, so every bridge restart brought
 * the pop-up back (11 Nov 2026). The helper is its own long-lived launchd agent.
 */
export const helperCopier = (socketPath: string): Copier => async (_src, tmp, prevStamp, timeoutMs) => {
  const r = await askHelper(socketPath, `copy ${prevStamp}`, timeoutMs)
  if (r.stamp && !r.unchanged && r.tmp !== tmp) {
    return { ...r, stamp: undefined, error: 'the history helper writes its copy to a different folder than this bridge reads' }
  }
  return r
}

export const HISTORY_BLOCKED_HELPER = 'WhatsApp history can\'t be read right now: the Mac is holding access to WhatsApp\'s data. '
  + 'Most likely the macOS pop-up "wa-history-copy would like to access data from other apps" is waiting on the Mac screen for Allow '
  + `(it shows once after a Mac restart; giving wa-history-copy Full Disk Access once stops it for good: ${CLI()} history). `
  + 'Replies to him still work. Tell him in one line, then try again in a few minutes.'

/** The helper has Full Disk Access (so no pop-up can be the cause) and still did not answer in time. */
export const HISTORY_HELPER_SLOW = 'WhatsApp history can\'t be read right now: the history helper did not answer in time. '
  + 'No pop-up is involved (it has Full Disk Access). Replies to him still work. Try again in a minute: a stuck copy is stopped by the helper itself; '
  + `if it repeats for several minutes, run scripts/history-helper.sh status (in ${KIT_DIR}).`

export const HISTORY_BLOCKED = 'WhatsApp history can\'t be read right now: the Mac did not let the bridge open WhatsApp\'s data in time. '
  + 'Most likely a macOS prompt "node would like to access data from other apps" is waiting on the Mac screen for Allow. '
  + 'Replies to him still work. Tell him in one line, then try again in a few minutes.'

/** The one step only he can do, said as what he will see and what to drag (never a keyboard shortcut). */
const FDA_STEP = `at his Mac he asks Claude (the Claude app, or any Claude chat there) "turn on ${PRODUCT.title}'s old chats" (or runs ${CLI()} history in Terminal): `
  + 'it opens System Settings on Full Disk Access and a Finder window with the file wa-history-copy selected; '
  + 'he drags that file into the Full Disk Access list and leaves its switch on (macOS may ask for his Mac password or fingerprint)'

export const HISTORY_DENIED = 'WhatsApp history can\'t be read: macOS refused wa-history-copy access to WhatsApp\'s data '
  + `(most likely "Don't Allow" was clicked on its pop-up). Fix, only he can do it on the Mac: ${FDA_STEP}. `
  + `When he says it is done, run scripts/history-helper.sh restart (in ${KIT_DIR}) and try again. Replies to him still work. Tell him in one line.`

export const HISTORY_NEEDS_FDA = 'WhatsApp history can\'t be read yet: the history helper is in no-pop-up mode and waits for a one-time step only he can do on the Mac: '
  + `${FDA_STEP}. `
  + 'After that no pop-up can come and chats become readable by themselves within about two minutes (the helper restarts itself to pick the switch up). '
  + 'Replies to him still work. Tell him in one line.'

export const HISTORY_NEEDS_HELPER = 'WhatsApp history can\'t be read: the history helper is not installed on this Mac '
  + '(nothing else may open WhatsApp\'s data: that would put a macOS pop-up on his screen). '
  + `He sets it up at his Mac: he asks Claude there "turn on ${PRODUCT.title}'s old chats" (it needs WhatsApp for Mac; Claude gets it if missing). Replies to him still work. Tell him in one line.`

export const MEDIA_NEEDS_HELPER = 'Photos, voice notes and documents can only be fetched through the history helper (wa-history-copy), '
  + `which is not in use by this bridge yet (${CLI()} history installs it). Nothing else may open WhatsApp's folder (that would put a macOS pop-up on his screen). Tell him in one line.`

export class History {
  private src: string
  private dir: string
  private db: DatabaseSync | null = null
  private copiedAt = 0
  private srcStamp = ''
  private maxAgeMs: number
  private refreshing: Promise<void> | null = null
  private copier: Copier
  private copyTimeoutMs: number
  private blockedCooldownMs: number
  private blockedUntil = 0
  private blockedMsg = HISTORY_BLOCKED
  private helperSocket: string | null
  /** true (the kit's bridge): never copy with a child of the bridge, only through the installed helper */
  private requireHelper: boolean
  /** The helper process that made the last copy (null = the bridge's own child did, or none yet). */
  helper: { pid: number; fda: boolean } | null = null
  private onEvent: (event: string, data: Record<string, unknown>) => void
  private transcriber: (path: string) => Promise<string | null>
  private transcribing = new Map<string, Promise<string | null>>()
  /** Set by the bridge once it runs: downloads a file WhatsApp on this Mac never downloaded, over the bridge's own WhatsApp link. */
  fetcher: MediaFetcher | null = null
  /** One download per message: a second ask while the first is on its way waits for it (one retry request to the phone at most). */
  private fetching = new Map<number, Promise<string>>()
  /** the copy we read has ZWAMEDIAITEM's download columns (every WhatsApp for Mac seen so far; checked so an older one still reads) */
  private keyCol = new WeakMap<DatabaseSync, boolean>()
  /** his own WhatsApp ids ("<number>@s.whatsapp.net", "<lid>@lid"), from the bridge once it is connected */
  private selfJids: () => string[] = () => []

  constructor(opts: {
    source?: string; workDir: string; maxAgeMs?: number
    copier?: Copier; copyTimeoutMs?: number; blockedCooldownMs?: number
    /** Socket of the history helper. Used whenever the socket file exists; otherwise the bridge's own child copies. */
    helperSocket?: string
    onEvent?: (event: string, data: Record<string, unknown>) => void
    /** voice notes -> text on this Mac (whisper.cpp); never a paid service */
    transcribe?: (path: string) => Promise<string | null>
    /** never fall back to a copy made by the bridge's own child (that would be a macOS pop-up named "node") */
    requireHelper?: boolean
  }) {
    this.requireHelper = !!opts.requireHelper
    this.src = opts.source ?? DEFAULT_CHATSTORAGE
    this.dir = opts.workDir
    this.maxAgeMs = opts.maxAgeMs ?? 30_000
    this.copier = opts.copier ?? childCopier
    this.helperSocket = opts.helperSocket ?? null
    this.copyTimeoutMs = opts.copyTimeoutMs ?? 20_000 // a normal copy of his 240 MB history takes ~0.3 s
    this.blockedCooldownMs = opts.blockedCooldownMs ?? 2 * 60_000
    this.onEvent = opts.onEvent ?? (() => {})
    this.transcriber = opts.transcribe ?? localTranscribe
  }

  /** Is the helper installed? Then only it may touch WhatsApp's folder ("installed" = its socket or lock file exists). */
  private viaHelper(): boolean {
    return !!this.helperSocket && (existsSync(this.helperSocket) || existsSync(this.helperSocket + '.lock'))
  }

  /**
   * Take a fresh consistent copy if ours is old and WhatsApp has written since.
   * Uses SQLite's online backup from a read-only connection (consistent even while
   * WhatsApp writes), in a child process with a timeout (see history-copy.ts): if
   * macOS holds the file access, this fails fast with HISTORY_BLOCKED instead of
   * freezing the bridge, and doesn't try again for a cooldown (no pile of prompts).
   */
  async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing
    const now = Date.now()
    if (this.db && now - this.copiedAt < this.maxAgeMs) return
    if (now < this.blockedUntil) throw new HistoryError(this.blockedMsg)
    this.refreshing = (async () => {
      mkdirSync(this.dir, { recursive: true })
      const dst = join(this.dir, 'ChatStorage.sqlite')
      const tmp = dst + '.new'
      const t0 = Date.now()
      // Once the helper is installed (its socket exists) only the helper touches WhatsApp's folder:
      // falling back to our own child would put a second pop-up, named "node", on his screen.
      // "Installed" = its socket or its lock file exists (the socket is briefly absent while the helper restarts).
      const viaHelper = this.viaHelper()
      if (!viaHelper && this.requireHelper) throw new HistoryError(HISTORY_NEEDS_HELPER)
      const copier = viaHelper ? helperCopier(this.helperSocket!) : this.copier
      const r = await copier(this.src, tmp, this.db ? this.srcStamp : '', this.copyTimeoutMs)
      const ms = Date.now() - t0
      if (viaHelper && r.pid && (r.pid !== this.helper?.pid || !!r.fda !== this.helper?.fda)) {
        this.helper = { pid: r.pid, fda: !!r.fda }
        this.onEvent('history_helper', { pid: r.pid, fullDiskAccess: !!r.fda })
      }
      if (r.timedOut || r.slow) {
        this.blockedMsg = !viaHelper ? HISTORY_BLOCKED : this.helper?.fda ? HISTORY_HELPER_SLOW : HISTORY_BLOCKED_HELPER
        // The long pause is there so a waiting pop-up is not asked again and again. With Full Disk
        // Access there is no pop-up, and the helper stops a stuck copy by itself (15 s), so only a
        // short pause: on 14 Nov a 2-minute pause kept history down even after the helper was fine.
        const cooldownMs = this.blockedMsg === HISTORY_HELPER_SLOW ? Math.min(this.blockedCooldownMs, 15_000) : this.blockedCooldownMs
        this.blockedUntil = Date.now() + cooldownMs
        this.onEvent('history_copy_timeout', { ms, cooldownMs, via: viaHelper ? 'helper' : 'child', ...(r.slow ? { stoppedByHelper: r.error } : {}) })
        throw new HistoryError(this.blockedMsg)
      }
      if (r.needsFda) {
        // The helper answers this at once (nothing to protect); a short pause only, so history comes back soon after he flips the switch.
        this.blockedUntil = Date.now() + Math.min(this.blockedCooldownMs, 15_000)
        this.blockedMsg = HISTORY_NEEDS_FDA
        this.onEvent('history_needs_full_disk_access', {})
        throw new HistoryError(this.blockedMsg)
      }
      if (r.denied) {
        this.blockedUntil = Date.now() + this.blockedCooldownMs
        this.blockedMsg = HISTORY_DENIED
        this.onEvent('history_copy_denied', { ms, error: r.error })
        throw new HistoryError(this.blockedMsg)
      }
      if (r.missing) throw new HistoryError('WhatsApp Desktop history not found on this Mac')
      if (r.error || !r.stamp) {
        this.onEvent('history_copy_failed', { ms, error: r.error ?? 'no stamp' })
        throw new HistoryError(`could not copy WhatsApp history: ${r.error ?? 'no result'}`)
      }
      if (ms > 5000) this.onEvent('history_copy_slow', { ms })
      if (r.unchanged && this.db) {
        this.copiedAt = Date.now()
        return
      }
      this.db?.close()
      renameSync(tmp, dst)
      this.db = new DatabaseSync(dst, { readOnly: true })
      this.copiedAt = Date.now()
      this.srcStamp = r.stamp
    })().finally(() => { this.refreshing = null })
    return this.refreshing
  }

  open(): DatabaseSync {
    if (!this.db) throw new HistoryError('History not loaded yet; try again in a moment')
    return this.db
  }

  close(): void {
    this.db?.close()
    this.db = null
  }

  /** "the message's file can be downloaded": WhatsApp on this Mac keeps its key (a file it never downloaded has one too) */
  private get hasKeyExpr(): string {
    const db = this.open()
    let has = this.keyCol.get(db)
    if (has == null) {
      const cols = new Set((db.prepare('PRAGMA table_info(ZWAMEDIAITEM)').all() as any[]).map(c => String(c.name)))
      has = ['ZMEDIAKEY', 'ZMEDIAURL', 'ZMETADATA', 'ZVCARDNAME', 'ZVCARDSTRING', 'ZFILESIZE'].every(c => cols.has(c))
      this.keyCol.set(db, has)
    }
    return has ? 'mi.ZMEDIAKEY IS NOT NULL' : '0'
  }

  private senderExpr = `
    CASE WHEN m.ZISFROMME=1 THEN 'me'
         WHEN s.ZSESSIONTYPE=0 THEN COALESCE(s.ZPARTNERNAME,'them')
         ELSE COALESCE(NULLIF(gm.ZCONTACTNAME,''), NULLIF(gm.ZFIRSTNAME,''), pn.ZPUSHNAME, NULLIF(m.ZPUSHNAME,''), 'someone') END`
  private msgJoins = `
    FROM ZWAMESSAGE m
    JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
    LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
    LEFT JOIN ZWAPROFILEPUSHNAME pn ON pn.ZJID = gm.ZMEMBERJID
    LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM`

  private rowToMsg = (r: any): Msg => {
    const text = msgText(r)
    const t = Number(r.type)
    const m: Msg = { ref: `m${r.pk}`, chat: r.chat ?? '', at: iso(Number(r.date))!, from: r.sender, text }
    if ((r.mediaPath || r.hasKey) && MEDIA_KIND[t]) m.file = true
    return m
  }

  /**
   * "Older than this message" for paging. Message refs (Z_PK) are NOT in date order: WhatsApp
   * gives messages it syncs later (older history pulled from the phone) higher numbers than newer
   * ones, so paging by "ref < before" stopped dead part-way back (12 Nov 2026: one chat's export
   * ended at 26 Jun although messages went back to January). We page by (date, ref) instead.
   */
  private olderThan(beforeRef: string | undefined, chatPk?: number): { sql: string; args: number[] } {
    if (!beforeRef) return { sql: '', args: [] }
    const pk = Number(beforeRef.trim().replace(/^m/, ''))
    const r = Number.isInteger(pk)
      ? this.open().prepare('SELECT ZMESSAGEDATE d, ZCHATSESSION c FROM ZWAMESSAGE WHERE Z_PK=?').get(pk) as any
      : undefined
    if (!r) throw new HistoryError(`No message ${beforeRef}`)
    if (chatPk != null && Number(r.c) !== chatPk) throw new HistoryError(`${beforeRef} is not a message of that chat`)
    if (r.d == null) return { sql: 'AND m.ZMESSAGEDATE IS NULL AND m.Z_PK < ?', args: [pk] }
    return { sql: 'AND (m.ZMESSAGEDATE < ? OR (m.ZMESSAGEDATE = ? AND m.Z_PK < ?) OR m.ZMESSAGEDATE IS NULL)', args: [Number(r.d), Number(r.d), pk] }
  }

  listChats(opts: { query?: string; limit?: number; kind?: 'person' | 'group' | 'any'; activeWithinDays?: number } = {}): ChatInfo[] {
    const db = this.open()
    const where: string[] = [`s.ZSESSIONTYPE IN ${CHAT_TYPES}`, 'COALESCE(s.ZREMOVED,0)=0', 's.ZPARTNERNAME IS NOT NULL']
    const args: any[] = []
    if (opts.query) { where.push('s.ZPARTNERNAME LIKE ? ESCAPE \'\\\''); args.push(`%${likeEscape(opts.query)}%`) }
    if (opts.kind === 'person') where.push('s.ZSESSIONTYPE=0')
    if (opts.kind === 'group') where.push('s.ZSESSIONTYPE IN (1,4)')
    const nowApple = Date.now() / 1000 - APPLE_EPOCH
    const outer = opts.activeWithinDays ? 'WHERE d >= ?' : ''
    // The chat row's own preview columns can't be trusted (15 Nov 2026): WhatsApp for Mac now stores
    // ZLASTMESSAGETEXT as an encoded blob, and gives pinned chats a sort key thousands of years ahead
    // in ZLASTMESSAGEDATE. Preview text and time come from the message ZLASTMESSAGE points at (the one
    // WhatsApp shows in its own list), the same row read_chat shows. A chat without that pointer keeps
    // its own date only if it is not in the future.
    const rows = db.prepare(`
      SELECT * FROM (
        SELECT s.Z_PK pk, s.ZPARTNERNAME name, s.ZSESSIONTYPE t, s.ZUNREADCOUNT u, s.ZARCHIVED a,
               COALESCE(m.ZMESSAGEDATE, CASE WHEN s.ZLASTMESSAGEDATE <= ? THEN s.ZLASTMESSAGEDATE END) d,
               m.ZTEXT text, m.ZMESSAGETYPE type, mi.ZTITLE title, mi.ZMEDIALOCALPATH mediaPath, m.Z_PK mpk
        FROM ZWACHATSESSION s
        LEFT JOIN ZWAMESSAGE m ON m.Z_PK = s.ZLASTMESSAGE AND m.ZCHATSESSION = s.Z_PK
        LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM
        WHERE ${where.join(' AND ')}
      ) ${outer} ORDER BY d IS NULL, d DESC LIMIT ?`)
      .all(nowApple + 86400, ...args, ...(opts.activeWithinDays ? [nowApple - opts.activeWithinDays * 86400] : []), Math.min(opts.limit ?? 30, 200)) as any[]
    return rows.map(r => ({
      ref: `c${r.pk}`, name: r.name, kind: kindOf(Number(r.t)), lastAt: iso(r.d == null ? null : Number(r.d)),
      lastText: r.mpk == null ? null : msgText(r).slice(0, 140), unread: Number(r.u ?? 0), archived: !!r.a,
    }))
  }

  /**
   * Every name in his WhatsApp: chat names, group members' saved and first names, and the names people set for
   * themselves. Only for the gap line's name guard (src/lib/gap-reports.ts): never shown or sent anywhere.
   */
  allNames(): string[] {
    const db = this.open()
    const out: string[] = []
    const take = (sql: string) => { try { for (const r of db.prepare(sql).all() as any[]) if (r.n) out.push(String(r.n)) } catch { /* a column or table this WhatsApp for Mac lacks */ } }
    take('SELECT ZPARTNERNAME n FROM ZWACHATSESSION WHERE ZPARTNERNAME IS NOT NULL')
    take('SELECT ZCONTACTNAME n FROM ZWAGROUPMEMBER WHERE ZCONTACTNAME IS NOT NULL')
    take('SELECT ZFIRSTNAME n FROM ZWAGROUPMEMBER WHERE ZFIRSTNAME IS NOT NULL')
    take('SELECT ZPUSHNAME n FROM ZWAPROFILEPUSHNAME WHERE ZPUSHNAME IS NOT NULL')
    return out
  }

  /** The bridge tells History who he is, so "me" finds his own chat on any Mac. */
  setSelf(jids: () => string[]): void { this.selfJids = jids }

  /**
   * His own "Message yourself" chat, found by his own WhatsApp id (phone or LID form). If WhatsApp on the
   * Mac stores it under neither, the one person-chat it names "You" is used, and only if there is exactly one.
   */
  selfChat(): ResolvedChat {
    const db = this.open()
    const jids = this.selfJids().filter(j => /^[\w.-]+@(s\.whatsapp\.net|lid)$/.test(j))
    const sql = `SELECT Z_PK pk, ZPARTNERNAME name, ZCONTACTJID jid FROM ZWACHATSESSION WHERE ZSESSIONTYPE=0 AND COALESCE(ZREMOVED,0)=0`
    let rows = jids.length ? db.prepare(`${sql} AND ZCONTACTJID IN (${jids.map(() => '?').join(',')})`).all(...jids) as any[] : []
    if (!rows.length) rows = (db.prepare(`${sql} AND ZPARTNERNAME = 'You'`).all() as any[]).filter(r => /^[\w.-]+@(s\.whatsapp\.net|lid)$/.test(r.jid ?? ''))
    if (rows.length !== 1) {
      throw new HistoryError(jids.length
        ? 'His own "Message yourself" chat is not in WhatsApp on this Mac yet (it appears there once he has written in it from any device). Use list_chats if you need another chat.'
        : 'His own chat is not known yet: WhatsApp is not connected. Try again in a minute.')
    }
    const r = rows[0]
    return { ref: `c${r.pk}`, name: r.name ?? 'You', jid: r.jid, isGroup: false }
  }

  /**
   * One-to-one chats a name he typed can mean: the saved name (case-insensitive), else (unless exactOnly) every chat
   * whose name starts with those words ("Sam" -> "Sam Lee", "Sam Patel"). Talk for me starts only on exactly one.
   */
  findPeople(query: string, exactOnly = false): ResolvedChat[] {
    const db = this.open()
    const q = query.trim()
    const ok = (r: any) => /^[\w.-]+@(s\.whatsapp\.net|lid)$/.test(r.jid ?? '')
    const toChat = (r: any): ResolvedChat => ({ ref: `c${r.pk}`, name: r.name, jid: r.jid, isGroup: false })
    const base = 'SELECT Z_PK pk, ZPARTNERNAME name, ZCONTACTJID jid FROM ZWACHATSESSION WHERE ZSESSIONTYPE=0 AND COALESCE(ZREMOVED,0)=0'
    const exact = (db.prepare(`${base} AND ZPARTNERNAME = ? COLLATE NOCASE`).all(q) as any[]).filter(ok)
    if (exact.length || exactOnly) return exact.map(toChat)
    return (db.prepare(`${base} AND ZPARTNERNAME LIKE ? ESCAPE '\\'`).all(`${likeEscape(q)} %`) as any[]).filter(ok).map(toChat)
  }
  /** Group chats with exactly this name (case-insensitive): "talk for me with Book Club" is refused by name. */
  findGroups(query: string): ResolvedChat[] {
    const rows = this.open().prepare(`SELECT Z_PK pk, ZPARTNERNAME name, ZCONTACTJID jid FROM ZWACHATSESSION
      WHERE ZSESSIONTYPE IN (1,4) AND COALESCE(ZREMOVED,0)=0 AND ZPARTNERNAME = ? COLLATE NOCASE`).all(query.trim()) as any[]
    return rows.map(r => ({ ref: `c${r.pk}`, name: r.name, jid: r.jid ?? '', isGroup: true }))
  }

  /**
   * Group admin: someone in this group by the exact name this Mac shows for them there (his saved name for them, their
   * first name, or the name they set themselves), for people he has no chat with. Exact and unique, or null. People who
   * left are not counted.
   */
  groupMember(groupRef: string, name: string): { name: string; jid: string } | null {
    const db = this.open()
    const pk = /^c(\d+)$/.exec(String(groupRef).trim())
    const want = String(name ?? '').trim().toLowerCase()
    if (!pk || !want) return null
    const hasActive = (db.prepare('PRAGMA table_info(ZWAGROUPMEMBER)').all() as any[]).some(c => c.name === 'ZISACTIVE')
    const rows = db.prepare(`SELECT gm.ZMEMBERJID jid, gm.ZCONTACTNAME cn, gm.ZFIRSTNAME fn, pn.ZPUSHNAME pn FROM ZWAGROUPMEMBER gm
      LEFT JOIN ZWAPROFILEPUSHNAME pn ON pn.ZJID = gm.ZMEMBERJID WHERE gm.ZCHATSESSION = ?${hasActive ? ' AND COALESCE(gm.ZISACTIVE, 1) = 1' : ''}`).all(Number(pk[1])) as any[]
    for (const field of ['cn', 'fn', 'pn'] as const) {
      const hits = rows.filter(r => typeof r[field] === 'string' && r[field].trim().toLowerCase() === want && /^[\w.-]+@(s\.whatsapp\.net|lid)$/.test(r.jid ?? ''))
      const jids = [...new Set(hits.map(r => r.jid as string))]
      // a name they set themselves is shown the way WhatsApp shows it, "~Ines", so it is never taken for his saved contact
      if (jids.length === 1) return { name: `${field === 'pn' ? '~' : ''}${String(hits[0][field]).trim()}`, jid: jids[0]! }
      if (jids.length > 1) return null // two people go by this name there: never a guess
    }
    return null
  }

  /** People in this group whose name there starts with these words (at most `max`), for "which one did he mean?". */
  groupMembersLike(groupRef: string, query: string, max = 3): { name: string; jid: string }[] {
    const db = this.open()
    const pk = /^c(\d+)$/.exec(String(groupRef).trim())
    const want = String(query ?? '').trim().toLowerCase()
    if (!pk || !want) return []
    const hasActive = (db.prepare('PRAGMA table_info(ZWAGROUPMEMBER)').all() as any[]).some(c => c.name === 'ZISACTIVE')
    const rows = db.prepare(`SELECT gm.ZMEMBERJID jid, gm.ZCONTACTNAME cn, gm.ZFIRSTNAME fn, pn.ZPUSHNAME pn FROM ZWAGROUPMEMBER gm
      LEFT JOIN ZWAPROFILEPUSHNAME pn ON pn.ZJID = gm.ZMEMBERJID WHERE gm.ZCHATSESSION = ?${hasActive ? ' AND COALESCE(gm.ZISACTIVE, 1) = 1' : ''}`).all(Number(pk[1])) as any[]
    const out: { name: string; jid: string }[] = []
    for (const r of rows) {
      if (!/^[\w.-]+@(s\.whatsapp\.net|lid)$/.test(r.jid ?? '')) continue
      const field = (['cn', 'fn', 'pn'] as const).find(f => typeof r[f] === 'string' && r[f].trim().toLowerCase().startsWith(want))
      if (field && !out.some(o => o.jid === r.jid)) out.push({ name: `${field === 'pn' ? '~' : ''}${String(r[field]).trim()}`, jid: r.jid })
    }
    return out.slice(0, max)
  }

  /**
   * His small groups (at most two people more than these) that already have every one of these people, by name, newest
   * first. A person is known in a group by their phone id or their private id: the private one is found from his other
   * chats of the same name (WhatsApp for Mac keeps a private-id chat or a status chat for them). Left members don't count.
   */
  groupsWith(chatRefs: string[], extraIds?: Map<string, string[]>): string[] {
    const db = this.open()
    const bare = (j: string) => String(j ?? '').split('@')[0]!.split(':')[0]!
    const people = chatRefs.map(ref => {
      const row = db.prepare('SELECT ZPARTNERNAME name, ZCONTACTJID jid FROM ZWACHATSESSION WHERE Z_PK = ? AND ZSESSIONTYPE = 0').get(Number(String(ref).replace(/^c/, ''))) as any
      if (!row?.jid) return new Set<string>()
      const ids = new Set([bare(row.jid), ...(extraIds?.get(ref) ?? []).map(bare)])
      if (row.name) for (const o of db.prepare("SELECT ZCONTACTJID jid FROM ZWACHATSESSION WHERE ZPARTNERNAME = ? AND ZCONTACTJID LIKE '%@lid%'").all(row.name) as any[]) ids.add(bare(o.jid))
      return ids
    })
    if (!people.length || people.some(p => !p.size)) return []
    const me = new Set(this.selfJids().map(bare).filter(Boolean))
    const hasActive = (db.prepare('PRAGMA table_info(ZWAGROUPMEMBER)').all() as any[]).some(c => c.name === 'ZISACTIVE')
    const rows = db.prepare(`
      SELECT s.Z_PK pk, s.ZPARTNERNAME name, gm.ZMEMBERJID jid, ${hasActive ? 'gm.ZISACTIVE' : '1'} active
      FROM ZWAGROUPMEMBER gm JOIN ZWACHATSESSION s ON s.Z_PK = gm.ZCHATSESSION
      WHERE s.ZSESSIONTYPE = 1 AND COALESCE(s.ZREMOVED, 0) = 0 ORDER BY s.ZLASTMESSAGEDATE DESC`).all() as any[]
    const groups = new Map<number, { name: string; ids: Set<string>; meIn: boolean; meLeft: boolean }>()
    for (const r of rows) {
      const g = groups.get(r.pk) ?? { name: String(r.name ?? 'a group'), ids: new Set<string>(), meIn: false, meLeft: false }
      const id = bare(r.jid)
      // him: never counted as one of the others; a group he has left can't be written in
      if (me.has(id)) { if (Number(r.active) === 1) g.meIn = true; else g.meLeft = true }
      else if (Number(r.active) === 1) g.ids.add(id)
      groups.set(r.pk, g)
    }
    return [...groups.values()]
      .filter(g => !(g.meLeft && !g.meIn) && g.ids.size <= people.length + 2 && people.every(p => [...p].some(id => g.ids.has(id))))
      .map(g => g.name)
  }


  /** Exact (case-insensitive) chat name, a "c123" ref, or "me" (his own chat). Must be unique. */
  resolveChat(nameOrRef: string): ResolvedChat {
    if (SELF_ALIASES.has(nameOrRef.trim().toLowerCase())) return this.selfChat()
    const db = this.open()
    const ref = /^c\d+$/.exec(nameOrRef.trim())
    const rows = (ref
      ? db.prepare(`SELECT Z_PK pk, ZPARTNERNAME name, ZCONTACTJID jid, ZSESSIONTYPE t FROM ZWACHATSESSION
          WHERE Z_PK=? AND ZSESSIONTYPE IN ${CHAT_TYPES} AND COALESCE(ZREMOVED,0)=0`).all(Number(nameOrRef.trim().slice(1)))
      : db.prepare(`SELECT Z_PK pk, ZPARTNERNAME name, ZCONTACTJID jid, ZSESSIONTYPE t FROM ZWACHATSESSION
          WHERE ZPARTNERNAME = ? COLLATE NOCASE AND ZSESSIONTYPE IN ${CHAT_TYPES} AND COALESCE(ZREMOVED,0)=0`).all(nameOrRef.trim())
    ) as any[]
    if (!rows.length) throw new HistoryError(`No chat named exactly "${nameOrRef}". Use list_chats to find the exact name or ref.`)
    if (rows.length > 1) {
      throw new HistoryError(`"${nameOrRef}" matches ${rows.length} chats (${rows.map(r => 'c' + r.pk).join(', ')}). Use the ref of the right one.`)
    }
    const r = rows[0]
    if (!/^[\w.-]+@(s\.whatsapp\.net|lid|g\.us)$/.test(r.jid ?? '')) throw new HistoryError(`Chat ${nameOrRef} has no usable WhatsApp id`)
    return { ref: `c${r.pk}`, name: r.name, jid: r.jid, isGroup: r.jid.endsWith('@g.us') }
  }

  /**
   * One page of a chat, oldest first. `more` = there are older messages: pass `before` (the oldest
   * ref of this page) to get the page before it, until `more` is false.
   */
  readChat(nameOrRef: string, opts: { limit?: number; beforeRef?: string } = {}): { chat: ResolvedChat; messages: Msg[]; more: boolean; before?: string } {
    const chat = this.resolveChat(nameOrRef)
    const db = this.open()
    const chatPk = Number(chat.ref.slice(1))
    const older = this.olderThan(opts.beforeRef, chatPk)
    const limit = Math.max(1, Math.min(opts.limit ?? 40, 300))
    const rows = db.prepare(`
      SELECT m.Z_PK pk, s.ZPARTNERNAME chat, m.ZMESSAGEDATE date, m.ZTEXT text, m.ZMESSAGETYPE type,
             mi.ZMEDIALOCALPATH mediaPath, ${this.hasKeyExpr} hasKey, mi.ZTITLE title, ${this.senderExpr} sender
      ${this.msgJoins}
      WHERE m.ZCHATSESSION = ? ${older.sql}
      ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`).all(chatPk, ...older.args, limit + 1) as any[]
    const more = rows.length > limit
    const messages = rows.slice(0, limit).reverse().map(this.rowToMsg)
    return { chat, messages, more, ...(more ? { before: messages[0]!.ref } : {}) }
  }

  /**
   * All words must appear (case-insensitive). Newest first, at most 300 per call: to see more,
   * pass the last (oldest) ref of a page as `beforeRef`.
   */
  search(opts: { query: string; chat?: string; sinceDays?: number; limit?: number; kind?: 'person' | 'group' | 'any'; beforeRef?: string }): Msg[] {
    const db = this.open()
    const words = opts.query.split(/\s+/).map(w => w.trim()).filter(Boolean)
    if (!words.length) throw new HistoryError('Empty search')
    const where = [`s.ZSESSIONTYPE IN ${CHAT_TYPES}`]
    const args: any[] = []
    for (const w of words) { where.push("m.ZTEXT LIKE ? ESCAPE '\\'"); args.push(`%${likeEscape(w)}%`) }
    if (opts.chat) { where.push('m.ZCHATSESSION = ?'); args.push(Number(this.resolveChat(opts.chat).ref.slice(1))) }
    if (opts.kind === 'person') where.push('s.ZSESSIONTYPE=0')
    if (opts.kind === 'group') where.push('s.ZSESSIONTYPE IN (1,4)')
    if (opts.sinceDays) { where.push('m.ZMESSAGEDATE >= ?'); args.push(Date.now() / 1000 - APPLE_EPOCH - opts.sinceDays * 86400) }
    const older = this.olderThan(opts.beforeRef)
    args.push(...older.args, Math.max(1, Math.min(opts.limit ?? 50, 300)))
    const rows = db.prepare(`
      SELECT m.Z_PK pk, s.ZPARTNERNAME chat, m.ZMESSAGEDATE date, m.ZTEXT text, m.ZMESSAGETYPE type,
             mi.ZMEDIALOCALPATH mediaPath, ${this.hasKeyExpr} hasKey, mi.ZTITLE title, ${this.senderExpr} sender
      ${this.msgJoins}
      WHERE ${where.join(' AND ')} ${older.sql}
      ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`).all(...args) as any[]
    return rows.map(this.rowToMsg)
  }

  /**
   * His own recent introductions (group intro, 30 Nov 2026, the first user's words: "look at all the group chats I have
   * made and across WhatsApp, see how I introduce, and then do that"): his own messages in groups that read as an intro
   * ("please meet", "connecting you", "make this intro", "X meet Y, Y meet X"), newest first, one per group, with his
   * other messages there within 3 minutes of it (an intro often goes as two messages). A "let's meet at 5" is not one.
   * The session gets these in its rules, so it writes the way he does without having to look.
   */
  myIntros(max = 3, maxChars = 450, sentByUs: (id: string) => boolean = () => false): { chat: string; at: string; text: string }[] {
    const db = this.open()
    // the phrases isIntro looks for, so a busy group's "meeting" and "intro call" lines don't crowd out his real intros
    const rows = db.prepare(`
      SELECT m.Z_PK pk, m.ZCHATSESSION chat, s.ZPARTNERNAME name, m.ZMESSAGEDATE date, m.ZTEXT text, m.ZSTANZAID sid
      FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
      WHERE s.ZSESSIONTYPE IN (1,4) AND m.ZISFROMME=1 AND m.ZTEXT IS NOT NULL
        AND (m.ZTEXT LIKE '%please meet%' OR m.ZTEXT LIKE '%connecting you%' OR m.ZTEXT LIKE '%this intro%' OR m.ZTEXT LIKE '%an intro%' OR m.ZTEXT LIKE '%the intro%' OR m.ZTEXT LIKE '% meet %')
      ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT 1000`).all() as any[]
    const near = db.prepare(`
      SELECT ZTEXT text, ZSTANZAID sid FROM ZWAMESSAGE
      WHERE ZCHATSESSION = ? AND ZISFROMME=1 AND ZTEXT IS NOT NULL AND ZMESSAGEDATE BETWEEN ? AND ?
      ORDER BY ZMESSAGEDATE, Z_PK`)
    const out: { chat: string; at: string; text: string }[] = []
    const seen = new Set<number>()
    for (const r of rows) {
      if (out.length >= max) break
      // what this assistant sent shows in WhatsApp as his: never its own intros as the model of his
      if (seen.has(r.chat) || (r.sid && sentByUs(String(r.sid))) || !isIntro(String(r.text))) continue
      seen.add(r.chat)
      const d = Number(r.date)
      const all = (near.all(r.chat, d - 180, d + 180) as any[]).filter(x => !(x.sid && sentByUs(String(x.sid)))).map(x => String(x.text).trim()).filter(Boolean)
      // no numbers or addresses in what the session reads as his style: an @-mention is a number, and so is a phone
      let text = all.join('\n\n').replace(/@\d{5,}/g, '@someone').replace(/\+?\d[\d ()-]{7,}\d/g, '[number]').replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
      if (text.length > maxChars) text = text.slice(0, maxChars).replace(/\s+\S*$/, '') + ' …'
      out.push({ chat: String(r.name ?? 'a group'), at: iso(d)!, text })
    }
    return out
  }

  /**
   * A message's photo, video, sticker, document or voice note, read-only. WhatsApp's own folder is
   * opened only by the history helper (never by the bridge: that is a macOS pop-up), which copies
   * the one file into the bridge's folder. A file WhatsApp on this Mac never downloaded (or has since removed)
   * is downloaded over the bridge's own WhatsApp link with the key the Mac keeps for it (fetchMissing).
   * Voice notes come with a transcript made on this Mac.
   */
  async media(msgRef: string, o: { fetch?: boolean; transcribe?: boolean } = {}): Promise<MediaResult> {
    const pk = Number(msgRef.trim().replace(/^m/, ''))
    const r = (Number.isInteger(pk) ? this.open().prepare(`
      SELECT m.ZMESSAGETYPE type, mi.ZMEDIALOCALPATH path, mi.ZTITLE title
      FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
      LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM
      WHERE m.Z_PK = ? AND s.ZSESSIONTYPE IN ${CHAT_TYPES}`).get(pk) : undefined) as any
    if (!r) throw new HistoryError(`No message ${msgRef}`)
    const kind = MEDIA_KIND[Number(r.type)]
    if (!kind) throw new HistoryError(`${msgRef} has no photo, video, voice note or document`)
    const rel = String(r.path ?? '')
    // `fetch: false` (a forward being put up): only what WhatsApp on this Mac has, never a download before his yes
    if (!rel && o.fetch === false) throw new HistoryError(`WhatsApp on this Mac never downloaded the ${kind} of ${msgRef}`)
    const path = rel ? await this.copyFromMac(rel, kind, msgRef, pk, o.fetch !== false) : await this.fetchMissing(pk, kind, msgRef)
    const out: MediaResult = { ref: `m${pk}`, kind, path }
    if (r.title) out.title = String(r.title)
    // (a voice note being forwarded needs no transcript: `transcribe: false`)
    if (kind === 'voice note' && o.transcribe !== false) {
      const cached = path + '.txt'
      if (existsSync(cached)) out.transcript = readFileSync(cached, 'utf8')
      else {
        // One run per file: a retry while a long note is still being transcribed waits for the same run.
        let run = this.transcribing.get(path)
        if (!run) {
          run = this.transcriber(path).catch(() => null).then(t => { if (t) writeFileSync(cached, t); return t })
            .finally(() => this.transcribing.delete(path))
          this.transcribing.set(path, run)
        }
        const t = await run
        if (t) out.transcript = t
        else out.transcriptError = 'could not transcribe it on this Mac'
      }
    }
    return out
  }

  /** A file WhatsApp on this Mac has: the history helper copies it into our folder. Gone from the Mac: fetched like one never downloaded. */
  private async copyFromMac(rel: string, kind: string, msgRef: string, pk: number, fetch = true): Promise<string> {
    if (rel.startsWith('/') || rel.split('/').includes('..') || !/^[\w@.+\- /]+$/.test(rel)) throw new HistoryError(`${msgRef} has an unusual file location; not fetched`)
    if (!this.viaHelper()) throw new HistoryError(MEDIA_NEEDS_HELPER)
    const a = await askHelper(this.helperSocket!, `media ${rel}`, this.copyTimeoutMs)
    if (a.timedOut || a.slow) throw new HistoryError(this.helper?.fda ? HISTORY_HELPER_SLOW : HISTORY_BLOCKED_HELPER)
    if (a.needsFda) throw new HistoryError(HISTORY_NEEDS_FDA)
    if (a.denied) throw new HistoryError(HISTORY_DENIED)
    if (a.missing) {
      if (this.fetcher && fetch) return this.fetchMissing(pk, kind, msgRef)
      throw new HistoryError(`The ${kind} of ${msgRef} is no longer on this Mac (WhatsApp removed its file)`)
    }
    if (a.tooBig) throw new HistoryError(`The ${kind} of ${msgRef} is too big to fetch (over 100 MB)`)
    if (a.error || !a.path) throw new HistoryError(`could not fetch the ${kind} of ${msgRef}: ${a.error ?? 'no answer'}`)
    // The copy must sit in our own folder, nothing else.
    if (dirname(resolve(a.path)) !== resolve(this.dir) || !existsSync(a.path)) throw new HistoryError('the history helper put the file somewhere this bridge does not read')
    return a.path
  }

  /**
   * A file WhatsApp on this Mac never downloaded (or has since removed). Its row still holds what the phone
   * would use to download it: the file key (ZMEDIAKEY), the link (ZMEDIAURL, valid for some weeks), the
   * server path (ZMETADATA) and the file's SHA-256 (ZVCARDNAME). The bridge's live link downloads and
   * decrypts it (asking the sender's phone to upload it again when the link has expired); the result must
   * match the SHA-256 WhatsApp recorded, or it is thrown away. Kept in our folder as fetched-m<id>, so the
   * second ask does not download again. Nothing is sent to anyone and nothing is marked read.
   */
  private fetchMissing(pk: number, kind: string, msgRef: string): Promise<string> {
    let run = this.fetching.get(pk)
    if (!run) {
      run = this.fetchMissingOnce(pk, kind, msgRef).finally(() => this.fetching.delete(pk))
      this.fetching.set(pk, run)
    }
    return run
  }

  private async fetchMissingOnce(pk: number, kind: string, msgRef: string): Promise<string> {
    const notHere = `WhatsApp on this Mac never downloaded the ${kind} of ${msgRef}`
    const later = 'He can open that chat in WhatsApp on the Mac and tap the file; then try again.'
    if (this.hasKeyExpr === '0') throw new HistoryError(`${notHere} (it keeps only files that were opened or auto-downloaded). ${later}`)
    const r = this.open().prepare(`
      SELECT m.ZSTANZAID id, m.ZISFROMME fromMe, s.ZCONTACTJID jid, s.ZSESSIONTYPE t, gm.ZMEMBERJID participant,
             mi.ZMEDIAKEY mediaKey, mi.ZMEDIAURL url, mi.ZMETADATA meta, mi.ZVCARDNAME sha, mi.ZVCARDSTRING mime,
             mi.ZFILESIZE size, mi.ZTITLE title
      FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
      LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
      LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM
      WHERE m.Z_PK = ?`).get(pk) as any
    const mediaKey = r?.mediaKey ? pbBytes(Buffer.from(r.mediaKey as Uint8Array), 1) : null
    if (!r || !mediaKey || mediaKey.length !== 32 || !r.id || !r.jid) throw new HistoryError(`${notHere}, and it has no download key, so it cannot be fetched. ${later}`)
    if (!this.fetcher) throw new HistoryError(`${notHere}; fetching it needs the bridge's WhatsApp link, which is not running`)
    if (Number(r.size) > MAX_FETCH_BYTES) throw new HistoryError(`The ${kind} of ${msgRef} is too big to fetch (over 100 MB)`)
    const mime = r.mime ? String(r.mime) : undefined
    const out = join(this.dir, `fetched-m${pk}${fetchedExt(kind, mime, r.title ? String(r.title) : undefined)}`)
    const want = typeof r.sha === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(r.sha) ? r.sha : null
    // fetched before: used again only while it is still this message's file (refs can be reused after WhatsApp rebuilds its data)
    if (existsSync(out) && statSync(out).size > 0) {
      if (!want || createHash('sha256').update(readFileSync(out)).digest('base64') === want) return out
      rmSync(out, { force: true })
    }
    const meta = r.meta ? pbBytes(Buffer.from(r.meta as Uint8Array), 4) : null
    const directPath = meta && meta[0] === 0x2f ? meta.toString('utf8') : undefined // "/o1/v/..." or "/v/t62..."
    const url = typeof r.url === 'string' && /^https:\/\/[a-z0-9.-]+\.whatsapp\.net\//i.test(r.url) ? r.url : undefined
    if (!url && !directPath) throw new HistoryError(`${notHere}, and WhatsApp kept no download link for it, so it cannot be fetched. ${later}`)
    const isGroup = Number(r.t) !== 0
    if (isGroup && !r.fromMe && !r.participant) throw new HistoryError(`${notHere}, and it can't tell who sent it in that group, so it cannot be fetched. ${later}`)
    let buf: Buffer
    try {
      buf = await this.fetcher({
        kind, mediaKey, url, directPath, mime,
        key: { remoteJid: String(r.jid), id: String(r.id), fromMe: !!r.fromMe, ...(isGroup && !r.fromMe ? { participant: String(r.participant) } : {}) },
      })
    } catch (e) {
      const status = (e as any)?.output?.statusCode ?? (e as any)?.status
      // no links, WhatsApp ids or numbers in what the session reads
      const msg = String((e as Error)?.message ?? e).replace(/https?:\/\/\S+/g, '').replace(/\S+@(s\.whatsapp\.net|lid|g\.us|c\.us)\b/g, '').replace(/\+?\d{9,}/g, '').replace(/\s+/g, ' ').trim()
      const why = (/^Failed to fetch stream/i.test(msg) || !msg) && status ? `WhatsApp's server answered ${status}` : msg.slice(0, 160)
      this.onEvent('media_fetch_failed', { ref: msgRef, error: why })
      throw new HistoryError(`${notHere}, and downloading it from WhatsApp failed (${why || 'no answer'}). `
        + 'If the sender\'s phone no longer has it, it is gone; otherwise he can open that chat in WhatsApp on the Mac and tap the file.')
    }
    if (buf.length > MAX_FETCH_BYTES) throw new HistoryError(`The ${kind} of ${msgRef} is too big to fetch (over 100 MB)`)
    const got = createHash('sha256').update(buf).digest('base64')
    if (want && got !== want) {
      this.onEvent('media_fetch_mismatch', { ref: msgRef, bytes: buf.length })
      throw new HistoryError(`${notHere}; a download came back but did not match the file WhatsApp recorded, so it was thrown away`)
    }
    mkdirSync(this.dir, { recursive: true })
    try {
      writeFileSync(out + '.part', buf)
      renameSync(out + '.part', out)
    } catch (e) {
      rmSync(out + '.part', { force: true })
      throw new HistoryError(`the ${kind} of ${msgRef} was downloaded but could not be saved: ${(e as Error).message}`)
    }
    this.onEvent('media_fetched', { ref: msgRef, kind, bytes: buf.length, checked: !!want })
    return out
  }

  /** Chats where someone else spoke last, recently: candidates for "who's waiting on me". */
  waitingOnMe(opts: { withinHours?: number; limit?: number; kind?: 'person' | 'group' | 'any' } = {}): (ChatInfo & { lastFrom: string })[] {
    const db = this.open()
    const since = Date.now() / 1000 - APPLE_EPOCH - (opts.withinHours ?? 48) * 3600
    const kindSql = opts.kind === 'group' ? 'AND s.ZSESSIONTYPE IN (1,4)' : opts.kind === 'any' ? '' : 'AND s.ZSESSIONTYPE=0'
    const rows = db.prepare(`
      SELECT s.Z_PK pk, s.ZPARTNERNAME name, s.ZSESSIONTYPE t, m.ZMESSAGEDATE d, m.ZTEXT lt, s.ZUNREADCOUNT u, s.ZARCHIVED a,
             ${this.senderExpr} sender
      FROM ZWACHATSESSION s
      JOIN ZWAMESSAGE m ON m.Z_PK = (
        SELECT Z_PK FROM ZWAMESSAGE WHERE ZCHATSESSION = s.Z_PK AND ZMESSAGETYPE <> 10 ORDER BY ZMESSAGEDATE DESC LIMIT 1)
      LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
      LEFT JOIN ZWAPROFILEPUSHNAME pn ON pn.ZJID = gm.ZMEMBERJID
      WHERE s.ZSESSIONTYPE IN ${CHAT_TYPES} ${kindSql} AND COALESCE(s.ZREMOVED,0)=0 AND COALESCE(s.ZARCHIVED,0)=0
        AND m.ZISFROMME = 0 AND m.ZMESSAGEDATE >= ?
      ORDER BY m.ZMESSAGEDATE DESC LIMIT ?`).all(since, Math.min(opts.limit ?? 40, 200)) as any[]
    return rows.map(r => ({
      ref: `c${r.pk}`, name: r.name, kind: kindOf(Number(r.t)), lastAt: iso(Number(r.d)),
      lastText: r.lt ? String(r.lt).slice(0, 200) : null, unread: Number(r.u ?? 0), archived: !!r.a, lastFrom: r.sender,
    }))
  }

  /** The newest message of a chat (archiving a chat names it, the way WhatsApp's own apps do). Null = an empty chat. */
  lastMessage(chatRef: string): { key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }; ts: number } | null {
    const chat = this.resolveChat(chatRef)
    const r = this.open().prepare(`
      SELECT m.ZSTANZAID id, m.ZISFROMME fromMe, m.ZMESSAGEDATE d, gm.ZMEMBERJID participant
      FROM ZWAMESSAGE m LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
      WHERE m.ZCHATSESSION = ? AND m.ZSTANZAID IS NOT NULL AND m.ZMESSAGETYPE <> 10
      ORDER BY m.ZMESSAGEDATE DESC LIMIT 1`).get(Number(chat.ref.slice(1))) as any
    if (!r?.id) return null
    const key: { remoteJid: string; id: string; fromMe: boolean; participant?: string } = { remoteJid: chat.jid, id: String(r.id), fromMe: !!r.fromMe }
    if (chat.isGroup && !r.fromMe && r.participant) key.participant = String(r.participant)
    return { key, ts: Math.round(Number(r.d) + APPLE_EPOCH) }
  }

  /** What a reaction needs to point at a message. */
  messageKey(msgRef: string): { chat: ResolvedChat; key: { remoteJid: string; id: string; fromMe: boolean; participant?: string }; text: string; type?: number; media?: string; ts?: number } {
    const db = this.open()
    const r = db.prepare(`
      SELECT m.ZSTANZAID id, m.ZISFROMME fromMe, m.ZTEXT text, m.ZMESSAGETYPE type, s.Z_PK chatPk, gm.ZMEMBERJID participant, m.ZMESSAGEDATE date
      FROM ZWAMESSAGE m JOIN ZWACHATSESSION s ON s.Z_PK = m.ZCHATSESSION
      LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
      WHERE m.Z_PK = ?`).get(Number(msgRef.replace(/^m/, ''))) as any
    if (!r?.id) throw new HistoryError(`No message ${msgRef}`)
    const chat = this.resolveChat(`c${r.chatPk}`)
    const key: { remoteJid: string; id: string; fromMe: boolean; participant?: string } = {
      remoteJid: chat.jid, id: r.id, fromMe: !!r.fromMe,
    }
    if (chat.isGroup && !r.fromMe) {
      if (!r.participant) throw new HistoryError(`Can't tell who sent ${msgRef} in that group`)
      key.participant = r.participant
    }
    const media = MEDIA_KIND[Number(r.type)]
    // ts (unix s): when it was sent (WhatsApp lets his own message be edited for 15 minutes, deleted for everyone for about two days)
    return { chat, key, text: r.text ?? '', type: Number(r.type), ...(media ? { media } : {}), ...(r.date != null ? { ts: Math.round(Number(r.date) + APPLE_EPOCH) } : {}) }
  }

  /** His chat with this WhatsApp id (a person's phone number or private id, or a group), or null: names people the way he knows them. */
  chatByJid(jid: string): ResolvedChat | null {
    const bare = String(jid ?? '').replace(/:\d+(?=@)/, '')
    if (!/^[\w.-]+@(s\.whatsapp\.net|lid|g\.us)$/.test(bare)) return null
    const r = this.open().prepare(`SELECT Z_PK pk, ZPARTNERNAME name, ZCONTACTJID jid FROM ZWACHATSESSION
      WHERE ZCONTACTJID = ? AND ZSESSIONTYPE IN ${CHAT_TYPES} AND COALESCE(ZREMOVED,0)=0 ORDER BY ZLASTMESSAGEDATE DESC LIMIT 1`).get(bare) as any
    return r ? { ref: `c${r.pk}`, name: String(r.name ?? ''), jid: String(r.jid), isGroup: String(r.jid).endsWith('@g.us') } : null
  }

  /**
   * What "mark read" needs: the chat's unread incoming messages, newest first.
   * ZUNREADCOUNT is the badge count; -1 means he marked the chat unread by hand
   * (then the newest incoming message is enough to clear it).
   */
  unreadKeys(nameOrRef: string, max = 100): { chat: ResolvedChat; unread: number; keys: { remoteJid: string; id: string; fromMe: boolean; participant?: string }[]; lastTs: number } {
    const chat = this.resolveChat(nameOrRef)
    const db = this.open()
    const pk = Number(chat.ref.slice(1))
    const s = db.prepare('SELECT ZUNREADCOUNT u FROM ZWACHATSESSION WHERE Z_PK=?').get(pk) as any
    const count = Number(s?.u ?? 0)
    if (count === 0) throw new HistoryError(`${chat.name} has no unread messages`)
    const n = count < 0 ? 1 : Math.min(count, max)
    const rows = db.prepare(`
      SELECT m.ZSTANZAID id, m.ZMESSAGEDATE date, gm.ZMEMBERJID participant
      FROM ZWAMESSAGE m LEFT JOIN ZWAGROUPMEMBER gm ON gm.Z_PK = m.ZGROUPMEMBER
      WHERE m.ZCHATSESSION = ? AND m.ZISFROMME = 0 AND m.ZMESSAGETYPE <> 10 AND m.ZSTANZAID IS NOT NULL
      ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`).all(pk, n) as any[]
    const keys: { remoteJid: string; id: string; fromMe: boolean; participant?: string }[] = []
    let lastTs = 0
    for (const r of rows) {
      if (chat.isGroup && !r.participant) continue // a group receipt must name the sender
      const k: { remoteJid: string; id: string; fromMe: boolean; participant?: string } = { remoteJid: chat.jid, id: r.id, fromMe: false }
      if (chat.isGroup) k.participant = r.participant
      if (!keys.length) lastTs = Math.round(Number(r.date) + APPLE_EPOCH)
      keys.push(k)
    }
    if (!keys.length) throw new HistoryError(`Can't find the unread messages in ${chat.name}`)
    return { chat, unread: count < 0 ? 1 : count, keys, lastTs }
  }

  /** WhatsApp id of the newest incoming message in a chat (mark-read checks nothing new arrived since the draft). */
  newestIncomingId(chatRef: string): string | null {
    const r = this.open().prepare(`SELECT ZSTANZAID id FROM ZWAMESSAGE WHERE ZCHATSESSION = ? AND ZISFROMME = 0 AND ZMESSAGETYPE <> 10
      AND ZSTANZAID IS NOT NULL ORDER BY ZMESSAGEDATE DESC, Z_PK DESC LIMIT 1`).get(Number(chatRef.replace(/^c/, ''))) as any
    return r?.id ?? null
  }

  /** A message by its WhatsApp id, as WhatsApp on this Mac has it: its ref and time (unix s), or null. */
  byWhatsAppId(waMsgId: string): { ref: string; at: number; type: number } | null {
    const r = this.open().prepare('SELECT Z_PK pk, ZMESSAGEDATE d, ZMESSAGETYPE t FROM ZWAMESSAGE WHERE ZSTANZAID=? ORDER BY Z_PK DESC LIMIT 1').get(waMsgId) as any
    return r ? { ref: `m${r.pk}`, at: Math.round(Number(r.d) + APPLE_EPOCH), type: Number(r.t) } : null
  }

  /** Did our message land? Looks for a sent row with this WhatsApp id. */
  confirmSent(waMsgId: string): boolean {
    const db = this.open()
    return !!db.prepare('SELECT 1 FROM ZWAMESSAGE WHERE ZSTANZAID=? AND ZISFROMME=1').get(waMsgId)
  }

  /**
   * The backstop (src/lib/backstop.ts): his own messages in his "Message yourself" chat since a time, oldest first, as
   * WhatsApp on this Mac has them, to compare with what the live link delivered. The chat is found only by his own
   * WhatsApp ids (phone and LID forms; never the "You" fallback of selfChat), and only a chat that is proven his is
   * read: `mine(id)` must know one of its own sent ids (a message the bridge put in his chat, or one the live link
   * delivered from it). On a Mac whose WhatsApp for Mac is signed in to someone else, the chat filed under his number
   * is that person's chat WITH him, and its "from me" rows are their words: never read. Null = no such chat (yet).
   * Newest first, then turned around: on a busy day the bridge's own bubbles alone pass any limit, so they are left out
   * here already (`skipPrefix`: the reply prefix). The WhatsApp id is returned for matching; it never goes to Claude.
   */
  selfChatSince(sinceUnix: number, o: { mine: (waId: string) => boolean; skipPrefix?: string; limit?: number }): SelfChatMsg[] | null {
    const jids = this.selfJids().filter(j => /^[\w.-]+@(s\.whatsapp\.net|lid)$/.test(j))
    if (!jids.length) return null
    const db = this.open()
    const chats = (db.prepare(`SELECT Z_PK pk FROM ZWACHATSESSION WHERE ZSESSIONTYPE=0 AND COALESCE(ZREMOVED,0)=0
      AND ZCONTACTJID IN (${jids.map(() => '?').join(',')})`).all(...jids) as any[]).map(r => Number(r.pk))
    const ids = db.prepare('SELECT ZSTANZAID id FROM ZWAMESSAGE WHERE ZCHATSESSION=? AND ZISFROMME=1 AND ZSTANZAID IS NOT NULL ORDER BY ZMESSAGEDATE DESC, Z_PK DESC LIMIT 500')
    const proven = chats.filter(pk => (ids.all(pk) as any[]).some(r => o.mine(String(r.id))))
    if (!proven.length) return null
    // the prefix counted in characters as SQLite counts them (an emoji outside the basic plane is one there, two in JS)
    const prefix = (o.skipPrefix ?? '').trim()
    const rows = db.prepare(`
      SELECT m.Z_PK pk, m.ZSTANZAID id, m.ZMESSAGEDATE date, m.ZTEXT text, m.ZMESSAGETYPE type,
             mi.ZMEDIALOCALPATH mediaPath, ${this.hasKeyExpr} hasKey, mi.ZTITLE title
      FROM ZWAMESSAGE m
      LEFT JOIN ZWAMEDIAITEM mi ON mi.Z_PK = m.ZMEDIAITEM
      WHERE m.ZCHATSESSION IN (${proven.map(() => '?').join(',')}) AND m.ZISFROMME = 1
        AND m.ZSTANZAID IS NOT NULL AND m.ZMESSAGEDATE >= ?
        ${prefix ? 'AND (m.ZTEXT IS NULL OR substr(m.ZTEXT, 1, ?) <> ?)' : ''}
      ORDER BY m.ZMESSAGEDATE DESC, m.Z_PK DESC LIMIT ?`)
      .all(...proven, sinceUnix - APPLE_EPOCH, ...(prefix ? [[...prefix].length, prefix] : []), o.limit ?? 200) as any[]
    return rows.reverse().map(r => ({
      ref: `m${r.pk}`, id: String(r.id), at: Math.round(Number(r.date) + APPLE_EPOCH), type: Number(r.type),
      text: r.text == null ? '' : String(r.text), label: msgText(r), file: !!((r.mediaPath || r.hasKey) && MEDIA_KIND[Number(r.type)]),
    }))
  }
}

/** One of his own messages in his "Message yourself" chat, as WhatsApp on this Mac has it (the backstop). */
export type SelfChatMsg = {
  ref: string
  /** WhatsApp's message id (the same id the live link reports) */
  id: string
  /** unix seconds */
  at: number
  /** WhatsApp's message type: 0 text, 1 image, 2 video, 3 voice note, 7 text with a link, 8 document, 11 gif, ... */
  type: number
  text: string
  /** what read_chat would show: the words, or "[voice note]" and the like */
  label: string
  /** WhatsApp on this Mac has the file, or its key: get_media can fetch it */
  file: boolean
}

function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, c => '\\' + c)
}
