// Anthropic can refuse the usage checks of the account in use for hours. Its last good reading is then moved on at the pace it was used
// at, also after a restart, so that the fleet leaves it before its agents are cut off (held-reading.mjs). All numbers are made up.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccounts, NO_LIMIT } from '../server/accounts.mjs'
import { createSampler, extrapolate, OUT_AT } from '../server/autoswitch.mjs'
import { cantRead, fullIn, heldOver, HELD_GAP_MS, holdOn, paceNow } from '../server/held-reading.mjs'
import { at, fleet, moves, play, refusals, sane, say, where } from './right-fleet.mjs'
import { DAY, H, MIN, NOW } from './pause-world.mjs'

process.env.AGENTVILLE_TEST = '1'
const LIMITED = 'Anthropic is rate-limiting usage checks'

/**
 * The simulated fleet, with a reader that forgets in a restart as accounts.mjs's does: what it held over until then is only an error
 * afterwards, and with `w.dead` one that also says that the login is dead. `noFive`: the accounts that have no 5-hour window (all they use counts for the week). `resets`: account -> its free resets.
 */
function world(t, { noFive = [], resets = {}, ...o }) {
  const w = fleet(t, o)
  let started = -Infinity
  const wrap = () => {
    const s = w.account.accounts, { usage, activeUsage, cachedUsage, readingFor } = s
    const see = (u) => (u?.stale && u.asOf < started ? { id: u.id, saved: u.saved, orgKind: u.orgKind, fiveHour: null, weekly: null, error: LIMITED, rateLimited: true, ...(w.dead && { loginExpired: true }) } : noFive.includes(u?.id) && u.fiveHour ? { ...u, fiveHour: NO_LIMIT } : u)
    s.usage = async (...a) => ({ accounts: (await usage(...a)).accounts.map((u) => ({ ...see(u), ...(resets[u.id] && { resets: resets[u.id] }) })) })
    s.activeUsage = async () => see(await activeUsage())
    s.cachedUsage = () => new Map([...cachedUsage()].map(([id, u]) => [id, see({ ...u, id })]))
    s.readingFor = async (id) => see({ ...await readingFor(id), id })
  }
  const start = w.start
  w.start = () => { start(); started = w.t; wrap() }
  wrap()
  w.go = (minutes, until = () => false) => play(w, minutes, () => { for (const id of noFive) w.accounts[id].five = 0; return until() })
  w.restart = async () => { w.stop(); await w.go(1); w.start() }
  w.note = () => JSON.parse(fs.readFileSync(path.join(w.dataDir, 'autoswitch.json'), 'utf8')).good
  return w
}
/** Half an hour of work on A, then its usage can't be read any more. */
const refused = async (w, minutes = 30) => { await w.go(minutes); w.unread('A'); return w }
/** The fleet left A once, before any agent was refused there, and never came back. */
function leftOnce(w, to) {
  assert.deepEqual(where(w), [to], say(w))
  assert.equal(refusals(w).length, 0, say(w))
  assert.ok(Math.max(moves(w)[0].left, moves(w)[0].leftWeek) < 100, say(w))
  sane(w)
}
const SLOW = { A: 0.4, B: 0.1, C: 0.1 }
const slow = (t, o = {}) => world(t, { price: 0, accounts: { A: at(20, 10), B: at(0, 30), C: at(0, 40) }, pace: SLOW, ...o })
/** No 5-hour window: 0.4 % of the week a minute. */
const weekly = (t, o = {}) => world(t, { price: 0, noFive: ['A', 'B', 'C'], accounts: { A: at(0, 40), B: at(0, 5), C: at(0, 10) }, pace: { A: 4, B: 0.1, C: 0.1 }, ...o })

// ---- the scenes ----
test('unreadable for two hours: the fleet still leaves the account before it is full', async (t) => {
  const w = await refused(slow(t))
  await w.go(200)
  leftOnce(w, 'B')
})

test('the same with a restart in between', async (t) => {
  const w = await refused(slow(t))
  await w.go(40)
  await w.restart()
  await w.go(160)
  leftOnce(w, 'B')
})

