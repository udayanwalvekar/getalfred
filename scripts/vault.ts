// Saved passwords (Vault) from setup and the command line. The session never runs this (deny rules); the bridge has
// its own handle (src/lib/vault.ts realVault).
//
//   vault.ts status       {"fits":true|false,"why":...,"admin":...,"installed":...} for this Mac
//   vault.ts install      a Terminal window with Vault's own installer (a Claude chat he asks to set it up can't type a password)
// Vault is offered on WhatsApp when a sign-in needs it, not at setup (src/lib/vault.ts, the offer).

import { STATE_DIR, isMain } from '../src/lib/paths.ts'
import { realVault } from '../src/lib/vault.ts'

export async function main(args: string[], stateDir = STATE_DIR): Promise<number> {
  const v = realVault({ stateDir })
  const [cmd, arg] = args
  if (cmd === 'status') {
    const fit = v.fits()
    console.log(JSON.stringify({ fits: fit.ok, ...(fit.ok ? {} : { why: fit.why }), admin: v.admin(), installed: v.installed() }))
    return 0
  }
  if (cmd === 'install') {
    if (v.installed()) { console.log(JSON.stringify({ ok: true, installed: true })); return 0 }
    const fit = v.fits()
    if (!fit.ok) { console.log(JSON.stringify({ ok: false, why: fit.why })); return 1 }
    if (!v.admin()) { console.log(JSON.stringify({ ok: false, why: 'this Mac account is not an administrator' })); return 1 }
    const r = await v.openInstaller()
    console.log(JSON.stringify(r))
    return r.ok ? 0 : 1
  }
  console.error('usage: vault.ts status | install')
  return 2
}

if (isMain(import.meta.url)) process.exit(await main(process.argv.slice(2)))
