/**
 * Leaving the shared pool needs POOL_LEAVE_MIN_ROOM (40 %) in both windows, not TARGET_MIN_ROOM (20 %): every pool
 * switch is a full-fleet prompt-cache rebuild, so each stay off the pool should last. Entering the pool, account to
 * account switches and the last resort keep their old bars. Pure decide().
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, POOL_LEAVE_MIN_ROOM, TARGET_MIN_ROOM, OUT_AT, COMPANY_OUT_AT, POOL_NOTE } from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week) => ({ fiveHour: five, weekly: week })
const cu = (five, week) => ({ ...u(five, week), extraUsage: { enabled: false }, receivedAt: NOW,
  windows: [{ key: 'five_hour', used: five.used, resetsAt: five.resetsAt }, { key: 'seven_day', used: week.used, resetsAt: week.resetsAt }] })
const room = (r5, rw) => u(w(100 - r5, 3 * H), w(100 - rw, 5 * DAY))

const onPool = (entries, extra = {}) => ({
  enabled: true, active: 'pool', saved: ['A', 'B', 'C'], activeUsage: null, usage: new Map(entries), limitHit: false, busy: false,
  lastAutoAt: 0, poolAvailable: true, now: NOW, ...extra,
})
const sw = (d) => [d.action, d.to, d.why]

test('constants: 40 to leave the pool, 20 for a normal target', () => {
  assert.equal(POOL_LEAVE_MIN_ROOM, 40)
  assert.equal(TARGET_MIN_ROOM, 20)
})

test('on the pool, 30 % room in both windows: stays', () => {
  const d = decide(onPool([['A', room(30, 30)]]))
  assert.equal(d.action, 'none')
})

test('on the pool, 40 % and 55 % room: leaves', () => {
  assert.deepEqual(sw(decide(onPool([['A', room(40, 40)]]))), ['switch', 'A', 'off_pool'])
  assert.deepEqual(sw(decide(onPool([['A', room(55, 55)]]))), ['switch', 'A', 'off_pool'])
})

test('on the pool, 45 % of the 5-hour window but 35 % weekly: stays', () => {
  assert.equal(decide(onPool([['A', room(45, 35)]])).action, 'none')
  assert.equal(decide(onPool([['A', room(35, 45)]])).action, 'none')
})

test('on the pool, a weekly reserve pushes effective room under 40: stays', () => {
  const usage = [['A', room(60, 50)]]
  assert.equal(decide(onPool(usage)).action, 'switch', 'sanity: 50 % week is plenty without a reserve')
  const d = decide(onPool(usage, { reserves: new Map([['A', 20]]) }))
  assert.equal(d.action, 'none', 'a 20 % reserve leaves 30 % effective weekly room')
})

test('an account to account switch still needs only TARGET_MIN_ROOM', () => {
  const d = decide({ enabled: true, active: 'A', saved: ['A', 'B'], activeUsage: u(w(OUT_AT, 2 * H), w(40, 4 * DAY)),
    usage: new Map([['B', room(25, 25)]]), limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW })
  assert.deepEqual(sw(d), ['switch', 'B', 'five_hour'])
})

test('entering the pool when everything is out is unchanged', () => {
  const d = decide({ enabled: true, active: 'A', saved: ['A', 'B'], activeUsage: u(w(OUT_AT, 2 * H), w(40, 4 * DAY)),
    usage: new Map([['B', room(0, 0)]]), limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW })
  assert.deepEqual([d.action, d.to, d.pool, d.note], ['switch', 'pool', true, POOL_NOTE])
})

test('company seat leaving the pool needs POOL_LEAVE_MIN_ROOM below COMPANY_OUT_AT', () => {
  const co = { saved: ['C'], company: new Set(['C']) }
  // used 50 / 50: 40 below the 90 % company bar -> leaves; used 55 on the week: only 35 below -> stays.
  assert.equal(COMPANY_OUT_AT, 90)
  assert.deepEqual(sw(decide(onPool([['C', cu(w(50), w(50))]], co))), ['switch', 'C', 'off_pool'])
  assert.equal(decide(onPool([['C', cu(w(50), w(55))]], co)).action, 'none')
  assert.equal(decide(onPool([['C', cu(w(55), w(50))]], co)).action, 'none')
  // A seat that is usable (25 % / 10 % margins) but not by the new bar stays on the pool.
  assert.equal(decide(onPool([['C', cu(w(70), w(70))]], co)).action, 'none')
})
