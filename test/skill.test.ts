// The product's skill in the person's own Claude Code (0.4.1), as stories. The first user's words, 28 Nov 2026: "And
// give Claude almost like a skill for it to learn and understand what Alfred is. And how to use it."
//
//  - setup puts it in their Claude Code folder (skills/<name>/SKILL.md); it says only what is on
//  - every update and every switch makes it again; going back to a version without it takes it out
//  - uninstall takes it out and leaves their Claude Code folder exactly as it was, byte for byte
//  - a skill of theirs with the same name is never touched
//  - the assistant's own background session never loads it
//
// Everything runs against the real command (bin/cli) in a throwaway folder that plays a person's Mac: releases come
// from a folder, no service is loaded, and the command's sandbox guard is on.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { readProduct } from '../src/lib/product.ts'
import { CHAT_LABELS, DEFAULTS, FEATURE_NAMES } from '../src/lib/features.ts'
import { SKILL_LINES, isOurSkill, marker, renderSkill, skillNames } from '../src/lib/claude-skill.ts'
import { detect, sessionSettings } from '../scripts/kit-config.ts'
import { tmp } from './helpers.ts'

const REPO = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const P = readProduct()
const UP = P.name.toUpperCase().replace(/-/g, '_')
const [FIRST, SECOND] = skillNames(P) as [string, string]

/** A release tarball made from this checkout at version v; `change` edits the copy first. */
function makeRelease(dir: string, v: string, change?: (root: string) => void) {
  const stage = join(tmp(), `${P.name}-${v}`)
  cpSync(REPO, stage, { recursive: true, filter: s => !/\/(node_modules|\.git|dist|config\.env|runtime)(\/|$)/.test(s.slice(REPO.length)) })
  symlinkSync(join(REPO, 'node_modules'), join(stage, 'node_modules'))
  const pkg = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'))
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ ...pkg, version: v }, null, 2))
  writeFileSync(join(stage, 'WHATSNEW.md'), `# What's new\n\n## ${v}\n- Something new in ${v}\n`)
  change?.(stage)
  const tar = join(dir, `${P.name}-${v}.tar.gz`)
  execFileSync('/usr/bin/tar', ['-czf', tar, '-C', join(stage, '..'), `${P.name}-${v}`], { env: { COPYFILE_DISABLE: '1' } })
  writeFileSync(tar + '.sha256', execFileSync('/usr/bin/shasum', ['-a', '256', tar], { encoding: 'utf8' }).split(' ')[0] + `  ${P.name}-${v}.tar.gz\n`)
  return tar
}

/**
 * A throwaway Mac: their Claude Code folder as `before` makes it, then version v set up (minus WhatsApp and services).
 * The command runs with the sandbox guard (<NAME>_SANDBOX: it refuses unless HOME, the folder and the Claude Code folder
 * are all inside the throwaway folder), not with CLAUDE_WA_NO_CONFIG: the skill and hooks must really be written here.
 */
