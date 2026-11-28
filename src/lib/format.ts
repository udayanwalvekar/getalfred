// Markdown (what Claude writes) -> WhatsApp markup, and chunking.
// WhatsApp: *bold* _italic_ ~strike~ ```mono``` `inline`.

const INVISIBLE = /[​⁠⁣﻿]/g
const ODD_SPACES = /[  -   　]/g

export function toWhatsApp(md: string): string {
  let s = md.replace(INVISIBLE, '').replace(ODD_SPACES, ' ')

  // Protect code first so nothing inside it is rewritten.
  const kept: string[] = []
  const keep = (x: string) => `\u0000${kept.push(x) - 1}\u0000`
  s = s.replace(/```[\s\S]*?```/g, m => keep(m))
  s = s.replace(/`[^`\n]+`/g, m => keep(m))

  // Bold goes to a placeholder so the italic pass cannot see it.
  const BOLD = '\u0001'
  s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, `${BOLD}$1${BOLD}`)
  s = s.replace(/__(?=\S)([\s\S]*?\S)__/g, `${BOLD}$1${BOLD}`)
  // Markdown italic *x* -> _x_ (not list bullets: needs a non-space right after).
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, '$1_$2_')
  s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '~$1~')
  // Headers -> bold line (strip bold markers already inside).
  s = s.replace(/^#{1,6}\s+(.+?)\s*#*\s*$/gm, (_m, h: string) => `${BOLD}${h.split(BOLD).join('')}${BOLD}`)
  // Links [t](u) -> "t (u)"; bare autolinks stay.
  s = s.replace(/\[([^\]\n]+)\]\((\S+?)\)/g, (_m, t: string, u: string) => (t === u ? u : `${t} (${u})`))
  // "- item" / "* item" bullets -> "• item"
  s = s.replace(/^(\s*)[-*]\s+/gm, '$1• ')

  s = s.split(BOLD).join('*')
  s = s.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => kept[Number(i)]!)
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

/** Split into pieces no longer than `limit`, preferring paragraph, line, then word breaks. */
export function chunk(text: string, limit = 4000): string[] {
  if (limit < 16) throw new Error('limit too small')
  const out: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf('\n\n')
    if (cut < limit / 2) cut = window.lastIndexOf('\n')
    if (cut < limit / 2) cut = window.lastIndexOf(' ')
    if (cut < limit / 2) cut = limit
    out.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\s+/, '')
  }
  if (rest.length) out.push(rest)
  return out
}