test('a restart at the very moment, and another one later: the time in between counts', async (t) => {
  const w = await refused(slow(t))
  await w.restart()
  await w.go(60)
  await w.restart()
  await w.go(140)
  leftOnce(w, 'B')
})

test('an account without a 5-hour window: its week is moved on at its own pace', async (t) => {
  const w = await refused(weekly(t))
  await w.go(220)
  leftOnce(w, 'B')
})

test('the same with a restart in between', async (t) => {
  const w = await refused(weekly(t))
  await w.go(60)
  await w.restart()
  await w.go(160)
  leftOnce(w, 'B')
})

test('it stays unreadable for many hours more: the fleet goes to another account than that one', async (t) => {
  const w = await refused(weekly(t, { pace: { A: 4, B: 4, C: 0.1 } }))
  await w.go(60)
  await w.restart()
  await w.go(60)
  await w.restart()
  await w.go(8 * 60, () => w.switches.length > 1)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.equal(refusals(w).length, 0, say(w))
  sane(w)
})

test('a guess alone never says that the account is out: with nowhere to go the fleet stays, and no pool or pause comes of it', async (t) => {
  for (const lowPriority of [false, true]) {
    const w = world(t, { pool: 'up', accounts: { A: { ...at(50, 10), lowPriority }, B: at(0, 100), C: at(0, 100) }, pace: { A: lowPriority ? 0.7 : 2, B: 1, C: 1 }, price: 0 })
    await refused(w, 12)
    w.accounts.A.five = 0 // much less was used than it seems
    await w.go(lowPriority ? 60 : 25)
    assert.deepEqual([where(w), w.notices.length, refusals(w).length, w.pause.holding()], [[], 0, 0, false], say(w))
  }
})

test('with nowhere to go and the account really full, the first refusal says so, as ever', async (t) => {
  const w = await refused(world(t, { pool: 'up', accounts: { A: at(50, 10), B: at(0, 100), C: at(0, 100) }, pace: { A: 2, B: 1, C: 1 }, price: 0 }), 12)
  await w.go(25)
  assert.deepEqual(where(w), ['pool'], say(w))
  assert.ok(refusals(w, 'A').length > 0, say(w))
})

test('the 5-hour window is reset while nobody can read it: it counts from there', async (t) => {
  const w = await refused(slow(t, { accounts: { A: at(20, 10, { fiveIn: 100 * MIN }), B: at(0, 30), C: at(0, 40) } }))
  await w.go(40)
  await w.restart()
  await w.go(150)
  assert.deepEqual(where(w), [], say(w)) // about 50 % of the new window
  await w.go(120)
  leftOnce(w, 'B')
})

test('the account changed while the server was away: nothing of the one before counts', async (t) => {
  const w = await refused(slow(t))
  await w.go(60)
  assert.equal(w.note().id, 'A')
  await w.switchTo('B')
  w.unread('B')
  await w.restart()
  await w.go(30)
  assert.equal(w.sampler.reading().error, LIMITED)
  await w.switchTo('A') // another stay there
  await w.go(5)
  assert.equal(w.sampler.reading().error, LIMITED)
  assert.deepEqual(where(w), ['B', 'A'], say(w))
})

test('a file that can\'t be read: as with no earlier reading, and the server goes on', async (t) => {
  const w = await refused(slow(t))
  await w.go(10)
  w.stop()
  fs.writeFileSync(path.join(w.dataDir, 'autoswitch.json'), '{"good":')
  w.start()
  await w.go(10)
  assert.equal(w.sampler.reading().error, LIMITED)
  w.readable('A')
  await w.go(10)
  assert.equal(w.note().id, 'A')
  assert.deepEqual(where(w), [], say(w))
})

test('a company seat is never held over', async (t) => {
  const w = slow(t, { accounts: { A: { ...at(20, 10), orgKind: 'company' }, B: at(0, 100), C: at(0, 100) } })
  await w.go(20)
  assert.equal(w.note(), undefined)
})