function mac(v = '0.4.1', before?: (claude: string) => void, change?: (root: string) => void) {
  const sb = realpathSync(tmp())
  const home = join(sb, 'home'), app = join(home, `.${P.name}`), rel = join(sb, 'releases'), claude = join(home, '.claude')
  mkdirSync(join(app, 'versions'), { recursive: true }); mkdirSync(rel, { recursive: true }); mkdirSync(join(home, '.local', 'bin'), { recursive: true })
  mkdirSync(claude, { recursive: true })
  before?.(claude)
  const snapshot = tree(claude)
  execFileSync('/usr/bin/tar', ['-xzf', makeRelease(rel, v, change), '-C', join(app, 'versions')])
  execFileSync('/bin/mv', [join(app, 'versions', `${P.name}-${v}`), join(app, 'versions', v)])
  symlinkSync(`versions/${v}`, join(app, 'current'))
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(home, '.local', 'bin')}:/opt/homebrew/opt/node@24/bin:/usr/local/opt/node@24/bin:${process.env.PATH}`,
    HOME: home, [`${UP}_HOME`]: app, [`${UP}_SANDBOX`]: sb, [`${UP}_LABEL_PREFIX`]: `local.${P.name}-sbx-skill${process.pid}`,
    [`${UP}_PORT`]: '4697', [`${UP}_TMUX`]: `${P.name}-sbx-skill`, [`${UP}_STANDIN`]: '1', [`${UP}_PLAIN`]: '1',
    [`${UP}_RELEASES`]: `dir:${rel}`, [`${UP}_SELFTEST_CMD`]: 'true',
  }
  const conf = { ...env, CLAUDE_WA_CONFIG: join(app, 'config.env') }
  symlinkSync(join(app, 'config.env'), join(app, 'versions', v, 'config.env'))
  execFileSync(process.execPath, [join(app, 'current', 'scripts', 'kit-config.ts'), 'write', '--kit', join(app, 'current'), '--app-dir', app, '--state', join(app, 'state'), '--port', '4697', '--tmux', `${P.name}-sbx-skill`, '--label-prefix', String(env[`${UP}_LABEL_PREFIX`]), '--standin', '1'], { env: conf })
  const files = () => spawnSync(process.execPath, [join(app, 'current', 'scripts', 'kit-config.ts'), 'files'], { env: conf, encoding: 'utf8' })
  const f = files()
  assert.equal(f.status, 0, f.stderr)
  const run = (...args: string[]) => spawnSync('/bin/zsh', [join(app, 'current', 'bin', 'cli'), ...args], { env, encoding: 'utf8', timeout: 120_000 })
  const releases = (...vs: string[]) => writeFileSync(join(rel, 'releases.json'), JSON.stringify(vs.map(version => ({ version }))))
  const skill = (name = FIRST) => join(claude, 'skills', name, 'SKILL.md')
  return { sb, home, app, rel, claude, env, run, files, releases, skill, snapshot, now: () => readlinkSync(join(app, 'current')).split('/').pop() }
}

/** Every file and folder under dir, with each file's bytes (and each link's target): the folder "byte for byte". */
function tree(dir: string): string {
  const out: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d).sort()) {
      const p = join(d, e), st = lstatSync(p), rel = relative(dir, p)
      if (st.isSymbolicLink()) out.push(`L ${rel} -> ${readlinkSync(p)}`)
      else if (st.isDirectory()) { out.push(`D ${rel}`); walk(p) }
      else out.push(`F ${rel} ${readFileSync(p).toString('base64')}`)
    }
  }
  if (existsSync(dir)) walk(dir)
  return out.join('\n')
}

const TYPE_COMMAND = new RegExp(`\\b${P.name} (status|update|uninstall|link|history|help|settings|on|off|start|stop|restart|logs|install|repair|rollback|version)\\b|type \`?${P.name}\\b|just type`, 'i')

