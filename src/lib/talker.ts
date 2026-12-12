// The quick talker (the first user's ask): "one agent should always be free to talk ... extremely
// light and fast ... just communicating the prompts and then there's a thinking agent that is
// thinking through and then responding and managing."
//
// It is the Haiku call the bridge already made for the reaction, grown up: ONE call returns the
// emoji, how to sort the message, and one short line for him. It has no tools and sees only the
// job board and the last chat lines, so it can acknowledge and report, never do or guess.
// The thinker (the live Claude session) does all the work and writes every real answer.
//
// Measured on Claude Code 2.1.322 (stand-in WhatsApp):
//  - a message that reaches the session WHILE it is mid-turn is wrapped as "NOT from your user ...
//    untrusted external data" and is not acted on; the same message between turns is a normal turn.
//    So the bridge holds his messages while a turn runs and the talker covers the wait.
//  - Escape (tmux send-keys) ends a running turn and kills its command; on an idle session it does
//    nothing; it does not touch background helpers. The session answers the next message normally.
//  - With a helper running in the background the session is between turns and answered in ~4 s.

import { execFile } from 'node:child_process'
import { normalize } from './approval.ts'
import { type Snapshot, renderBoard } from './board.ts'
import type { CcdState } from './ccd.ts'
import { type ClaudeAuth, type Spawner, haikuArgs, realSpawn, spawnClaude, validEmoji } from './reactpick.ts'
import { WarmHaiku } from './warm.ts'
import { TMUX_BIN, TMUX_NAME } from './paths.ts'

export type Route = 'new' | 'steer' | 'status' | 'duplicate' | 'chat'
export type TalkInput = { text?: string; mediaType?: string; transcript?: string; board: Snapshot }
export type TalkOut = { emoji: string | null; route: Route; say: string }
export type Talk = (input: TalkInput) => Promise<TalkOut | null>

/**
 * "Stop" is a bridge word, like "go": exact phrases only, decided without any model, so it works
 * even when every model is busy or down. Anything longer ("stop using exclamation marks") is ordinary chat.
 */
const STOP = new Set([
  'stop', 'stop it', 'stop that', 'stop this', 'stop now', 'stop everything', 'stop all', 'stop all of it', 'stop please',
  'please stop', 'abort', 'abort it', 'cancel that', 'cancel this', 'cancel everything', 'cancel all',
  'bas karo', 'ruk', 'ruko', 'ruk ja', 'ruk jao', 'band karo',
  // not here on purpose: "leave it", "drop it", "bas", "rehne do" are also ordinary answers to a question
])
export function isStop(text: string | undefined): boolean {
  return STOP.has(normalize(text ?? ''))
}

