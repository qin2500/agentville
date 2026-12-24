/** The notice about agents that waited for usage and weren't told to continue (server/left-notice.mjs): its text, and where it goes. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { leftMessage, leftTarget, ownMessage } from '../server/left-notice.mjs'
import { MAX_MESSAGE } from '../server/notify.mjs'
import { PAUSE_MARKER } from '../server/fleet.mjs'
import { PAUSE_TEXT, RESUME_TEXT } from '../server/usage-pause.mjs'

const dead = (name) => ({ name, live: false }), up = (name) => ({ name, live: true })

test('at most five names, and whether they still run', () => {
  assert.equal(leftMessage([dead('A')]), 'A waited for usage and was not told to continue. It is no longer running. Open it and tell it to continue if you still need it.')
  assert.equal(leftMessage([up('A')]), 'A waited for usage and was not told to continue. Open it and tell it to continue if you still need it.')
  assert.match(leftMessage([up('A'), dead('B')]), /^2 agents .* continue: A and B\. 1 of them is no longer running\. Open each one you still need and tell it to continue\.$/)
  assert.match(leftMessage('ABCDE'.split('').map(dead)), /continue: A, B, C, D and E\. They are/)
  assert.match(leftMessage('ABCDEFG'.split('').map(dead)), /^7 agents .* continue: A, B, C, D, E and 2 more\. They are/)
  assert.ok(leftMessage(Array.from({ length: 200 }, () => dead('x'.repeat(200)))).length <= MAX_MESSAGE)
  assert.match(leftMessage([dead('')]), /^Untitled /)
  assert.equal(leftMessage([dead('A'), dead('B')], { nobody: true }), 'Usage may be back, but nothing tries it, as no agent that waits for it is running any more: A and B. Open one and tell it to continue.')
  const cut = (name, live = false) => ({ name, live, net: true })
  assert.equal(leftMessage([cut('A')]), 'The network cut off A. It is no longer running, so it does not go on by itself. Open it and tell it to continue.')
  assert.equal(leftMessage([cut('A'), cut('B')]), 'The network cut off 2 agents: A and B. They are no longer running, so they do not go on by themselves. Open each one you still need and tell it to continue.')
  assert.match(leftMessage([cut('A'), cut('B', true)]), /^2 agents waited for the network and .*: A and B\. 1 of them is no longer running\. /)
  assert.match(leftMessage([cut('A'), dead('B')]), /^2 agents waited for usage or the network and .* They are no longer running\. /)
  assert.match(ownMessage(cut('A')), /^The network cut it off, and it is no longer running, so it does not go on by itself\. Open it /)
  assert.match(ownMessage(cut('A', true)), /^Waited for the network and was not told to continue\. Open it /)
  assert.match(ownMessage({ live: false }), /not told to continue\. It is no longer running\. Open it /)
  assert.match(ownMessage({ live: true }), /not told to continue\. Open it /)
  assert.match(ownMessage({ live: false, nobody: true }), /^Usage may be back, but no agent /)
})

test('the names show on a top agent that runs, else on any that runs and shows', () => {
  const a = (id, x = {}) => ({ id, live: true, hidden: false, bucket: 'waiting', role: 'worker', ...x }), gone = a('gone', { live: false, bucket: 'stalled' })
  assert.equal(leftTarget([a('w'), a('solo', { role: 'solo' }), a('lead', { role: 'lead' }), gone]), 'lead')
  assert.equal(leftTarget([a('boss', { role: 'boss', hidden: true }), a('old', { role: 'lead', bucket: 'resting' }), a('w'), gone]), 'w')
  assert.equal(leftTarget([gone, a('h', { hidden: true })]), null)
})

test('the pause message is recognised in a transcript, the one that ends it is not', () => {
  assert.deepEqual([PAUSE_TEXT, RESUME_TEXT].map((x) => PAUSE_MARKER.test(x)), [true, false])
})

test('"Agents stopped": only agents that still run go on by themselves', async () => {
  const { stuckNotice, STUCK_NOTICE } = await import('../server/autoswitch.mjs'), at = Date.parse('2026-12-28T04:00:00')
  const says = (until, n) => { const { title, message } = stuckNotice(until, n); assert.equal(title, STUCK_NOTICE.title); assert.ok(message.startsWith(STUCK_NOTICE.message)); return message.slice(STUCK_NOTICE.message.length).replace(/on Dec.*?(AM|PM)/, 'on X') }
  assert.equal(says(Infinity), '')
  assert.equal(says(at), ' The next limit is reset on X: agents that wait for it go on by themselves then, if they still run.')
  assert.equal(says(at, { live: 2, dead: 1 }), ' The next limit is reset on X: agents that wait for it and still run go on by themselves then, the others have to be opened.')
  assert.equal(says(at, { live: 0, dead: 3 }), ' The next limit is reset on X, but none of the agents that wait is running any more: open one then and tell it to continue.')
  assert.equal(says(Infinity, { live: 0, dead: 3 }), ' None of the agents that wait is running any more: open one once an account has room and tell it to continue.')
})
