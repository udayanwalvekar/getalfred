// Do the welcome's and the settings' bullets fit on ONE line of a phone? Renders each message in a WhatsApp-like
// bubble on a 390 px wide screen (iPhone 12 to 16) in headless Chrome, at WhatsApp's text sizes (15, 16, 17 px),
// and counts the lines each bullet takes. Nothing shows on screen.
//
//   node scripts/check-phone-width.ts [--png OUT.png]     exit 1 if a bullet wraps at 17 px

import { chromium } from 'playwright'
import { DEFAULTS } from '../src/lib/features.ts'
import { settingsText, welcomeMessages } from '../src/lib/onboarding.ts'

const messages = [...welcomeMessages('Sam', DEFAULTS), settingsText(DEFAULTS)].map(m => '⚛️ ' + m)
const extra = ['• Talk to your Claude, Codex, Gemini agents'] // the longer wording, measured too (two lines at 17 px: not shipped)
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
const page = (px: number) => `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{width:390px;font-family:-apple-system,"SF Pro Text","Helvetica Neue",Helvetica,Arial,sans-serif;background:#efeae2;padding:8px 10px}
.b{margin:6px 0 0 auto;max-width:84%;width:fit-content;background:#d9fdd3;color:#111b21;font-size:${px}px;line-height:1.35;padding:6px 8px 8px 9px;border-radius:8px}
.l{display:block;white-space:pre-wrap}.t{float:right;margin:4px 0 -5px 10px;font-size:11px;color:#667781}
</style>${[...messages, extra.join('\n')].map(m => `<div class="b">${m.split('\n').map(l => `<span class="l">${esc(l) || '&nbsp;'}</span>`).join('')}<span class="t">9:41 ✓✓</span></div>`).join('')}`

const browser = await chromium.launch({ channel: 'chrome', headless: true })
let wrapped = 0
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
  const p = await ctx.newPage()
  for (const px of [15, 16, 17]) {
    await p.setContent(page(px))
    const rows: { text: string; lines: number }[] = await p.$$eval('.l', els => els.map(e => {
      const r = (e as HTMLElement).getClientRects()
      const lh = parseFloat(getComputedStyle(e).lineHeight)
      return { text: e.textContent ?? '', lines: Math.round((e as HTMLElement).getBoundingClientRect().height / lh) || r.length }
    }))
    for (const r of rows.filter(r => r.text.startsWith('•'))) {
      const isExtra = extra.includes(r.text)
      console.log(`${px}px ${r.lines === 1 ? 'one line ' : `${r.lines} LINES`} ${r.text}${isExtra ? '   (his longer wording, not shipped)' : ''}`)
      if (r.lines > 1 && px === 17 && !isExtra) wrapped++
    }
    const out = process.argv.indexOf('--png')
    if (out > 0 && px === 17) await p.screenshot({ path: process.argv[out + 1], fullPage: true })
  }
} finally { await browser.close() }
console.log(wrapped ? `${wrapped} bullet(s) wrap at 17 px` : 'every shipped bullet fits one line at 15, 16 and 17 px')
process.exit(wrapped ? 1 : 0)
