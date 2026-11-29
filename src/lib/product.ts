// The product's name, in ONE place: product.json at the repo root. Everything else (the command, the folder
// it installs into, the background services, the tmux session, the name WhatsApp shows under Linked devices,
// the release files) is made from it. Renaming = change product.json, rename the GitHub repo, cut a release.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * name: the command and folder. repo: the private code repository (older versions update from its GitHub releases).
 * npm: the PUBLIC npm package people install with `npx <npm>` and that updates come from (the one place it is named).
 */
export type Product = { name: string; title: string; repo?: string; npm: string; port: number; tagline: string; formerly?: string; setup?: string; source?: string }

const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '')

export function readProduct(root = ROOT): Product {
  const j = JSON.parse(readFileSync(join(root, 'product.json'), 'utf8'))
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(j.name)) throw new Error('product.json: name must be a short lowercase word')
  if (j.repo != null && !/^[\w.-]+\/[\w.-]+$/.test(j.repo)) throw new Error('product.json: repo must be owner/name')
  if (!/^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(j.npm ?? '') || String(j.npm).length > 214) throw new Error('product.json: npm must be an npm package name (lowercase, optional @scope/)')
  if (j.setup != null && !/^https:\/\/[\w.-]+\/\S+$/.test(j.setup)) throw new Error('product.json: setup must be an https link')
  if (j.source != null && !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(j.source)) throw new Error('product.json: source must be a public GitHub repo link')
  return { name: j.name, title: String(j.title || j.name), ...(j.repo ? { repo: j.repo } : {}), npm: j.npm, port: Number(j.port) || 4517, tagline: String(j.tagline || ''), formerly: j.formerly ? String(j.formerly) : undefined, ...(j.setup ? { setup: String(j.setup) } : {}), ...(j.source ? { source: String(j.source) } : {}) }
}

export const PRODUCT = readProduct()

/**
 * The one line people paste into the Claude app (or Claude Code) to set it up: product.json "setup" is a link on the
 * owner's site that redirects (temporarily) to the package's own SETUP.md on unpkg (the newest version's).
 */
export const SETUP_PROMPT = (p: Product = PRODUCT) => `Go to ${p.setup ?? `https://unpkg.com/${p.npm}/SETUP.md`} and follow the instructions.`

/**
 * What a person types in Terminal to reach the product: `npx <package>` (his words, 28 Nov 2026: "cant it work without
 * them typing alfred"). The `<name>` command setup links is an extra nothing ever tells them about.
 */
export const RUN = (p: Product = PRODUCT) => `npx ${p.npm}`

/**
 * How Claude runs the product's command in one of his Claude Code chats: the version in use, by its full path (the
 * `<name>` command may not be on PATH, and nothing depends on it). Without an installed folder: npx.
 */
export function cliPath(appDir: string, home = process.env.HOME ?? '', p: Product = PRODUCT): string {
  if (!appDir) return RUN(p)
  const cli = `${appDir}/current/bin/cli`
  return home && cli.startsWith(home + '/') ? `~${cli.slice(home.length)}` : cli.includes(' ') ? `'${cli}'` : cli
}

/** Where it installs on a person's Mac: ~/.<name> (override: <NAME>_HOME, used by the sandbox). */
export function appDir(p: Product = PRODUCT, env = process.env, home = homedir()): string {
  return env[`${p.name.toUpperCase().replace(/-/g, '_')}_HOME`] || join(home, `.${p.name}`)
}
