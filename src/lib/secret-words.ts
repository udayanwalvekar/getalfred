// Does a text carry a key, a token or a password? Used on words that go out to an agent (src/lib/a2a.ts) and on a chat's
// answer before it goes to his phone or to the session (src/lib/agents.ts, 25 Dec 2026).
//
// Two mistakes are possible. Letting one through is the bad one; holding back a harmless answer ("the token is refreshed
// every hour") costs him a walk to the Mac. So a label (password, token, API key) alone is nothing: what stands behind it
// has to look like a value. After "password" a plain word counts too when it ends the sentence, except the words people
// say about passwords ("required", "wrong").

/** Keys that are known by their shape, whatever stands around them. */
const SHAPES = [
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/, /\bsk-ant-[A-Za-z0-9_-]{10,}/, /\b(?:sk|rk|pk|rzp)_(?:live|test)_[A-Za-z0-9]{10,}/, /\bwhsec_[A-Za-z0-9+/=]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/, /\bgithub_pat_[A-Za-z0-9_]{20,}/, /\bglpat-[A-Za-z0-9_-]{16,}/, /\bnpm_[A-Za-z0-9]{30,}/, /\bhf_[A-Za-z0-9]{30,}/,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/, /\bxapp-[A-Za-z0-9-]{10,}/, /\bshp(?:at|ss|ca)_[A-Fa-f0-9]{20,}/, /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, /\bAIza[0-9A-Za-z_-]{30,}/, /\bya29\.[A-Za-z0-9_-]{10,}/, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
  /\bbearer\s+(?=\S*\d)[A-Za-z0-9._~+/-]{16,}/i,
]
const PASS = 'passwords?|passwd|pwd|passcodes?|passphrases?'
const KEYISH = "secrets?|tokens?|credentials?|(?:api|access|secret|private|auth|client|signing|encryption|service)[ _-]?(?:key|secret|token)s?(?:[ _-]?id)?|otps?|pins?"
const CODES = '(?:log ?in|sign[ -]?in|verification|security|one[ -]time|2fa|auth\\w*|backup|recovery|pairing) codes?'
/** DB_PASSWORD, "password_prod", "the password for the staging site" */
const label = (words: string) => `(?<![A-Za-z0-9])(?:[A-Za-z0-9]+[_-])*(?:${words})(?:[_-][A-Za-z0-9]+)*(?![A-Za-z0-9])(?:\\s+(?:for|of|to|on|in|at)\\s+[^\\n.:=|]{1,60}?)?`
const SEP = '\\s*(?:=>|->|→|:=|=|:|\\||\\bis\\b|\\bwas\\b|\\bare\\b)\\s*(?:(?:now|still|just|set to|simply)\\s+)?'
const AFTER_PASS = new RegExp(`${label(PASS)}(${SEP})([^\\n]{1,120})`, 'gi')
const AFTER_KEY = new RegExp(`${label(KEYISH)}(${SEP})(\\S{4,})`, 'gi')
const AFTER_CODE = new RegExp(`\\b(?:${CODES}|otp|pin|passcode)\\b(?:${SEP}|\\s+)\\d(?:[ -]?\\d){3,7}\\b`, 'i')
/** "hunter2-Xy9 is the password" */
const BEFORE = new RegExp(`(\\S{6,})\\s+(?:is|was)\\s+(?:the|your|its|my|our)\\s+(?:new\\s+|test\\s+)?(?:${PASS}|${KEYISH})\\b`, 'gi')

/** What people say about a password that is not the password. */
const SAID_OF = new Set(('required needed optional missing wrong right correct incorrect empty blank hidden saved stored hashed encrypted checked reset changed unchanged asked set unset kept safe sent shown gone '
  + 'valid invalid expired rotated removed deleted refreshed masked redacted fine same there here okay weak strong short long protected working broken yours mine theirs nothing none null undefined true false yes '
  + 'entered typed locked vault keychain changeme string number text email username').split(' '))
