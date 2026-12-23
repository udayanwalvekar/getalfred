// What a "WhatsApp logged this Mac out" report says, as one fixed word (20 Dec 2026). The first reports from other Macs
// (0.11.3, the first version that sent any) said only LOGGED_OUT: we couldn't tell a logout from that morning's update
// from one weeks old, from a Mac that was never linked, or from login files Alfred itself lost. The bridge works out
// which, and the report carries it (src/lib/break-report.ts). Only fixed words: never a number, a name or a time.
//
//   NEVER_LINKED[_<HOW>]   this Mac has never been connected. HOW its last link step ended (src/lib/link-watch.ts; the
//                        owner's yes to this fact, 23 Dec 2026):
//           NO_CODE      WhatsApp gave it no code to scan, or none it still took: ours to look at
//           NOT_SCANNED  a code was there and nobody scanned it: the person's step, nothing broken
//           none         not known: skipped at once, a scan that didn't hold, or last linked by a version before 0.11.9
//   AUTH_MISSING         no saved login, though this Mac was connected before (the login folder is gone: a link
//                        started again and not finished, or the files were removed)
//   AUTH_UNREADABLE      the saved login can't be read and there is no copy of it (a write cut off, src/lib/auth-state.ts)
//   AUTH_NOT_LINKED      the saved login holds no linked account (an earlier version replaced a cut-off one with a new,
//                        unlinked identity)
//   LOGGED_OUT_EARLIER   it was already logged out when this bridge started (an older logout, carried over: not this
//                        version's doing)
//   LOGGED_OUT_<WHEN>[_<HINT>]   WhatsApp said 401 to this bridge:
//     WHEN  LOGIN  before the link opened: WhatsApp refused the saved login (removed while Alfred was away or restarting)
//           LIVE   while the link was open: removed while connected (from the phone, or by WhatsApp)
//     HINT  the first that holds:
//           REPLACED  another client took over this login (440) in the last hour: two copies of one login
//           NEW_LINK  linked less than a day ago
//           AFTER_UPDATE / AFTER_RESTART, + _KILLED   this bridge started less than 10 minutes ago, after an update (the
//                     version changed) or another restart; _KILLED: the bridge before it did not finish writing the
//                     login before it ended (killed, crashed, or out of time)
//           WEB_VERSION  this try used another WhatsApp Web build than the last link that opened (each connection asks
//                     WhatsApp Web for its build: src/lib/wa-version.ts). Baileys issue #2110, 16 Dec 2026: "the
//                     retry started on [a new build] and received 401 / conflict / device_removed about 1.4 seconds
//                     later"; unproven, so it is counted before anything is changed
//           FLAPPING  10 or more connection attempts in the last hour

export const RECENT_START_MS = 10 * 60_000
export const NEW_LINK_MS = 24 * 3600_000
export const FLAPPING_ATTEMPTS = 10

export type LogoutContext = {
  /** logged out already when this bridge started (meta logged_out_at was set) */
  carriedOver: boolean
  /** the 401 came before the current connection opened */
  beforeOpen: boolean
  /** ms since this Mac was last linked, or null (unknown: linked by a version before 0.11.4) */
  linkAgeMs: number | null
  /** ms since this bridge started */
  processAgeMs: number
  /** the bridge before this one: its version, and whether it finished writing the login before it ended */
  prevRun: { version: string; clean: boolean } | null
  version: string
  /** 440s (another client took over this login) in the last hour */
  replacedLastHour: number
  /** connection attempts in the last hour */
  attemptsLastHour: number
  /** this try's WhatsApp Web build differs from the one of the last link that opened */
  webVersionChanged?: boolean
}

export function logoutCode(c: LogoutContext): string {
  if (c.carriedOver) return 'LOGGED_OUT_EARLIER'
  const base = c.beforeOpen ? 'LOGGED_OUT_LOGIN' : 'LOGGED_OUT_LIVE'
  let hint = ''
  if (c.replacedLastHour > 0) hint = 'REPLACED'
  else if (c.linkAgeMs != null && c.linkAgeMs >= 0 && c.linkAgeMs < NEW_LINK_MS) hint = 'NEW_LINK'
  else if (c.prevRun && c.processAgeMs < RECENT_START_MS) hint = `AFTER_${c.prevRun.version !== c.version ? 'UPDATE' : 'RESTART'}${c.prevRun.clean ? '' : '_KILLED'}`
  else if (c.webVersionChanged) hint = 'WEB_VERSION'
  else if (c.attemptsLastHour >= FLAPPING_ATTEMPTS) hint = 'FLAPPING'
  return hint ? `${base}_${hint}` : base
}

/** The report's code for a bridge that is logged out: its own word when it has one of the right shape, else LOGGED_OUT. */
export function reportedLogout(code: unknown): string {
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : 'LOGGED_OUT'
}
