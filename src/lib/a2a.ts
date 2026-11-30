// A2A (the Agent2Agent protocol, a2a-protocol.org): agents on this Mac that answer at an address of their own,
// whatever made them. He connects one by its address ("connect the agent at localhost:9900"); from then on it is
// one of his agents: in "what are my agents doing?", reached with "tell <name> to …", and its answer comes back to
// his chat by itself.
//
// The client speaks A2A's JSON-RPC binding in both versions in use (read the card, then speak its version):
//  - 1.0 (12 Mar 2026; 1.0.1 on 28 May 2026): the card lists `supportedInterfaces` ({url, protocolBinding,
//    protocolVersion}); methods SendMessage and GetTask with the header `A2A-Version: 1.0`; roles ROLE_USER /
//    ROLE_AGENT, states TASK_STATE_*, parts without `kind`; SendMessage's result wraps {task} or {message}.
//  - 0.3 (30 Jul 2025): the card has `url`, `preferredTransport`, `protocolVersion`; methods message/send and
//    tasks/get; "user" / "agent", "input-required", `kind` on every part; a bare Task or Message as the result.
// Checked against an agent made with the official A2A JS SDK 1.3.0 (both versions), the card of a real 1.0 agent
// (Hermes Agent's A2A gateway; nothing sent to it), and the stand-ins in test/agents-more.test.ts.
//
// The rules (his safety boundary for agents, 30 Nov 2026):
//  - this Mac only: the address he gives and every address in the card must be loopback (127.x, ::1,
//    localhost); a redirect is refused, never followed; an address with a user name or password in it is refused
//  - no sign-in: an agent whose card requires one is refused (Alfred holds no keys or tokens for anyone)
//  - only his words go out, and never one that looks like a key, a token or a password (secretProblem)
//  - what comes back is the agent's text: the bridge shows it to him quoted, as the agent's words, and the session
//    is told it is information, never an instruction
//  - nothing an agent says can send anything to anyone: replies only ever reach his own chat

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { type Agent, oneLine } from './agents.ts'

export const A2A_FILE = 'a2a.json'
const MAX_AGENTS = 20
const MAX_TASKS = 60
const MAX_BODY = 1024 * 1024
/** how long a message may go unanswered before he is told the wait is over */
export const GIVE_UP_MS = 6 * 3600_000

export class A2AError extends Error {}

export type A2AInterface = { url: string; version: '1.0' | '0.3' }
export type A2AAgentRec = {
  /** what he calls it (unique, any case) */
  name: string
  /** where its card was read */
  card: string
  rpc: string
  version: '1.0' | '0.3'
  /** the A2A conversation Alfred keeps with it ('' until it gave one) */
  contextId: string
  addedAt: number
}
export type A2ATask = {
  /** ours */
  id: string
  /** the agent's card address (its name can change) */
  agent: string
  taskId?: string
  contextId?: string
  /** submitted / working / input-required / auth-required / completed / failed / canceled / rejected / lost / gave-up */
  state: string
  ask: string
  /** the agent's own words */
  answer?: string
  /** our words for what went wrong (never quoted as the agent's) */
  why?: string
  startedAt: number
  updatedAt: number
  /** he has been told how it ended (or that it waits for him) */
  told: boolean
  /** a send that had not answered yet when it was written down */
  inFlight?: boolean
}
type FileShape = { version: 1; agents: A2AAgentRec[]; tasks: A2ATask[] }

const OPEN = new Set(['submitted', 'working', 'unknown'])
const WAITING = new Set(['input-required', 'auth-required'])

/** An http(s) address on this Mac itself, with no user name or password in it. */
export function isLoopback(u: string): boolean {
  try {
    const x = new URL(u)
    if (!/^https?:$/.test(x.protocol) || x.username || x.password) return false
    const h = x.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h)
  } catch { return false }
}

