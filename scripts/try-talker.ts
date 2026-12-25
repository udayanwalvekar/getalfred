// One real call of the quick talker (Claude Haiku), with the account the assistant will use: the token
// from `claude setup-token` if one is saved, otherwise his normal Claude Code login. Proves the account
// works before anything is switched on. Prints the time, the emoji and the line; never a token.
//   node scripts/try-talker.ts ["message"]
import { CLI, PRODUCT } from '../src/lib/product.ts'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLAUDE_BIN, ClaudeAuth, TOKEN_FILE, childEnv, haikuArgs } from '../src/lib/reactpick.ts'
import { makeTalker } from '../src/lib/talker.ts'
import { STATE_DIR } from '../src/lib/paths.ts'

const auth = new ClaudeAuth({ path: join(STATE_DIR, TOKEN_FILE) })
let failure = ''
const talk = makeTalker({ token: () => auth.token(), timeoutMs: 30_000, onFailure: w => { failure = w } })
const text = process.argv[2] ?? 'hey'
const t0 = Date.now()
const out = await talk({ text, board: { now: Date.now(), turn: false, workingOn: [], jobs: [], closed: [], queued: [], chat: [] } })
const ms = Date.now() - t0
if (!out) {
  console.log(`  ✗ quick talker: no answer after ${ms} ms (${failure || 'unknown'}), account: ${auth.source}.`)
  // Ask once more, keeping what claude itself says (e.g. "Not logged in", or an organization that turned
  // Claude Code off for its members). Any token-like text is blanked before it is shown.
  const r = spawnSync(CLAUDE_BIN, haikuArgs('Reply with one word.'), { input: 'hi', env: childEnv(auth.token()), cwd: tmpdir(), encoding: 'utf8', timeout: 30_000 })
  const said = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split('\n').map(l => l.trim()).filter(Boolean)[0]
  if (said) console.log(`    Claude Code says: ${said.replace(/sk-ant-[A-Za-z0-9_-]+/g, '[token]').slice(0, 300)}`)
  if (said && /organization has disabled/i.test(said)) console.log('    This account belongs to an organization that does not allow Claude Code on its plan: use a personal Pro/Max account (claude setup-token while signed in to it), or ask the organization\'s admin.')
  console.log(auth.source === 'token file'
    ? `    The saved token may be wrong or expired: run claude setup-token again, then ${CLI()} repair.`
    : '    Is Claude Code signed in? Open Terminal, run claude, and sign in if it asks (a paid plan is needed).')
  process.exit(1)
}
console.log(`  ✓ quick talker answered in ${(ms / 1000).toFixed(1)} s with ${out.emoji ?? '(no emoji)'} "${out.say}" (account: ${auth.source})`)
