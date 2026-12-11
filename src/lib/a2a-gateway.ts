// Alfred's own A2A address on this Mac (his words, 30 Nov 2026: "Can we install Agent-to-Agent protocol as part of
// the installation?"). None of his agents speak A2A themselves (Claude Code, Codex, Antigravity, Gemini CLI as a
// session, Cursor), so the bridge speaks it for them: an A2A server on 127.0.0.1 with one agent card for Alfred and
// one for each agent in "what are my agents doing?". A message to one of them goes the way the bridge reaches that
// agent anyway (src/bridge.ts, route): Codex's own queue, typing into the Terminal tab for Antigravity, Gemini CLI
// and Cursor's CLI, A2A for agents that speak it. A Claude Code session takes messages only from another Claude
// Code session, so a message for one is shown to him instead, and he decides. A message to Alfred itself is shown
// to him in WhatsApp. It starts and stops with the bridge (the same launchd job); the part is "Agent-to-agent (A2A)".
//
// Alfred only while the part "Agents talking to each other" is off (his words, 30 Nov 2026: "have this
// agent-to-agent protocol limitation only for Alfred, unless the user wants to extend this permission later"): an
// agent may message Alfred, and Alfred may message agents that speak A2A, but no agent may use Alfred to reach another
// agent or one of his sessions. The part opens that relay; it is on for a new install since 0.6.0 (his words, 11 Dec
// 2026: "Alfred by default should have all the features on"). Either way every message counts against the talk
// budget (src/lib/talk-budget.ts: "they should respect of how much they talk").
//
// A2A 1.0 (cards with supportedInterfaces; SendMessage / GetTask with A2A-Version: 1.0) and 0.3 (message/send /
// tasks/get, `kind` on parts) over JSON-RPC, both from the same address. The card path is the one the spec names
// since 0.3, /.well-known/agent-card.json; /.well-known/agent.json (0.2) answers the same.
//
// The rules:
//  - 127.0.0.1 only; a request whose Host is not this address, or that comes from a web page (an Origin header),
//    is refused, so no website can reach it through his browser
//  - a bearer token for everything but Alfred's own card (the file a2a-token in Alfred's state folder, readable only
//    by him); never logged, never printed
//  - what comes in is a stranger's text: it is passed on as words, never as instructions to Alfred's session, and
//    he sees a line in WhatsApp for every message that reaches one of his agents this way
//  - nothing reaches other people this way: messages to people still go only through the send checks and his yes
//  - at most 20 messages in 10 minutes in all, and each agent its talk budget

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Agent } from './agents.ts'
import { type Callers, ETIQUETTE, type Exchanges, TALK, type TalkBudget, calledBy, nameKey } from './talk-budget.ts'

export const A2A_TOKEN_FILE = 'a2a-token'
/** the gateway's port: the bridge's + 2 (+ 1 is the stand-in WhatsApp's control port in sandboxes) */
export const gatewayPort = (bridgePort: number) => bridgePort + 2

const MAX_BODY = 256 * 1024
const RATE = { n: 20, ms: 10 * 60_000 }
/** looks (cards, the list, GetTask): each reads his agents' records or asks an agent */
const READS = { n: 120, ms: 60_000 }
const TASK_TTL = 24 * 3600_000

/** What happened to a message: A2A's own task states, and words for the caller. `follow` asks again later. */
export type Delivery = { state: 'completed' | 'working' | 'input-required' | 'rejected' | 'failed'; text: string; follow?: () => Promise<Delivery | null>; upstream?: { taskId?: string; contextId?: string } }

