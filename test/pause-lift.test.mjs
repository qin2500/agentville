// Every account out, then the active one is reset: the pause must lift (the 2026-12-23 stall). See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { limitOver, roomNow } from '../server/autoswitch.mjs'
import { PAUSE_TEXT, STAGGER_MS } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H, DAY, SESSION, WEEKLY } from './pause-world.mjs'

const LIMIT = "You've hit your limit"
/** Run `fn(world)` and always remove its folder. */
const scene = (name, opts, fn) => test(name, async () => { const w = createWorld(opts); try { await fn(w) } finally { w.done() } })
/** The pause is lifted, and every agent works after exactly one "continue" each. */
const lifted = (w, continues = 1) => {
  assert.equal(w.state(), 'running', 'the pause lifted')
  assert.ok(w.agents.every((a) => a.bucket === 'building'), 'every agent works again')
  for (const a of w.agents) assert.equal(w.continues(a.jobId).length, continues, `"continue" for ${a.jobId}`)
}
const targets = (w) => w.switches.map((s) => s.to)

for (const text of [SESSION, LIMIT]) {
  scene(`the active account resets first, with an agent stopped on it ("${text}"): the pause lifts at that reset`, {
    accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct() }, stopped: ['j1'], text }, async (w) => {
    await w.run(30 * MIN)
    assert.equal(w.state(), 'paused')
    assert.equal(w.sent.filter((m) => m.text === PAUSE_TEXT).length, 2)
    await w.run(15 * MIN)
    lifted(w)
    assert.deepEqual(w.switches, [])
    assert.equal(w.continues('j2')[0].at - w.continues('j1')[0].at, STAGGER_MS, 'staggered')
    await w.run(3 * H)
    lifted(w)
  })
}

scene('the only account resets: the pause lifts', { accounts: { A: acct({ fiveIn: 40 * MIN }) } }, async (w) => {
  await w.run(45 * MIN)
  lifted(w)
})

scene('a weekly reset on the active account lifts the pause', { accounts: { A: acct({ five: 60, week: 100, weekIn: 9 * H }), B: acct({ week: 100 }) }, text: WEEKLY }, async (w) => {
  await w.run(8 * H)
  assert.equal(w.state(), 'paused')
  await w.run(70 * MIN)
  lifted(w)
})

for (const text of [WEEKLY, LIMIT]) {
  scene(`a 5-hour reset says nothing about a weekly stop, though the week reads 98% ("${text}")`, {
    accounts: { A: acct({ five: 60, fiveIn: 40 * MIN, week: 98, weekIn: 9 * H, limitAt: 98 }), B: acct({ week: 100 }) }, text }, async (w) => {
    await w.run(8 * H)
    assert.equal(w.state(), 'paused')
    assert.equal(w.continues('j1').length, 0, 'nothing sent before the week resets')
    await w.run(70 * MIN)
    lifted(w)
  })
}

scene('a job that keeps stopping on a week with a little room left: at most one "continue" per 5-hour window', {
  accounts: { A: acct({ five: 60, fiveIn: 40 * MIN, week: 96, weekIn: 2 * DAY, limitAt: 96 }), B: acct({ week: 100 }) }, text: LIMIT }, async (w) => {
  for (const a of w.agents) a.limitText = LIMIT
  const request = w.request
  w.request = (...args) => { const [a] = args, ok = request(...args); if (a.limitText) a.limitText = LIMIT; return ok } // the harness never names the window
  await w.run(10 * H)
  assert.ok(w.continues('j1').length <= 2, `${w.continues('j1').length} in 10 hours`)
})

scene('another account comes back first: switched to it, no waiting for the active one', { accounts: { A: acct(), B: acct({ fiveIn: 30 * MIN }) } }, async (w) => {
  await w.run(40 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w)
})

scene('a server restart during the pause, the reset passing while it was down', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct() }, text: LIMIT }, async (w) => {
  await w.run(10 * MIN)
  assert.equal(w.state(), 'paused')
  w.t += 45 * MIN
  w.start()
  assert.equal(w.state(), 'paused', 'kept over the restart')
  await w.run(3 * MIN)
  lifted(w)
})

