import test from 'node:test'
import assert from 'node:assert/strict'
import { resetGlow, WINDOW_MS, LOW_PRIORITY_OUT_AT } from '../web/src/reset-glow.js'

const now = 1_000_000_000_000
const H = 3600e3

test('no tint at or below 90%', () => {
  assert.equal(resetGlow({ fiveHour: { used: 90, resetsAt: now + H }, weekly: { used: 50 } }, now), null)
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
  assert.ok(g.progress > 0.35 && g.progress < 0.45, `half a week left reads as under half: ${g.progress}`)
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
test('the week fills slowly far out and fast near the reset', () => {
  const at = (left) => resetGlow({ weekly: { used: 100, resetsAt: now + left } }, now).progress
  assert.ok(Math.abs(at(24 * H) - 0.75) < 1e-9, `one day left is three quarters full: ${at(24 * H)}`)
  assert.ok(at(3.5 * 24 * H) < 0.5, `half the week left is under half full: ${at(3.5 * 24 * H)}`)
  assert.ok(at(H) > 0.95, `one hour left is nearly full: ${at(H)}`)
  // Fills faster per hour in the last day than across days 2-3.
  assert.ok(at(H) - at(2 * H) > at(48 * H) - at(49 * H))
  assert.equal(at(0), 1)
  assert.equal(at(7 * 24 * H), 0)
})

test('low priority: out at 87% in either window, flagged reserved below 98%', () => {
  assert.equal(LOW_PRIORITY_OUT_AT, 87)
  const lp = { lowPriority: true }
  const w = resetGlow({ weekly: { used: 87, resetsAt: now + 4 * 24 * H }, fiveHour: { used: 10 } }, now, lp)
  assert.equal(w.state, 'week'); assert.equal(w.reserved, true)
  const f = resetGlow({ fiveHour: { used: 90, resetsAt: now + H }, weekly: { used: 10 } }, now, lp)
  assert.equal(f.state, 'five'); assert.equal(f.reserved, true)
  assert.equal(resetGlow({ fiveHour: { used: 86 }, weekly: { used: 86 } }, now, lp), null)
  const full = resetGlow({ fiveHour: { used: 99, resetsAt: now + H } }, now, lp)
  assert.equal(full.state, 'five'); assert.equal('reserved' in full, false)
})
test('regular accounts are unchanged by the reserve', () => {
  assert.equal(resetGlow({ fiveHour: { used: 90 }, weekly: { used: 90 } }, now), null)
  assert.equal(resetGlow({ fiveHour: { used: 90 }, weekly: { used: 90 } }, now, { lowPriority: false }), null)
  const g = resetGlow({ fiveHour: { used: 100, resetsAt: now + H } }, now)
  assert.equal('reserved' in g, false)
})

test('regular: 91 is almost out (low), 98 is out', () => {
  const a = resetGlow({ weekly: { used: 91, resetsAt: now + H } }, now)
  assert.equal(a.state, 'week'); assert.equal(a.low, true); assert.equal('reserved' in a, false)
  assert.equal(resetGlow({ fiveHour: { used: 97, resetsAt: now + H } }, now).low, true)
  const o = resetGlow({ fiveHour: { used: 98, resetsAt: now + H } }, now)
  assert.equal('low' in o, false)
  assert.equal(resetGlow({ fiveHour: { used: 95 }, weekly: { used: 92 } }, now).state, 'week')
})
test('low priority never gets the low flag', () => {
  assert.equal('low' in resetGlow({ weekly: { used: 92 } }, now, { lowPriority: true }), false)
})
test('a 5-hour window that is out beats a week that is only almost out', () => {
  const g = resetGlow({ fiveHour: { used: 100, resetsAt: now + H }, weekly: { used: 93, resetsAt: now + 48 * H } }, now)
  assert.deepEqual([g.state, g.low], ['five', undefined])
  // On a low-priority account the held week blocks it whatever the 5-hour window does.
  assert.equal(resetGlow({ fiveHour: { used: 100, resetsAt: now + H }, weekly: { used: 93, resetsAt: now + 48 * H } }, now, { lowPriority: true }).state, 'week')
})