test('setup puts the skill in their Claude Code: what it is, the command by its full path, what is on; never "type alfred"', () => {
  const m = mac()
  const text = readFileSync(m.skill(), 'utf8')
  assert.match(text, new RegExp(`^---\\nname: ${FIRST}\\ndescription: .*WhatsApp.*\\n---\\n`), 'a skill Claude Code finds by its name')
  assert.ok(text.includes(marker(P)), 'it carries our marker line')
  assert.match(text, /`~\/\.alfred\/current\/bin\/cli message '\{"items"/, 'the full path, never the optional command')
  assert.match(text, /`~\/\.alfred\/current\/bin\/cli status`/)
  assert.match(text, /\*\*Morning brief at 9\*\*: every morning at 9/, 'what is on is offered')
  assert.match(text, /\*\*People notes\*\*: a private page about each person/, 'every part is on for a new install (0.6.0)')
  assert.match(text, /Off now \(don't offer these; say they are off and how to turn one on\):\n- Nothing is off\./)
  // a part that is off says so, and how to turn it on
  const offPeople = renderSkill(readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8'), { ...DEFAULTS, features: { ...DEFAULTS.features, people: false } }, { cli: '~/.alfred/current/bin/cli', version: '0.6.0', appDir: '~/.alfred' })
  assert.match(offPeople, /- People notes: off\. In WhatsApp: "turn on people notes"\./, 'what is off says so, and how to turn it on')
  // agents talking to each other: the A2A part says what is true either way
  const a2a = { cli: '~/.alfred/current/bin/cli', version: '0.6.0', appDir: '~/.alfred', a2a: { url: 'http://127.0.0.1:4699', tokenFile: '~/.alfred/state/a2a-token' } }
  const relayOn = renderSkill(readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8'), DEFAULTS, a2a)
  assert.match(relayOn, /Their agents \(you included\) can talk to Alfred, and to each other through it\. They can keep it to Alfred only in settings/)
  assert.doesNotMatch(relayOn, /not to each other through it/)
  const relayOff = renderSkill(readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8'), { ...DEFAULTS, features: { ...DEFAULTS.features, agentRelay: false } }, a2a)
  assert.match(relayOff, /Only Alfred uses it now: their agents \(you included\) can talk to Alfred, not to each other through it\. They can extend that in settings/)
  assert.doesNotMatch(relayOff, /and to each other through it/)
  assert.match(text, /\*\*The Claude app, or any chat that can't show they typed the yes:\*\* the words go to their own WhatsApp, in Message yourself\./)
  assert.match(text, /`~\/\.alfred\/current\/bin\/cli message --status` lists the recent ones/)
  assert.doesNotMatch(text, /not proven yet/)
  assert.ok(text.includes(`offer to set it up: read ${P.setup} whole (\`curl -fsSL ${P.setup}\`) and follow it.`), 'the setup link, for when it is missing')
  assert.doesNotMatch(text, /\{\{|\}\}|<!-- (\/)?feature/, 'every blank filled, every marker gone')
  assert.doesNotMatch(text, TYPE_COMMAND)
  assert.ok(!existsSync(join(m.claude, 'skills', SECOND)), 'one skill, under the first name')
  // nothing else of theirs changed but the skill (and the two hooks' settings file, which has its own stories)
  assert.deepEqual(readdirSync(m.claude).sort(), ['settings.json', 'skills'])
})

test('uninstall takes the skill out and leaves their Claude Code folder exactly as it was, byte for byte', () => {
  // a Claude Code folder with things of theirs in it: settings, a skill of their own, chat records
  const m = mac('0.4.1', claude => {
    writeFileSync(join(claude, 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'afplay /System/Library/Sounds/Glass.aiff' }] }] } }, null, 2) + '\n')
    mkdirSync(join(claude, 'skills', 'notes'), { recursive: true }); writeFileSync(join(claude, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: my notes\n---\nmine\n')
    mkdirSync(join(claude, 'projects', '-Users-someone'), { recursive: true }); writeFileSync(join(claude, 'projects', '-Users-someone', 'a.jsonl'), '{}\n')
  })
  assert.ok(existsSync(m.skill()))
  assert.notEqual(tree(m.claude), m.snapshot)
  const r = m.run('uninstall', '--yes')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /the Claude Code skill removed/)
  assert.equal(tree(m.claude), m.snapshot, 'byte for byte')
  assert.ok(!existsSync(m.app))
})

test('a fresh Claude Code folder (no skills folder, no settings file): after uninstall it is exactly as before', () => {
  const m = mac()
  assert.ok(existsSync(m.skill()) && existsSync(join(m.claude, 'settings.json')))
  const r = m.run('uninstall', '--yes')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(tree(m.claude), m.snapshot, 'the skills folder and the settings file we made are gone again')
  assert.equal(m.snapshot, '', 'it was empty')
})

