// Claude Code's own questions on Alfred's hidden screen (fresh-Mac run, 12 Dec 2026, NB-7: "Try the new fullscreen
// renderer? 1. Yes, try it / 2. Not now" sat there with nobody to answer it). The keeper (scripts/session-keeper.sh)
// shows this the screen every tick:
//
//   node scripts/dialogs.ts check < pane     prints one line: "none" | "answer <downs> <ups> <what>" | "unknown <question>"
//   node scripts/dialogs.ts tell "<question>"   her one line on WhatsApp about a question nothing here can answer
//
// Known questions get their safe answer (a new feature to try = "Not now"). The questions Claude Code asks at every
// start (trust this folder, permission prompts off, the development channel) are the keeper's own start loop's and are
// never touched here. Anything else that looks like a question is "unknown": the keeper logs it as a PROBLEM and, if it
// stays up, she hears it once, with what to do (her Claude app on the Mac: "answer Alfred's Claude Code question").

import { isMain } from '../src/lib/paths.ts'

export type Dialog = { kind: 'none' } | { kind: 'answer'; downs: number; ups: number; what: string } | { kind: 'unknown'; question: string }

/** the start loop's own questions: never answered from here */
const START = /Yes, I trust this folder|Bypass Permissions mode|Loading development channels/
/** the only answers ever picked: exactly one of these words, nothing that merely starts like them ("Now", "Notify me") */
const NOTHING = /^(not now|no thanks|no, thanks|maybe later|skip|dismiss)$/i
/** a question nothing should say yes to for her: a new feature to try, a survey, a tip; the answer that changes nothing */
const KNOWN: { q: RegExp; a: RegExp }[] = [
  { q: /fullscreen renderer/i, a: NOTHING },
  { q: /^(try|turn on|enable) (the )?new\b/i, a: NOTHING },
  { q: /how (is|was) (claude|claude code|this session) doing|rate (this|your) (session|experience)/i, a: NOTHING },
]

/** The options of a menu on screen: "❯ 1. Yes, try it" / "  2. Not now"; selected = the ❯ one. */
export function menu(pane: string): { question: string; options: string[]; selected: number } | null {
  const lines = pane.split('\n')
  const idx: number[] = []
  const options: string[] = []
  let selected = -1
  for (let i = 0; i < lines.length; i++) {
    // a dialog may be drawn in a box: its side borders are not part of the option
    const m = lines[i]!.replace(/[│╭╮╰╯]/g, ' ').match(/^\s*(❯)?\s*(\d)\.\s+(.+?)\s*$/)
    if (!m) continue
    if (idx.length && Number(m[2]) !== options.length + 1) { idx.length = 0; options.length = 0; selected = -1 }
    if (Number(m[2]) !== options.length + 1) continue
    idx.push(i)
    options.push(m[3]!.replace(/\s{2,}.*$/, '').trim())
    if (m[1]) selected = options.length - 1
  }
  if (options.length < 2 || selected < 0) return null
  // the question: the nearest line above the first option that has words in it
  let question = ''
  for (let i = idx[0]! - 1; i >= 0 && i >= idx[0]! - 6; i--) {
    const t = lines[i]!.replace(/[│╭╮╰╯─]/g, '').trim()
    if (t && /\p{L}/u.test(t)) { question = t; break }
  }
  return { question, options, selected }
}

/** a menu waiting for a key (Claude Code's own dialogs end with this hint), not a numbered list in a reply */
const WAITING = /(enter|return) to (confirm|select|continue)|esc to (cancel|skip|close)/i

export function classify(pane: string): Dialog {
  if (START.test(pane) || !WAITING.test(pane)) return { kind: 'none' }
  const m = menu(pane)
  if (!m) return { kind: 'none' }
  for (const k of KNOWN) {
    if (!k.q.test(m.question)) continue
    const want = m.options.findIndex(o => k.a.test(o))
    if (want < 0) break
    const d = want - m.selected
    return { kind: 'answer', downs: Math.max(0, d), ups: Math.max(0, -d), what: `${m.question.slice(0, 80)} -> ${m.options[want]}` }
  }
  return { kind: 'unknown', question: (m.question || m.options.join(' / ')).slice(0, 120) }
}

if (isMain(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2)
  if (cmd === 'check') {
    let text = ''
    for await (const c of process.stdin) text += c
    const d = classify(text)
    console.log(d.kind === 'none' ? 'none' : d.kind === 'answer' ? `answer ${d.downs} ${d.ups} ${d.what}` : `unknown ${d.question}`)
  } else if (cmd === 'tell') {
    const { bridgePost } = await import('./signals.ts')
    try { await bridgePost('/session-question', { question: rest.join(' ').slice(0, 200) }, 30_000) } catch (e) { console.error(String((e as Error).message)); process.exit(1) }
  } else if (cmd === 'show' || cmd === 'pick') {
    // her Claude app on the Mac ("answer Alfred's Claude Code question"): what is on Alfred's screen, and her pick
    const { capturePane, TMUX, NAME } = await import('./signals.ts')
    const m = menu(capturePane() ?? '')
    if (!m) { console.log("No question on Alfred's screen now."); process.exit(0) }
    if (cmd === 'show') { console.log([m.question, ...m.options.map((o, i) => `${i + 1}. ${o}`)].join('\n')); process.exit(0) }
    const n = Number(rest[0])
    if (!(n >= 1 && n <= m.options.length)) { console.error(`pick a number from 1 to ${m.options.length}`); process.exit(2) }
    const { execFileSync } = await import('node:child_process')
    const key = n - 1 > m.selected ? 'Down' : 'Up'
    for (let i = 0; i < Math.abs(n - 1 - m.selected); i++) execFileSync(TMUX, ['send-keys', '-t', `=${NAME}:`, key])
    execFileSync(TMUX, ['send-keys', '-t', `=${NAME}:`, 'Enter'])
    console.log(`Answered: ${m.options[n - 1]}`)
  } else {
    console.error('usage: dialogs.ts check < pane | tell "<question>" | show | pick N')
    process.exit(2)
  }
}
