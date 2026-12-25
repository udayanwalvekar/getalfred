// Deciding whether a message from the owner says yes, says no, picks an option, or is ordinary chat.
//
// 26 Nov 2026 (his "you see it once, you say yes once"): any clear, short yes counts, not only "go":
// "Approved. Send it today", "yes send it", "ok send", "haan bhej do", "looks good, send", 👍.
// What keeps this safe is a closed vocabulary: EVERY word of the message has to be an approval word,
// a filler word ("it", "please", "the message"), "now"/"today", a word that picks an option ("2",
// "the second one", "both"), or a word of the recipient's name. One word outside that ("yes but change
// the second line", "send it tomorrow", "go k7p2", "no need", "send me the file") and the message is
// ordinary conversation for the session: nothing is sent.
//
// A yes also has a strength, because the same word can be an answer to something else:
//   send  it names the act ("send it", "approved", "bhej do"): always about the waiting message
//   yes   an answer word ("yes", "go", "do it", "haan", "2"): about the waiting message unless the
//         session has asked him another question since
//   ack   something people also say to a plain statement (👍, "perfect", "looks good"): about the
//         waiting message only when that message is the last thing the session said

export type When = 'now' | 'today'
export type Strength = 'send' | 'yes' | 'ack'
/** which option (1-based) or which waiting message he means; 'all' = "both" / "all of them" */
export type Pick = number | 'all'
export type Verdict =
  | { kind: 'approve'; strength: Strength; when?: When; pick?: Pick; /** nothing but the pick ("2", "the second one") */ bare?: boolean }
  | { kind: 'deny'; /** it names the act ("don't send it") */ explicit?: boolean }
  | { kind: 'other' }

/** Always approvals, as a whole message (kept from before so nothing that worked stops working). */
const APPROVE = new Set([
  'go', 'go ahead', 'go go', 'yes', 'yes go', 'yes go ahead', 'yes send', 'yes send it',
  'yes please', 'send', 'send it', 'send them', 'send all', 'send all of them', 'send now',
  'send na', 'haan', 'haan send', 'ha send', 'han send', 'approved', 'approve', 'ok send',
  'okay send', 'ok go', 'okay go', 'yep', 'yup', 'yep send', 'yup send', 'do it', 'ship it',
])

const DENY = new Set([
  'no', 'nope', 'nah', 'cancel', 'cancel it', 'dont send', 'do not send', 'dont', 'stop',
  'reject', 'hold', 'hold on', 'wait', 'nahi', 'mat bhejo', 'dont send it', 'scrap it', 'discard',
  'drop it', 'drop', 'drop this', 'cancel this', 'cancel that', 'no dont send', 'no dont send it',
  'no cancel', 'no cancel it', 'dont send this', 'leave it', 'no leave it', 'scrap', 'discard it',
  'drop both', 'drop all', 'drop them', 'cancel both', 'cancel all', 'cancel them',
])
/** A no that names the act ("don't send it", "drop both"): about the waiting message even when it is not the last thing said. */
const DENY_SEND = /\b(send|bhejo)\b|\b(drop|cancel|scrap|discard)\b.*\b(both|all|them)\b/
/** "na bhej", "mat bhejo", "nahi send": a no in front of the act. ("send na" / "bhej do na" at the END is a yes.) */
const NEGATED = /^(na|mat|nahi|nahin|not|never) .*\b(bhej\w*|send|karo|kar)\b/

