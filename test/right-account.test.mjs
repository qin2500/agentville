/**
 * Where the fleet goes when it leaves an account, and when. Written from the rules, through the real sampler with fake accounts and a fake clock:
 *   1. An account that the fleet left at X % counts as at least X % until a newer good reading of it or the reset of its window; as full only if a
 *      refusal named its own reset. Also on the way back from the pool, after a switch by hand and after the network rule.
 *   2. The 15-minute pause between moves doesn't hold at 95 % of the 5-hour window, or when that is projected full within 2 minutes.
 *   3. When no account has real room: the one that lasts longest, by the smaller of its 5-hour room and (weekly room - 3) / weekly cost per 5-hour
 *      percent; from 20 on also before the active one is out, if that is for its 5-hour window.
 *   4. A refusal that names the active account's own reset counts at once, also right after a move. One by the account before moves nobody.
 *   5. As ever: auto-switch off moves nothing; one "continue" per stop; the pool only when every account is out; no back and forth (both in sane()).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { H, MIN } from './pause-world.mjs'
import { at, fleet, late, min, moves, play, refusals, refusedBy, sane, say, where, working } from './right-fleet.mjs'

/** Every move went to an account with real room: 20 % of its 5-hour window, whatever its last reading said. */
const roomy = (w) => { for (const m of moves(w)) if (m.to !== 'pool') assert.ok(m.five <= 80 && m.week <= 97, `to ${m.to} at ${m.five} %: ${say(w)}`) }
const smooth = (w) => { assert.deepEqual(refusals(w).length, 0, say(w)); assert.ok(w.gap <= 3, say(w)) }

// ---- 1. what the fleet left ----
/** A window that was opened a few minutes ago: what it has used, it has used at the pace of now. */
const YOUNG = { fiveIn: 4.85 * H }
/** A can't be read from some minute on, and has more of its week left than the others: by its old reading it is the best target. */
const night = (t, o = {}) => fleet(t, { accounts: { A: at(38, 31, YOUNG), B: at(0, 58), C: at(0, 64), D: at(0, 69) }, pace: { A: 4, B: 4, C: 4, D: 4 }, ...o })

test('1: one night: an account that was left nearly full isn\'t gone back to on its old reading, not once and not twice', async (t) => {
  const w = await play(night(t), 7)
  w.unread('A')
  await play(w, 70)
  assert.deepEqual(where(w), ['B', 'C', 'D'], say(w))
  assert.ok(moves(w)[0].left < 95, say(w))
  roomy(w)
  smooth(w)
  sane(w)
})

test('1: the same with nothing better than an account with little of its week: that one, not the one that was left', async (t) => {
  const w = await play(night(t, { accounts: { A: at(38, 31, YOUNG), B: at(0, 58), D: at(0, 88) } }), 7)
  w.unread('A')
  await play(w, 50)
  assert.deepEqual(where(w), ['B', 'D'], say(w))
  smooth(w)
  sane(w)
})

test('1: the server is started again in between: it still knows', async (t) => {
  const w = await play(night(t), 7)
  w.unread('A')
  await play(w, 15)
  assert.deepEqual(where(w), ['B'], say(w))
  w.stop()
  await play(w, 1)
  w.start()
  await play(w, 25)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  sane(w)
})

test('1: left by hand: it counts as what it had used then', async (t) => {
  const w = await play(night(t, { pace: { A: 2, B: 4, C: 4, D: 4 } }), 7)
  w.unread('A')
  await play(w, 18) // it counts as nearly full, and the server itself would leave it soon after
  await w.switchTo('B')
  await play(w, 40)
  assert.deepEqual(where(w).slice(0, 2), ['B', 'C'], say(w))
  assert.equal(refusals(w, 'A').length, 0, say(w))
  sane(w)
})

test('1: left because of the work Wi-Fi: the quarantine account isn\'t gone back to at home while it counts as nearly full, and is once its window has been reset', async (t) => {
  const w = fleet(t, { accounts: { A: at(47, 31, { quarantine: true, fiveIn: 75 * MIN }), B: at(0, 58), C: at(0, 64) }, pace: { A: 3, B: 1, C: 1 }, wifi: true })
  await play(w, 8)
  w.unread('A')
  await play(w, 7)
  w.atWork = true
  await play(w, 20)
  assert.deepEqual(where(w), ['B'], say(w))
  w.atWork = false
  await play(w, 38)
  assert.deepEqual(where(w), ['B'], say(w))
  await play(w, 25)
  assert.deepEqual(where(w), ['B', 'A'], say(w))
  assert.ok(moves(w)[1].min >= 75, say(w))
  sane(w)
})

