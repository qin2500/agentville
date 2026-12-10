import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldAutoReattach, nextStep, MAX_RESTARTS, RESTART_WINDOW_MS, GIVE_UP_MS } from '../web/src/term-reattach.js'

const now = 1_000_000_000
const ok = { kind: 'attach', code: 0, signal: null, why: null, restarts: [], now }

test('a clean exit of an attach pane reattaches', () => assert.equal(shouldAutoReattach(ok), true))
test('a signal, a non-zero code, pop-out, idle, shutdown never do', () => {
  assert.equal(shouldAutoReattach({ ...ok, signal: 'SIGHUP', code: null }), false)
  assert.equal(shouldAutoReattach({ ...ok, code: 1 }), false)
  for (const why of ['popout', 'idle', 'shutdown', 'stop']) assert.equal(shouldAutoReattach({ ...ok, why }), false, why)
})
test('shell and resume panes never do', () => {
  assert.equal(shouldAutoReattach({ ...ok, kind: 'shell' }), false)
  assert.equal(shouldAutoReattach({ ...ok, kind: 'resume' }), false)
  assert.equal(shouldAutoReattach({ ...ok, kind: undefined }), false)
})
test('the loop cap: 5 restarts in 10 minutes, older ones forgotten', () => {
  const recent = Array.from({ length: MAX_RESTARTS }, (_, i) => now - 1000 * i)
  assert.equal(shouldAutoReattach({ ...ok, restarts: recent }), false)
  assert.equal(shouldAutoReattach({ ...ok, restarts: recent.slice(1) }), true)
  assert.equal(shouldAutoReattach({ ...ok, restarts: recent.map(() => now - RESTART_WINDOW_MS - 1) }), true)
})
test('polling: live starts, stopped or gone gives up, pending waits until the deadline', () => {
  assert.equal(nextStep({ state: 'live', startedAt: now, now }), 'start')
  assert.equal(nextStep({ state: 'stopped', startedAt: now, now }), 'giveup')
  assert.equal(nextStep({ state: 'gone', startedAt: now, now }), 'giveup')
  assert.equal(nextStep({ state: 'pending', startedAt: now, now: now + 1000 }), 'wait')
  assert.equal(nextStep({ state: 'pending', startedAt: now, now: now + GIVE_UP_MS }), 'giveup')
  assert.equal(nextStep({ state: 'live', startedAt: now, now: now + GIVE_UP_MS * 2 }), 'start')
})
