// A bridge on a STAND-IN WhatsApp, for live runs of a real Claude session without touching
// a real chat, state or services. Nothing here can reach WhatsApp: the socket is the test fake.
//
//   node scripts/sim.ts <stateDir> <port> [--talker] [--tmux <session name>] [--history <sqlite copy>]
//     bridge on <port>, control on <port>+1 (loopback, sim only):
//       POST /say {text}        type a message as him
//       GET  /sent              everything the bridge "sent" (texts and reactions), with times
//       GET  /board             the job board as the talker sees it
//       GET  /groups            the groups made (group intro)
//   --talker   use the real Haiku talker (a real, tiny model call: the token in <stateDir>/claude-token, else the Claude Code login)
//   --tmux     the tmux session the sim Claude runs in (for busy checks and stop)

import { createServer } from 'node:http'
import { mkdirSync } from 'node:fs'
import { Bridge, loadOrCreateToken, log } from '../src/bridge.ts'
import { join } from 'node:path'
import { ClaudeAuth, TOKEN_FILE } from '../src/lib/reactpick.ts'
import { readSettings } from '../src/lib/features.ts'
import { FakeSock, SELF_JID, selfMsg } from '../test/helpers.ts'

const [stateDir, portArg, ...flags] = process.argv.slice(2)
if (!stateDir || !portArg) { console.error('usage: sim.ts <stateDir> <port> [--talker] [--tmux name]'); process.exit(2) }
const port = Number(portArg)
mkdirSync(stateDir, { recursive: true, mode: 0o700 })

const sock = new FakeSock()
const times = new Map<string, number>()
const origSend = sock.sendMessage.bind(sock)
sock.sendMessage = async (jid, content, opts) => {
  const r = await origSend(jid, content, opts)
  times.set(r.key.id, Date.now())
  return r
}

const deps: any = {
  stateDir, port, token: loadOrCreateToken(stateDir), makeSocket: async () => sock, history: null, reconnect: true,
  // the switches in <stateDir>/kit-settings.json (write one with "version": 2 to switch a part off for a run: an older file reads as every part on)
  features: readSettings(stateDir),
  // never the Mac owner's own Claude Code and Codex sessions: a sim's agents live in its own state folder
  // (28 Nov 2026: a sim with the real folders pinged the stand-in phone about one of his real agents)
  agentSources: { claudeDir: join(stateDir, 'agents', 'claude'), codexDir: join(stateDir, 'agents', 'codex'), antigravityDir: join(stateDir, 'agents', 'antigravity'), antigravityOpen: () => new Map(), terminalClis: () => [] },
}
// add-ons: the session's files are re-made by the run's own script; here only their tasks and the yes matter
deps.afterAddons = async () => { log('sim_after_addons', {}) }
if (flags.includes('--talker')) {
  const { productionTalk } = await import('../src/lib/talker.ts')
  const auth = new ClaudeAuth({ path: join(stateDir, TOKEN_FILE), log })
  Object.assign(deps, productionTalk({ auth, log, tmuxName: flags.includes('--tmux') ? flags[flags.indexOf('--tmux') + 1] : 'claude-wa-sim' }))
}
// --history <sqlite>: read real chat history from a COPY of WhatsApp's database (never WhatsApp's own
// folder), so a live run can test reading and drafting. Sends still go only to the stand-in.
if (flags.includes('--history')) {
  const { History } = await import('../src/lib/history.ts')
  deps.history = new History({ source: flags[flags.indexOf('--history') + 1], workDir: join(stateDir, 'hc'), maxAgeMs: 6 * 3600_000 })
}
const bridge = new Bridge(deps)
await bridge.listen()
await bridge.connect()
sock.emit('connection.update', { connection: 'open' })

let n = 0
const t0 = Date.now()
createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  try {
    if (req.method === 'POST' && req.url === '/say') {
      let s = ''
      for await (const c of req) s += c
      const text = String(JSON.parse(s).text ?? '')
      const id = `SIM${Date.now()}_${++n}`
      void bridge.onUpsert({ messages: [selfMsg(id, text)], type: 'notify' })
      return send(200, { id, at: Date.now() })
    }
    if (req.method === 'POST' && req.url === '/from') {
      // someone else writes to him in their one-to-one chat (talk for me runs): {jid, text, fromMe?}
      let s = ''
      for await (const c of req) s += c
      const j = JSON.parse(s)
      const id = `SIMFROM${Date.now()}_${++n}`
      void bridge.onUpsert({ messages: [selfMsg(id, String(j.text ?? ''), { jid: String(j.jid), fromMe: !!j.fromMe })], type: 'notify' })
      return send(200, { id, at: Date.now() })
    }
    if (req.method === 'POST' && req.url === '/tick') {
      // run the reminder tick now (due tasks, ended windows) instead of waiting up to 20 s
      await bridge.remindTick()
      return send(200, { ok: true })
    }
    if (req.method === 'GET' && req.url === '/sent') {
      return send(200, [
        ...sock.sent.map(s => ({
          at: times.get(s.id) ?? null, toSelf: s.jid === SELF_JID, ...(s.jid === SELF_JID ? {} : { to: s.jid }),
          ...(s.content.react ? { react: s.content.react.text, on: s.content.react.key?.id }
            : s.content.forward ? { forwarded: s.content.forward.message?.conversation ?? '' }
              : { text: s.content.text ?? s.content.caption ?? (s.content.document || s.content.image ? `[file ${s.content.fileName ?? 'photo'}]` : '[file]') }),
          ...(s.opts?.quoted ? { quoting: s.opts.quoted.key?.id } : {}),
        })),
        // his own chat list (archive, mute, pin): nobody else sees these
        ...sock.chatMods.map(m => ({ at: null, chatModify: m.mod, chat: m.jid })),
      ])
    }
    if (req.method === 'GET' && req.url === '/groups') {
      // group intro: the groups the stand-in made (name, who was asked for, its id)
      return send(200, sock.groups)
    }
    if (req.method === 'GET' && req.url === '/board') {
      return send(200, await bridge.snapshot())
    }
    send(404, { error: 'not found' })
  } catch (e) { send(500, { error: String((e as Error).message) }) }
}).listen(port + 1, '127.0.0.1')
console.log(`sim bridge on ${port}, control on ${port + 1}, state ${stateDir}, started ${new Date(t0).toISOString()}`)
