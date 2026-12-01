// The first screen of the install, run for real (bin/cli install in a pseudo-terminal made by macOS's own `script`,
// inside a throwaway HOME with the sandbox guard on), then left with Esc, so nothing is installed.
//  - the owner's picture: the atom beside the word (assets/alfred.txt) in a window wide and tall enough for it and
//    everything under it, the word alone (assets/alfred-word.txt) in a default 80 x 24 window, none in a smaller one;
//    printed as it is and centred, and the whole welcome always fits: nothing scrolls off the top
//  - the title, the line on what it is and the three lines on how it runs are always there
//  - its colours: as they are on a full-colour terminal, the nearest of the 256 elsewhere, none with NO_COLOR

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readProduct } from '../src/lib/product.ts'
import { tmp } from './helpers.ts'

const CLI = new URL('../bin/cli', import.meta.url).pathname
const plain = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, '')
const read = (f: string) => readFileSync(new URL(`../assets/${f}`, import.meta.url), 'utf8').replace(/\n$/, '').split('\n')
const WIDE = read('alfred.txt').map(plain), WORD = read('alfred-word.txt').map(plain)
const P = readProduct()
const UP = P.name.toUpperCase().replace(/-/g, '_')

/** The welcome as a window of cols x rows shows it: the lines after the screen is cleared, escape codes kept. */
function welcome(cols: number, rows: number, extra: NodeJS.ProcessEnv = {}, cli = CLI): Promise<string[]> {
  const sb = realpathSync(tmp()), home = join(sb, 'home'), keys = join(sb, 'keys')
  mkdirSync(home)
  execFileSync('/usr/bin/mkfifo', [keys])
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: home, LANG: 'en_US.UTF-8', TERM: 'xterm-256color', WELCOME_CLI: cli,
    [`${UP}_HOME`]: join(home, `.${P.name}`), [`${UP}_SANDBOX`]: sb, [`${UP}_LABEL_PREFIX`]: `local.${P.name}-sbx-welcome`,
    [`${UP}_PORT`]: '4697', [`${UP}_TMUX`]: `${P.name}-sbx-welcome`, [`${UP}_STANDIN`]: '1', ...extra,
  }
  // `script` makes the pseudo-terminal. It needs a real pipe on its input (not a socket), so the keys come through a
  // named pipe. Inside it the window size is set first, so the command reads it the way it does in a real Terminal.
  const inner = `stty rows ${rows} cols ${cols}; exec /bin/zsh "$WELCOME_CLI" install`
  const p = spawn('/bin/sh', ['-c', 'cat "$0" | exec /usr/bin/script -q /dev/null /bin/sh -c "$1"', keys, inner], { env, detached: true })
  // whatever happened, nothing is left behind: the whole group stopped, a `cat` still waiting on the pipe let go,
  // the throwaway folder gone (a failing test must not leave processes on the Mac that ran it)
  const cleanUp = () => {
    try { process.kill(-p.pid!, 'SIGKILL') } catch {}
    try { closeSync(openSync(keys, 'r+')) } catch {}
    rmSync(sb, { recursive: true, force: true })
  }
  return new Promise((resolve, reject) => {
    let out = '', sent = false, settled = false
    const finish = (error: Error | null, lines: string[] = []) => {
      if (settled) return
      settled = true; clearTimeout(timer); cleanUp()
      if (error) reject(error); else resolve(lines)
    }
    const timer = setTimeout(() => finish(new Error(`no welcome, or Esc did not leave it, in 20 s:\n${out}`)), 20_000)
    // decoded as one stream: a block character split across two chunks must not become two broken halves (it did,
    // as "\ufffd\ufffd", on the 0.4.5 release run and on a loaded Mac)
    p.stdout!.setEncoding('utf8')
    p.stdout!.on('data', (d: string) => {
      out += d
      if (!sent && /Esc to leave/.test(out)) { sent = true; setTimeout(() => writeFileSync(keys, '\x1b'), 150) }
    })
    p.on('close', () => {
      try {
        assert.match(out, /Nothing was changed/, `Esc should leave without installing anything:\n${out}`)
        const screen = out.slice(out.indexOf('\x1b[2J\x1b[H') + 7).split('Esc to leave')[0] + 'Esc to leave'
        finish(null, screen.split(/\r?\n/))
      } catch (e) { finish(e as Error) }
    })
  })
}
const indentOf = (art: string[]) => Math.min(...art.filter(l => l.trim()).map(l => l.length - l.trimStart().length))
const widthOf = (art: string[]) => Math.max(...art.map(l => [...l].length - indentOf(art)))
const centred = (art: string[], cols: number) => art.map(l => (l.trim() ? ' '.repeat(Math.floor((cols - widthOf(art)) / 2)) + l.slice(indentOf(art)) : ''))
const TOP = 3 // a blank line, the title, a blank line: the picture starts on the fourth
const pictureIn = (lines: string[]) => (lines.some(l => /▄▀▀▄/.test(plain(l))) ? 'wide' : lines.some(l => /█/.test(plain(l))) ? 'word' : 'none')