/** The words that name the act of sending or approving. */
const SEND = new Set(['send', 'approved', 'approve', 'ship', 'bhej', 'bhejo', 'bhejdo', 'bhejde'])
/** Answer words: a yes to whatever was asked. */
const YES = new Set([
  'go', 'yes', 'yeah', 'yea', 'ya', 'yep', 'yup', 'yess', 'haan', 'haa', 'han',
  'confirmed', 'confirm', 'sure', 'do', 'karo', 'kardo',
])
/** Words people also say to a plain statement; a yes only right after the message was shown. */
const ACK = new Set(['perfect', 'lgtm'])
/** Is this an everyday word of a yes ("bhai", "sir", "good", "go")? A person's name that is one never names them on its own. */
export const isYesWord = (w: string): boolean => FILLER.has(w) || YES.has(w) || SEND.has(w) || ACK.has(w)
/** Words that may sit around a yes without changing it. Deliberately no negations, no "but", no times. */
const FILLER = new Set([
  'it', 'its', 'them', 'this', 'that', 'these', 'those', 'the', 'a', 'message', 'messages', 'msg', 'msgs', 'text',
  'one', 'ones', 'all', 'both', 'please', 'pls', 'plz', 'ahead', 'na', 'bhai', 'bro', 'ji', 'yaar', 'boss', 'sir',
  'thanks', 'thank', 'you', 'thx', 'ty', 'to', 'her', 'him', 'also', 'and', 'then', 'ok', 'okay', 'okk', 'okie',
  'k', 'kk', 'alright', 'cool', 'great', 'good', 'fine', 'nice', 'looks', 'look', 'right', 'away',
  'de', 'kar', 'is', 'sounds', 'absolutely', 'definitely', 'totally', 'fully', 'set',
  'love', 'awesome', 'super', 'exactly', 'correct', 'done', 'deal', 'as', 'shown', 'above',
  'with', 'of', 'option', 'number', 'course', 'ofcourse', 'for', 'on', 'off', 'theek', 'thik', 'hai', 'thats',
  // not here on purpose: "can" ("can you do it" is a request), "lets" / "let" / "us" ("let's go!!" is a cheer)
])
/** A word that means he wants something different, or is asking, or is saying no: never a yes, however it is wrapped. */
const CHANGE = new Set([
  'but', 'change', 'instead', 'dont', 'not', 'no', 'nahi', 'nahin', 'mat', 'wait', 'hold', 'stop', 'cancel', 'shorter', 'longer',
  'warmer', 'softer', 'remove', 'add', 'edit', 'rewrite', 'replace', 'make', 'except', 'without', 'typo', 'fix', 'different',
  'too', 'unless', 'if', 'why', 'what', 'how', 'who', 'which', 'me', 'check', 'draft', 'try', 'again', 'another', 'other',
])
/** Words that set or move a time. */
const TIME = new Set([
  'tomorrow', 'tonight', 'later', 'morning', 'evening', 'afternoon', 'night', 'noon', 'midnight', 'am', 'pm', 'at', 'kal', 'subah', 'shaam', 'raat',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun',
  'minute', 'minutes', 'min', 'mins', 'hour', 'hours', 'hr', 'hrs', 'week', 'day', 'days', 'oclock', 'in', 'by', 'after', 'before', 'next',
])
const NOW_WORDS = new Set(['now', 'rn', 'immediately', 'asap'])
const TODAY_WORDS = new Set(['today', 'aaj'])
/** "looks good" / "sounds good" with no other yes word still approves (an ack). */
const PHRASE_YES = [/\b(looks|sounds|seems) (good|great|perfect|fine)\b/, /\bgood to go\b/, /\ball good\b/]
/** "2", "the second one", "option 2", "2nd": which option, or which of several waiting messages. */
const PICKS: Record<string, number> = {
  '1': 1, first: 1, '1st': 1, '2': 2, second: 2, '2nd': 2, two: 2, '3': 3, third: 3, '3rd': 3, three: 3,
  '4': 4, fourth: 4, '4th': 4, four: 4, '5': 5, fifth: 5, '5th': 5, five: 5, '6': 6, sixth: 6, '6th': 6, six: 6,
}

const MAX_WORDS = 12
const THUMBS = /^(?:\u{1F44D}[\u{1F3FB}-\u{1F3FF}]?|✅|\u{1F44C}[\u{1F3FB}-\u{1F3FF}]?|✔️?)+$/u

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * `names`: words he may use for the recipients ("send it to Maya"); any other word makes it conversation.
 * There is deliberately no "go CODE" form: a code can be copied into a fake preview by anyone who can
 * write to his chat (including the session).
 */