for (const lag of [0, 5 * MIN]) test(`a free reset refilled it, and its usage can't be read since: what was known from before that counts no more (${lag / MIN})`, async (t) => {
  const grant = { id: 'g1', type: 'full', label: 'full', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: NOW + 5 * DAY, startsAt: null, clears: ['five_hour', 'seven_day'], why: null }
  const w = world(t, { price: 0, accounts: { A: at(80, 10), B: at(100, 10, { fiveIn: 30 * MIN }), C: at(0, 100) }, pace: { A: 2, B: 1, C: 1 }, resets: { A: { atLimit: true, grants: [grant] } },
    freeReset: async (x, id) => { if (!lag) x.unread(id); x.refill(id, { lag }); return { outcome: 'used', message: 'ok' } } })
  await w.go(8)
  assert.ok(w.note().fiveHour.used > 90)
  await w.go(4)
  if (lag) assert.equal(w.note().fiveHour.used, 0, say(w)) // what is read once more after the reset is from before it
  if (lag) w.unread('A')
  await w.go(6)
  assert.deepEqual([w.freeResets.map((r) => r.id), w.note()?.fiveHour.used], [['A'], lag ? 0 : undefined], say(w))
  await w.restart()
  await w.go(25)
  assert.deepEqual(where(w), [], say(w)) // B has been free for a while
})

test('at a fast pace it is left minutes ahead', async (t) => {
  const w = await refused(world(t, { price: 0, accounts: { A: at(20, 10, { fiveIn: 4.9 * H }), B: at(0, 30), C: at(0, 40) }, pace: { A: 4, B: 0.1, C: 0.1 } }), 8)
  await w.go(20)
  leftOnce(w, 'B')
  assert.ok(moves(w)[0].left < 88, say(w))
})

test('the Mac slept for a night: nobody worked, so that time doesn\'t count', async (t) => {
  const w = await refused(weekly(t))
  await w.pass(8 * H)
  await w.go(60)
  assert.deepEqual(where(w), [], say(w))
})

test('the note is written every few minutes, with the pace of this stay alone', async (t) => {
  const w = world(t, { price: 0, accounts: { A: at(20, 10), B: at(0, 30) }, pace: { A: 2, B: 0.01 } })
  const fresh = (id) => { const n = w.note(); assert.equal(n.id, id); assert.ok(w.t - n.at <= 6 * MIN, `${(w.t - n.at) / MIN} minutes old`); return n }
  await w.go(10)
  fresh('A')
  await w.switchTo('B')
  await w.go(8)
  fresh('B')
  await w.switchTo('A')
  await w.go(8)
  assert.ok(Math.abs(fresh('A').perHour - 120) < 10, String(w.note().perHour))
})

// ---- starting again: there it counts as unreadable, as nobody knows whether the reset has come ----
const back = (w) => w.agents.filter((a) => w.t - a.replyAt <= 3 * MIN).length
const FULL = { price: 0, accounts: { A: at(70, 30, { fiveIn: 60 * MIN }), B: at(0, 100), C: at(0, 100) }, pace: { A: 2, B: 1, C: 1 } }
for (const restart of [0, 40, 80]) test(`every account is full, and the usage of this one can't be read: the fleet still starts again after its reset (${restart ? `restart after ${restart} minutes` : 'no restart'})`, async (t) => {
  const w = world(t, FULL)
  await w.go(30)
  assert.ok(w.pause.holding(), say(w))
  w.unread('A')
  await w.go(restart || 40)
  if (restart > 30) await w.restart()
  await w.go(100 - 30 - (restart || 40))
  await w.go(20, () => back(w) === 8)
  assert.equal(back(w), 8, say(w))
  assert.deepEqual(where(w), [], say(w))
})

test('after such a reset it is still left before it is full again', async (t) => {
  const w = world(t, { ...FULL, accounts: { ...FULL.accounts, B: at(100, 45, { fiveIn: 95 * MIN }) } })
  await refused(w, 10) // before it is full, so its pace is known
  await w.go(20)
  assert.ok(w.pause.holding(), say(w))
  await w.go(40)
  assert.equal(back(w), 8, say(w))
  const before = refusals(w).length
  await w.go(45)
  assert.deepEqual([where(w), refusals(w).length - before], [['B'], 0], say(w))
})