scene('updated to this version while already stuck: nothing recorded about the outage, still lifted', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct() } }, async (w) => {
  await w.run(20 * MIN)
  const file = path.join(w.dataDir, 'autoswitch.json')
  const { outRead, resetSeen, ...old } = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.ok(old.stuck && outRead && !resetSeen)
  fs.writeFileSync(file, JSON.stringify(old))
  w.t = NOW + 60 * MIN
  w.start()
  await w.run(3 * MIN)
  lifted(w)
})

scene('the network is down over the reset: the pause lifts once it is back', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct() } }, async (w) => {
  await w.run(20 * MIN)
  w.offline = true
  await w.run(2 * H)
  assert.equal(w.state(), 'paused')
  w.offline = false
  await w.run(3 * MIN)
  lifted(w)
})

scene('only a company seat, out, then reset: the pause lifts and the seat is used', { accounts: { C: acct({ orgKind: 'team', five: 95, fiveIn: 40 * MIN }) }, active: 'C' }, async (w) => {
  await w.run(30 * MIN)
  assert.equal(w.state(), 'paused')
  await w.run(20 * MIN)
  lifted(w)
})

scene('a company seat comes back before any personal account: used', { accounts: { A: acct(), C: acct({ orgKind: 'team', five: 95, fiveIn: 40 * MIN }) } }, async (w) => {
  await w.run(50 * MIN)
  assert.deepEqual(targets(w), ['C'])
  lifted(w)
})

scene('off a company seat, parked on an account that is out: the pause lifts when it resets', { accounts: { A: acct({ fiveIn: 40 * MIN }), C: acct({ orgKind: 'team', five: 95 }) }, active: 'C', stopped: [] }, async (w) => {
  await w.run(5 * MIN)
  assert.deepEqual(targets(w), ['A'])
  Object.assign(w.agents[0], { bucket: 'stalled', limitStopAt: w.t, limitText: SESSION }) // it tried again on the parked account
  await w.run(45 * MIN)
  lifted(w)
})

scene('the active login is dead and signed in again during the pause', { accounts: { A: acct({ five: 10, dead: true }), B: acct() }, stopped: [] }, async (w) => {
  Object.assign(w.agents[0], { bucket: 'stalled', authStopAt: NOW - 2 * MIN })
  await w.run(20 * MIN)
  assert.equal(w.state(), 'paused')
  w.accounts.A.dead = false
  await w.run(5 * MIN)
  lifted(w)
})

scene('an idle dead login signed in again during the pause: switched to it', { accounts: { A: acct(), B: acct({ five: 10, dead: true }) } }, async (w) => {
  await w.run(20 * MIN)
  assert.equal(w.state(), 'paused')
  w.accounts.B.dead = false
  await w.run(5 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w)
})

const grant = { atLimit: true, grants: [{ id: 'g1', type: 'full', label: 'full', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: NOW + 5 * DAY, startsAt: null, clears: ['five_hour', 'seven_day'], why: '' }] }
const refill = (o) => async (w, id) => { Object.assign(w.accounts[id], o, { resets: null }); return { outcome: 'used', message: '' } }
scene('a free reset used on the active account counts as a reset', { accounts: { A: acct({ resets: grant }), B: acct() }, freeReset: refill({ five: 0, week: 0 }) }, async (w) => {
  await w.run(5 * MIN)
  assert.equal(w.accounts.A.resets, null, 'the reset was used')
  lifted(w)
})

scene('auto-switch off: never a switch, whoever comes back', { accounts: { A: acct(), B: acct({ fiveIn: 30 * MIN }) }, pool: 'up', auto: false }, async (w) => {
  await w.run(3 * H)
  assert.deepEqual(w.switches, [])
})

scene('a new limit stop after the reset still counts', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct() } }, async (w) => {
  await w.run(45 * MIN)
  lifted(w)
  Object.assign(w.accounts.A, { five: 97, limitAt: 97, fiveAt: w.t + 5 * H }) // the harness says out before the reading does
  Object.assign(w.agents[0], { bucket: 'stalled', limitStopAt: w.t, limitText: SESSION })
  await w.run(5 * MIN)
  assert.equal(w.state(), 'paused')
})

