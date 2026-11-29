// A stand-in WhatsApp for sandbox runs and the installer's own checks (CLAUDE_WA_STANDIN=1). Nothing here can
// reach WhatsApp: "sent" messages are only kept in memory, and his messages are typed in through a loopback
// control port (the bridge's port + 1):
//   POST /say {text, pushName?}   a message from him in "Message yourself"
//   GET  /sent                    everything the bridge "sent" (texts and reactions), with times
// The stand-in phone number is in the made-up 555-0100 range.

import { createServer, type Server } from 'node:http'

export const STANDIN_ME = '15550100001'
const SELF = `${STANDIN_ME}@s.whatsapp.net`

export class StandinSock {
  user = { id: `${STANDIN_ME}:7@s.whatsapp.net`, lid: `5550100999:7@lid`, name: 'Sam' }
  handlers: Record<string, ((a: any) => void)[]> = {}
  sent: { jid: string; content: any; id: string; at: number; opts?: any }[] = []
  loggedOut = false
  private n = 0
  ev = { on: (e: string, f: (a: any) => void) => { (this.handlers[e] ??= []).push(f) } }
  emit(e: string, a: any) { for (const f of this.handlers[e] ?? []) f(a) }
  async sendMessage(jid: string, content: any, opts?: any) {
    const id = `STANDIN-OUT${++this.n}-${Date.now()}`
    this.sent.push({ jid, content, id, at: Date.now(), opts })
    return { key: { id, remoteJid: jid, fromMe: true } }
  }
  async sendPresenceUpdate() {}
  async readMessages() {}
  /** archive / mute / pin: his own chat list (kept, so /sent shows what changed) */
  async chatModify(mod: any, jid: string) { this.sent.push({ jid, content: { chatModify: mod }, id: `STANDIN-MOD${++this.n}`, at: Date.now() }) }
  /** group intro: a made-up group (kept, so /sent shows it); everyone asked for gets in */
  groups: { id: string; subject: string; participants: string[]; at: number }[] = []
  async groupCreate(subject: string, participants: string[]) {
    const id = `120363555${String(Date.now()).slice(-6)}${this.groups.length}@g.us`
    this.groups.push({ id, subject, participants, at: Date.now() })
    this.sent.push({ jid: id, content: { groupCreate: { subject, participants } }, id: `STANDIN-GROUP${++this.n}`, at: Date.now() })
    return { id, participants: [{ id: SELF }, ...participants.map(p => ({ id: p }))] }
  }
  async groupMetadata(id: string) {
    const g = this.groups.find(x => x.id === id)
    if (!g) throw new Error('item-not-found')
    return { id, subject: g.subject, participants: [{ id: SELF }, ...g.participants.map(p => ({ id: p }))] }
  }
  async groupFetchAllParticipating() {
    return Object.fromEntries(this.groups.map(g => [g.id, { id: g.id, subject: g.subject, creation: Math.floor(g.at / 1000), owner: SELF, participants: [] }]))
  }
  async logout() { this.loggedOut = true; this.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } }) }
  end() {}
}

/**
 * The control port. `onSay` hands a made-up message from him to the bridge. The same guards as the bridge's own
 * port: loopback host names only (a web page can't reach it by another name) and the bridge's token, so no other
 * program or page can type into a stand-in session that runs with permission prompts off.
 */
export function standinControl(sock: StandinSock, port: number, token: string, onSay: (raw: any) => void): Server {
  let n = 0
  return createServer(async (req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    try {
      const host = (req.headers.host ?? '').split(':')[0]
      if (!['127.0.0.1', 'localhost'].includes(host!)) return send(400, { error: 'bad host' })
      if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: 'bad token' })
      if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, { error: 'json only' })
      if (req.method === 'POST' && req.url === '/say') {
        let s = ''
        for await (const c of req) s += c
        const j = JSON.parse(s || '{}')
        const id = `STANDIN-IN${Date.now()}_${++n}`
        onSay({
          key: { remoteJid: SELF, fromMe: true, id }, pushName: typeof j.pushName === 'string' ? j.pushName : 'Sam',
          messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: String(j.text ?? '') },
        })
        return send(200, { id, at: Date.now() })
      }
      if (req.method === 'GET' && req.url === '/sent') {
        return send(200, sock.sent.map(x => ({
          at: x.at, toSelf: x.jid === SELF, ...(x.jid === SELF ? {} : { to: x.jid }),
          ...(x.content.react ? { react: x.content.react.text }
            : x.content.chatModify ? { chatModify: x.content.chatModify }
              : x.content.groupCreate ? { groupCreate: x.content.groupCreate }
              : x.content.forward ? { forwarded: x.content.forward.message?.conversation ?? '' }
                : { text: x.content.text ?? x.content.caption ?? (x.content.document || x.content.image ? `[file ${x.content.fileName ?? 'photo'}]` : '[file]') }),
          ...(x.opts?.quoted ? { quoting: x.opts.quoted.key?.id } : {}),
          ...(x.content.contextInfo?.isForwarded ? { forwardedFile: true } : {}),
        })))
      }
      send(404, { error: 'not found' })
    } catch (e) { send(500, { error: String((e as Error).message) }) }
  }).listen(port, '127.0.0.1')
}