test('nobody can say for hours whether its reset has come: it isn\'t counted as full because of that', async (t) => {
  const w = world(t, { ...FULL, accounts: { ...FULL.accounts, B: at(100, 45, { fiveIn: 200 * MIN }) }, pace: { A: 2, B: 1.5, C: 1 } })
  await w.go(40)
  w.unread('A')
  await w.go(5)
  for (const a of w.agents) a.deaf = true // in a long step: they read their messages after it
  await w.go(160)
  for (const a of w.agents) { a.deaf = false; w.message(a) }
  await w.go(95)
  assert.deepEqual([where(w), w.pause.holding(), back(w)], [['B', 'A'], false, 8], say(w))
})

for (const restart of [false, true]) test(`the network cut off every agent, and then the usage can't be read: they go on (${restart ? 'restart' : 'no restart'})`, async (t) => {
  const w = slow(t)
  await w.go(20)
  w.offline = true
  await w.go(12)
  w.offline = false
  w.unread('A')
  if (restart) await w.restart()
  await w.go(20, () => back(w) === 8)
  assert.equal(back(w), 8, say(w))
  assert.deepEqual(where(w), [], say(w))
})

for (const [name, reserve, o] of [
  ['low priority', { lowPriority: true }, { A: at(20, 45), pace: { A: 0.5, B: 0.01 } }],
  ['a weekly reserve', { weeklyReserve: 40 }, { A: at(0, 20), pace: { A: 4, B: 0.01 }, noFive: ['A', 'B'] }],
]) test(`picked by hand, and by that guess its reserve is reached (${name}): the fleet moves to a regular account, but without one it stays`, async (t) => {
  const hand = async (B, minutes, pool = 'up') => {
    const w = world(t, { price: 0, pool, noFive: o.noFive, saved: { A: reserve }, accounts: { A: { ...o.A, ...reserve }, B: at(0, B) }, pace: o.pace })
    await w.switchTo('B')
    await w.switchTo('A')
    await refused(w, 20)
    await w.go(minutes)
    return w
  }
  const w = await hand(15, 150)
  assert.deepEqual([where(w), refusals(w).length], [['B', 'A', 'B'], 0], say(w))
  assert.ok(moves(w)[2].min > 60, say(w))
  for (const pool of ['up', 'none']) {
    const x = await hand(98, 120, pool)
    assert.deepEqual([where(x), x.pause.holding(), refusals(x).length], [['B', 'A'], false, 0], say(x))
  }
})

test('its reserve was reached when it could still be read: that is no guess, and the pause stays', async (t) => {
  const w = world(t, { price: 0, accounts: { A: { ...at(70, 30, { fiveIn: 100 * MIN }), lowPriority: true }, B: at(0, 100) }, pace: { A: 2, B: 1 } })
  await w.go(15)
  assert.ok(w.pause.holding(), say(w))
  w.unread('A')
  await w.go(60)
  assert.deepEqual([w.pause.holding(), (await w.sampler.info()).blocked?.why], [true, 'all accounts low'], say(w))
  assert.ok(w.accounts.A.five < 92, String(w.accounts.A.five))
})

test('the move off a reserve on a guess fails: no pause comes of that either', async (t) => {
  const w = world(t, { price: 0, accounts: { A: { ...at(50, 30), lowPriority: true }, B: at(0, 15) }, pace: { A: 1, B: 0.01 } })
  await w.switchTo('B')
  await w.switchTo('A') // by hand, so that nothing but its reserve moves the fleet
  const tried = []
  w.account.switchTo = async (body) => { tried.push(Math.round(w.accounts.A.five)); throw Object.assign(new Error('The login of that account was refused'), { code: 'login_expired' }) }
  await refused(w, 12)
  const blocked = []
  for (let i = 0; i < 34; i++) { await w.go(1); if (w.pause.holding() || (await w.sampler.info()).blocked) blocked.push(i) }
  assert.ok(tried[0] > 80, String(tried))
  assert.deepEqual([where(w), blocked, refusals(w).length], [['B', 'A'], [], 0], say(w))
})