export function classify(text: string, names: Iterable<string> = []): Verdict {
  const raw = String(text ?? '').trim()
  if (!raw) return { kind: 'other' }
  if (THUMBS.test(raw.replace(/\s+/g, ''))) return { kind: 'approve', strength: 'ack' }
  if (raw.includes('?')) return { kind: 'other' } // a question is never a yes ("send it?")
  const n = normalize(raw)
  if (!n) return { kind: 'other' }
  if (DENY.has(n)) return DENY_SEND.test(n) ? { kind: 'deny', explicit: true } : { kind: 'deny' }
  if (NEGATED.test(n)) return { kind: 'deny', explicit: true }
  // "good to go" is a comment as often as an order: it counts like "looks good", not like "go"
  const words = n.replace(/\bgood to go\b/g, 'good').split(' ')
  if (words.length > MAX_WORDS) return { kind: 'other' }
  const extra = new Set<string>()
  for (const name of names) for (const w of normalize(name).split(' ')) if (w.length >= 2) { extra.add(w); extra.add(w + 's') } // "send Maya's"
  // "send now" / "send it right away" on a message set for later is a change of time: say so, never drop it
  const saysNow = words.some(w => NOW_WORDS.has(w)) || /\bright away\b/.test(n)
  let send = false
  let yes = APPROVE.has(n) && !words.some(w => SEND.has(w))
  let ack = PHRASE_YES.some(p => p.test(n))
  let when: When | undefined
  let pick: Pick | undefined
  for (const w of words) {
    if (SEND.has(w)) { send = true; continue }
    if (YES.has(w)) { if (w !== 'do') yes = true; continue }
    if (ACK.has(w)) { ack = true; continue }
    if (NOW_WORDS.has(w)) { when = 'now'; continue }
    if (TODAY_WORDS.has(w)) { when = when ?? 'today'; continue }
    if (w in PICKS) {
      if (pick != null && pick !== PICKS[w]) return { kind: 'other' } // "1 and 2": the session reads it
      pick = PICKS[w]
      continue
    }
    if (FILLER.has(w) || extra.has(w)) continue
    return { kind: 'other' } // a word that could change the meaning: the session reads it
  }
  // "do it" / "kar do" alone: "do" is a yes only with "it/this/that" or a Hindi helper
  if (!yes && /\b(do (it|this|that|them)|kar do|kar de|karo|kardo|karde)\b/.test(n)) yes = true
  // "both" / "all of them": every waiting message (not "all good", "all set")
  if (pick == null && /\b(both|all)\b/.test(n) && !/\ball (good|set)\b/.test(n)) pick = 'all'
  // "one" picks the first only when it is the whole point: "one", "option one", "number one"
  if (pick == null && /^(option |number )?one$/.test(n)) pick = 1
  // nothing but "both" / "all": only an answer to "which one?"
  const picked = pick != null && (typeof pick === 'number' || /^(both|all)( of (them|these|those))?$/.test(n))
  if (!send && !yes && !ack && !picked) return { kind: 'other' }
  if (saysNow) when = 'now'
  const v: Verdict = { kind: 'approve', strength: send ? 'send' : yes || picked ? 'yes' : 'ack' }
  if (when) v.when = when
  if (pick != null) v.pick = pick
  if (!send && !yes && !ack) v.bare = true
  return v
}

/**
 * Not a plain yes by the closed list above, but it has a yes in it and nothing that asks for a change:
 * "go for it bro, ship", "yeah that works send", "send it tomorrow at 9". The bridge never sends on this
 * by itself. With a message waiting, the session is handed it and may say "that was his yes" (the words
 * and the person stay exactly the ones he was shown); `time` = he also said when.
 */
export function nearYes(text: string): { time: boolean; pick: boolean } | null {
  const raw = String(text ?? '').trim()
  if (!raw || raw.includes('?')) return null
  const words = normalize(raw).split(' ').filter(Boolean)
  if (!words.length || words.length > 14) return null
  if (words.some(w => CHANGE.has(w))) return null
  if (!words.some(w => SEND.has(w) || (YES.has(w) && w !== 'do'))) return null
  return { time: words.some(w => TIME.has(w) || /^\d/.test(w)), pick: words.some(w => w in PICKS || /\d/.test(w)) }
}

/**
 * Words in the rest of a message that may take the yes back, change the words, or pick or time them: every CHANGE
 * word except the plain question words (his own "why is it idea dump" is about something else), reversals, and
 * Hindi for change. Too wide on purpose: a miss here only means one more ask.
 */