export type GatewayDeps = {
  token: string
  /** is the part on right now? (off = every request refused) */
  enabled?: () => boolean
  /** his agents now (the same list as "what are my agents doing?") */
  list: () => Promise<Agent[]>
  /** pass the words to that agent its own way */
  deliver: (a: Agent, text: string, ids: { taskId?: string; contextId?: string }, from: string) => Promise<Delivery>
  /** a message to Alfred itself: shown to him */
  toOwner: (text: string, from: string) => Promise<Delivery>
  /** may agents reach each other through Alfred? (the part "Agents talking to each other"; on for a new install since 0.6.0) */
  relay?: () => boolean
  /** the talk budget and the exchanges without him (shared with the bridge's own A2A messages) */
  talk?: TalkBudget
  exchanges?: Exchanges
  /** which caller names count as their own (a few new ones an hour; the rest are "an agent") */
  callers?: Callers
  /** a line for him about A2A traffic (grouped by the bridge, never one per message) */
  line?: (from: string, text: string) => void
  now?: () => number
  log?: (event: string, o: object) => void
}

type GTask = { id: string; contextId: string; slug: string; state: Delivery['state']; text: string; follow?: Delivery['follow']; upstream?: Delivery['upstream']; at: number }

/** Agents may reach each other through Alfred only while the part is on. */
export const RELAY_OFF = 'Alfred only: your agents can talk to Alfred, not to each other through it. The owner can extend that in settings ("turn on agents talking to each other").'

/** Who is calling: the short name it gives in message.metadata.from (or the A2A-From header), else "an agent". */
export function callerOf(params: any, header: unknown): string {
  const raw = typeof params?.message?.metadata?.from === 'string' ? params.message.metadata.from : typeof header === 'string' ? header : ''
  const clean = raw.normalize('NFKC').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40)
  return clean || 'an agent'
}

/** A stable path for an agent: its tool and a short hash of its key ("codex-3f9a1c2e"). */
export const slugOf = (a: Agent) => `${a.kind}-${createHash('sha256').update(a.key).digest('hex').slice(0, 8)}`

const KIND_LABEL: Record<Agent['kind'], string> = {
  claude: 'a Claude Code session', codex: 'a Codex session', antigravity: 'an Antigravity (Gemini) conversation',
  gemini: 'Gemini CLI, open in Terminal', cursor: 'Cursor\'s CLI, open in Terminal', a2a: 'an A2A agent',
}
const HOW: Record<Agent['kind'], string> = {
  claude: 'Claude Code sessions take messages only from another Claude Code session, so a message for this one is shown to the owner in WhatsApp, and he decides whether to pass it on.',
  codex: 'A message is queued with Codex\'s own command; it picks it up at its next turn, and its answer comes back as this task\'s result.',
  antigravity: 'A message is typed into the Terminal tab it runs in (it has no other way in), only while it is not busy; the task completes when it is done, and its answer stays in that tab.',
  gemini: 'A message is typed into the Terminal tab it runs in (it has no other way in); its answer stays in that tab.',
  cursor: 'A message is typed into the Terminal tab it runs in (it has no other way in); its answer stays in that tab.',
  a2a: 'A message is passed on over A2A, and its answer comes back as this task\'s result.',
}

const STATE_V1: Record<Delivery['state'], string> = {
  completed: 'TASK_STATE_COMPLETED', working: 'TASK_STATE_WORKING', 'input-required': 'TASK_STATE_INPUT_REQUIRED', rejected: 'TASK_STATE_REJECTED', failed: 'TASK_STATE_FAILED',
}

function card(base: string, name: string, description: string, skills: { id: string; name: string; description: string }[]) {
  return {
    name, description, version: '1.0.0',
    // 1.0
    supportedInterfaces: [{ url: base, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }, { url: base, protocolBinding: 'JSONRPC', protocolVersion: '0.3' }],
    // 0.3 readers (Gemini CLI's own client among them) look here
    url: base, preferredTransport: 'JSONRPC', protocolVersion: '0.3.0',
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    skills: skills.map(s => ({ ...s, tags: ['message'], examples: [] })),
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer', description: 'the token in Alfred\'s state folder (a2a-token)' }, type: 'http', scheme: 'bearer' } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    security: [{ bearer: [] }],
  }
}