function sayAll(lines: string[], cols: number, rows: number) {
  const text = lines.map(plain)
  // rows as the window shows them: a line longer than the window wraps (the welcome's lines are written for 80)
  const shown = text.reduce((n, l) => n + Math.max(1, Math.ceil([...l].length / cols)), 0)
  assert.ok(shown <= rows, `${cols} x ${rows}: ${shown} rows, the top would scroll off`)
  if (cols >= 80) for (const l of text) assert.ok([...l].length <= cols, `${cols} x ${rows}: "${l}" is wider than the window`)
  assert.match(text[1]!, new RegExp(`Welcome to ${P.title} v\\d`), `${cols} x ${rows}: the title`)
  const all = text.join('\n')
  assert.match(all, /Claude Code in your WhatsApp\. Message yourself; this laptop does the work\./, `${cols} x ${rows}: what it is`)
  for (const words of [/permission prompts off/, /unofficial, a small risk/, /What it reads goes to Claude/])
    assert.match(all, words, `${cols} x ${rows}: the yes to prompts off is given on this screen`)
}

test('a default 80 x 24 window: the word alone, as it is and centred, and the whole welcome fits', async () => {
  const lines = await welcome(80, 24)
  sayAll(lines, 80, 24)
  assert.equal(pictureIn(lines), 'word')
  assert.deepEqual(lines.slice(TOP, TOP + WORD.length).map(plain), centred(WORD, 80))
})

test('the atom beside the word in a window wide and tall enough; the word alone or nothing in smaller ones', async () => {
  for (const [cols, rows, want] of [[96, 24, 'wide'], [widthOf(WIDE), 21, 'wide'], [widthOf(WIDE), 20, 'word'], [120, 40, 'wide'], [widthOf(WIDE) - 1, 40, 'word'],
    [100, 20, 'word'], [80, 15, 'none'], [widthOf(WORD) - 1, 40, 'none']] as const) {
    const lines = await welcome(cols, rows)
    sayAll(lines, cols, rows)
    assert.equal(pictureIn(lines), want, `${cols} x ${rows}`)
    const art = want === 'wide' ? WIDE : want === 'word' ? WORD : null
    if (art) assert.deepEqual(lines.slice(TOP, TOP + art.length).map(plain), centred(art, cols), `${cols} x ${rows}: printed as it is, centred`)
  }
})

test('its colours: as they are on a full-colour terminal, the nearest of the 256 elsewhere, none with NO_COLOR', async () => {
  const codes = read('alfred.txt').join('').match(/\x1b\[[34]8;2;[0-9;]+m/g) ?? []
  assert.ok(codes.length > 0, 'the picture has its purple')
  const full = (await welcome(120, 40, { COLORTERM: 'truecolor' })).slice(TOP, TOP + WIDE.length)
  for (const code of new Set(codes)) assert.ok(full.some(l => l.includes(code)), `truecolor: ${JSON.stringify(code)} as it is`)
  for (const l of full) if (l.includes('\x1b')) assert.ok(l.endsWith('\x1b[0m'), 'each coloured line ends with a reset')
  const some = (await welcome(120, 40)).slice(TOP, TOP + WIDE.length)
  assert.deepEqual(some.map(plain), centred(WIDE, 120))
  assert.ok(!some.some(l => l.includes(';2;')), '256 colours: no 24-bit colour left')
  // the purple (139, 92, 246) becomes the nearest of the 256: xterm's 99 (135, 95, 255), as text colour and behind
  assert.ok(codes.every(c => c.endsWith(';139;92;246m')), 'the picture\'s purple is the one this checks')
  assert.ok(some.some(l => l.includes('\x1b[38;5;99m')) && some.some(l => l.includes('\x1b[48;5;99m')), '256 colours: purple becomes 99')
  const none = await welcome(120, 40, { NO_COLOR: '1', COLORTERM: 'truecolor' })
  assert.equal(none.join('').includes('\x1b'), false, 'NO_COLOR: no codes at all')
  assert.deepEqual(none.slice(TOP, TOP + WIDE.length), centred(WIDE, 120), 'NO_COLOR: the characters stay')
})

test('a picture with an indent and a code before it: centred by what shows, the code kept', async () => {
  const root = realpathSync(tmp())
  for (const d of ['bin', 'assets']) mkdirSync(join(root, d))
  copyFileSync(CLI, join(root, 'bin', 'cli'))
  for (const f of ['product.json', 'package.json']) copyFileSync(new URL(`../${f}`, import.meta.url), join(root, f))
  const BEHIND = '\x1b[48;2;167;139;250m'
  writeFileSync(join(root, 'assets', 'alfred.txt'), WIDE.map((l, i) => (i === 0 ? '\x1b[1m' : '') + '    ' + l.replace(/▀/, `${BEHIND}▀\x1b[49m`)).join('\n') + '\n')
  copyFileSync(new URL('../assets/alfred-word.txt', import.meta.url), join(root, 'assets', 'alfred-word.txt'))
  try {
    const lines = (await welcome(120, 40, { COLORTERM: 'truecolor' }, join(root, 'bin', 'cli'))).slice(TOP, TOP + WIDE.length)
    assert.deepEqual(lines.map(plain), centred(WIDE, 120))
    assert.ok(lines[0]!.startsWith(' '.repeat(Math.floor((120 - widthOf(WIDE)) / 2)) + '\x1b[1m'), 'the code before the indent is kept')
    assert.ok(lines.some(l => l.includes(BEHIND)))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
