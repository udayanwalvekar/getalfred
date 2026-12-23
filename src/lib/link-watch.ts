// Is there a code on the link screen that WhatsApp still takes? (23 Dec 2026.) Until 0.11.9 the link step drew something only
// when a code came. With none coming (no internet, a network that blocks WhatsApp, WhatsApp refusing) the screen stayed empty
// until Ctrl-C, and the setup then said "when you have your phone ... scan the code", as if there had been one. This keeps
// count for the screen, the page and the setup's last screen, and says how the link step ended, for the report.
//
// Pure: src/bridge.ts tells it what WhatsApp did and ticks it once a second (seconds the Mac was awake: a night's sleep in
// the middle is not two minutes without a code), and it calls back when the screen must change.

/** seconds without a code before the screen says none has come yet */
export const NO_CODE_YET_S = 15
/** seconds without a code before the link step stops trying and says so */
export const NO_CODE_END_S = 120
/** the link step's exit code when WhatsApp gave no code to scan (bin/cli link_whatsapp) */
export const NO_CODE_EXIT = 4
/** how the last link step here ended (<state>/link-end): one of the words below, or no file = not known */
export const LINK_END = 'link-end'

/**
 * How the link step ended, from what this Mac saw:
 *   NO_CODE      no code to scan was there at the end, and it had been trying long enough to say so. Also after a code that
 *                came once and was then followed by refusals only.
 *   NOT_SCANNED  a code WhatsApp still took was on the screen, and nothing had come of it. (WhatsApp tells this Mac nothing
 *                about a phone that refuses by itself: one with too many linked devices looks like nobody scanning.)
 *   UNKNOWN      neither is sure: a scan was made and the link didn't hold, WhatsApp closed the connection on a code for a
 *                reason of its own, or it ended in the seconds between two codes
 *   null         it ended before a code could be expected (skipped at once): it says nothing new
 */
export type LinkEnd = 'NO_CODE' | 'NOT_SCANNED' | 'UNKNOWN'

/** WhatsApp's ordinary closes while a code waits: its codes ran out or the connection was lost (408), or it dropped (428) */
const ORDINARY = new Set([408, 428])
/** "restart required": the normal close right after a scan */
const RESTART = 515

export class CodeWatch {
  /** a code WhatsApp still takes is on the screen */
  live = false
  private came = false
  /** the phone scanned a code: 'here' = its connection is still open, 'next' = the link is being finished on a new one */
  private scan: 'here' | 'next' | null = null
  private sinceScan = 0
  private doubt = false
  private waited = 0
  private over = false
  private on: { waiting: () => void; notYet: () => void; giveUp: () => void; slow?: () => void }
  private yetS: number
  private endS: number

  constructor(on: { waiting: () => void; notYet: () => void; giveUp: () => void; slow?: () => void }, yetS = NO_CODE_YET_S, endS = NO_CODE_END_S) {
    this.on = on; this.yetS = yetS; this.endS = endS
  }

  /**
   * WhatsApp gave a code. true = show it. Not one made after a scan on the same connection: its library's timer goes on until
   * WhatsApp closes that connection, and such a code is dead (it covered "Scanned", and the scan was forgotten).
   */
  code(): boolean {
    if (this.scan === 'here') return false
    if (this.scan) this.doubt = true // codes again after a scan: that link didn't hold
    this.live = true; this.came = true; this.scan = null; this.waited = 0
    return true
  }

  /** the phone scanned it: WhatsApp now closes this connection and takes the login on a new one */
  scanned(): void { this.live = false; this.scan = 'here'; this.sinceScan = 0 }

  /** the connection closed: a code on the screen is dead with it */
  closed(status: number | undefined): void {
    if (this.over) return
    const scanned = this.scan
    if (scanned) this.scan = 'next'
    if (scanned && status === RESTART) return
    if ((this.live && !ORDINARY.has(status ?? 0) && status !== RESTART) || scanned) this.doubt = true
    const had = this.live
    this.live = false
    if (scanned) return // a scanned login that doesn't open: no code is coming, the link is being finished or fails
    if (had) this.on.waiting()
  }

  /** WhatsApp refused the login this step had, and the step starts over with a new one: a code is due again */
  startedOver(): void { this.scan = null; this.live = false; this.waited = 0; this.on.waiting() }

  /** once a second */
  tick(): void {
    if (this.over || this.live) return
    if (this.scan) {
      if (++this.sinceScan === this.yetS) this.on.slow?.() // still being finished: what to check. No end: a link half made is not cut off
      return
    }
    this.waited++
    if (this.waited === this.yetS) this.on.notYet()
    if (this.waited === this.endS) { this.over = true; this.on.giveUp() }
  }

  /** linked: nothing more to say here, whatever happens to the link after this */
  linked(): void { this.over = true; this.live = false; this.scan = 'next' }

  /** `refused`: WhatsApp turned the login itself down twice and the step ended on that */
  end(refused = false): LinkEnd | null {
    if (this.live) return this.doubt ? 'UNKNOWN' : 'NOT_SCANNED'
    if (this.scan) return 'UNKNOWN'
    if (this.waited >= this.yetS) return 'NO_CODE'
    if (this.came || this.doubt) return 'UNKNOWN'
    return refused ? 'NO_CODE' : null
  }
}