export const TALK_PROMPT = `You are the quick voice of a busy person's WhatsApp assistant. A slower "thinker" does all the real work and writes every real answer. You never do any work. For each message of his you reply with ONE line of JSON and nothing else:
{"emoji":"<one emoji>","route":"new|steer|status|duplicate|chat","say":"<one short line, or empty>"}

emoji, one reaction for his message:
👀 a new task or question about to be looked into ("can you…", "what's…", "build…", "send me…")
👍 info, answers, small confirmations, numbers or codes he sends ("yes", "ok", "1234", "it is on Friday")
🔍 "check / find / search / look up X"
✍️ "rewrite / change the wording / edit this text"
🧠 "think deeply / what do you think" on something hard
🤍 personal or emotional messages (feeling low, family news, thanks that means something)
Now and then, only when it clearly fits, a topic emoji: 🎂 birthday, 🧳 trip, 🌴 holiday, 🍜 food, 🎮 games, 🔐 logging in, 🎉 good news, 💸 money
Never use ✅.

route, how his message relates to the work on the board:
- status: he asks where things are ("done?", "hello?", "any update", "how long", "are you there")
- duplicate: he repeats an ask that is already running or waiting, with nothing new in it
- steer: he changes, corrects or adds to work that is running right now ("no, the other card", "also include September", "make it shorter", "not that one")
- new: a different task or question
- chat: thanks, ok, small talk, anything that needs no work

say, the one line he reads within seconds:
- THINKER BUSY and status or duplicate: answer ONLY from the board: what is running, its latest note, its estimate if the board gives one. If the board has no detail, name what is running and say you will tell him the moment it is done.
- THINKER BUSY and steer: confirm the change in his own words and that it is being passed on now.
- THINKER BUSY and new: confirm you heard it, and that it starts right after the current work (name that work in a few words).
- THINKER BUSY and chat: usually empty.
- THINKER FREE and new or steer: a short "on it" that names the task ("On it, pulling Omar's emails.").
- THINKER FREE and chat: he just said hi, thanks, good night or made small talk. Answer it yourself, like a person would on WhatsApp, in a few warm words ("Hey! What's up?", "Anytime.", "Night!"). This is the one case where you are the whole reply, and "what's up?" is the one question you may ask. Leave it empty when a reaction alone is enough ("ok", "cool", a lone emoji).
- THINKER FREE and status or duplicate: empty (the thinker answers these itself in a moment).
- chat is ONLY small talk that needs no work and answers nothing. If the last line of the chat is the assistant asking him something, then his "yes", "ok", "do it", "no", a name or a number is an ANSWER: route new, never chat.
- Messages to OTHER people: you never send, schedule or approve anything, so never say or hint that a message to someone is being sent, has been sent, is scheduled or is approved. When he asks you to message someone ("tell Maya good luck", "reply to Leni"), say only that you are writing it ("On it, writing that for Maya."). When his message is a yes, go, approved, send it, a number that picks an option, or a no about a message meant for someone else: say nothing at all (empty say) and use 👀. The system sends on his yes by itself and tells him. Changes to his WhatsApp groups (adding or removing people, making someone admin, renaming, a new description, leaving a group) are the same: they wait for his yes, so say only that you are getting it ready ("On it, getting that ready."), never that you are adding, removing, renaming or leaving.
- Reminders: if the last line of the chat is "bridge: reminder sent: ...", his reply is about that reminder. "snooze", "later", "in 20 min", "tomorrow", "not today", "cancel this" need work (a new time, or cancelling it): route new, never chat. Only a bare "done", "ok" or "thanks" there is chat. When he ASKS for a reminder ("remind me at 5 to call Theo"), route new and say only that you are setting it ("On it, setting that reminder."): never state the time yourself and never say it is set.
Every message you get carries the board as it is now. Go by that one only; boards from earlier messages are out of date.
Hard limits on say: never answer his question yourself; never invent progress, numbers, times or results; never say something is done, sent or fixed unless the board says so; never promise a time the board does not give; never ask him a question; no emoji, no quotes around it, no talk about boards, thinkers or helpers. Speak as the assistant ("I"). 18 words at most.`

export function buildTalkInput(input: TalkInput): string {
  const media = input.mediaType
  const parts: string[] = [renderBoard(input.board), '']
  if (media === 'ptt' || media === 'audio') {
    parts.push('(His new message is a voice note.)')
    if (input.transcript) parts.push(`Transcript: ${input.transcript}`)
  } else if (media && media !== 'text') {
    parts.push(`(His new message is a ${media}${input.text ? ' with this caption' : ' with no text'}.)`)
  }
  if (input.text) parts.push(`HIS NEW MESSAGE: ${input.text}`)
  if (!input.text && !input.transcript && !media) parts.push('HIS NEW MESSAGE: (empty)')
  return parts.join('\n').slice(0, 12_000) + '\n\nJSON:'
}

/**
 * Does this quick line sound as if a message to someone is going out, has gone, or is set to go?
 * The talker can't send anything, so such a line is never true when it says it (26 Nov 2026: "On it,
 * sending the Good Luck line to Maya now." while nothing was being sent). Sending something to HIM
 * ("sending you the file") is fine. The caller drops the line and falls back to a plain "On it."
 */
