// The npm package's name lives in product.json ("npm"); the README shows it in the install lines and in its picture
// links, and SETUP.md (the page Claude reads) in its own links. This changes all three at once:
//   node scripts/npm-name.ts NEW-NAME
// (test/npm.test.ts fails while the two disagree.)

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readProduct } from '../src/lib/product.ts'

const ROOT = new URL('..', import.meta.url).pathname
const next = process.argv[2] ?? ''
const old = readProduct(ROOT).npm
const pj = join(ROOT, 'product.json'), rd = join(ROOT, 'README.md'), su = join(ROOT, 'SETUP.md')
const product = JSON.parse(readFileSync(pj, 'utf8'))
product.npm = next
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
if (!/^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/.test(next)) { console.error('usage: npm-name.ts NEW-NAME (an npm package name)'); process.exit(2) }
writeFileSync(pj, JSON.stringify(product, null, 2) + '\n')
const swap = (f: string) => writeFileSync(f, readFileSync(f, 'utf8').replace(new RegExp(`(npx |npx -y |cdn\\.jsdelivr\\.net/npm/|unpkg\\.com/|npmjs\\.com/package/|\`)${esc(old)}(?=[\\s/@\`)]|$)`, 'gm'), `$1${next}`))
swap(rd); swap(su)
console.log(`npm package: ${old} -> ${next} (product.json, README.md and SETUP.md)`)