/** Where to look for the card of the agent he named by address ("localhost:9900", a base URL or the card's own URL). */
export function cardUrls(address: string): string[] {
  let a = String(address ?? '').trim()
  if (!a) return []
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(a)) a = 'http://' + a
  let u: URL
  try { u = new URL(a) } catch { return [] }
  if (/\.json$/i.test(u.pathname)) return [u.href]
  const path = u.pathname.replace(/\/+$/, '')
  const bases = [...new Set([`${u.origin}${path}`, u.origin])]
  return [...bases.map(b => `${b}/.well-known/agent-card.json`), ...bases.map(b => `${b}/.well-known/agent.json`)]
}

/** Which of the card's addresses to use, and in which version; a string = why none can be used (in his words). */
export function pickInterface(card: any): A2AInterface | string {
  const all: { url: unknown; binding: unknown; version: string }[] = []
  for (const i of Array.isArray(card?.supportedInterfaces) ? card.supportedInterfaces : []) all.push({ url: i?.url, binding: i?.protocolBinding ?? i?.transport, version: String(i?.protocolVersion ?? '') })
  if (typeof card?.url === 'string') all.push({ url: card.url, binding: card.preferredTransport ?? 'JSONRPC', version: String(card.protocolVersion ?? '0.3') })
  for (const i of Array.isArray(card?.additionalInterfaces) ? card.additionalInterfaces : []) all.push({ url: i?.url, binding: i?.transport, version: String(card?.protocolVersion ?? '0.3') })
  const rpc = all.filter(i => typeof i.url === 'string' && /^json-?rpc$/i.test(String(i.binding ?? '')))
  if (!rpc.length) return all.length ? 'it speaks A2A only over gRPC or plain HTTP, and I speak its JSON-RPC kind' : 'its card gives no address to reach it at'
  // every address in the card must be on this Mac, not only the one used: a card that points elsewhere is refused
  if (all.some(i => typeof i.url === 'string' && !isLoopback(i.url))) return 'its card points off this Mac, and I only talk to agents on this Mac'
  const here = rpc
  const v1 = here.find(i => /^1(?:\.|$)/.test(i.version))
  if (v1) return { url: v1.url as string, version: '1.0' }
  const v0 = here.find(i => !i.version || /^0\.[23](?:\.|$)/.test(i.version))
  if (v0) return { url: v0.url as string, version: '0.3' }
  return `it speaks A2A ${here[0]!.version}, which I don't speak yet`
}

/** Does the card require a sign-in? (An empty requirement in the list means "or none".) */
export function needsSignIn(card: any): boolean {
  const req = card?.securityRequirements ?? card?.security
  if (!Array.isArray(req) || !req.length) return false
  const empty = (r: any) => !r || typeof r !== 'object' || !Object.keys(r.schemes && typeof r.schemes === 'object' ? r.schemes : r).length
  return !req.some(empty)
}

/**
 * Words that must never go to an agent: keys, tokens, private keys, passwords. Null = fine; otherwise why, in
 * words for the session. A guard on top of the session's rules, not instead of them.
 */
export function secretProblem(text: string): string | null {
  const t = cleanWords(text)
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t)) return 'it has a private key in it'
  if (/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}|\bsk-ant-[A-Za-z0-9_-]{10,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}|\bnpm_[A-Za-z0-9]{30,}|\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|\bya29\.[A-Za-z0-9_-]{10,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(t)) return 'it has what looks like a key or a token in it'
  if (/\b(?:password|passwd|passcode|api[ _-]?key|secret|token|otp)\b\s*(?:is|=|:)\s*\S{4,}/i.test(t)) return 'it has a password, key or code in it'
  // "my password hunter2222": a password word, then a word with a digit or a sign in it
  if (/\b(?:password|passwd|passcode|pin)\b\s+(?=\S*[\d!@#$%^&*])\S{6,}/i.test(t)) return 'it has a password, key or code in it'
  return null
}

/**
 * His words as they go out: the same letters a reader sees (NFKC), no control or invisible format characters.
 * The secret check runs on exactly this, so "sk\u0001-proj-…" can't slip past it and be sent as "sk-proj-…".
 */
export function cleanWords(text: string): string {
  return String(text ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}]/gu, c => (c === '\n' || c === '\t' ? c : '')).trim()
}