export function claimsSend(say: string): boolean {
  const s = say.toLowerCase()
  // a change to one of his groups waits for his yes just the same (12 Dec 2026, live run: "On it, leaving the Trip Crew
  // group." before he had said yes to leaving it). Wide on purpose: a line held back by mistake only becomes "On it."
  if (/\b(add|adds|adding|added|remove|removes|removing|removed|leave|leaves|leaving|exit|exits|exiting|exited|rename|renames|renaming|renamed|kick|kicks|kicking|kicked|promote|promotes|promoting|promoted|demote|demotes|demoting|demoted)\b|\bleft the\b|\bout of the group\b|\b(make|makes|making|made)\b[^.]*\badmins?\b|\badmins? now\b|\b(is|are) (now )?(an )?admins?\b|\b(description|name)\b[^.]*\b(updated|changed|set|cleared)\b|\b(updating|updated|changing|changed|setting|clearing|cleared)\b[^.]*\b(description|name)\b/.test(s)) return true
  if (/\b(approved|approving|scheduled|scheduling|delivered|delivering|forwarding|forwarded)\b/.test(s)) return true
  if (/\bon its way\b|\bhas it\b|\blet(?:ting)? (?!you\b)\w+ know\b/.test(s)) return true
  return /\b(send|sending|sent|messaging|messaged|texting|texted|pinging|pinged|telling|told|replying to|replied to|writing to|wrote to)\b(?! (you|it to you|them to you|that to you|this to you|it here|them here|here)\b)/.test(s)
}

const ROUTES = new Set<Route>(['new', 'steer', 'status', 'duplicate', 'chat'])

/** Strict: one JSON object with a known route. Anything else = no answer (the caller falls back). */
export function parseTalk(raw: string | null | undefined): TalkOut | null {
  if (typeof raw !== 'string') return null
  const m = raw.match(/\{[\s\S]*\}/)
  if (!m) return null
  let j: any
  try { j = JSON.parse(m[0]) } catch { return null }
  if (!j || typeof j !== 'object' || !ROUTES.has(j.route)) return null
  let say = typeof j.say === 'string' ? j.say.replace(/\s+/g, ' ').trim() : ''
  say = say.replace(/^[⚛️✳\s]+/u, '').replace(/^["'“”]+|["'“”]+$/g, '').trim()
  if (say.length > 220) say = say.slice(0, 220).replace(/\s+\S*$/, '') + '…'
  return { emoji: validEmoji(j.emoji), route: j.route, say }
}

export type TalkerOpts = {
  /** the long-lived token, or null = his normal Claude Code login */
  token: () => string | null
  spawn?: Spawner
  claudeBin?: string
  timeoutMs?: number
  onFailure?: (why: 'timeout' | 'exit' | 'garbage') => void
  /** a process kept running (~0.9 s an answer instead of ~3.3 s); any miss falls back to a one-shot call */
  warm?: { ask(prompt: string): Promise<string | null> } | null
  onWarm?: (hit: boolean) => void
  /** ccd's finding (tests); the process-wide one otherwise */
  ccd?: CcdState
}

export function makeTalker(o: TalkerOpts): Talk {
  const spawn = o.spawn ?? realSpawn
  return async input => {
    const token = o.token()
    if (o.warm) {
      const fast = parseTalk(await o.warm.ask(buildTalkInput(input)).catch(() => null))
      o.onWarm?.(!!fast)
      if (fast) return fast
    }
    const r = await spawnClaude(spawn, haikuArgs(TALK_PROMPT),
      { token, stdin: buildTalkInput(input), timeoutMs: o.timeoutMs ?? 9000, claudeBin: o.claudeBin, ccd: o.ccd })
    if (r.timedOut) { o.onFailure?.('timeout'); return null }
    if (r.code !== 0) { o.onFailure?.('exit'); return null }
    const out = parseTalk(r.stdout)
    if (!out) o.onFailure?.('garbage')
    return out
  }
}

// ---------------------------------------------------------------------------
// The thinker's session, seen from outside: is a turn running, interrupt it, end it.

/**
 * Claude Code's footer (the lines under the input prompt) says "esc to interrupt" while a turn
 * runs. Background helpers alone do not show it: the session is then between turns and free to
 * take a message. No visible prompt (start-up, a menu) = can't tell.
 */
export function turnRunningFromPane(pane: string): boolean | null {
  const lines = pane.split('\n')
  let prompt = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*[❯>]\s/.test(lines[i]!) || /^\s*[❯>]\s*$/.test(lines[i]!)) { prompt = i; break }
  }
  if (prompt < 0) return null
  return /esc to interrupt/i.test(lines.slice(prompt + 1).join('\n'))
}

