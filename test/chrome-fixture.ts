// A made-up Chrome "Cookies" database, encrypted the way Chrome on a Mac does it, with a made-up "Chrome Safe Storage"
// password. Nothing here reads anyone's real Chrome or keychain.

import { createCipheriv, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { CHROME_EPOCH_S, chromeKey } from '../src/lib/agent-chrome.ts'

export const TEST_PASSWORD = 'made-up-safe-storage-password'

export type FakeCookie = { host: string; name: string; value: string; path?: string; secure?: boolean; httpOnly?: boolean; sameSite?: 0 | 1 | 2 | -1; expiresInS?: number | null; partitioned?: boolean; plain?: boolean }

/** Chrome's timestamps: microseconds since 1601. */
const chromeTime = (unixS: number) => BigInt(Math.round((unixS + CHROME_EPOCH_S) * 1e6))

export function makeCookiesDb(file: string, cookies: FakeCookie[], o: { password?: string; version?: number; nowS?: number } = {}): string {
  mkdirSync(dirname(file), { recursive: true })
  const version = o.version ?? 24
  const key = chromeKey(o.password ?? TEST_PASSWORD)
  const now = o.nowS ?? Date.now() / 1000
  const db = new DatabaseSync(file)
  db.exec(`CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR);
    INSERT INTO meta VALUES('version', '${version}');
    CREATE TABLE cookies(creation_utc INTEGER NOT NULL DEFAULT 0, host_key TEXT NOT NULL, top_frame_site_key TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
      value TEXT NOT NULL, encrypted_value BLOB NOT NULL, path TEXT NOT NULL, expires_utc INTEGER NOT NULL, is_secure INTEGER NOT NULL,
      is_httponly INTEGER NOT NULL, samesite INTEGER NOT NULL, is_persistent INTEGER NOT NULL)`)
  const ins = db.prepare('INSERT INTO cookies(host_key, top_frame_site_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, is_persistent) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  for (const c of cookies) {
    let enc = Buffer.alloc(0), value = ''
    if (c.plain) value = c.value
    else {
      const plain = Buffer.concat([version >= 24 ? createHash('sha256').update(c.host).digest() : Buffer.alloc(0), Buffer.from(c.value)])
      const ci = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
      enc = Buffer.concat([Buffer.from('v10'), ci.update(plain), ci.final()])
    }
    const persistent = c.expiresInS !== null
    const exp = persistent ? chromeTime(now + (c.expiresInS ?? 30 * 86400)) : 0n
    ins.run(c.host, c.partitioned ? 'https://example.org' : '', c.name, value, enc, c.path ?? '/', exp, c.secure === false ? 0 : 1, c.httpOnly ? 1 : 0, c.sameSite ?? 1, persistent ? 1 : 0)
  }
  db.close()
  return file
}
