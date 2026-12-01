// Keep asking WhatsApp for the messages that waited while the link was down, until it says that was all.
//
// 1 Dec 2026, the owner's own assistant: WhatsApp refused the link for 4.5 hours (code 405), and on the
// reconnect 894 things were waiting (messages from every chat, ticks, group updates). WhatsApp sends that
// catch-up 100 at a time, one batch per request, and holds everything newer, live messages included,
// until it is asked for the next batch. Baileys 7.0.0-rc13 asks once, on the offline preview, so after a
// backlog of more than 100 the link showed "connected" for hours while none of the owner's messages
// arrived. The fix is Baileys PR #2926, not in any release as of 1 Dec 2026. Here it lives in our code,
// on the socket Baileys returns: Baileys keeps its own first request, and this asks again after every 100
// waiting stanzas, and every 10 s, until the 'offline' node marks the end.

export interface CatchupSock {
  ws?: any
  ev?: any
  sendNode?: (node: any) => Promise<unknown>
}

export interface CatchupOptions {
  everyMs?: number
  batch?: number
}

type Log = (event: string, data?: Record<string, unknown>) => void

const child = (node: any, tag: string): any =>
  Array.isArray(node?.content) ? node.content.find((c: any) => c?.tag === tag) : undefined

/** Wires the catch-up onto one socket; returns a stop function. A socket without ws/sendNode is left alone. */
export function keepAskingForWaiting(sock: CatchupSock, log: Log, opts: CatchupOptions = {}): () => void {
  const everyMs = opts.everyMs ?? 10_000
  const batch = opts.batch ?? 100
  const ws = sock?.ws
  if (!ws || typeof ws.on !== 'function' || typeof sock.sendNode !== 'function') return () => {}

  let stanzas = 0 // waiting stanzas since the last request
  let seen = 0
  let asks = 0
  let done = false
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined

  const stop = () => { stopped = true; if (timer) clearInterval(timer); timer = undefined }
  // closing counts too: end() awaits the close (up to 30 s) before the close event fires
  const gone = () => stopped || ws.isClosed === true || ws.isClosing === true

  const ask = async (reason: string) => {
    if (done) return
    if (gone()) { stop(); return }
    stanzas = 0
    asks += 1
    log('offline_batch_asked', { reason, asks, seen })
    try {
      await sock.sendNode!({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: String(batch) } }] })
    } catch (e: any) {
      log('offline_batch_failed', { error: String(e?.message ?? e) })
    }
  }

  ws.on('frame', (frame: any) => {
    if (done || stopped || frame instanceof Uint8Array || frame?.attrs?.offline === undefined) return
    stanzas += 1
    seen += 1
    if (stanzas >= batch) void ask(`${batch} offline stanzas received`)
  })

  ws.on('CB:ib,,offline_preview', (node: any) => {
    if (done || stopped) return
    // Baileys' own handler has just asked for the first batch
    stanzas = 0
    asks = 1
    log('offline_preview', { attrs: child(node, 'offline_preview')?.attrs ?? null })
    if (timer) clearInterval(timer)
    timer = setInterval(() => {
      if (done || gone()) { stop(); return }
      void ask('offline catch-up not finished yet')
    }, everyMs)
    ;(timer as any).unref?.()
  })

  ws.on('CB:ib,,offline', (node: any) => {
    done = true
    if (timer) clearInterval(timer)
    timer = undefined
    log('offline_done', { count: +(child(node, 'offline')?.attrs?.count || 0), seen, asks })
  })

  if (typeof sock.ev?.on === 'function') {
    sock.ev.on('connection.update', (u: any) => { if (u?.connection === 'close') stop() })
  }
  return stop
}
