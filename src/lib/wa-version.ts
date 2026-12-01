// Which WhatsApp Web version the link says it is.
//
// 1 Dec 2026: from 05:47 IST WhatsApp refused the version number the Baileys repo publishes with code 405,
// "client too old", for everyone on Baileys. The owner's assistant stayed down for 4.5 hours through 20+
// restarts; web.whatsapp.com's own, newer number connected on the first try. So: WhatsApp Web first, the
// Baileys repo second, then the library's built-in default.
//
// Never undefined when the library has a default (review of PR #41): makeWASocket spreads our config over its
// defaults, so an explicit `version: undefined` wipes the default out and every connect and pairing throws.

export async function pickWaVersion(baileys: any, timeoutMs = 15_000): Promise<number[] | undefined> {
  for (const fetchVersion of [baileys?.fetchLatestWaWebVersion, baileys?.fetchLatestBaileysVersion]) {
    if (typeof fetchVersion !== 'function') continue
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const v = await Promise.race([
        // the WhatsApp Web fetch passes options on to fetch(), so a hung request is aborted too
        fetchVersion({ signal: AbortSignal.timeout(timeoutMs) }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs) }),
      ]) as any
      // both return { version, isLatest: false } with the built-in default when their fetch failed
      if (v?.isLatest !== false && Array.isArray(v?.version)) return v.version
    } catch { /* try the next source */ } finally { if (timer) clearTimeout(timer) }
  }
  const fallback = baileys?.DEFAULT_CONNECTION_CONFIG?.version
  return Array.isArray(fallback) ? fallback : undefined
}