for (const [name, o] of [['a company seat', { K: { ...at(0, 8), orgKind: 'company' } }], ['the pool', {}]]) test(`the login of the account it would move to is dead: no move to ${name} on a guess either`, async (t) => {
  const w = world(t, { price: 0, pool: o.K ? 'none' : 'up', accounts: { A: { ...at(20, 45), lowPriority: true }, B: at(0, 15), ...o }, pace: { A: 0.5, B: 0.01, K: 0.01 } })
  await w.switchTo('B')
  await w.switchTo('A')
  const go = w.account.switchTo, tried = []
  w.account.switchTo = async (body, ...a) => {
    tried.push(body.to)
    if (body.to === 'B') throw Object.assign(new Error('The login of that account was refused'), { code: 'login_expired' })
    return go(body, ...a)
  }
  await refused(w, 20)
  await w.go(120)
  assert.deepEqual([[...new Set(tried)], where(w), w.pause.holding()], [['B'], ['B', 'A'], false], say(w))
})

test('its login is dead beside that: it is left at once, as ever', async (t) => {
  const w = await refused(slow(t))
  await w.restart()
  w.dead = true
  await w.go(3)
  assert.deepEqual([where(w), moves(w)[0]?.why, refusals(w).length], [['B'], 'login_expired', 0], say(w))
})

test('the pool still spares a reserve while the reading is young', async (t) => {
  const w = world(t, { price: 0, pool: 'up', accounts: { A: { ...at(50, 10), lowPriority: true }, B: at(0, 100) }, pace: { A: 1.5, B: 1 } })
  await refused(w, 12)
  await w.go(20)
  assert.deepEqual([where(w), refusals(w).length], [['pool'], 0], say(w))
})

test('a company seat is not taken because of a guess', async (t) => {
  const w = world(t, { price: 0, accounts: { A: { ...at(50, 10), lowPriority: true }, B: at(0, 100), K: { ...at(0, 5), orgKind: 'company' } }, pace: { A: 1, B: 1, K: 0.01 } })
  await refused(w, 12)
  await w.go(34)
  assert.deepEqual([where(w), w.pause.holding()], [[], false], say(w))
  await w.go(10) // refused
  assert.deepEqual(where(w), ['K'], say(w))
})

test('the first jump on a new account doesn\'t count for the pace', async (t) => {
  const w = world(t, { price: 14, accounts: { A: at(80, 10), B: at(0, 5), C: at(0, 30) }, pace: { A: 2, B: 0.8, C: 0.1 } })
  await w.go(30, () => w.switches.length > 0)
  await w.go(14)
  assert.ok(w.accounts.B.five > 15, String(w.accounts.B.five))
  assert.ok(Math.abs(w.note().perHour - 48) < 8, String(w.note().perHour))
  w.unread('B')
  await w.go(110)
  assert.deepEqual(where(w), ['B', 'C'], say(w))
  assert.ok(moves(w)[1].left > 80 && moves(w)[1].left < 97, say(w))
})

// ---- the parts ----
const good = { id: 'A', since: 5, at: NOW, fiveHour: { used: 40, resetsAt: NOW + H }, weekly: { used: 20, resetsAt: NOW + DAY } }
const unread = { id: 'A', saved: true, orgKind: 'personal', fiveHour: null, weekly: null, error: LIMITED, rateLimited: true }

test('heldOver: only for that stay on that account, a personal one, whose usage checks are refused; not from the future', () => {
  const said = heldOver(unread, good, { since: 5, now: NOW + H })
  assert.deepEqual(said, { id: 'A', saved: true, orgKind: 'personal', fiveHour: good.fiveHour, weekly: good.weekly, stale: true, asOf: NOW, checkedAt: NOW, receivedAt: NOW, note: LIMITED })
  assert.deepEqual(cantRead(said), unread)
  assert.equal(heldOver(said, null, { since: 6, now: NOW }), said, 'the reader knows it itself')
  const none = (u, g = good, o = {}) => assert.equal(heldOver(u, g, { since: 5, now: NOW + H, ...o }), null)
  none(unread, null)
  none(unread, { ...good, id: 'B' })
  none(unread, good, { since: 6 })
  none(unread, good, { now: NOW - MIN }) // the clock was set back
  for (const u of [{ rateLimited: false }, { loginExpired: true }, { orgKind: 'company' }, { orgKind: null }, { saved: false }, { id: null }]) none({ ...unread, ...u }, { ...good, id: 'id' in u ? null : 'A' })
  for (const u of [{ orgKind: 'company' }, { saved: false }]) none({ ...said, ...u })
})