/** One hour on: the fleet is on A, which nobody can read since minute 3, and moves away. Then B fills up too. */
const leaveFull = async (t, refuse, o = {}) => {
  const w = await play(fleet(t, { accounts: { A: at(38, 31, o.A), B: at(0, 58), C: at(0, 64), D: at(0, 69) }, pace: { A: 2, B: 5, C: 5, D: 5 }, ...o.fleet }), 3)
  w.unread('A')
  await play(w, 8)
  refuse(w)
  await play(w, 3)
  assert.deepEqual(where(w), ['B'], `it leaves A: ${say(w)}`)
  return w
}

test('1: a refusal that named its own reset: it counts as full, whatever was estimated', async (t) => {
  const w = await leaveFull(t, (w) => { w.accounts.A.five = 100 }) // used up elsewhere
  await play(w, 40)
  assert.deepEqual(where(w).slice(0, 3), ['B', 'C', 'D'], say(w))
  sane(w)
})

test('1: a refusal that named no reset: it counts as what it had used, not as full', async (t) => {
  const w = await leaveFull(t, (w) => refusedBy(w, w.agents[2], 'A', null))
  await play(w, 20)
  assert.deepEqual(where(w).slice(0, 2), ['B', 'A'], say(w))
  assert.ok(moves(w)[1].five <= 70, `the scene shows nothing: ${say(w)}`)
  sane(w)
})

test('1: the week was refused: the reset of the 5-hour window doesn\'t bring the account back', async (t) => {
  const w = await leaveFull(t, (w) => { w.accounts.A.week = 100 }, { A: { fiveIn: 25 * MIN } })
  await play(w, 45)
  assert.ok(min(w.t) > 30 && where(w).length >= 3, `the scene shows nothing: ${say(w)}`)
  assert.ok(!where(w).includes('A'), say(w))
  sane(w)
})

test('1: only until the reset of its window: then it is the best target again, without a new reading', async (t) => {
  const w = await play(night(t, { accounts: { A: at(38, 31, { fiveIn: 48 * MIN }), B: at(0, 58), C: at(0, 64), D: at(0, 69) } }), 7)
  w.unread('A')
  await play(w, 60)
  assert.deepEqual(where(w), ['B', 'C', 'A'], say(w))
  assert.ok(moves(w)[2].min >= 48, say(w))
  roomy(w)
  sane(w)
})

test('1: a newer good reading wins at once: the user resets the account that is remembered as full', async (t) => {
  const w = await leaveFull(t, (w) => { w.accounts.A.five = 100 })
  w.refill('A')
  w.readable('A')
  await play(w, 20)
  assert.deepEqual(where(w).slice(0, 2), ['B', 'A'], say(w))
  roomy(w)
  sane(w)
})

test('1: the user resets it, but it still can\'t be read: it counts as full until it can', async (t) => {
  const w = await leaveFull(t, (w) => { w.accounts.A.five = 100 })
  w.refill('A')
  await play(w, 20)
  assert.deepEqual(where(w).slice(0, 2), ['B', 'C'], say(w))
  w.readable('A')
  await play(w, 20)
  assert.deepEqual(where(w).slice(0, 3), ['B', 'C', 'A'], say(w))
  sane(w)
})

/** Every other account is used up, and the pool works. */
const poolNight = (t, o = {}) => fleet(t, { accounts: { A: at(30, 35, { fiveIn: 95 * MIN }), B: at(100, 40), C: at(100, 52) }, pace: { A: 4 }, pool: 'up', ...o })

test('1: back from the pool: not to the account that was left as full, until its window has been reset', async (t) => {
  const w = await play(poolNight(t), 6)
  w.unread('A')
  await play(w, 84)
  assert.deepEqual(where(w), ['pool'], say(w))
  await play(w, 10)
  assert.deepEqual(where(w), ['pool', 'A'], say(w))
  assert.ok(moves(w)[1].min >= 95 && working(w), say(w))
  sane(w)
})

test('1: back from the pool: nor to one that was left by hand at a level with too little room', async (t) => {
  const w = await play(poolNight(t), 7)
  w.unread('A')
  await play(w, 4)
  await w.switchTo('pool')
  await play(w, 40)
  assert.deepEqual(where(w), ['pool'], say(w))
  sane(w)
})

test('1: back from the pool: at once when the user resets the account that is remembered as full', async (t) => {
  const w = await play(poolNight(t), 6)
  w.unread('A')
  await play(w, 29)
  w.refill('A')
  w.readable('A')
  await play(w, 3)
  assert.deepEqual(where(w).at(-1), 'A', say(w))
  assert.ok(moves(w).at(-1).five === 0 && moves(w).at(-1).min >= 35, say(w))
  sane(w)
})