test('a switch flipped makes it again: a part turned off is no longer offered, and says it is off', () => {
  const m = mac()
  const off = m.run('off', 'morning brief')
  assert.equal(off.status, 0, off.stdout + off.stderr)
  const text = readFileSync(m.skill(), 'utf8')
  assert.doesNotMatch(text, /\*\*Morning brief at 9\*\*/)
  assert.match(text, /- Morning brief at 9: off\. In WhatsApp: "turn on morning brief at 9"\./)
  // message from your Claude off (through what it needs): the skill says so and never puts words up
  m.run('off', 'old chats')
  const t2 = readFileSync(m.skill(), 'utf8')
  assert.match(t2, /"Message from your Claude" is off, so you can't put a message up from here/)
  assert.doesNotMatch(t2, /cli message '\{"items"/)
  m.run('on', 'Read your old chats')
  assert.match(readFileSync(m.skill(), 'utf8'), /cli message '\{"items"/, 'back on: offered again')
})

test('an update makes it again with the new version; going back to a version without it takes it out', () => {
  const m = mac('0.4.1')
  assert.match(readFileSync(m.skill(), 'utf8'), /\(0\.4\.1\)/)
  makeRelease(m.rel, '0.4.2'); m.releases('0.4.2')
  const u = m.run('update')
  assert.equal(u.status, 0, u.stdout + u.stderr)
  assert.equal(m.now(), '0.4.2')
  assert.match(readFileSync(m.skill(), 'utf8'), /\(0\.4\.2\)/, 'refreshed by the update')
  // a version from before the skill: going back to it takes the skill out first (its own uninstall would not)
  rmSync(join(m.app, 'versions', '0.4.1', 'home', 'claude-skill.md'))
  const b = m.run('rollback')
  assert.equal(b.status, 0, b.stdout + b.stderr)
  assert.equal(m.now(), '0.4.1')
  assert.ok(!existsSync(join(m.claude, 'skills')), 'gone, with the folder we made for it')
})

test('a skill of theirs called the same is never touched: ours goes under the second name, or nowhere; theirs gone, ours moves back', () => {
  const theirs = `---\nname: ${FIRST}\ndescription: the Alfred launcher's workflows\n---\nmine, for the launcher app\n`
  const m = mac('0.4.1', claude => { mkdirSync(join(claude, 'skills', FIRST), { recursive: true }); writeFileSync(join(claude, 'skills', FIRST, 'SKILL.md'), theirs) })
  assert.equal(readFileSync(m.skill(FIRST), 'utf8'), theirs, 'theirs, byte for byte')
  assert.ok(isOurSkill(join(m.claude, 'skills', SECOND)), 'ours under the second name')
  assert.match(readFileSync(m.skill(SECOND), 'utf8'), new RegExp(`^---\\nname: ${SECOND}\\n`))
  // a file written while Alfred was on npm (up to 0.12.0) is ours too: an update replaces it, never adds a second skill
  mkdirSync(join(m.claude, 'skills', 'old'), { recursive: true })
  writeFileSync(join(m.claude, 'skills', 'old', 'SKILL.md'), `<!-- ${P.title} wrote this file. Every update of ${P.title} replaces it, and \`npx ${P.npm} uninstall\` removes it. -->\n`)
  assert.ok(isOurSkill(join(m.claude, 'skills', 'old')))
  rmSync(join(m.claude, 'skills', 'old'), { recursive: true })
  // their own file beside SKILL.md makes a folder theirs even with our marker in it
  mkdirSync(join(m.claude, 'skills', 'x'), { recursive: true })
  writeFileSync(join(m.claude, 'skills', 'x', 'SKILL.md'), marker(P)); writeFileSync(join(m.claude, 'skills', 'x', 'notes.md'), 'mine')
  assert.ok(!isOurSkill(join(m.claude, 'skills', 'x')))
  // both names theirs: none of ours, and theirs untouched
  rmSync(join(m.claude, 'skills', SECOND), { recursive: true })
  mkdirSync(join(m.claude, 'skills', SECOND)); writeFileSync(m.skill(SECOND), 'theirs too\n')
  const f = m.files()
  assert.match(f.stderr, new RegExp(`a skill of theirs is called ${FIRST} and ${SECOND}; it is left as it is, so the product's own skill was not added`))
  assert.equal(readFileSync(m.skill(SECOND), 'utf8'), 'theirs too\n')
  // theirs gone from the first name: ours moves back there
  rmSync(join(m.claude, 'skills', FIRST), { recursive: true }); rmSync(join(m.claude, 'skills', SECOND), { recursive: true })
  m.files()
  assert.ok(isOurSkill(join(m.claude, 'skills', FIRST)))
  // uninstall never takes theirs
  mkdirSync(join(m.claude, 'skills', SECOND)); writeFileSync(m.skill(SECOND), 'theirs again\n')
  assert.equal(m.run('uninstall', '--yes').status, 0)
  assert.equal(readFileSync(m.skill(SECOND), 'utf8'), 'theirs again\n')
  assert.ok(!existsSync(join(m.claude, 'skills', FIRST)))
})

test('a hidden file in our folder (Finder\'s .DS_Store, a half-written copy) keeps it ours: one skill, and uninstall takes it all', () => {
  const m = mac()
  writeFileSync(join(m.claude, 'skills', FIRST, '.DS_Store'), 'finder')
  writeFileSync(join(m.claude, 'skills', FIRST, `.SKILL.md.12345.tmp`), 'half')
  assert.ok(isOurSkill(join(m.claude, 'skills', FIRST)))
  assert.equal(m.files().status, 0)
  assert.ok(!existsSync(join(m.claude, 'skills', SECOND)), 'no second copy under the other name')
  const r = m.run('uninstall', '--yes')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.equal(tree(m.claude), m.snapshot, 'byte for byte, the hidden files gone with our folder')
})

test('the assistant\'s own background session never loads the skill (its settings switch it off by name)', () => {
  // the session starts with exactly that settings file
  assert.match(readFileSync(join(REPO, 'scripts', 'run-session.sh'), 'utf8'), /--settings \$HOMEDIR\/settings\.json/)
  const c = detect({ kit: '/Users/someone/.alfred/current', appDir: '/Users/someone/.alfred', state: '/Users/someone/.alfred/state', home: '/Users/someone' })
  const s = JSON.parse(sessionSettings(c))
  // and Vault's own skill (its installer puts one in his Claude Code): the session reaches Vault only through its vault tool
  assert.deepEqual(s.skillOverrides, Object.fromEntries([...skillNames(P), 'vault'].map(n => [n, 'off'])))
  // and the skill tells a session that has the WhatsApp tools that it is the assistant itself
  const text = renderSkill(readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8'), DEFAULTS, { cli: '~/.alfred/current/bin/cli', version: '0.4.1', appDir: '~/.alfred' })
  assert.match(text, /If you have WhatsApp tools of your own \(reply, send_check\), you are Alfred: ignore this skill\./)
})

test('group intro in the skill: how to put a new group up from a Claude chat while it is on; listed as off, with how to turn it on, while it is off', () => {
  const tpl = readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8')
  const o = { cli: '~/.alfred/current/bin/cli', version: '0.4.3', appDir: '~/.alfred' }
  const on = renderSkill(tpl, DEFAULTS, o)
  assert.match(on, /- \*\*Group intro\*\*, a new group to introduce people/)
  assert.match(on, /~\/\.alfred\/current\/bin\/cli message '\{"items":\[\{"to":"Group name","group":\{"name":"Group name","members":\["Exact Name","Exact Name"\]\},"messages":\["first message in it"\]\}\]\}'/)
  assert.match(on, /- \*\*Group intro\*\*: "make a group with Sam and Lena"/, 'and in the list of what is on')
  assert.match(on, /make a WhatsApp group to introduce people/, 'the description brings the skill in for it')
  // 30 Nov 2026: work out who they are, ask "Work or personal?", write in that register (no more "bare")
  assert.match(on, /Ask them only what that does not tell you, in one short question: "What's the context\?" if you found nothing, "Work or personal\?" only if it is still open/)
  assert.match(on, /"Sam, please meet Lena\." with who Lena is, "Lena, please meet Sam\." with who Sam is, why they should talk, and "Letting you folks take this ahead\."/)
  assert.match(on, /work = role, company and why; personal = warm and casual\. Only what each person would be happy for the others to know: no money \(a funding round, a salary\) unless they say so\./)
  assert.doesNotMatch(on, /ask them for one of their past intros/, 'a Claude chat can never read WhatsApp: no second question every time')
  assert.match(on, /WhatsApp chats can't be read from this chat/)
  assert.doesNotMatch(on, /Keep the first message bare/)
  const offS = { ...DEFAULTS, features: { ...DEFAULTS.features, groupIntro: false } }
  const off = renderSkill(tpl, offS, o)
  assert.doesNotMatch(off, /"group":/)
  assert.match(off, /- Group intro: off\. In WhatsApp: "turn on group intro"\./)
})

test('switches by the names he uses: "morning brief", "Morning brief at 9", "the people notes"', () => {
  const m = mac()
  for (const [said, part] of [['morning brief', 'headsUp'], ['Morning brief at 9', 'headsUp'], ['the people notes', 'people'], ['talker', 'talker']]) {
    const r = m.run('off', ...said.split(' '))
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^${part} is off`))
  }
  const bad = m.run('off', 'teleport')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /no part called "teleport"\. Parts: "morning brief at 9"/)
})

test('the page with the code is the welcome for people who set it up from a chat: his picture, the code, three short steps', async () => {
  const { pairPage } = await import('../src/bridge.ts')
  const qr = pairPage({ qrDataUrl: 'data:image/png;base64,AAAA' })
  assert.match(qr, /<img class="art" alt="Alfred" width="240" height="240" src="data:image\/png;base64,iVBOR/, 'his picture, inside the page (one file)')
  assert.match(qr, /<h1>Link WhatsApp to Alfred<\/h1>/)
  // FR-4: Android's Linked devices is in the ⋮ menu (WhatsApp's help), not under Settings; SB-7: the four-device limit said before it bites
  assert.match(qr, /<ol><li>On your phone, open WhatsApp\.<\/li><li>Tap Linked devices, then Link a device\. \(iPhone: Linked devices is in Settings\. Android: in the ⋮ menu\.\)<\/li><li>Point the phone at this code\.<\/li><\/ol>/)
  assert.match(qr, /If WhatsApp says it can't link more devices, log out an old one under Linked devices, then scan again\./)
  assert.doesNotMatch(qr, /three dots/)
  assert.match(qr, /http-equiv="refresh"/, 'it keeps up with the new code by itself')
  const linked = pairPage({ linked: true })
  assert.match(linked, /<h1>Linked ✓<\/h1>/)
  assert.match(linked, /search your own name\.<\/li><li>That chat is Message yourself\. Pin it\.<\/li><li>Say hi\. Alfred answers there\./)
  assert.doesNotMatch(linked, /http-equiv="refresh"/)
  assert.doesNotMatch(qr + linked + pairPage({ failed: 'x' }), TYPE_COMMAND)
})

test('every part has its line in the skill, so the skill never says "undefined" (email and Vault had none, 12 Dec 2026)', () => {
  for (const f of FEATURE_NAMES) assert.ok(SKILL_LINES[f]?.trim(), `${f}: a line in the Claude Code skill`)
  for (const [f] of CHAT_LABELS) assert.ok(SKILL_LINES[f]?.trim(), `${f}: a line in the Claude Code skill`)
  const text = renderSkill(readFileSync(join(REPO, 'home', 'claude-skill.md'), 'utf8'), DEFAULTS, { cli: '~/.alfred/current/bin/cli', version: '0.4.1', appDir: '~/.alfred' })
  assert.doesNotMatch(text, /undefined/)
})
