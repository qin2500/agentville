import test from 'node:test'
import assert from 'node:assert/strict'
import { resetGlow, WINDOW_MS } from '../web/src/reset-glow.js'

const now = 1_000_000_000_000
const H = 3600e3

test('no tint below 98%', () => {
  assert.equal(resetGlow({ fiveHour: { used: 97, resetsAt: now + H }, weekly: { used: 50 } }, now), null)
  assert.equal(resetGlow(null, now), null)
  assert.equal(resetGlow({ error: 'x', fiveHour: { used: 100 } }, now), null)
})
test('5-hour out: progress is time elapsed in the window', () => {
  const g = resetGlow({ fiveHour: { used: 100, resetsAt: now + 2 * H }, weekly: { used: 10 } }, now)
  assert.equal(g.state, 'five')
  assert.ok(Math.abs(g.progress - 0.6) < 1e-9)
})
test('week out beats 5-hour out', () => {
  const g = resetGlow({ fiveHour: { used: 100, resetsAt: now + H }, weekly: { used: 99, resetsAt: now + 3.5 * 24 * H } }, now)
  assert.equal(g.state, 'week')
  assert.ok(Math.abs(g.progress - 0.5) < 1e-9)
})
test('98% counts as out (too little room to switch to)', () => {
  assert.equal(resetGlow({ weekly: { used: 98, resetsAt: now + H } }, now).state, 'week')
})
test('a window flagged none is never out', () => {
  assert.equal(resetGlow({ fiveHour: { used: 100, none: true }, weekly: { used: 100, none: true } }, now), null)
  assert.equal(resetGlow({ fiveHour: { used: 100, resetsAt: now + H }, weekly: { used: 100, none: true } }, now).state, 'five')
})
test('unknown resetsAt gives progress 0', () => {
  assert.equal(resetGlow({ fiveHour: { used: 100 } }, now).progress, 0)
  assert.equal(resetGlow({ weekly: { used: 100, resetsAt: 'soon' } }, now).progress, 0)
})
test('progress is clamped to 0..1', () => {
  assert.equal(resetGlow({ fiveHour: { used: 100, resetsAt: now - H } }, now).progress, 1)
  assert.equal(resetGlow({ fiveHour: { used: 100, resetsAt: now + WINDOW_MS.fiveHour * 3 } }, now).progress, 0)
})
