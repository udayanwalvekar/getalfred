// What the assistant says by itself, without any model: the welcome on his first message after linking, the
// settings list, and the line after he switches a part on or off. Every bullet fits on ONE line of a phone
// (about 35 characters with the bullet and the box; checked at 390 px, test/onboarding.test.ts).
// The words are the first user's (27 Nov 2026, round 4 of the product scope); the bridge adds the reply prefix (⚛️).

import { CHAT_LABELS, type Feature, type KitSettings, NEEDS, isOn, needsAll } from './features.ts'
import { TALK } from './talk-budget.ts'
import { PRODUCT } from './product.ts'
import { ALWAYS_LINE } from './gap-reports.ts'

/** "Sam Rivera" -> "Sam"; anything that is not a plain name -> null (then: "Hi!"). */
/** "A and B", "A, B and C": parts named in one sentence */
const andList = (acc: string, x: string, i: number, all: string[]) => (i === 0 ? x : i === all.length - 1 ? `${acc} and ${x}` : `${acc}, ${x}`)

export function firstName(pushName: unknown): string | null {
  if (typeof pushName !== 'string') return null
  const w = pushName.trim().split(/\s+/)[0] ?? ''
  const clean = w.replace(/[^\p{L}\p{M}'-]/gu, '')
  return clean.length >= 2 && clean.length <= 20 ? clean : null
}

/**
 * The welcome: one short message with what it can do, then one more. Only what is switched on and works now is promised.
 * `historyReady` false = old chats are switched on but this Mac can't read them yet (the history helper's switch).
 * `first` false = this Mac was linked before and welcomed then (a re-link): the people notes paragraph is not said again.
 */
export function welcomeMessages(name: string | null, s: KitSettings, o: { historyReady?: boolean; first?: boolean } = {}): string[] {
  // the browser rides on the first bullet, so build your own feature gets one of its own and the welcome stays at five
  // (his "highlight the build any feature you want proactively", 30 Nov 2026; a bullet is at most 37 characters)
  const can: string[] = [isOn(s, 'browser') ? 'Work on your laptop, browser too' : 'Work on your laptop for you']
  // only what works now (fresh-Mac run B, 12 Dec 2026: it promised messaging and the brief while old chats were off):
  // both read his old chats, so they wait for them
  const chats = o.historyReady !== false
  // group intro (0.4.3) rides on the messaging bullet: his rule is a few simple bullets, not one per part ("four", 27 Nov 2026)
  if (chats && isOn(s, 'sendChecks')) can.push(isOn(s, 'groupIntro') ? 'Message people, make group intros' : 'Message people for you')
  if (chats && isOn(s, 'headsUp')) can.push('Send you a brief every morning')
  // his "talk to any agent on your claude codex cursor or gemini" (30 Nov 2026); the tools are named in settings and the README (one line at 390 px)
  if (isOn(s, 'agents')) can.push('Talk to your other AI agents')
  if (isOn(s, 'addons')) can.push('Build any feature you want')
  return [
    `Hi${name ? ` ${name}` : ''}! I run on your laptop, but you can talk to me here. I can:\n\n${can.map(c => `• ${c}`).join('\n')}`,
    `You can send me ${isOn(s, 'voice') ? 'voice notes, photos, anything' : 'messages, photos, anything'}.`
      // the one thing that always goes (the owner, 16 Dec 2026: "no they cant turn it off"), said once, plainly
      + `\n\n${ALWAYS_LINE}`
      // message from your Claude: one plain line, and that it changed their Claude Code (two small hooks); without old
      // chats it can't work yet, but the hooks are in, so that is still said, with what it waits for
      + (isOn(s, 'fromClaude') ? (chats ? '\n\nIn any Claude chat on this laptop, you can also ask Claude to WhatsApp someone. You say yes in that chat, or here from the Claude app. For that I added two small hooks to your Claude Code.' : '\n\nI also added two small hooks to your Claude Code, so that once I can read your old chats, any Claude chat on this laptop can ask me to WhatsApp someone.') : '')
      // people notes start on (0.6.0): the first read uses part of their Claude plan, so a new install hears it once,
      // here. Said whenever the switch is on, also while old chats are still off (setup from the Claude app turns them
      // on after this welcome): then it says the read waits for them.
      + (s.features.people && o.first !== false ? `\n\n${PEOPLE_WELCOME(isOn(s, 'people') && o.historyReady !== false)}` : ''),
  ]
}

/** The welcome's line about people notes: on, when the first read happens, what it costs, how to stop it. */
export const PEOPLE_WELCOME = (tonight: boolean) =>
  `People notes are on. ${tonight ? "Tonight I'll read your chats" : "Once I can read your old chats, I'll read them that night"} once and make a private note on this laptop about each person you talk to. That first read uses part of your Claude plan, more if you have years of chats. Say 'turn off people notes' to stop it.`

/**
 * "settings": every part with ✅ (working) or ⬜, then, in one line, what switched-on parts still wait for, then how
 * to change one (the example is a part that is on, so the words always fit what he sees).
 */
export function settingsText(s: KitSettings, briefAt?: string, o: { historyReady?: boolean; product?: string; whatsappApp?: boolean; awake?: boolean; blocked?: Partial<Record<Feature, string>>; counted?: string | null } = {}): string {
  const historyWaits = s.features.history && o.historyReady === false
  // blocked: on, but known not to work on this Mac (src/lib/can-work.ts): ⬜, and its one line below (fresh-Mac run B)
  const working = (f: Feature) => isOn(s, f) && !o.blocked?.[f] && !(historyWaits && (f === 'history' || needsAll(f).includes('history')))
  const rows = CHAT_LABELS.map(([f, label]) => {
    const text = f === 'headsUp' && briefAt ? label.replace(/at 9$/, `at ${briefAt}`) : label
    return `• ${working(f) ? '✅' : '⬜'} ${text}`
  })
  const waiting = working('history') ? [] : CHAT_LABELS.map(([f]) => f).filter(f => f !== 'history' && s.features[f] && !working(f) && needsAll(f).includes('history') && needsAll(f).every(n => n === 'history' || s.features[n]))
  const notes: string[] = []
  if (historyWaits) notes.push(OLD_CHATS_STEP(o.whatsappApp, labelOf('history')))
  else if (waiting.length) notes.push(`${waiting.map(labelOf).reduce(andList, '')} ${waiting.length > 1 ? 'need' : 'needs'} old chats: say 'turn on old chats'.`)
  for (const [f] of CHAT_LABELS) if (isOn(s, f) && o.blocked?.[f]) notes.push(o.blocked[f]!)
  // never "turn off build your own feature": it is the part to try (the first user, 30 Nov 2026: "highlight ... proactively")
  // agent-to-agent, in his words for it (30 Nov 2026): only Alfred by default, how to extend it, and the talk budget
  if (working('a2aGateway')) notes.push(A2A_WORDS(working('agentRelay')))
  // keep-awake while plugged in (FB-3): where she can see it and switch it
  if (o.awake != null) notes.push(o.awake ? AWAKE_NOTE_ON : AWAKE_NOTE_OFF)
  // the weekly count (src/lib/live-count.ts): what goes, always on; nothing where nothing is ever counted
  if (o.counted) notes.push(o.counted)
  const example = CHAT_LABELS.find(([f]) => working(f) && f !== 'addons')
  const how = !example ? `Say 'turn on reminders' to change one.` : example[0] === 'headsUp' ? `Say 'turn off morning brief' to change one.` : `Say 'turn off ${example[1].toLowerCase()}' to change one.`
  return [`Here's what's on:`, '', ...rows, '', ...notes, ...(notes.length ? [''] : []), ALWAYS_LINE, '', how].join('\n')
}

/**
 * The one step old chats wait for, said for someone at their phone who may never open Terminal (FR-9 and FB-1 in the
 * fresh-user stories, 12 Dec 2026): a Claude chat on the Mac does it (the skill knows how). Without WhatsApp for Mac
 * (`whatsappApp` false) that comes first; `undefined` = not known.
 */
export const OLD_CHATS_STEP = (whatsappApp?: boolean, subject = 'It'): string => whatsappApp === false
  ? `${subject} needs WhatsApp for Mac on your laptop first (free, from WhatsApp). At your Mac, ask Claude: turn on ${PRODUCT.title}'s old chats.`
  : `${subject} needs one switch on your laptop first. At your Mac, ask Claude: turn on ${PRODUCT.title}'s old chats.`

export const AWAKE_NOTE_ON = 'Your Mac stays awake while it is plugged in. Say let my Mac sleep to stop that.'
export const AWAKE_NOTE_OFF = "I answer only while your Mac is awake. Say keep my Mac awake to keep it awake while it's plugged in."

/** What settings (and SETUP.md, the README) say about agent-to-agent. Agents talking to each other is on for a new install since 0.6.0. */
export const A2A_WORDS = (relay: boolean) => relay
  ? `Alfred speaks the agent-to-agent protocol. Your agents can talk to Alfred, and to each other through it ('turn off agents talking to each other' to keep it to Alfred only). Agents can over-communicate, so Alfred keeps each one to a small talk budget: ${TALK.perHour} A2A messages an hour each way, and ${TALK.rounds} back-and-forths without you, then one line to you.`
  : `Alfred speaks the agent-to-agent protocol. Only Alfred uses it now: your agents can talk to Alfred, not to each other through it. Say 'turn on agents talking to each other' to extend it. Agents can over-communicate, so Alfred keeps each one to a small talk budget: ${TALK.perHour} A2A messages an hour each way, and ${TALK.rounds} back-and-forths without you, then one line to you.`

/** What he types to switch a part: its name in the chat, or the short form people say ("old chats"). */
const sayName = (f: Feature) => f === 'history' ? 'old chats' : labelOf(f).toLowerCase()

export function labelOf(f: Feature): string {
  return CHAT_LABELS.find(([x]) => x === f)?.[1].replace(/ at 9$/, '') ?? f
}

/** The line after "turn off the brief": what is now true, in his words, plus what else it needs, if anything. */
/** What "turn on EA mode" leads to: the part is ready; EA mode itself starts on his "EA mode for N hours". */
export const EA_START = "Say 'EA mode for 3 hours' to start it."

export function switchedText(f: Feature, on: boolean, before: KitSettings, after: KitSettings, o: { product: string; historyReady?: boolean; whatsappApp?: boolean; blocked?: Partial<Record<Feature, string>> } = { product: 'npx getalfred' }): string {
  const name = labelOf(f)
  // on, but it can't work on this Mac: said with the one thing that would make it work (fresh-Mac run B)
  if (on && isOn(after, f) && o.blocked?.[f]) return `${name} is on. ${o.blocked[f]}`
  // old chats switched on but the laptop switch not done yet: whatever needs them waits for that, and says so
  if (on && o.historyReady === false && after.features.history && (f === 'history' || needsAll(f).includes('history'))
    && needsAll(f).every(n => n === 'history' || isOn(after, n))) {
    const alsoOn = f === 'history' ? CHAT_LABELS.map(([g]) => g).filter(g => g !== f && !isOn(before, g) && isOn(after, g)) : []
    const then = alsoOn.length ? ` Then ${alsoOn.map(labelOf).reduce(andList, '')} ${alsoOn.length > 1 ? 'work' : 'works'} too.` : ''
    return `${name} is on. ${OLD_CHATS_STEP(o.whatsappApp)}${then}`
  }
  if (before.features[f] === on && isOn(before, f) === isOn(after, f)) {
    const waitsFor = on ? (NEEDS[f] ?? []).filter(n => !isOn(after, n)) : []
    if (waitsFor.length) return `${name} is on, but it needs ${waitsFor.map(labelOf).reduce(andList, '')} too. Say 'turn on ${sayName(waitsFor[0]!)}'.`
    // EA mode as a part is ready, not running: "turn on EA mode" must never sound as if it started (review, 12 Dec 2026)
    if (f === 'eaMode' && on) return `${name} is ready. ${EA_START}`
    return `${name} is already ${on ? 'on' : 'off'}.`
  }
  if (!on) {
    const alsoOff = CHAT_LABELS.map(([g]) => g).filter(g => g !== f && isOn(before, g) && !isOn(after, g))
    return `${name} is off.${alsoOff.length ? ` So ${alsoOff.length > 1 ? 'are' : 'is'} ${alsoOff.map(labelOf).reduce(andList, '')}, since ${alsoOff.length > 1 ? 'they need' : 'it needs'} it.` : ''}${f === 'eaMode' ? ` Say 'turn on EA mode' to use it again.` : ''}`
  }
  const missing = (NEEDS[f] ?? []).filter(n => !isOn(after, n))
  const alsoOn = CHAT_LABELS.map(([g]) => g).filter(g => g !== f && !isOn(before, g) && isOn(after, g))
  const also = alsoOn.length ? ` So ${alsoOn.length > 1 ? 'are' : 'is'} ${alsoOn.map(labelOf).reduce(andList, '')}.` : ''
  if (missing.length) return `${name} is on, but it needs ${missing.map(labelOf).reduce(andList, '')} too. Say 'turn on ${sayName(missing[0]!)}'.`
  // his words, 30 Nov 2026: "Please note that agents to over communicate or something. And they should respect of how much they talk."
  if (f === 'agentRelay') return `${name} is on: your agents can now reach each other through Alfred. ${RELAY_WARNING}${also}`
  if (f === 'history' && o.historyReady === false) {
    const then = alsoOn.length ? ` Then ${alsoOn.map(labelOf).reduce(andList, '')} ${alsoOn.length > 1 ? 'work' : 'works'} too.` : ''
    return `${name} is on. ${OLD_CHATS_STEP(o.whatsappApp)}${then}`
  }
  if (f === 'eaMode') return `${name} is on. ${EA_START}${also}`
  // the relay came on with another part (agent-to-agent switched on after it): the warning still comes
  return `${name} is on.${also}${alsoOn.includes('agentRelay') ? ` ${RELAY_WARNING}` : ''}`
}

/** What he is told whenever agents may now reach each other through Alfred. */
const RELAY_WARNING = `Agents can over-communicate, so each one still keeps to its talk budget (${TALK.perHour} A2A messages an hour each way; ${TALK.rounds} back-and-forths without you, then one line to you).`

/** A plain greeting: after the welcome, nothing more needs saying. */
export function isGreeting(text: string): boolean {
  return /^(hi+|hey+|hello+|helo|hiya|yo|hola|namaste|hii+|heya|sup|good (morning|afternoon|evening))[\s!.,🙂👋😊]*$/i.test(text.trim())
}
