// A job a newer version adds is loaded by the new bridge itself (an update is run by the older version's code).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureLoaded } from '../src/lib/launchd.ts'
import { tmp } from './helpers.ts'

test('ensureLoaded: no plist = nothing done; a label that is not plain is refused before launchctl', async () => {
  const dir = tmp()
  assert.equal(await ensureLoaded('local.test-sbx.people', dir, { home: tmp() }), 'no plist')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'x;y.plist'), '')
  assert.equal(await ensureLoaded('x;y', dir, { home: tmp() }), 'failed')
})
