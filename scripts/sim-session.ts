// Starts a real Claude Code session wired to the SIM bridge (scripts/sim.ts). Run inside a hidden tmux
// session; never the real one. The account: the token in <stateDir>/claude-token if there is one (passed in
// the environment only), otherwise the Claude Code login. Nothing is printed about it.
//
//   node scripts/sim-session.ts <stateDir> <port> <homeDir> <model> [effort]

import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_BIN, ClaudeAuth, TOKEN_FILE, childEnv } from '../src/lib/reactpick.ts'
import { INTROS_FILE, refreshIntros } from '../src/lib/intros.ts'

const [stateDir, port, home, model, effort = 'medium'] = process.argv.slice(2)
if (!stateDir || !port || !home || !model) { console.error('usage: sim-session.ts <stateDir> <port> <homeDir> <model> [effort]'); process.exit(2) }
const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const mcp = join(stateDir, 'mcp-sim.json')
writeFileSync(mcp, JSON.stringify({ mcpServers: { whatsapp: {
  command: process.execPath, args: [join(root, 'src', 'channel.ts')],
  env: { CLAUDE_WA_STATE: stateDir, CLAUDE_WA_PORT: String(port) },
} } }))
const env: NodeJS.ProcessEnv = {
  ...childEnv(new ClaudeAuth({ path: join(stateDir, TOKEN_FILE) }).token()),
  SHELL: '/bin/zsh', TERM: 'xterm-256color', LANG: 'en_US.UTF-8', CLAUDE_WA_STATE: stateDir, CLAUDE_WA_PORT: String(port),
}
// as scripts/run-session.sh: his own recent intros next to the rules (group intro; CLAUDE.md pulls them in)
let bridgeToken = ''
try { bridgeToken = readFileSync(join(stateDir, 'token'), 'utf8').trim() } catch { /* no bridge token: no intros */ }
if (bridgeToken) await refreshIntros(async path => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${bridgeToken}` }, signal: AbortSignal.timeout(4000) })).json(), join(home, INTROS_FILE))
const child = spawn(CLAUDE_BIN, [
  // only the stand-in's servers: none of the Mac owner's own connections (his browser, his mail) in a live run
  '--dangerously-skip-permissions', '--strict-mcp-config', '--mcp-config', mcp, '--settings', join(home, 'settings.json'),
  '--model', model, '--effort', effort, '--dangerously-load-development-channels', 'server:whatsapp', '-n', 'WhatsAppSim',
], { cwd: home, env, stdio: 'inherit' })
child.on('exit', code => process.exit(code ?? 0))