const QUESTION = new Set(['why', 'what', 'how', 'who', 'which'])
const EDITS = new Set([
  ...[...CHANGE].filter(w => !QUESTION.has(w)),
  'nvm', 'nevermind', 'never', 'mind', 'nah', 'nope', 'forget', 'scratch', 'jk', 'kidding', 'actually', 'undo', 'later', 'lekin', 'par',
  'badlo', 'badal', 'badle', 'hata', 'hatao', 'ruk', 'ruko', 'reword', 'tweak', 'correct', 'name', 'spelling', 'cut', 'drop', 'skip',
])
/** Times in the rest of a message (the short words like "in", "at", "by" are too common to count there). */
const STRONG_TIME = new Set([...TIME].filter(w => !['in', 'at', 'by', 'after', 'before', 'next', 'day', 'days', 'week'].includes(w)))

/**
 * His message opens with a plain yes as a sentence of its own, then goes on about something else: "send it.
 * why is it idea dump. build it" (the first user, 28 Nov 2026). The bridge never sends on this by itself; the
 * session says whether the yes was about the words shown. Null when the rest may take it back, change the words,
 * pick a wording or name a time.
 */
export function leadingYes(text: string, names: Iterable<string> = []): Verdict | null {
  const m = /^([^.!?\n]+)[.!\n]+\s*(\S[\s\S]*)$/.exec(String(text ?? '').trim())
  if (!m) return null
  const v = classify(m[1]!, names)
  if (v.kind !== 'approve' || v.strength === 'ack' || v.bare) return null
  const rest = normalize(m[2]!).split(' ').filter(Boolean)
  if (rest.some(w => EDITS.has(w) || STRONG_TIME.has(w) || w in PICKS || /\d/.test(w))) return null
  return v
}

/**
 * The first word of what follows the yes says he is taking it back or correcting it ("Yes. But ...", "Send it. Wait",
 * "Haan. Ruk ja"), or finishes the yes with a who ("Go. To Maya please"). Only the FIRST word: the same words later
 * in the rest are as often about something else ("Send 1. Also cancel my gym reminder", "Yes. And don't forget the
 * invoice"). Anything this misses is still not sent: the session reads it.
 */
const TAKES_BACK = new Set([
  'but', 'wait', 'no', 'not', 'dont', 'nah', 'nope', 'hold', 'stop', 'cancel', 'never', 'nvm', 'nevermind', 'scratch',
  'undo', 'unsend', 'jk', 'kidding', 'lekin', 'par', 'ruk', 'ruko', 'rukna', 'mat', 'nahi', 'nahin',
  'nai', 'rehne', 'except', 'without', 'instead', 'unless', 'to',
])
/** What follows the yes opens with a when ("Send it. After lunch", "Yes. Once she is back", "Send it. EOD"). */
const WHEN_OPENS = new Set([
  ...TIME, 'once', 'when', 'whenever', 'until', 'till', 'on', 'around', 'sometime', 'eod', 'tmrw', 'tom', 'tomo', 'baad', 'thodi', 'post', 'abhi',
])
const WHEN_OPENS_2 = /^(as soon as|only (when|after|if|once)|right (now|away))\b/
/** ...but these openings are not a when: they move on to something else ("By the way ...", "After that, build it"), or take
 *  the yes back ("Not yet, let me check with her first", "Not now": a take-back by its first word, never a time). */
const NOT_A_WHEN = /^(not (now|yet|today|right now)|by the way|in the meantime|in case|in general|in short|in fact|in other news|at least|at all|next time|next thing|next up|on another note|on a (separate|different|side) note|on that note|on it|after (that|this|which|it)\b|before i forget|once (that|this|it)(s| is)? (done|sent|gone|out)|when (you|u) |post (that|this|it)\b|day (before|after)|week(s)? (ago|back))/
/** Hesitations in front of it ("Actually wait", "Hmm no"); alone they are a doubt ("Yes. Hmm"). Not "and"/"also": those add something else. */
const HESITATES = new Set(['actually', 'oh', 'hmm', 'hm', 'umm', 'um', 'uh', 'well', 'ok', 'okay', 'arre', 'acha', 'accha', 'ugh', 'shit', 'oops'])
/** The same, in two words ("Yes. One sec", "Send it. Hang on", "Yes. Let me read it"). */
const TAKES_BACK_2 = /^(one (sec|second|min|minute|moment)|hang on|hold on|give me|let me|lemme|on second|second thoughts?|thoda ruk|ek min|ek minute|ek second)\b/
/** With several wordings up and none picked in the yes: what follows may still be choosing one. */
const CHOOSING = new Set(['which', 'option', 'options', 'either', 'better', 'best', 'both', 'version', 'versions', 'wording', 'wordings', 'latter', 'former', 'other', 'doosra', 'dusra', 'pehla', 'top', 'bottom'])