const bare = (v: string) => v.replace(/^[([{<]+|[.,;:!?)\]}>]+$/g, '')
/** Looks made by a machine or a password maker: a digit among letters, capitals in the middle, or a sign no word has. */
const madeUp = (v: string): boolean => {
  const w = bare(v)
  if (w.length < 4 || /^https?:\/\//i.test(w) || /^[<$%{[]|\.\.\.|…|^x+$/i.test(w)) return false // "<your key>", "$TOKEN", "…"
  if (/^[a-z_$][\w$]*(?:\.[\w$]+)*\(?\)?$/i.test(w) && !/\d/.test(w) && w.length < 16) return /^[a-z]+[A-Z]{2,}|[a-z][A-Z][a-z]?[A-Z]/.test(w) // a name in code
  if (/^\d{1,3}(?:[-–.,:/]\d+)*%?$/.test(w) || /^\d{4}-\d\d-\d\d/.test(w)) return false // a count, a date, a time
  return (/\d/.test(w) && /[A-Za-z]/.test(w)) || /^\d{4,}$/.test(w) || /[!@#$%^&*~+=]/.test(w.slice(0, -1)) || /[a-z][A-Z]/.test(w)
}

/** A table with a "Password" column: whatever stands in that column. */
function inTable(t: string): boolean {
  const rows = t.split('\n').map(l => (/^\s*\|.*\|/.test(l) ? l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()) : null))
  const head = new RegExp(`^(?:[\\w ]+ )?(?:${PASS})$`, 'i')
  return rows.some((r, i) => {
    const at = r && /^[-: ]*-[-: ]*$/.test(rows[i + 1]?.[0] ?? '') ? r.findIndex(c => head.test(c)) : -1
    for (let k = i + 2; at >= 0 && rows[k]; k++) { const c = rows[k]![at] ?? ''; if (c.length >= 4 && !/\s/.test(c) && !SAID_OF.has(c.toLowerCase())) return true }
    return false
  })
}

/**
 * Words that must never leave: keys, tokens, private keys, passwords. Null = fine; otherwise why, in
 * words for the session. A guard on top of the session's rules, not instead of them.
 */
export function secretProblem(text: string): string | null {
  const t = cleanWords(text)
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t)) return 'it has a private key in it'
  if (SHAPES.some(r => r.test(t))) return 'it has what looks like a key or a token in it'
  if (/\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:[^\s/@]{2,}@/i.test(t)) return 'it has an address with a password in it'
  const WHY = 'it has a password, key or code in it'
  // the same words without Markdown and quote marks ("**Password:** `x`", '"password": "x"'); a value that stood in marks was put there as a value
  const flat = t.replace(/\*+|`+|["'“”‘’]|__/g, '')
  const marked = new RegExp(`(?:${PASS})[*\`"'_ ]*(?:${SEP})(?:\`+|\\*+|["“'])([^\\s\`*"”']{4,})`, 'gi')
  for (const m of t.matchAll(marked)) if (!SAID_OF.has(bare(m[1]!).toLowerCase())) return WHY
  for (const m of flat.matchAll(AFTER_PASS)) {
    const said = m[2]!.trim().split(/\s+/), first = said[0] ?? ''
    // "Password: sam / hunter2-Xy9"; after "is" only the next word ("each password is locked with AES-256")
    if (said.slice(0, /[:=|>→]/.test(m[1]!) ? 4 : 1).some(madeUp)) return WHY
    // "the password is sunshine." (a word that goes on into a sentence is about the password)
    if (bare(first).length >= 4 && (said.length === 1 || /[.,;!)]$/.test(first)) && !SAID_OF.has(bare(first).toLowerCase()) && !/^[<$%{[]|\.\.\.|…|^x+$/i.test(bare(first))) return WHY
  }
  for (const m of flat.matchAll(AFTER_KEY)) {
    if (madeUp(m[2]!)) return WHY
    if (/^\s*:?=\s*$/.test(m[1]!) && /^[A-Za-z0-9+/_-]{12,}$/.test(bare(m[2]!))) return WHY // SECRET=abcdefghijklmnop
  }
  if (AFTER_CODE.test(flat)) return WHY
  for (const m of flat.matchAll(BEFORE)) if (madeUp(m[1]!)) return WHY
  // "my password hunter2222", "pass: hunter2": the word, then one with a digit or a sign in it
  if (/\b(?:password|passwd|passcode|pin)\b\s+(?=\S*[\d!@#$%^&*])\S{6,}/i.test(flat) || /\bpass\s*[:=]\s*(?=\S*[A-Za-z])(?=\S*\d)\S{5,}/i.test(flat)) return WHY
  return inTable(flat) ? WHY : null
}

/**
 * His words as they go out: the same letters a reader sees (NFKC), no control or invisible format characters.
 * The secret check runs on exactly this, so "sk\u0001-proj-…" can't slip past it and be sent as "sk-proj-…".
 */
export function cleanWords(text: string): string {
  return String(text ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, c => (c === '\n' || c === '\t' ? c : '')).trim()
}