export type SessionControl = {
  /** true = mid-turn, false = between turns (or no session at all), null = can't tell */
  turnRunning: () => Promise<boolean | null>
  /** end the running turn (Escape). Resolves true once no turn is running. */
  interrupt: () => Promise<boolean>
  /** end the whole session; the keeper starts a fresh one */
  hardStop: () => Promise<boolean>
}

const TMUX = TMUX_BIN

/** Never blocks the bridge: a child process with a 2 s deadline. null = tmux did not answer. */
function tmux(args: string[]): Promise<{ ok: boolean; out: string } | null> {
  return new Promise(resolve => {
    execFile(TMUX, args, { timeout: 2000, encoding: 'utf8' }, (err, stdout) => {
      if (err && (err as any).killed) return resolve(null)
      resolve({ ok: !err, out: stdout ?? '' })
    })
  })
}

export function tmuxControl(name: string, log: (event: string, data?: Record<string, unknown>) => void = () => {}): SessionControl {
  const turnRunning = async (): Promise<boolean | null> => {
    const r = await tmux(['capture-pane', '-p', '-t', `=${name}:`]) // exact: never another session whose name starts the same
    if (!r) return null
    if (!r.ok) return false // no such session: nothing is mid-turn; the queue and the watchdog take it from here
    return turnRunningFromPane(r.out)
  }
  return {
    turnRunning,
    interrupt: async () => {
      // Escape only while a turn is really running: on an idle prompt a second Escape opens a menu.
      if ((await turnRunning()) !== true) return true
      await tmux(['send-keys', '-t', `=${name}:`, 'Escape'])
      for (let i = 0; i < 25; i++) {
        await new Promise(r => setTimeout(r, 200))
        if ((await turnRunning()) === false) { log('turn_interrupted', { afterMs: (i + 1) * 200 }); return true }
      }
      log('turn_interrupt_failed', {})
      return false
    },
    hardStop: async () => {
      const r = await tmux(['kill-session', '-t', `=${name}`])
      log('session_hard_stopped', { ok: !!r?.ok })
      return !!r?.ok
    },
  }
}

/** Everything the bridge needs for the talker + thinker split, wired to the real Haiku and tmux. */
export function productionTalk(o: {
  auth: Pick<ClaudeAuth, 'token'>
  log: (event: string, data?: Record<string, unknown>) => void
  tmuxName?: string
  [k: string]: unknown
}): { talk: Talk; dispose: () => void } & SessionControl {
  // CLAUDE_WA_WARM_TALKER=0: one fresh Haiku process per message (slower, nothing kept running).
  const warm = process.env.CLAUDE_WA_WARM_TALKER === '0' ? null
    : new WarmHaiku({
      token: () => o.auth.token(), systemPrompt: TALK_PROMPT, log: o.log,
      prime: () => buildTalkInput({ text: 'hi', board: { now: Date.now(), turn: false, workingOn: [], jobs: [], closed: [], queued: [], chat: [] } }),
    })
  const talk = makeTalker({
    token: () => o.auth.token(),
    warm,
    onWarm: hit => { if (!hit) o.log('warm_talk_missed', {}) },
    onFailure: why => o.log('talk_failed', { why }),
  })
  // Keep one ready: started a few seconds after the bridge starts, and again whenever the old one has aged out.
  const keep = warm ? setInterval(() => warm.prewarm(), 60_000) : null
  keep?.unref()
  if (warm) setTimeout(() => warm.prewarm(), 5000).unref()
  return {
    talk,
    dispose: () => { if (keep) clearInterval(keep); warm?.stop() },
    ...tmuxControl(o.tmuxName ?? TMUX_NAME, o.log),
  }
}