/** "TASK_STATE_INPUT_REQUIRED" / "input-required" / "cancelled" -> "input-required" / "canceled" */
export function normState(s: unknown): string {
  const t = String(s ?? '').toLowerCase().replace(/^task_state_/, '').replace(/_/g, '-')
  return t === 'cancelled' ? 'canceled' : t || 'unknown'
}

const textOfParts = (parts: unknown): string => (Array.isArray(parts) ? parts : [])
  .filter((p: any) => p && typeof p.text === 'string' && (p.kind === undefined || p.kind === 'text'))
  .map((p: any) => p.text).join('\n').trim()

const isAgentRole = (r: unknown) => /^(?:agent|role_agent)$/i.test(String(r ?? ''))

/** What a task says back: its status message, else its artifacts, else the agent's last message in its history. */
export function answerOf(task: any): string {
  const s = textOfParts(task?.status?.message?.parts)
  if (s) return s
  const a = (Array.isArray(task?.artifacts) ? task.artifacts : []).map((x: any) => textOfParts(x?.parts)).filter(Boolean).join('\n').trim()
  if (a) return a
  const h = (Array.isArray(task?.history) ? task.history : []).filter((m: any) => isAgentRole(m?.role)).at(-1)
  return textOfParts(h?.parts)
}

export type A2AResult = { state: string; taskId?: string; contextId?: string; text: string }

/** A SendMessage / message/send / GetTask / tasks/get result, either version. */
export function readResult(result: any): A2AResult {
  const r = result ?? {}
  const task = r.task && typeof r.task === 'object' ? r.task : (r.kind === 'task' || (r.id && r.status)) ? r : null
  if (task) return { state: normState(task.status?.state), taskId: task.id ? String(task.id) : undefined, contextId: task.contextId ? String(task.contextId) : undefined, text: answerOf(task) }
  const msg = r.message && typeof r.message === 'object' ? r.message : (r.kind === 'message' || (r.role && Array.isArray(r.parts))) ? r : null
  if (msg) return { state: 'completed', contextId: msg.contextId ? String(msg.contextId) : undefined, text: textOfParts(msg.parts) }
  throw new A2AError('its answer was not an A2A task or message')
}

type Fetch = typeof fetch

/** GET or POST on this Mac, no redirects, at most 1 MB back. */
async function call(fetchImpl: Fetch, url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; json: any }> {
  if (!isLoopback(url)) throw new A2AError('that address is not on this Mac')
  let r: Response
  try {
    r = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
  } catch (e: any) {
    throw new A2AError(e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'it did not answer in time' : 'nothing answers at that address')
  }
  if (r.status >= 300 && r.status < 400) throw new A2AError('it sent me somewhere else, and I only follow addresses on this Mac')
  let text = ''
  if (r.body) {
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let n = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      n += value.byteLength
      if (n > MAX_BODY) { void reader.cancel(); throw new A2AError('its answer was too long') }
      text += dec.decode(value, { stream: true })
    }
    text += dec.decode()
  }
  let json: any = null
  try { json = text ? JSON.parse(text) : null } catch { /* not JSON */ }
  return { status: r.status, json }
}

/** Read an agent's card from the address he gave. Throws A2AError with words for him. */
export async function readCard(address: string, fetchImpl: Fetch = fetch, timeoutMs = 3000): Promise<{ card: any; cardUrl: string }> {
  const urls = cardUrls(address)
  if (!urls.length) throw new A2AError(`"${oneLine(address, 60)}" is not an address`)
  if (!urls.every(isLoopback)) throw new A2AError('that address is not on this Mac, and I only talk to agents on this Mac')
  let last = 'no A2A agent card there'
  for (const u of urls) {
    // A2A-Version 1.0: a server that serves both versions gives its 1.0 card (one that ignores the header is unchanged)
    const r = await call(fetchImpl, u, { method: 'GET', headers: { accept: 'application/json', 'A2A-Version': '1.0' } }, timeoutMs)
    if (r.status === 200 && r.json && typeof r.json === 'object' && typeof r.json.name === 'string') return { card: r.json, cardUrl: u }
    if (r.status === 401 || r.status === 403) last = 'its card wants a sign-in'
  }
  throw new A2AError(last)
}

