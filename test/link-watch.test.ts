// Is there a code to scan, and how did the link step end? (src/lib/link-watch.ts, 23 Dec 2026.) The owner's yes was for one
// fact in the reports: whether a WhatsApp code appeared. These hold it to what this Mac really saw.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CodeWatch } from '../src/lib/link-watch.ts'

/** a watch that notes what the screen was told, with 15 and 120 seconds as in the link step */
function watched() {
  const said: string[] = []
  const w = new CodeWatch({ waiting: () => said.push('waiting'), notYet: () => said.push('not yet'), giveUp: () => said.push('gave up'), slow: () => said.push('slow') })
  return { w, said, seconds: (n: number) => { for (let i = 0; i < n; i++) w.tick() } }
}

test('no code ever comes: said after 15 seconds, given up after two minutes, once each; the word is NO_CODE', () => {
  const { w, said, seconds } = watched()
  for (let i = 0; i < 7; i++) { seconds(2); w.closed(405) } // refused every 2 s: the screen is not drawn again for each
  assert.deepEqual(said, [])
  assert.equal(w.end(), null, 'skipped before a code could be expected: it says nothing')
  seconds(1)
  assert.deepEqual(said, ['not yet'])
  assert.equal(w.end(), 'NO_CODE')
  seconds(104)
  assert.deepEqual(said, ['not yet'])
  seconds(1)
  seconds(300)
  assert.deepEqual(said, ['not yet', 'gave up'])
  assert.equal(w.end(), 'NO_CODE')
})

test('a code nobody scans: NOT_SCANNED, also when its codes run out and new ones come', () => {
  const { w, said, seconds } = watched()
  seconds(3); w.code(); seconds(60); w.code(); seconds(100)
  assert.equal(w.end(), 'NOT_SCANNED')
  w.closed(408) // the six codes ran out; the next connection brings new ones
  assert.deepEqual(said, ['waiting'], 'the dead code goes from the screen')
  assert.equal(w.end(), 'UNKNOWN', 'in the seconds between two codes nothing is sure')
  seconds(3); w.code()
  assert.equal(w.end(), 'NOT_SCANNED')
  assert.deepEqual(said, ['waiting'])
})

test('a code that came once and then only refusals is never "shown, not scanned"', () => {
  for (const [last, refusal] of [[408, 405], [428, 408], [405, 405], [500, 503]] as const) {
    const { w, said, seconds } = watched()
    seconds(2); w.code(); seconds(20); w.closed(last)
    assert.notEqual(w.end(), 'NOT_SCANNED', `right after the code died (${last})`)
    for (let i = 0; i < 8; i++) { seconds(2); w.closed(refusal); assert.notEqual(w.end(), 'NOT_SCANNED') }
    assert.equal(w.end(), 'NO_CODE', `${last}, then ${refusal} for 16 seconds`)
    assert.deepEqual(said, ['waiting', 'not yet'])
    seconds(200)
    assert.deepEqual(said, ['waiting', 'not yet', 'gave up'])
  }
})

test('a scan that did not hold is never "shown, not scanned", also with a new code on the screen after it', () => {
  // scanned, WhatsApp restarts the connection (515), then refuses the new login; the step starts over with a new code
  const { w, said, seconds } = watched()
  w.code(); w.scanned()
  assert.equal(w.end(), 'UNKNOWN')
  w.closed(515); seconds(14)
  assert.deepEqual(said, [])
  seconds(200)
  assert.equal(w.end(), 'UNKNOWN', 'finishing the link: no code is due, nothing is given up')
  assert.deepEqual(said, ['slow'], 'what to check is said once (before: "Finishing the link" for ever)')
  w.closed(401); w.startedOver(); w.code()
  assert.equal(w.end(), 'UNKNOWN', 'a code is there again, but one was scanned')
  // WhatsApp's library goes on making codes until the scanned connection is closed: such a code is dead, and neither shows
  // nor makes the scan forgotten (fresh review, 23 Dec 2026)
  const late = watched()
  assert.equal(late.w.code(), true)
  late.w.scanned()
  assert.equal(late.w.code(), false, 'not one to show')
  assert.equal(late.w.live, false)
  late.w.closed(515); late.w.closed(401); late.w.startedOver()
  assert.equal(late.w.code(), true)
  assert.equal(late.w.end(), 'UNKNOWN')
  assert.deepEqual(late.said, ['waiting'])
  // a code on the connection after it, with nothing refused: the scan didn't hold
  const again = watched()
  again.w.code(); again.w.scanned(); again.w.closed(515)
  assert.equal(again.w.code(), true, 'this one can be scanned')
  assert.equal(again.w.end(), 'UNKNOWN')
  // the pairing failed before the scan could be seen: WhatsApp closed the connection on a code for a reason of its own
  const b = watched()
  b.w.code(); b.w.closed(500); b.w.code()
  assert.equal(b.w.end(), 'UNKNOWN')
  // and refusals after it: no code
  b.w.closed(405); b.seconds(15)
  assert.equal(b.w.end(), 'NO_CODE')
})

test('an old login refused at the start changes nothing; refused twice with no code at all is NO_CODE; linked says nothing', () => {
  const { w } = watched()
  w.closed(401); w.startedOver()
  assert.equal(w.end(true), 'NO_CODE', 'WhatsApp turned down the old login and the new one, and gave no code')
  w.code()
  assert.equal(w.end(), 'NOT_SCANNED')
  const b = watched()
  b.w.code(); b.w.closed(401)
  assert.equal(b.w.end(true), 'UNKNOWN')
  const c = watched()
  c.w.linked(); c.seconds(500); c.w.closed(401)
  assert.deepEqual(c.said, [])
  assert.equal(c.w.end(true), 'UNKNOWN', 'linked and logged out again at once: not a matter of codes')
})