export type OpeningYes = {
  v: Extract<Verdict, { kind: 'approve' }>
  /** the sentence that is the yes ("Send 1") and everything after it */
  head: string; rest: string
  /** what follows takes the yes back, corrects it, or finishes it with a who or a which: never his yes */
  changed: boolean
  /** what follows says when ("Send it. Tomorrow morning", "Yes. After lunch", "Send it. At 6"): the same words go up with that time */
  timed: boolean
  /** ...and that when is now ("Send it. Right now"): the same words may go up with no send time */
  now: boolean
}

/**
 * His message opens with a clear yes or a pick as a sentence of its own, then goes on: "Send 1. Do you have the
 * ability to reply to a specific message like I have here" (10 Dec 2026, on the first user's own assistant: no yes was kept for that one, and he was
 * asked twice more). The bridge NEVER sends on such a message by itself: what follows is free text, and only a
 * reader can tell "Do you have the ability to reply..." (something else) from "Say thanks at the end" (a change).
 * It keeps the yes for the session, which reads all of it and finishes the send on that same yes
 * (send_check_again), so he is not asked again. `changed`: the rest plainly takes it back or finishes it another
 * way; then it is not kept as a yes at all.
 * `bare`: a pick alone may open it ("2. Also ..."), only when there are numbered wordings to pick from.
 * `options`: several wordings are up.
 * Null: it does not open with a yes.
 */
export function openingYes(text: string, names: Iterable<string> = [], o: { bare?: boolean; options?: boolean } = {}): OpeningYes | null {
  const m = /^([^.!?\n]+)[.!\n]+\s*(\S[\s\S]*)$/.exec(String(text ?? '').trim())
  if (!m) return null
  const v = classify(m[1]!, names)
  if (v.kind !== 'approve' || v.strength === 'ack') return null
  if (v.bare && !o.bare) return null
  const rest = normalize(m[2]!).split(' ').filter(Boolean)
  if (!rest.length) return null
  // "Actually wait" / "Hmm no": what counts is the first word after the hesitation; a hesitation alone is a doubt
  while (rest.length && HESITATES.has(rest[0]!)) rest.shift()
  if (!rest.length) return { v, head: m[1]!.trim(), rest: m[2]!.trim(), changed: true, timed: false, now: false }
  const line = rest.join(' ')
  // a when: it opens the rest, or the rest is a few words with a time in them ("6 pm", "this evening please")
  const timed = !NOT_A_WHEN.test(line) && (WHEN_OPENS.has(rest[0]!) || WHEN_OPENS_2.test(line)
    || (rest.length <= 4 && rest.some(w => TIME.has(w) || /^\d/.test(w)))
    // "now" opens many sentences ("Now the deck please"): a when only in a word or two ("Now", "Today please")
    || (rest.length <= 2 && rest.some(w => NOW_WORDS.has(w) || TODAY_WORDS.has(w))))
  const changed = !timed && (TAKES_BACK.has(rest[0]!) || TAKES_BACK_2.test(line)
    || (!!o.options && v.pick == null && rest.some(w => w in PICKS || CHOOSING.has(w))))
  const now = timed && (NOW_WORDS.has(rest[0]!) || /^right (now|away)\b/.test(line))
  return { v, head: m[1]!.trim(), rest: m[2]!.trim(), changed, timed, now }
}

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
export function newCode(rand: () => number = Math.random): string {
  let c = ''
  for (let i = 0; i < 4; i++) c += CODE_ALPHABET[Math.floor(rand() * CODE_ALPHABET.length)]
  return c
}