test('holdOn: the time between the ticks; a sleep or a jump of the clock counts as half an hour at most', () => {
  const u = { ...good, stale: true, asOf: NOW }
  let g = good
  const ms = (after) => (g = holdOn(g, u, NOW + after)).held.ms
  assert.deepEqual([ms(MIN), ms(3 * MIN)], [MIN, 3 * MIN])
  assert.equal(ms(9 * H), 3 * MIN + HELD_GAP_MS)
  assert.equal(ms(H), 3 * MIN + HELD_GAP_MS) // set back again
  assert.equal(ms(H + MIN), 4 * MIN + HELD_GAP_MS)
  const newer = holdOn(g, { ...u, asOf: NOW + H, weekly: { used: 25, resetsAt: NOW + DAY } }, NOW + H + MIN)
  assert.deepEqual([newer.held.ms, newer.at, newer.weekly.used, newer.since], [MIN, NOW + H, 25, 5])
})

test('extrapolate: a window reset since counts from its reset, and no higher than it may say', () => {
  const u = { fiveHour: { used: 90, resetsAt: NOW + H }, weekly: { used: 90, resetsAt: NOW + 2 * H } }
  const on = (h, o = {}) => { const e = extrapolate(u, { ageMs: h * H, perHour: 10, weekPerHour: 2, now: NOW + h * H, ...o }); return [e.fiveHour.used, e.fiveHour.resetsAt, e.weekly.used, e.weekly.resetsAt].map((x) => (x > 1000 ? x - NOW : x)) }
  assert.deepEqual(on(0.5), [95, H, 91, 2 * H])
  assert.deepEqual(on(1.5), [5, null, 93, 2 * H])
  assert.deepEqual(on(4), [30, null, 4, null])
  assert.deepEqual(on(7), [10, null, 10, null], 'the 5-hour window after that one')
  assert.deepEqual(on(4, { ageMs: H }), [10, null, 2, null], 'the Mac slept')
  assert.deepEqual(on(0.9, { perHour: 60, weekPerHour: 60, most: { fiveHour: OUT_AT - 1, weekly: 85 } }), [OUT_AT - 1, H, 90, 2 * H], 'never lower than it was read')
})

test('paceNow, fullIn: the week has a pace of its own only without a 5-hour window', () => {
  const line = (from, perMin, resetsAt) => Array.from({ length: 21 }, (_, i) => ({ at: NOW + i * MIN, used: from + i * perMin, resetsAt }))
  const now = NOW + 20 * MIN, week = line(40, 0.2, NOW + 3 * DAY)
  assert.deepEqual(paceNow({ five: null, week, ratio: 0.2, now }), { perHour: 0, ratio: 0, weekPerHour: 12 })
  const p = paceNow({ five: line(20, 0.5, NOW + 4 * H), week, ratio: 0.2, now })
  assert.deepEqual([p.perHour > 20, p.ratio, p.weekPerHour], [true, 0.2, 0])
  assert.deepEqual(paceNow({ five: [], week: [], ratio: 0.2, now }), { perHour: 0, ratio: 0.2, weekPerHour: 0 })
  assert.equal(fullIn({ used: 80, resetsAt: NOW + 3 * H }, 10, NOW), 2 * H)
  for (const [w, pace] of [[{ used: 80, resetsAt: NOW + H }, 10], [{ used: 80, resetsAt: null }, 0], [NO_LIMIT, 10], [null, 10]]) assert.equal(fullIn(w, pace, NOW), null)
})