// ---- 2. the pause between moves ----
for (const [pace, five, price] of [[5, 27, 13], [6, 18, 14], [7, 9, 11], [8, 3, 12]]) test(`2: an account that fills ${pace} % a minute after the move: the fleet is gone before it is full, also within 15 minutes`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(64, 41, YOUNG), B: at(five, 33, { fiveIn: 4.97 * H }), C: at(0, 62) }, pace: { A: 4, B: pace, C: 1 }, price }), 35)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  const [a, b] = moves(w)
  assert.ok(b.min - a.min < 15, `the scene shows nothing: ${say(w)}`)
  assert.ok(b.left < 100, say(w))
  smooth(w)
  sane(w)
})

test('2: and at 95 %, however slowly it goes on', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(64, 41, YOUNG), B: at(79, 33, { fiveIn: 1.5 * H }), C: at(0, 62) }, pace: { A: 4, B: 1, C: 1 } }), 30)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  const [a, b] = moves(w)
  assert.ok(b.min - a.min < 15, `the scene shows nothing: ${say(w)}`)
  assert.ok(b.left >= 95 && b.left < 97, say(w))
  smooth(w)
  sane(w)
})

test('2: the pause still holds while it lasts for 2 minutes more and is below 95 %', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(64, 41, YOUNG), B: at(64, 33, { fiveIn: 4.47 * H }), C: at(0, 62) }, pace: { A: 4, B: 2, C: 1 }, price: 0 }), 35)
  const [a, b] = moves(w)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.ok(b.min - a.min >= 15, say(w))
  smooth(w)
  sane(w)
})

test('2: nor does the week end it: 95 % of the week can wait', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(64, 41, YOUNG), B: at(8, 78), C: at(0, 62) }, pace: { A: 4, B: 3, C: 1 }, price: 0 }), 8)
  assert.deepEqual(where(w), ['C'], say(w)) // the most of its week
  w.accounts.C.week = 95.5
  await play(w, 10)
  assert.deepEqual(where(w), ['C'], say(w))
  await play(w, 8)
  assert.deepEqual(where(w), ['C', 'B'], say(w))
  sane(w)
})

test('2: an account picked by hand stays until it is really out', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(35, 71), B: at(52, 33), C: at(0, 62) }, pace: { A: 2, B: 3, C: 1 } }), 2)
  await w.switchTo('B')
  await play(w, 25)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.ok(moves(w)[1].left >= 99, say(w))
  sane(w)
})

// ---- 3. the last resort ----
test('3: accounts with little of their 5-hour window against accounts with little of their week: the one that lasts is taken, before the active one is full', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(61, 36), B: at(83, 69), C: at(92, 61), D: at(0, 85), E: at(0, 93) } }), 25)
  assert.deepEqual(where(w), ['D'], say(w))
  assert.ok(moves(w)[0].left < 99, say(w))
  smooth(w)
  await play(w, 25)
  assert.deepEqual(where(w).slice(0, 2), ['D', 'E'], say(w))
  assert.equal(refusals(w, 'B').length + refusals(w, 'C').length, 0, say(w))
  sane(w)
})

test('3: what counts is the smaller of the two rooms', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(61, 36), B: at(86, 22), C: at(74, 82), D: at(0, 96.5) } }), 25)
  assert.deepEqual(where(w).slice(0, 1), ['C'], say(w))
  assert.ok(moves(w)[0].left < 99, say(w))
  sane(w)
})

test('3: one that wouldn\'t last is left alone until the active account is really out, and then the longest comes first', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(61, 36), B: at(89.5, 22), C: at(83, 47) } }), 18)
  assert.deepEqual(where(w).slice(0, 1), ['C'], say(w))
  assert.ok(moves(w)[0].left >= 99, say(w))
  sane(w)
})

test('3: not because of the week: with 95 % of it used the fleet stays until it is really out', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(12, 93.5), B: at(88, 22), D: at(0, 86) } }), 40)
  assert.deepEqual(where(w).slice(0, 1), ['D'], say(w))
  assert.ok(moves(w)[0].leftWeek >= 99, say(w))
  sane(w)
})

test('3: a low-priority account isn\'t taken early for it', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(61, 36), B: at(88, 22), L: at(0, 83, { lowPriority: true }) } }), 20)
  assert.ok(moves(w)[0] && moves(w)[0].left >= 99, say(w))
  sane(w)
})

test('3: an account at its weekly reserve is never taken', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(61, 36), R: at(0, 83), E: at(0, 91) }, saved: { R: { weeklyReserve: 15 } } }), 60)
  assert.deepEqual(where(w), ['E'], say(w))
  sane(w)
})

