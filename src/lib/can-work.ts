// Parts that are switched on but can't work on this Mac, each with the one line that says what would make it work.
// Fresh-Mac run B (12 Dec 2026): "settings" showed ✅ for "Read and send email" on a token sign-in (Claude Code loads no
// Gmail connector there) and for "Saved passwords (Vault)" on Macs without a Secure Enclave or without Chrome, where
// "install vault" itself said it can't go on. "settings" (src/lib/onboarding.ts), the switch lines and `cli status`
// show these as ⬜ with the line. A part is shown as blocked only when it is known not to work; unknown stays ✅.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readLast, rows } from './apps.ts'
import { loginKind } from './connect.ts'
import { type Feature, type KitSettings, isOn } from './features.ts'
import { PRODUCT } from './product.ts'
import { NOT_ADMIN, type VaultFit } from './vault.ts'

export type Blocked = Partial<Record<Feature, string>>
type VaultLike = { installed(): boolean; fits(): VaultFit; admin(): boolean }

/** The words, one per reason (the labels are settings' own: CHAT_LABELS). */
export const EMAIL_SWITCH = () => `Read and send email needs Claude signed in the normal way on your Mac. At your Mac, open the Claude app and say: switch ${PRODUCT.title} to my Claude login.`
export const EMAIL_NO_CONNECTORS = 'Read and send email needs a normal Claude login on this Mac: Gmail doesn\'t load with the kind of Claude sign-in I use here.'
export const EMAIL_CONNECT = 'Read and send email needs Gmail connected to your Claude account: say connect Gmail.'
export const EMAIL_KEEP = () => `Read and send email needs Gmail, which you haven't let me use: say let ${PRODUCT.title} use Gmail.`
export const EMAIL_REAUTH = 'Read and send email needs Gmail signed in again at claude.ai/customize/connectors.'
export const vaultCant = (why: string) => `Saved passwords (Vault): ${why}, so it can't go on this Mac.`
export const VAULT_NOT_ADMIN_NOTE = `Saved passwords (Vault): ${NOT_ADMIN.split('. ')[0]}.`

/**
 * Email: a sign-in that loads no connectors (a saved token, ccd's accounts, a key in the keychain) can never read Gmail;
 * on his own Claude login, the last session start's scan says whether Gmail is there and kept.
 * `kind`: how the session signs in, when the caller knows (the bridge's own override); else the last start's record.
 */
export function emailBlock(stateDir: string, o: { kind?: 'login' | 'token'; tokenKeychain?: string } = {}): string | null {
  const last = readLast(stateDir)
  const kind = o.kind ?? (last.source === 'login' ? 'login' : last.source === 'token' || last.source === 'ccd' ? 'token' : loginKind({ stateDir, tokenKeychain: o.tokenKeychain }))
  if (kind === 'token') return existsSync(join(stateDir, 'claude-token')) ? EMAIL_SWITCH() : EMAIL_NO_CONNECTORS
  if (last.source !== 'login') return null // not scanned on this login yet: not known
  const isGmail = (r: { label: string }) => r.label.toLowerCase() === 'gmail'
  // the account listed no connector at all (the usual case for someone new): Gmail isn't connected, unless an earlier
  // scan saw it (then claude.ai's list may just not have loaded this time: not known) (fresh review, 12 Dec 2026)
  if (last.ok !== true) return /no claude\.ai connector listed/.test(String((last as any).why ?? '')) && !rows(stateDir).some(isGmail) ? EMAIL_CONNECT : null
  const gmail = rows(stateDir).find(r => isGmail(r) && r.status !== 'not seen now')
  if (!gmail) return EMAIL_CONNECT
  if (!gmail.on) return EMAIL_KEEP()
  if (/needs auth/i.test(gmail.status)) return EMAIL_REAUTH
  return null
}

/** Vault: in already = works; else only on a Mac that can run it, for an administrator (its installer needs one). */
export function vaultBlock(v: VaultLike | null | undefined): string | null {
  if (!v || v.installed()) return null
  const fit = v.fits()
  if (!fit.ok) return vaultCant(fit.why)
  return v.admin() ? null : VAULT_NOT_ADMIN_NOTE
}

/** Every part that is on but can't work here, with its line. */
export function blockedParts(s: KitSettings, o: { stateDir: string; vault?: VaultLike | null; kind?: 'login' | 'token'; tokenKeychain?: string }): Blocked {
  const b: Blocked = {}
  if (isOn(s, 'email')) { const e = emailBlock(o.stateDir, o); if (e) b.email = e }
  if (isOn(s, 'vault')) { const x = vaultBlock(o.vault); if (x) b.vault = x }
  return b
}