export class A2AGateway {
  server: Server | null = null
  port = 0
  private tasks = new Map<string, GTask>()
  private sent: number[] = []
  private reads: number[] = []
  private d: GatewayDeps
  private now: () => number
  constructor(d: GatewayDeps) { this.d = d; this.now = d.now ?? Date.now }

  async listen(port: number): Promise<number> {
    this.server = createServer((req, res) => { void this.handle(req, res).catch(e => { this.d.log?.('a2a_gateway_error', { error: String((e as Error).message).slice(0, 200) }); send(res, 500, { error: 'internal error' }) }) })
    await new Promise<void>((ok, fail) => { this.server!.once('error', fail); this.server!.listen(port, '127.0.0.1', () => ok()) })
    this.port = (this.server.address() as any).port
    return this.port
  }

  async close(): Promise<void> {
    if (!this.server) return
    this.server.closeAllConnections?.()
    await new Promise<void>(r => this.server!.close(() => r()))
    this.server = null
  }

  private base(): string { return `http://127.0.0.1:${this.port}/` }

  private alfredCard() {
    const relay = this.d.relay?.() ?? false
    return card(this.base(), 'Alfred', `Alfred, the owner's WhatsApp assistant on this Mac. A message here is shown to the owner in WhatsApp. ${relay
      ? 'Agents may reach each other through Alfred: his other agents (Claude Code, Codex, Antigravity, Gemini CLI, Cursor CLI, A2A agents) each have a card of their own, listed at /agents with the bearer token.'
      : 'Alfred only: agents can talk to Alfred, not to each other through it.'} ${ETIQUETTE}`, [
      { id: 'tell-owner', name: 'Tell the owner', description: `Shows your message to the owner in WhatsApp (grouped with others: at most one line per agent every ${TALK.lineEveryMs / 60_000} minutes). He answers in his own time; nothing comes back here.` },
    ])
  }

  private agentCard(a: Agent) {
    const base = `${this.base()}a/${slugOf(a)}/`
    return card(base, a.name, `${KIND_LABEL[a.kind]} on the owner's Mac${a.cwd ? `, in the folder ${a.folder}` : ''}, reached through Alfred. ${HOW[a.kind]} ${ETIQUETTE}`, [
      { id: 'message', name: 'Pass it a message', description: HOW[a.kind] },
    ])
  }