scene('a failed read changes nothing about an old stop', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct() } }, async (w) => {
  await w.run(39 * MIN)
  w.offline = true
  await w.run(6 * H)
  assert.ok((await w.sampler.info()).blocked, 'still blocked: a failed read is no evidence of a reset')
  assert.equal(w.continues('j1').length, 0)
})

// Replies with a part missing: neither says that a window was reset.
for (const [what, opts, odd] of [
  ['usage without a reset time', { accounts: { A: acct({ five: 60, week: 98, weekIn: 9 * H, limitAt: 98 }), B: acct({ week: 100 }) }, text: WEEKLY },
    (u) => ({ ...u, weekly: { used: 98, resetsAt: null } })],
  ['no 5-hour window at all', { accounts: { A: acct({ five: 97, limitAt: 97 }), B: acct() }, text: SESSION },
    (u) => ({ ...u, fiveHour: { used: 0, resetsAt: null, none: true } })],
]) {
  scene(`a reply with ${what} is not a reset: no "continue"`, opts, async (w) => {
    await w.run(5 * MIN)
    const real = w.windows
    w.windows = (id) => (id === 'A' ? odd(real(id)) : real(id))
    await w.run(3 * MIN)
    w.windows = real
    await w.run(H)
    assert.equal(w.state(), 'paused')
    for (const a of w.agents) assert.equal(w.continues(a.jobId).length, 0)
  })
}

test('limitOver: only a reset of the window that stopped the job', () => {
  const u = (five, weekly) => ({ fiveHour: five, weekly, receivedAt: NOW })
  const five = { used: 60, resetsAt: NOW + H }, week = { used: 40, resetsAt: NOW + 4 * DAY }
  const newFive = { used: 5, resetsAt: NOW + 5 * H - MIN }, newWeek = { used: 1, resetsAt: NOW + 7 * DAY - MIN }, none = { used: 0, resetsAt: null }
  const over = (reading, text, { ago = 30 * MIN, seen = {} } = {}) => limitOver({ limitStopAt: NOW - ago, limitText: text }, reading, seen, NOW)
  assert.equal(over(u(five, week), SESSION), false, 'the same windows')
  assert.equal(over(u(newFive, week), SESSION), true, 'a new 5-hour window')
  assert.equal(over(u(none, week), SESSION), true, 'no 5-hour window open: the one that stopped it ended')
  assert.equal(over(u(none, week), SESSION, { ago: -MIN }), false, 'the reading is older than the stop')
  assert.equal(over(u(newFive, week), WEEKLY), false, 'a weekly stop')
  assert.equal(over(u(five, newWeek), WEEKLY), true)
  assert.equal(over(u(five, newWeek), SESSION), false, 'a weekly reset leaves a 5-hour stop')
  assert.equal(over(u(five, newWeek), "You've hit your Opus weekly limit"), true, "a model's weekly limit goes with the week")
  assert.equal(over(u(five, week), WEEKLY, { seen: { weekly: NOW - MIN } }), true, 'usage seen dropping since')
  assert.equal(over(u(five, week), WEEKLY, { seen: { fiveHour: NOW - MIN } }), false)
  assert.equal(over(u(five, week), SESSION, { ago: 5 * H }), true, 'no 5-hour window lasts longer')
  // No window named: any reset, and room in both.
  assert.equal(over(u(newFive, week), LIMIT), true)
  assert.equal(over(u(newFive, { used: 98, resetsAt: NOW + DAY }), LIMIT), false)
  assert.equal(over(u(none, week), LIMIT), false, 'no window open proves nothing when the week may have stopped it')
  assert.equal(over(u(five, week), LIMIT), false)
})

test('roomNow: a readable account with room, or the pool', () => {
  const reading = { at: NOW, fiveHour: { used: 10 }, weekly: { used: 10 } }
  const room = (o, profile = 'personal') => roomNow({ profile, reading: o && { ...reading, ...o }, changedAt: NOW - MIN })
  assert.equal(room({}), true)
  assert.equal(room(null, 'pool'), true)
  for (const bad of [null, { at: NOW - 2 * MIN }, { error: 'x' }, { stale: true }, { held: true }, { companyBlock: 'x' }, { fiveHour: { used: 99 } }, { weekly: { used: 100 } }]) assert.equal(room(bad), false, JSON.stringify(bad))
})