test('paceNow: without the jump on arriving, and the higher of the recent pace and the average of the stay', () => {
  // `steps`: [minutes, % a minute] one after the other, from the moment the fleet came
  const pace = (...steps) => {
    const five = [{ at: NOW, used: 2, resetsAt: NOW + 5 * H }]
    for (const [minutes, perMin] of steps) for (let i = 0; i < minutes; i++) five.push({ ...five.at(-1), at: five.at(-1).at + MIN, used: five.at(-1).used + perMin })
    return paceNow({ five, week: [], ratio: 0.2, now: five.at(-1).at, since: NOW }).perHour
  }
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1, `${a} instead of ${b}`)
  near(pace([3, 9], [17, 0.2]), 12)
  near(pace([3, 0.2], [10, 2], [10, 0]), 60) // idle just now, but busy in this stay
  const faster = pace([3, 0.2], [10, 0.1], [10, 2])
  assert.ok(faster > 63 + 5, String(faster)) // 63 on average
})

// ---- the real accounts.mjs under the real sampler, with made-up logins and a made-up Anthropic ----
test('the real reader: refused for hours with a restart in between, and still one move in time', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'held-reading-')), claudeHome = path.join(dataDir, 'home')
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  process.env.AGENTVILLE_CLAUDE_HOME = claudeHome
  const uuid = (k) => `${k.repeat(8)}-1111-4111-8111-111111111111`, login = (k) => ({ claudeAiOauth: { accessToken: `made-up-${k}`, refreshToken: `made-up-again-${k}`, expiresAt: NOW + 30 * H, scopes: ['user:inference'] } })
  const org = (k) => ({ uuid: `org-${k}`, organization_type: 'claude_max' })
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify(['a', 'b'].map((k) => ({ id: uuid(k), label: k, email: '', addedAt: 1, accountUuid: uuid(k), orgId: `org-${k}`, orgFrom: 'profile', orgKind: 'personal' }))))
  for (const k of ['a', 'b']) fs.writeFileSync(path.join(dataDir, 'accounts', `${uuid(k)}.json`), JSON.stringify(login(k)))
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - H, action: 'switch', to: uuid('a'), auto: true, restored: false }) + '\n')
  let status = 200
  const reply = (code, body) => ({ status: code, ok: code < 400, headers: { get: () => null }, json: async () => body })
  const week = () => 35 + (Date.now() - NOW) / (2.5 * MIN) // 24 % an hour
  const fetch = async (url, { headers }) => {
    if (!headers.authorization) return reply(401, {}) // whether Anthropic can be reached at all
    const k = headers.authorization.at(-1)
    if (String(url).endsWith('/profile')) return reply(200, { account: { uuid: uuid(k), email: '' }, organization: org(k) })
    return k === 'a' && status !== 200 ? reply(status, {}) : reply(200, { seven_day: { utilization: k === 'a' ? week() : 15, resets_at: new Date(NOW + 5 * DAY).toISOString() } })
  }
  const calls = []
  const start = () => {
    const accounts = createAccounts({ dataDir, claudeHome: () => claudeHome, exclusive: (fn) => fn(), poolState: async () => ({}), store: { read: async () => JSON.stringify(login('a')), write: async () => {} }, fetch })
    const account = { accounts, profile: async () => 'acct', lastChangeAt: async () => NOW - H, isBusy: () => false, poolAvailable: () => true, switchTo: async (body) => { calls.push({ to: body.to, really: week() }); return { restored: false, results: [], verified: true } } }
    return { accounts, sampler: createSampler({ dataDir, account, network: null, agents: async () => [], now: () => Date.now(), sleep: async () => {} }) }
  }
  let s = start()
  const go = async (minutes) => { for (let i = 0; i < minutes && !calls.length; i++) { t.mock.timers.tick(MIN); await s.sampler.sample() } }
  await go(20)
  status = 429
  await go(60)
  assert.deepEqual([s.sampler.reading().stale, s.sampler.reading().error], [true, undefined])
  s = start()
  assert.deepEqual([(await s.accounts.activeUsage()).error, (await s.accounts.activeUsage()).rateLimited], [LIMITED, true]) // asked, then waiting
  await go(60)
  assert.deepEqual([s.sampler.reading().stale, s.sampler.reading().error, calls.length], [true, undefined, 0])
  await go(120)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].to, uuid('b'))
  assert.ok(calls[0].really > 92 && calls[0].really < 98, String(calls[0].really))
  for (status of [401, 403, 500]) { const u = await start().accounts.activeUsage(); assert.ok(u.error); assert.equal(u.rateLimited, undefined, String(status)) }
})