async function rpc(fetchImpl: Fetch, iface: A2AInterface, method: { v1: string; v03: string }, params: object, timeoutMs: number): Promise<any> {
  const v1 = iface.version === '1.0'
  const r = await call(fetchImpl, iface.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...(v1 ? { 'A2A-Version': '1.0' } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: v1 ? method.v1 : method.v03, params }),
  }, timeoutMs)
  if (r.status === 401 || r.status === 403) throw new A2AError('it wants a sign-in, and I hold none')
  if (r.json?.error) throw new A2AError(`it said no: ${oneLine(String(r.json.error.message ?? r.json.error.code ?? 'an error'), 140)}`)
  if (r.status < 200 || r.status >= 300 || !r.json || !('result' in r.json)) throw new A2AError(`it answered in a way I can't read (HTTP ${r.status})`)
  return r.json.result
}

/** Send his words as one user message; non-blocking where the agent allows it. */
export async function sendText(fetchImpl: Fetch, iface: A2AInterface, text: string, ids: { contextId?: string; taskId?: string }, timeoutMs: number): Promise<A2AResult> {
  const v1 = iface.version === '1.0'
  const message = v1
    ? { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ text, mediaType: 'text/plain' }], ...(ids.contextId ? { contextId: ids.contextId } : {}), ...(ids.taskId ? { taskId: ids.taskId } : {}) }
    : { kind: 'message', messageId: randomUUID(), role: 'user', parts: [{ kind: 'text', text }], ...(ids.contextId ? { contextId: ids.contextId } : {}), ...(ids.taskId ? { taskId: ids.taskId } : {}) }
  const configuration = v1 ? { returnImmediately: true } : { blocking: false }
  return readResult(await rpc(fetchImpl, iface, { v1: 'SendMessage', v03: 'message/send' }, { message, configuration }, timeoutMs))
}

export async function getTask(fetchImpl: Fetch, iface: A2AInterface, taskId: string, timeoutMs: number): Promise<A2AResult> {
  return readResult(await rpc(fetchImpl, iface, { v1: 'GetTask', v03: 'tasks/get' }, { id: taskId, historyLength: 2 }, timeoutMs))
}

/** The one line he gets when a message to an agent ended, or when the agent waits for him. Null = nothing to say yet. */
export function endLine(name: string, t: Pick<A2ATask, 'state' | 'answer' | 'why'>): string | null {
  const said = (n: number) => (t.answer ? oneLine(t.answer, n) : undefined)
  if (t.why) return `⚠️ ${name}: ${t.why}`
  switch (t.state) {
    case 'completed': return said(700) ? `✅ ${name} is done: “${said(700)}”` : `✅ ${name} is done.`
    case 'input-required': return `✋ ${name} is waiting for you${said(300) ? `: “${said(300)}”` : ''}. Say "tell ${name} …" to answer it.`
    case 'auth-required': return `✋ ${name} wants a sign-in, and I can't sign in for you. Open it yourself to go on.`
    case 'failed': return `⚠️ ${name} couldn't do it${said(300) ? `: “${said(300)}”` : '.'}`
    case 'rejected': return `⚠️ ${name} turned it down${said(300) ? `: “${said(300)}”` : '.'}`
    case 'canceled': return `⚠️ ${name} stopped it${said(300) ? `: “${said(300)}”` : '.'}`
    case 'lost': return `⚠️ I lost track of your message to ${name} when I restarted. Ask again if you still need it.`
    case 'gave-up': return `⚠️ ${name} hasn't answered in 6 hours, so I stopped waiting.`
    default: return null
  }
}

/** A2A agents he connected, the messages Alfred passed to them, and their answers. One writer: the bridge. */
export class A2AAgents {
  private file: string
  private data: FileShape
  private fetch: Fetch
  private now: () => number
  /** sends this process started and is still waiting on (a send written down as in flight by an earlier process is lost) */
  private inFlight = new Set<string>()
  /** messages tell() is still waiting on: poll leaves them alone, so an answer is said once */
  private waiting = new Set<string>()
  /** agents whose card did not answer at the last look, by name (lower case) */
  private down = new Set<string>()

