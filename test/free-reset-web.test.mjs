import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resetRoute } from '../web/src/free-reset-view.js'
import { createResetWeb, seenUsed, WATCH_EVERY_MS } from '../server/free-reset-web.mjs'

const NOW = Date.parse('2026-12-22T16:00:00Z')
const H = 3600e3
const reading = (five, week, left = 1, o = {}) => ({ fiveHour: { used: five, resetsAt: NOW + H }, weekly: { used: week, resetsAt: NOW + 72 * H },
  ...(left && { resets: { atLimit: false, grants: [{ id: 'g', left, total: 1, endsAt: NOW + 60 * H }] } }), ...o })

test('at a limit goes through Claude Code, below it through claude.ai', () => {
  assert.equal(resetRoute(reading(10, 99)), 'web')
  assert.equal(resetRoute(reading(100, 40)), 'code')
  assert.equal(resetRoute(reading(10, 100)), 'code')
  assert.equal(resetRoute({ ...reading(10, 40), resets: { atLimit: true, grants: [] } }), 'code')
  assert.equal(resetRoute({ fiveHour: { used: 0, none: true }, weekly: { used: 89 } }), 'web')
})

test('seenUsed: fewer resets left, or the week fell below 50%', () => {
  assert.equal(seenUsed(reading(10, 95), reading(10, 95, 0), 'g', NOW), true)
  assert.equal(seenUsed(reading(10, 95), reading(0, 2), 'g', NOW), true)
  assert.equal(seenUsed(reading(10, 95), reading(10, 95), 'g', NOW), false)
  assert.equal(seenUsed(reading(10, 30), reading(10, 20), 'g', NOW), false, 'already below 50: not a fall')
  assert.equal(seenUsed(reading(10, 95), reading(10, 95, 0, { stale: true }), 'g', NOW), false)
  assert.equal(seenUsed(reading(10, 95), { error: 'no' }, 'g', NOW), false)
  assert.equal(seenUsed(reading(10, 95), reading(10, 1), '', NOW + 80 * H), false, 'the week reset by itself')
})

async function harness(readings) {
  let t = NOW, i = 0
  const calls = [], timers = []
  const web = createResetWeb({
    dataDir: await mkdtemp(path.join(os.tmpdir(), 'agv-reset-')), now: () => t, notifications: {},
    accounts: { readingFor: async (id, o) => { calls.push([id, o.maxAgeMs]); return readings[Math.min(i++, readings.length - 1)] } },
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return fn }, clearTimer: () => {},
  })
  const run = async () => { while (timers.length) { const { fn, ms } = timers.shift(); t += ms; await fn() } }
  return { web, calls, timers, run }
}

test('watch: fresh readings of one account every 30 s until resets_left drops', async () => {
  const h = await harness([reading(10, 95), reading(10, 95), reading(0, 95, 0)])
  await h.web.watch('a')
  assert.equal(h.timers[0].ms, WATCH_EVERY_MS)
  assert.deepEqual(h.web.status(), { a: { state: 'watching' } })
  await h.run()
  assert.deepEqual(h.web.status(), { a: { state: 'used' } })
  assert.deepEqual(h.calls, [['a', 60e3], ['a', 0], ['a', 0]])
})

test('watch: confirmed by the weekly window, and gives up after 10 minutes', async () => {
  const fell = await harness([reading(10, 95), reading(10, 3)])
  await fell.web.watch('a')
  await fell.run()
  assert.equal(fell.web.status().a.state, 'used')
  const never = await harness([reading(10, 95)])
  await never.web.watch('a')
  await never.web.watch('a') // a second click starts nothing more
  await never.run()
  assert.equal(never.web.status().a.state, 'not-seen')
  assert.equal(never.calls.length, 21)
})