test('3: a company seat comes after every personal account, and the pool after that', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(74, 36), D: at(0, 95.4), S: at(35, 20, { orgKind: 'company' }) }, pace: { A: 3, D: 4, S: 4 }, pool: 'up' }), 45)
  assert.deepEqual(where(w), ['D', 'S', 'pool'], say(w))
  assert.ok(moves(w)[0].left >= 99 || moves(w)[0].five === 0, say(w))
  sane(w)
})

// ---- 4. whose refusal it is ----
for (const [what, full] of [['5-hour window', { five: 100 }], ['week', { week: 100 }]]) test(`4: the new account's ${what} is full, although nothing showed it: its own refusals move the fleet on at once`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(74, 36), B: { ...at(24, 27, { fiveIn: 3 * H }), ...full }, C: at(0, 61) } }), 1)
  w.unread('B', { five: 24, week: 27, ago: 35 })
  await play(w, 14)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.ok(refusals(w, 'B').length, `the scene shows nothing: ${say(w)}`)
  assert.ok(moves(w)[1].min - min(refusals(w, 'B')[0].at) <= 2 && working(w), say(w))
  sane(w)
})

test('4: also right after the user has picked it by hand', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(31, 71), B: at(100, 27, { fiveIn: 3 * H }), C: at(0, 61) } }), 3)
  w.unread('B', { five: 24, week: 27, ago: 35 })
  await w.switchTo('B')
  await play(w, 5)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.ok(working(w), say(w))
  sane(w)
})

for (const [when, ms] of [['20 seconds', 20e3], ['4 minutes', 4 * MIN], ['9 minutes', 9 * MIN]]) test(`4: a refusal by the account before, ${when} after the move: it moves nobody, and those jobs go on`, async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(74, 36, { fiveIn: 2 * H }), B: at(5, 27, { fiveIn: 4 * H }), C: at(0, 61) }, pace: { A: 3, B: 1, C: 1 } }), 1)
  late(w, ms, ['j2', 'j5'])
  await play(w, 40)
  assert.ok(refusals(w, 'A').length >= 2, `the scene shows nothing: ${say(w)}`)
  assert.deepEqual(where(w), ['B'], say(w))
  assert.ok(working(w), say(w))
  sane(w)
})

test('4: both accounts have the same reset, so nobody can say whose refusal it is: the 10 minutes count as ever', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(74, 36, { fiveIn: 3 * H }), B: at(100, 27, { fiveIn: 3 * H }), C: at(0, 61) } }), 1)
  w.unread('B', { five: 24, week: 27, ago: 35 })
  await play(w, 25)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  const wait = moves(w)[1].min - moves(w)[0].min
  assert.ok(wait >= 10 && wait <= 13, say(w))
  sane(w)
})

test('4: the account before is the one the user left by hand, not the one of the last automatic move', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(74, 36, { fiveIn: 2 * H }), B: at(5, 27, { fiveIn: 4 * H }), C: at(0, 61, { fiveIn: 4 * H }), D: at(0, 66) }, pace: { A: 3, B: 1, C: 1 } }), 8)
  assert.deepEqual(where(w), ['B'], say(w))
  late(w, 4 * MIN, ['j2', 'j5'])
  await w.switchTo('C')
  await play(w, 25)
  assert.equal(refusals(w, 'B').length, 2, `the scene shows nothing: ${say(w)}`)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.ok(working(w), say(w))
  sane(w)
})

// ---- 5. as ever ----
const OFF = {
  'an account that fills up fast': { accounts: { A: at(70, 41), B: at(0, 33), C: at(0, 62) }, pace: { A: 7 } },
  'a last resort that would last': { accounts: { A: at(80, 36), B: at(86, 22), D: at(0, 88) } },
  'the pool': { accounts: { A: at(80, 36), B: at(100, 22) }, pool: 'up' },
}
for (const [what, o] of Object.entries(OFF)) test(`5: auto-switch is off: nothing moves (${what})`, async (t) => {
  const w = await play(fleet(t, { ...o, auto: false }), 40)
  assert.ok(refusals(w, 'A').length, `the scene shows nothing: ${say(w)}`)
  assert.deepEqual(where(w), [], say(w))
  sane(w)
})

test('5: auto-switch is off: nothing moves (the user picks an account that is full)', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(31, 71), B: at(100, 27, { fiveIn: 3 * H }), C: at(0, 61) }, auto: false }), 3)
  await w.switchTo('B')
  await play(w, 20)
  assert.ok(refusals(w, 'B').length, `the scene shows nothing: ${say(w)}`)
  assert.deepEqual(where(w), ['B'], say(w))
  sane(w)
})

test('5: two accounts that fill up in turn: no back and forth between them', async (t) => {
  const w = await play(fleet(t, { accounts: { A: at(72, 31), B: at(68, 35) }, pace: { A: 6, B: 6 } }), 90)
  assert.ok(where(w).length <= 1, say(w))
  sane(w)
})