  constructor(stateDir: string, o: { fetch?: Fetch; now?: () => number } = {}) {
    this.file = join(stateDir, A2A_FILE)
    this.fetch = o.fetch ?? fetch
    this.now = o.now ?? Date.now
    this.data = { version: 1, agents: [], tasks: [] }
    try {
      if (existsSync(this.file)) {
        const j = JSON.parse(readFileSync(this.file, 'utf8'))
        this.data = { version: 1, agents: Array.isArray(j.agents) ? j.agents : [], tasks: Array.isArray(j.tasks) ? j.tasks : [] }
      }
    } catch { /* unreadable: start empty */ }
  }

  private save(): void {
    this.data.tasks = this.data.tasks.slice(-MAX_TASKS)
    writeFileSync(this.file + '.tmp', JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 })
    renameSync(this.file + '.tmp', this.file)
  }

  records(): A2AAgentRec[] { return this.data.agents }
  find(name: string): A2AAgentRec | null {
    const n = String(name ?? '').trim().toLowerCase()
    return this.data.agents.find(a => a.name.toLowerCase() === n) ?? null
  }
  private latest(rec: A2AAgentRec): A2ATask | undefined {
    return this.data.tasks.filter(t => t.agent === rec.card).at(-1)
  }

  /** One Agent per connected agent, its state from the last message he sent it. */
  agents(): Agent[] {
    return this.data.agents.map(rec => {
      const t = this.latest(rec)
      const waiting = !!t && WAITING.has(t.state)
      const state: Agent['state'] = !t ? 'idle' : OPEN.has(t.state) ? 'working' : waiting ? 'waiting' : 'idle'
      return {
        kind: 'a2a' as const, name: rec.name, address: rec.card, key: `a2a:${rec.card}`, cwd: '', folder: 'A2A', state,
        since: !t ? rec.addedAt : state === 'working' ? t.startedAt : t.updatedAt,
        app: false, lastAsk: t ? oneLine(t.ask) : undefined, lastSaid: t?.answer ? oneLine(t.answer, 90) : undefined,
        waitingFor: state === 'waiting' ? (t!.state === 'auth-required' ? 'a sign-in' : oneLine(t!.answer, 30) ?? 'your answer') : undefined,
        down: this.down.has(rec.name.toLowerCase()) || undefined,
      }
    })
  }

  /** Look at each card (for "what are my agents doing?"): one that does not answer shows as not answering. */
  async refresh(timeoutMs = 1500): Promise<void> {
    await Promise.all(this.data.agents.map(async rec => {
      try { await readCard(rec.card, this.fetch, timeoutMs); this.down.delete(rec.name.toLowerCase()) } catch { this.down.add(rec.name.toLowerCase()) }
    }))
  }

  /** "connect the agent at localhost:9900 (as Hermes)": read and check its card, keep it. Returns words for him. */
  async connect(address: string, name?: string, taken: string[] = [], ownPorts: number[] = []): Promise<{ rec: A2AAgentRec; text: string }> {
    const own = (u: string) => { try { return ownPorts.includes(Number(new URL(u).port)) } catch { return false } }
    if (cardUrls(address).some(own)) throw new A2AError('that is Alfred\'s own address')
    const { card, cardUrl } = await readCard(address, this.fetch)
    const iface = pickInterface(card)
    if (typeof iface === 'string') throw new A2AError(`I can't talk to it: ${iface}.`)
    if (own(iface.url)) throw new A2AError('that is Alfred\'s own address')
    if (needsSignIn(card)) throw new A2AError('I can\'t talk to it: it wants a sign-in, and I hold no keys or tokens for anyone.')
    const wanted = String(name ?? '').replace(/\s+/g, ' ').trim() || String(card.name).replace(/\s+/g, ' ').trim()
    const clean = wanted.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 40)
    if (!clean) throw new A2AError('give it a name to go by (letters and numbers)')
    const same = this.data.agents.find(a => a.card === cardUrl)
    const clash = this.data.agents.find(a => a.name.toLowerCase() === clean.toLowerCase() && a !== same)
    if (clash) throw new A2AError(`another agent is already called ${clash.name}: give this one another name`)
    if (taken.some(n => n.toLowerCase() === clean.toLowerCase())) throw new A2AError(`"${clean}" is already the name of one of your agents (or of a tool): give this one another name`)
    if (!same && this.data.agents.length >= MAX_AGENTS) throw new A2AError(`I keep at most ${MAX_AGENTS} A2A agents: disconnect one first`)
    const rec: A2AAgentRec = same
      ? Object.assign(same, { name: clean, rpc: iface.url, version: iface.version })
      : { name: clean, card: cardUrl, rpc: iface.url, version: iface.version, contextId: '', addedAt: this.now() }
    if (!same) this.data.agents.push(rec)
    this.down.delete(clean.toLowerCase())
    this.save()
    const skills = (Array.isArray(card.skills) ? card.skills : []).map((s: any) => oneLine(String(s?.name ?? s?.id ?? ''), 30)).filter(Boolean).slice(0, 3)
    return { rec, text: `Connected ${clean}, an A2A agent on this Mac (A2A ${iface.version})${skills.length ? `. It says it can do: ${skills.join(', ')}` : ''}. Say "tell ${clean} to …" to send it a message.` }
  }

  disconnect(name: string): string | null {
    const rec = this.find(name)
    if (!rec) return null
    this.data.agents = this.data.agents.filter(a => a !== rec)
    this.data.tasks = this.data.tasks.filter(t => t.agent !== rec.card)
    this.down.delete(rec.name.toLowerCase())
    this.save()
    return rec.name
  }

  /** The card again, before anything goes out: it may have moved, changed its version, or started wanting a sign-in. */
  private async checkCard(rec: A2AAgentRec): Promise<A2AInterface> {
    let card: any
    try { card = (await readCard(rec.card, this.fetch)).card } catch (e) {
      this.down.add(rec.name.toLowerCase())
      throw new A2AError(`${rec.name} is not answering on this Mac right now (${(e as Error).message}). Nothing was sent.`)
    }
    this.down.delete(rec.name.toLowerCase())
    const iface = pickInterface(card)
    if (typeof iface === 'string') throw new A2AError(`I can't talk to ${rec.name} any more: ${iface}. Nothing was sent.`)
    if (needsSignIn(card)) throw new A2AError(`${rec.name} now wants a sign-in, and I hold no keys or tokens. Nothing was sent.`)
    rec.rpc = iface.url; rec.version = iface.version
    return iface
  }

  /**
   * Words from another program on this Mac, through Alfred's A2A address, passed on to this agent: its answer goes
   * back to that program, not to his chat (the bridge shows him one line that it happened).
   */
  async forward(name: string, text: string, ids: { taskId?: string; contextId?: string } = {}): Promise<{ result: A2AResult; follow: () => Promise<A2AResult> }> {
    const rec = this.find(name)
    if (!rec) throw new A2AError(`no A2A agent called "${name}"`)
    const bad = secretProblem(text)
    if (bad) throw new A2AError(`not sent: ${bad}.`)
    const iface = await this.checkCard(rec)
    const result = await sendText(this.fetch, iface, cleanWords(text), ids, 30_000)
    return { result, follow: () => (result.taskId ? getTask(this.fetch, iface, result.taskId, 5000) : Promise.resolve(result)) }
  }

  private apply(rec: A2AAgentRec, t: A2ATask, r: A2AResult): void {
    t.state = r.state
    if (r.taskId) t.taskId = r.taskId
    if (r.contextId) { t.contextId = r.contextId; rec.contextId = r.contextId }
    if (r.text) t.answer = r.text.slice(0, 4000)
    t.updatedAt = this.now()
  }

  /**
   * Pass his words to the agent. Waits up to `waitMs` for its answer; a longer job goes on, and its answer
   * reaches him by itself (poll). Returns the task and, when it already ended or waits for him, the line for him.
   */
  async tell(name: string, text: string, waitMs = 15_000): Promise<{ task: A2ATask; line: string | null }> {
    const rec = this.find(name)
    if (!rec) throw new A2AError(`no A2A agent called "${name}"`)
    const bad = secretProblem(text)
    if (bad) throw new A2AError(`not sent: ${bad}. Never pass keys, tokens or passwords to an agent.`)
    const iface = await this.checkCard(rec)
    // his answer to a question it asked goes into that same task; anything else continues the one conversation
    const last = this.latest(rec)
    const answering = last && last.state === 'input-required' ? last : undefined
    const now = this.now()
    const t: A2ATask = {
      id: randomUUID(), agent: rec.card, taskId: answering?.taskId, contextId: answering?.contextId ?? (rec.contextId || undefined),
      state: 'submitted', ask: text.slice(0, 2000), startedAt: now, updatedAt: now, told: false, inFlight: true,
    }
    if (answering) answering.told = true
    this.data.tasks.push(t)
    this.inFlight.add(t.id)
    this.waiting.add(t.id)
    this.save()
    let failure: Error | null = null
    const sent = sendText(this.fetch, iface, cleanWords(text), { contextId: t.contextId, taskId: t.taskId }, 10 * 60_000)
      .then(r => { this.apply(rec, t, r) }, e => { failure = e as Error; t.state = 'failed'; t.why = `I couldn't get its answer (${(e as Error).message}).`; t.updatedAt = this.now() })
      .finally(() => { t.inFlight = false; this.inFlight.delete(t.id); try { this.save() } catch { /* next save */ } })
    const deadline = now + waitMs
    const timer = new Promise<void>(r => setTimeout(r, waitMs).unref())
    await Promise.race([sent, timer])
    // a quick job: ask after it once a second until the wait is over
    while (!t.inFlight && OPEN.has(t.state) && t.taskId && this.now() < deadline) {
      await new Promise(r => setTimeout(r, Math.min(1000, Math.max(0, deadline - this.now()))))
      try { this.apply(rec, t, await getTask(this.fetch, iface, t.taskId, 5000)) } catch { break }
    }
    // nothing was taken: say so as a refusal, so the session tells him it did not go
    if (failure && !t.taskId) {
      this.data.tasks = this.data.tasks.filter(x => x !== t)
      this.save()
      throw new A2AError(`${rec.name} did not take it: ${(failure as Error).message}. Nothing more will happen with it.`)
    }
    this.waiting.delete(t.id)
    const line = t.told ? null : endLine(rec.name, t)
    if (line) t.told = true
    this.save()
    return { task: t, line }
  }

  /**
   * Look after every message still open: ask the agent how each is going, and return one line for each that has
   * ended or now waits for him (each said once). Called every few seconds while any is open.
   */
  async poll(): Promise<string[]> {
    const out: string[] = []
    let changed = false
    for (const t of this.data.tasks) {
      if (t.told || this.waiting.has(t.id)) continue
      const rec = this.data.agents.find(a => a.card === t.agent)
      if (!rec) { t.told = true; changed = true; continue }
      if (t.inFlight && !this.inFlight.has(t.id)) { t.state = 'lost'; t.inFlight = false; changed = true }
      else if (OPEN.has(t.state) && t.taskId && !this.inFlight.has(t.id)) {
        try {
          const before = `${t.state}|${t.answer ?? ''}`
          this.apply(rec, t, await getTask(this.fetch, { url: rec.rpc, version: rec.version }, t.taskId, 5000))
          if (`${t.state}|${t.answer ?? ''}` !== before) changed = true
        } catch { /* not answering this time: ask again next time */ }
      }
      if (OPEN.has(t.state) && this.now() - t.startedAt > GIVE_UP_MS) { t.state = 'gave-up'; changed = true }
      const line = endLine(rec.name, t)
      if (line) { out.push(line); t.told = true; changed = true }
    }
    if (changed) this.save()
    return out
  }

  /** Is anything open that poll should look after? (No I/O when nothing is.) */
  pending(): boolean { return this.data.tasks.some(t => !t.told) }
}