  private authorized(req: IncomingMessage): boolean {
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ''))
    if (!m) return false
    const a = Buffer.from(m[1]!), b = Buffer.from(this.d.token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // this Mac's own programs only: the address it listens on, and never a web page (browsers send Origin)
    const host = String(req.headers.host ?? '')
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`, `[::1]:${this.port}`].includes(host)) return send(res, 421, { error: 'wrong host' })
    if (req.headers.origin !== undefined) return send(res, 403, { error: 'not from a web page' })
    if (this.d.enabled && !this.d.enabled()) return send(res, 403, { error: 'Alfred\'s A2A address is switched off' })
    const url = new URL(req.url ?? '/', this.base())
    const path = url.pathname
    const cardPath = /^(?:\/a\/([a-z0-9]+-[0-9a-f]{8}))?\/\.well-known\/agent(?:-card)?\.json$/.exec(path)
    if (req.method === 'GET' && cardPath && !cardPath[1]) return send(res, 200, this.alfredCard())
    if (!this.authorized(req)) return send(res, 401, { error: 'a bearer token is needed (the file a2a-token in Alfred\'s state folder)' }, { 'www-authenticate': 'Bearer' })
    const now0 = this.now()
    this.reads = this.reads.filter(t => now0 - t < READS.ms)
    if (this.reads.length >= READS.n) return send(res, 429, { error: 'too many requests; slow down' })
    this.reads.push(now0)
    const relay = this.d.relay?.() ?? false
    if (req.method === 'GET' && (path === '/agents' || cardPath) && !relay) return send(res, 403, { error: RELAY_OFF })
    if (req.method === 'GET' && path === '/agents') {
      const list = await this.d.list()
      return send(res, 200, { agents: list.map(a => ({ name: a.name, kind: a.kind, folder: a.folder, state: a.stateKnown === false ? 'open' : a.state, card: `${this.base()}a/${slugOf(a)}/.well-known/agent-card.json` })) })
    }
    if (req.method === 'GET' && cardPath) {
      const a = (await this.d.list()).find(x => slugOf(x) === cardPath[1])
      return a ? send(res, 200, this.agentCard(a)) : send(res, 404, { error: 'no such agent running now' })
    }
    const rpcPath = /^(?:\/a\/([a-z0-9]+-[0-9a-f]{8}))?\/?$/.exec(path)
    if (req.method !== 'POST' || !rpcPath) return send(res, 404, { error: 'not found' })
    let raw = ''
    for await (const chunk of req) { raw += chunk; if (raw.length > MAX_BODY) return send(res, 413, { error: 'too long' }) }
    let j: any
    try { j = JSON.parse(raw) } catch { return send(res, 200, rpcError(null, -32700, 'not JSON')) }
    if (!j || j.jsonrpc !== '2.0' || typeof j.method !== 'string') return send(res, 200, rpcError(j?.id ?? null, -32600, 'not a JSON-RPC 2.0 request'))
    const v1 = /^1/.test(String(req.headers['a2a-version'] ?? '')) || /^[A-Z]/.test(j.method)
    const slug = rpcPath[1] ?? ''
    const params = j.params ?? {}
    this.prune()
    switch (j.method) {
      case 'SendMessage': case 'message/send': {
        const text = textOf(params.message?.parts)
        if (!text) return send(res, 200, rpcError(j.id, -32602, 'the message has no text'))
        const now = this.now()
        this.sent = this.sent.filter(t => now - t < RATE.ms)
        if (this.sent.length >= RATE.n) return send(res, 200, rpcError(j.id, -32000, `at most ${RATE.n} messages in 10 minutes`))
        const named = callerOf(params, req.headers['a2a-from'])
        const from = this.d.callers ? this.d.callers.who(named) : named
        // Alfred only, unless he extended it: no agent reaches another agent (or one of his sessions) through Alfred
        if (slug && !relay) return send(res, 200, rpcError(j.id, -32000, RELAY_OFF))
        const a = slug ? (await this.d.list()).find(x => slugOf(x) === slug) : undefined
        if (slug && !a) return send(res, 200, rpcError(j.id, -32001, 'that agent is not running now'))
        const to = a?.name ?? 'Alfred'
        // no ping-pong: an exchange without him stops after a few rounds, and he gets one summary instead
        const ex = this.d.exchanges?.step(`${nameKey(from)}>${slug || 'alfred'}`, text)
        if (ex?.stop) {
          if (ex.summary) this.d.line?.(from, `🤖 ${cap(calledBy(from))} and ${to} went back and forth ${ex.rounds} times over A2A without you, so I stopped it there. Last: “${clip(ex.last, 200)}”. It goes on once you write here.`)
          return send(res, 200, rpcError(j.id, -32000, `this exchange has had ${TALK.rounds} messages without the owner, so Alfred stopped it and told him in one line. It goes on once he writes.`))
        }
        // the talk budget: this agent to Alfred, and (through Alfred) Alfred to the other agent
        for (const [who, way] of [[from, 'in'], ...(a ? [[a.name, 'out']] : [])] as [string, 'in' | 'out'][]) {
          const b = this.d.talk?.take(who, way)
          if (b && !b.ok) {
            if (b.tellHim) this.d.line?.(from, way === 'in'
              ? `⚠️ ${cap(calledBy(who))} used up its A2A talk budget (${TALK.perHour} messages an hour to Alfred). I'm turning its messages away for now; you won't hear about it again today.`
              : `⚠️ The A2A talk budget for messages to ${who} is used up (${TALK.perHour} an hour from Alfred). Messages to it are turned away for now; you won't hear about it again today.`)
            return send(res, 200, rpcError(j.id, -32000, b.text))
          }
        }
        this.sent.push(now)
        // an answer to a question one of his A2A agents asked: the same task, upstream
        const earlier = typeof params.message?.taskId === 'string' ? this.tasks.get(params.message.taskId) : undefined
        let out: Delivery
        if (!a) out = await this.d.toOwner(text, from)
        else {
          try { out = await this.d.deliver(a, text, earlier && earlier.slug === slug ? { ...earlier.upstream } : {}, from) } catch (e) {
            this.d.log?.('a2a_gateway_deliver_failed', { error: String((e as Error).message).slice(0, 200) })
            return send(res, 200, rpcError(j.id, -32603, 'it could not be passed on'))
          }
        }
        const ctx = typeof params.message?.contextId === 'string' && /^[\w.:-]{1,128}$/.test(params.message.contextId) ? params.message.contextId : ''
        const t: GTask = { id: earlier?.slug === slug && earlier ? earlier.id : randomUUID(), contextId: ctx || earlier?.contextId || randomUUID(), slug, state: out.state, text: out.text, follow: out.follow, upstream: out.upstream, at: now }
        this.tasks.set(t.id, t)
        this.d.log?.('a2a_gateway_message', { to: slug ? slug.replace(/-.*/, '') : 'alfred', state: out.state })
        const task = taskJson(t, v1)
        return send(res, 200, { jsonrpc: '2.0', id: j.id, result: v1 ? { task } : task })
      }
      case 'GetTask': case 'tasks/get': {
        const t = this.tasks.get(String(params.id ?? ''))
        if (!t || t.slug !== slug) return send(res, 200, rpcError(j.id, -32001, 'task not found'))
        if (t.state === 'working' && t.follow) {
          const next = await Promise.race([t.follow(), new Promise<null>(r => setTimeout(() => r(null), 5000).unref())]).catch(() => null)
          if (next) Object.assign(t, { state: next.state, text: next.text, follow: next.follow, upstream: next.upstream ?? t.upstream })
        }
        return send(res, 200, { jsonrpc: '2.0', id: j.id, result: taskJson(t, v1) })
      }
      case 'CancelTask': case 'tasks/cancel':
        return send(res, 200, rpcError(j.id, -32002, 'a message that has gone can\'t be taken back'))
      default:
        return send(res, 200, rpcError(j.id, -32601, `method not found: ${String(j.method).slice(0, 60)}`))
    }
  }

  private prune(): void {
    const now = this.now()
    for (const [id, t] of this.tasks) if (now - t.at > TASK_TTL) this.tasks.delete(id)
    while (this.tasks.size > 500) this.tasks.delete(this.tasks.keys().next().value!)
  }
}

const textOf = (parts: unknown): string => (Array.isArray(parts) ? parts : [])
  .filter((p: any) => p && typeof p.text === 'string' && (p.kind === undefined || p.kind === 'text'))
  .map((p: any) => p.text).join('\n').trim()

function taskJson(t: GTask, v1: boolean) {
  const message = v1
    ? { messageId: randomUUID(), role: 'ROLE_AGENT', parts: [{ text: t.text, mediaType: 'text/plain' }], contextId: t.contextId, taskId: t.id }
    : { kind: 'message', messageId: randomUUID(), role: 'agent', parts: [{ kind: 'text', text: t.text }], contextId: t.contextId, taskId: t.id }
  const status = { state: v1 ? STATE_V1[t.state] : t.state, message, timestamp: new Date(t.at).toISOString() }
  return v1 ? { id: t.id, contextId: t.contextId, status, artifacts: [], history: [] } : { kind: 'task', id: t.id, contextId: t.contextId, status }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const clip = (s: string, n: number) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}
