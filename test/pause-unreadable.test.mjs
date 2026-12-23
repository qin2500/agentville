// Outages where the active account can't be read, and a pool that is out: a pause must lift, but a network failure
// alone must never move the fleet, reach the pool or call a login dead. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, limitModel, roomNow, POOL_STOP_MS } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H, DAY, SESSION, WEEKLY } from './pause-world.mjs'

const scene = (name, opts, fn) => test(name, async () => { const w = createWorld(opts); try { await fn(w) } finally { w.done() } })
const lifted = (w, continues = 1) => {
  assert.equal(w.state(), 'running', 'the pause lifted')
  assert.ok(w.agents.every((a) => a.bucket === 'building'), 'every agent works again')
  for (const a of w.agents) assert.equal(w.continues(a.jobId).length, continues, `"continue" for ${a.jobId}`)
}
const targets = (w) => w.switches.map((s) => s.to)
/** Every agent makes a request now (the user, a timer): what it stopped on decides what happens. */
const poke = (w) => { for (const a of w.agents) w.request(a) }

// ---- the active token expires while everyone is paused: nobody runs Claude Code, so nobody renews it ----

scene('the active token expires during the pause: it still lifts at the reset', { accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H }), B: acct({ fiveIn: 5 * H }) } }, async (w) => {
  await w.run(110 * MIN)
  assert.equal(w.state(), 'paused')
  assert.equal(w.pause.info().until, NOW + 2 * H, 'still waiting for its own reset, not the later one')
  await w.run(20 * MIN)
  lifted(w)
  assert.deepEqual(w.switches, [])
})

scene('the same with a restart after the token expired, and a limit text that names no window', {
  accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H }), B: acct({ fiveIn: 5 * H }) }, text: "You've hit your limit" }, async (w) => {
  await w.run(90 * MIN)
  w.start()
  await w.run(20 * MIN)
  assert.equal(w.state(), 'paused')
  await w.run(20 * MIN)
  lifted(w)
})

scene('the token expires within a minute of the pause starting: the reading that started it is enough', { accounts: { A: acct({ fiveIn: 2 * H, tokenIn: MIN / 2 }), B: acct({ fiveIn: 5 * H }) }, stopped: [] }, async (w) => {
  await w.run(115 * MIN)
  assert.equal(w.state(), 'paused')
  await w.run(10 * MIN)
  lifted(w)
  assert.deepEqual(w.switches, [])
})

scene('the active token expires during the pause and another account comes back: switched to it', {
  accounts: { A: acct({ tokenIn: 30 * MIN }), B: acct({ fiveIn: 2 * H }) }, stopped: [] }, async (w) => {
  await w.run(115 * MIN)
  assert.equal(w.state(), 'paused')
  await w.run(10 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w)
})

scene('the token expired and the week is still out after the 5-hour reset: no "continue"', {
  accounts: { A: acct({ fiveIn: H, week: 100, weekIn: DAY, tokenIn: 30 * MIN }), B: acct({ week: 100 }) }, text: WEEKLY }, async (w) => {
  await w.run(6 * H)
  assert.equal(w.state(), 'paused')
  assert.equal(w.continues('j1').length, 0)
})

scene('the token turns out to be dead at the retry: paused again, no second try until an account is back', {
  accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H, revoked: true }), B: acct({ fiveIn: 5 * H }) }, stopped: [] }, async (w) => {
  await w.run(4 * H)
  assert.equal(w.state(), 'paused')
  assert.equal(w.continues('j1').length, 1)
  await w.run(65 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w, 2)
})

scene('review 2: the token expires and the network is down over the reset: no "continue" into a dead network, no false "Login expired"', {
  accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H }), B: acct({ fiveIn: 5 * H }) } }, async (w) => {
  await w.run(90 * MIN)
  w.offline = true
  await w.run(90 * MIN)
  assert.equal(w.continues('j1').length, 0)
  assert.equal(w.state(), 'paused')
  w.offline = false
  await w.run(5 * MIN)
  lifted(w)
  await w.run(H)
  assert.deepEqual(w.switches, [])
})

scene('review 2: agents trying during a network failure are no evidence that the token cannot be renewed', {
  accounts: { A: acct({ five: 10, fiveIn: 5 * H, tokenIn: 10 * MIN }), B: acct({ five: 0 }) }, stopped: [] }, async (w) => {
  await w.run(5 * MIN)
  w.offline = true
  for (let i = 0; i < 30; i++) { poke(w); await w.run(MIN) }
  w.offline = false
  await w.run(20 * MIN)
  assert.deepEqual(w.switches, [])
  poke(w)
  await w.run(5 * MIN)
  assert.deepEqual(w.switches, [])
  assert.ok(w.agents.every((a) => a.bucket === 'building'))
})

scene('waking from sleep: a try before the network is up is no evidence either', { accounts: { A: acct({ five: 10, fiveIn: 5 * H, tokenIn: H }), B: acct({ five: 0 }) }, stopped: [] }, async (w) => {
  await w.run(10 * MIN)
  w.t += 8 * H // asleep
  w.offline = true
  poke(w)
  w.offline = false
  await w.run(20 * MIN)
  assert.deepEqual(w.switches, [])
})

scene('a token that really cannot be renewed is still found by the work after it expired', { accounts: { A: acct({ five: 10, fiveIn: 5 * H, tokenIn: 10 * MIN }), B: acct({ five: 0 }) }, stopped: [] }, async (w) => {
  await w.run(15 * MIN)
  for (const a of w.agents) a.lastActivityAt = w.t // worked on, and the stored token stayed expired
  await w.run(10 * MIN)
  assert.deepEqual(w.switches.map((s) => [s.to, s.why]), [['B', 'login_expired']])
})

// ---- the active account can't be read for another reason ----

scene('a 403 on the active account past its reset: another account that comes back is taken, the pool is not', {
  accounts: { A: acct({ fiveIn: 40 * MIN, brokenIn: 20 * MIN }), B: acct({ fiveIn: 2 * H }) } }, async (w) => {
  await w.run(60 * MIN)
  w.pool = 'up'
  await w.run(50 * MIN)
  assert.equal(w.state(), 'paused')
  assert.deepEqual(w.switches, [])
  await w.run(15 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w)
})

scene('the same with no job stopped, only the reading saying out', { accounts: { A: acct({ fiveIn: 40 * MIN, brokenIn: 20 * MIN, limitAt: 200 }), B: acct({ fiveIn: 2 * H }) }, stopped: [] }, async (w) => {
  await w.run(2 * H + 5 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w)
})

scene('review 1: a 5xx on the active account past its reset is no reason to leave it', { accounts: { A: acct({ fiveIn: 40 * MIN, limitAt: 200 }), B: acct({ fiveIn: H }) }, stopped: [] }, async (w) => {
  await w.run(20 * MIN)
  w.accounts.A.erroring = true
  await w.run(50 * MIN)
  assert.deepEqual(w.switches, [])
  w.accounts.A.erroring = false
  await w.run(3 * MIN)
  assert.deepEqual(w.switches, [])
  lifted(w)
})

scene('review 1: back from the pool, what was read before it no longer counts', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct({ week: 100 }) } }, async (w) => {
  await w.run(5 * MIN)
  w.pool = 'up'
  while (w.active !== 'A' || !w.switches.length) await w.minute()
  w.accounts.A.brokenIn = w.t - NOW // refused from the very first read on A
  await w.run(5 * MIN)
  assert.equal((await w.sampler.info()).blocked, null)
  assert.deepEqual(targets(w), ['pool', 'A'])
  assert.equal(w.state(), 'running')
})

scene('review 1: back from the pool, one failed read moves nobody', { accounts: { A: acct({ fiveIn: 40 * MIN }), B: acct({ week: 100 }) } }, async (w) => {
  await w.run(5 * MIN)
  assert.equal(w.state(), 'paused')
  w.pool = 'up'
  while (w.active !== 'A' || !w.switches.length) await w.minute()
  assert.deepEqual(targets(w), ['pool', 'A'])
  w.offline = true // from the very first read on A
  await w.run(3 * MIN)
  w.offline = false
  await w.run(30 * MIN)
  assert.deepEqual(targets(w), ['pool', 'A'])
})

for (const tokenIn of [365 * DAY, 30 * MIN]) {
  scene(`review 1: the network fails during the pause and the pool becomes available: not entered while it is down (token ${tokenIn > DAY ? 'valid' : 'expired'})`, {
    accounts: { A: acct({ fiveIn: 2 * H, tokenIn }), B: acct() } }, async (w) => {
    await w.run(60 * MIN)
    w.offline = true
    w.pool = 'up'
    await w.run(3 * H)
    assert.deepEqual(w.switches, [])
    assert.equal(w.state(), 'paused')
    assert.equal(w.continues('j1').length, 0)
    w.offline = false
    await w.run(5 * MIN)
    assert.deepEqual(w.switches, [], 'its reset has passed: the account itself is used')
    lifted(w)
  })
}

scene('one unreadable check of an account that is not out moves nobody', { accounts: { A: acct({ five: 50 }), B: acct({ five: 0 }) }, pool: 'up', stopped: [] }, async (w) => {
  await w.run(20 * MIN)
  w.accounts.A.brokenIn = w.t - NOW
  await w.run(5 * MIN)
  delete w.accounts.A.brokenIn
  w.offline = true
  await w.run(5 * MIN)
  assert.deepEqual(w.switches, [])
  assert.equal(w.state(), 'running')
})

// ---- the pool ----

scene('the pool is out too: an account with some room is used, not only one with 40%', { accounts: { A: acct({ week: 75, fiveIn: 40 * MIN }), B: acct() }, active: 'pool', pool: 'out' }, async (w) => {
  await w.run(30 * MIN)
  assert.equal(w.state(), 'paused')
  assert.deepEqual(w.switches, [])
  await w.run(15 * MIN)
  assert.deepEqual(targets(w), ['A'])
  lifted(w)
})

scene('the pool works: it is still left only for an account with 40% room', { accounts: { A: acct({ week: 75, fiveIn: 40 * MIN }), B: acct() }, active: 'pool', pool: 'up', stopped: [] }, async (w) => {
  await w.run(2 * H)
  assert.deepEqual(w.switches, [])
  assert.equal(w.state(), 'running')
})

scene('the pool comes back while every account is out for days: tried again after its 5-hour window', { accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out' }, async (w) => {
  await w.run(2 * H)
  assert.equal(w.state(), 'paused')
  w.pool = 'up'
  await w.run(3 * H + 5 * MIN)
  lifted(w)
})

scene('the pool is still out at that retry: paused again, one "continue" per stop, no loop', { accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out' }, async (w) => {
  await w.run(6 * H)
  assert.equal(w.state(), 'paused')
  assert.equal(w.continues('j1').length, 1)
})

scene('the pool becomes available during the pause: taken', { accounts: { A: acct(), B: acct() } }, async (w) => {
  await w.run(20 * MIN)
  w.pool = 'up'
  await w.run(5 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  lifted(w)
})

scene('switched to a pool that is out: jobs stopping again right after the "continue" are noticed, and the pause lifts at the reset', {
  accounts: { A: acct({ fiveIn: 2 * H }), B: acct() }, pool: 'out' }, async (w) => {
  await w.run(5 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  assert.equal(w.state(), 'paused')
  await w.run(2 * H)
  assert.deepEqual(targets(w), ['pool', 'A'])
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((x) => x.bucket === 'building'))
})

scene('switched to a pool that is out before any job had stopped: their first stops there are noticed too', {
  accounts: { A: acct({ five: 94, fiveIn: 2 * H, limitAt: 200 }), B: acct() }, pool: 'out', stopped: [], burn: 1 }, async (w) => {
  await w.run(8 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  assert.notEqual(w.switches[0].why, 'limit') // left on its reading alone
  assert.equal(w.state(), 'paused')
  w.burn = 0
  await w.run(2 * H)
  assert.deepEqual(targets(w), ['pool', 'A'])
  assert.ok(w.agents.every((x) => x.bucket === 'building'))
})

// Planned ahead of the limit: every job is busy, waits for its restart, and stops on the old account meanwhile. The restart
// then carries that stop over with a new time, which says nothing about the pool.
const busy = { accounts: { A: acct({ five: 94, fiveIn: 2 * H, limitAt: 99 }), B: acct() }, agents: ['j1', 'j2', 'j3', 'j4'], stopped: [], burn: 0.5, turn: () => 4 * MIN }
scene('review 6: jobs stopping on the old account while they wait for their restart: a healthy pool is not out, each gets one "continue"', { ...busy, pool: 'up' }, async (w) => {
  await w.run(20 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  assert.notEqual(w.switches[0].why, 'limit')
  assert.equal(w.poolOutAt(), 0)
  lifted(w)
  assert.ok(w.sent.some((m) => m.at - m.stopAt > MIN), 'the carried ones only once their restart has settled')
  assert.equal(w.sent.filter((m) => m.text !== RESUME_TEXT).length, 0, 'never paused')
  await w.run(80 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  lifted(w)
})

scene('the same with a pool that is out: noticed after that "continue", and the pause lifts at the reset', { ...busy, pool: 'out' }, async (w) => {
  await w.run(20 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  assert.equal(w.state(), 'paused')
  w.burn = 0
  await w.run(2 * H)
  assert.deepEqual(targets(w), ['pool', 'A'])
  assert.ok(w.agents.every((x) => x.bucket === 'building'))
})

for (const [what, flags, tries] of [['does not react', { deaf: true }, 1], ['cannot be reached', { unreachable: true }, 3], ['has not been restarted yet', { held: true }, 0]]) {
  scene(`the same with a job that ${what}: ${tries} of these messages`, { ...busy, agents: ['j1'], pool: 'up' }, async (w) => {
    while (w.active !== 'pool') await w.minute()
    assert.equal(w.agents[0].limitStopAt, 0)
    Object.assign(w.agents[0], flags)
    const before = w.sent.length
    await w.run(H)
    assert.ok(w.agents[0].limitStopAt > 0)
    assert.equal(w.sent.length - before, tries)
    assert.equal(w.state(), 'running')
  })
}

scene('review 6, the other way: a job still on the pool that is out says nothing about the account just switched to', {
  accounts: { A: acct({ five: 0, fiveIn: 5 * H, week: 30 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'up', agents: ['j1', 'j2', 'j3', 'j4'], stopped: [], burn: 0.1, turn: (a) => (a.name === 'j1' ? 0 : 6 * MIN) }, async (w) => {
  while (w.active !== 'A') await w.minute()
  w.pool = 'out'
  await w.run(H)
  assert.deepEqual(targets(w), ['A'])
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((x) => x.bucket === 'building'))
  for (const a of w.agents) assert.ok(w.continues(a.jobId).length <= 1)
})

scene('off the pool, a terminal session that is never restarted: its limit stop counts once the reading agrees', {
  accounts: { A: acct({ five: 90, fiveIn: 40 * MIN, week: 30, limitAt: 96 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', burn: 1 }, async (w) => {
  while (w.active !== 'A') await w.minute() // A is near its limit, but the pool is out
  for (const a of w.agents) { Object.assign(a, { liveSince: NOW - 6 * H, on: null }); w.request(a) }
  await w.run(6 * MIN)
  assert.equal(w.active, 'A')
  assert.equal(w.windows('A').fiveHour.used, 96)
  assert.equal(w.state(), 'paused')
})

scene('the old stop written again just after the "continue", by a job slow to start: a healthy pool is not out', {
  accounts: { A: acct(), B: acct() }, pool: 'up', carryMs: 40e3 }, async (w) => {
  for (const a of w.agents) a.deaf = true
  while (w.active !== 'pool') await w.minute()
  await w.minute()
  assert.ok(w.agents.every((a) => a.limitStopAt > w.changedAt + 35e3))
  assert.equal(w.poolOutAt(), 0)
  for (const a of w.agents) { a.deaf = false; w.request(a) }
  await w.run(5 * MIN)
  assert.equal(w.poolOutAt(), 0)
  assert.equal(w.sent.filter((m) => m.text !== RESUME_TEXT).length, 0)
})

scene('off the pool onto an account whose own limit is hit: still noticed', { accounts: { A: acct({ five: 0, fiveIn: 5 * H, week: 30 }), B: acct({ five: 0 }) }, active: 'pool', pool: 'up', stopped: [], burn: 1 }, async (w) => {
  while (w.active !== 'A' && w.active !== 'B') await w.minute()
  const first = w.active
  await w.run(5 * MIN)
  w.accounts[first].limitAt = 0
  await w.run(5 * MIN)
  assert.notEqual(w.active, first)
})

scene('the same with auto-switch turned off on the pool: nothing is sent', { ...busy, pool: 'up' }, async (w) => {
  while (w.active !== 'pool') await w.minute()
  await w.sampler.setEnabled(false)
  const before = w.sent.length // the switch's own "continue"
  await w.run(20 * MIN)
  assert.ok(w.agents.some((x) => x.limitStopAt), 'some still wait')
  assert.equal(w.sent.length, before)
})

scene('a pool that counts as out, and one of its stopped jobs works on it again: not out any more, everyone goes on', { accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', agents: ['j1', 'j2', 'j3'] }, async (w) => {
  await w.run(30 * MIN)
  assert.equal(w.state(), 'paused')
  assert.ok(w.poolOutAt() > 0)
  w.pool = 'up'
  w.request(w.agents[0]) // the user tried it
  await w.run(5 * MIN)
  assert.equal(w.poolOutAt(), 0)
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((x) => x.bucket === 'building'))
})

scene('review 4: a pool known to be out is not entered again as nearly empty accounts run out', {
  accounts: { A: acct({ week: 100, five: 30 }), B: acct({ week: 95.5, five: 0 }), C: acct({ week: 95.5, five: 0 }) }, active: 'pool', pool: 'out', burn: 0.5 }, async (w) => {
  await w.run(6 * H)
  assert.equal(w.switches.filter((s) => s.to === 'pool' && s.at < NOW + POOL_STOP_MS - 10 * MIN).length, 0)
  assert.ok(w.switches.length <= 4, `${w.switches.length} switches`)
})

scene('review 5: one stopped agent does not mean the pool is out while others work on it', { accounts: { A: acct({ week: 75, five: 0 }), B: acct() }, active: 'pool', pool: 'up', stopped: ['j1'], burn: 0.1 }, async (w) => {
  await w.run(H)
  assert.equal(w.state(), 'running')
  assert.deepEqual(w.switches, [])
  assert.ok(!(await w.sampler.info()).blocked)
})

scene('one stopped agent while another is in a long turn: not out before the other had time to show it works', { accounts: { A: acct({ week: 75, five: 0 }), B: acct() }, active: 'pool', pool: 'up', stopped: ['j1'] }, async (w) => {
  await w.run(2 * MIN)
  w.agents[1].lastActivityAt = w.t
  await w.run(H)
  assert.equal(w.state(), 'running')
  assert.deepEqual(w.switches, [])
})

scene('review 5: a limit of one model does not mean the pool is out', { accounts: { A: acct({ week: 75, five: 0 }), B: acct() }, active: 'pool', pool: 'up', text: "You've hit your Opus weekly limit" }, async (w) => {
  assert.equal(limitModel(w.agents[0].limitText), 'opus')
  await w.run(H)
  assert.equal(w.state(), 'running')
  assert.deepEqual(w.switches, [])
})

scene('the pool is out: agents busy with a long step meanwhile do not lift the pause', { accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', agents: ['j1', 'j2', 'j3'], stopped: ['j1', 'j2'] }, async (w) => {
  Object.assign(w.agents[2], { lastActivityAt: NOW - 10 * MIN, deaf: true })
  await w.run(6 * MIN)
  assert.equal(w.state(), 'paused')
  for (let i = 0; i < 30; i++) { w.agents[2].lastActivityAt = w.t; await w.run(MIN) }
  assert.equal(w.state(), 'paused')
  assert.equal(w.sent.filter((m) => m.text === RESUME_TEXT).length, 0)
})

test('decide on a pool that is out: an account that can run, then a usable company seat', () => {
  const win = (used) => ({ used, resetsAt: NOW + 2 * H })
  const u = (five, week) => ({ fiveHour: win(five), weekly: win(week), windows: [{ key: 'five_hour', ...win(five) }, { key: 'seven_day', ...win(week) }], extraUsage: { enabled: false }, receivedAt: NOW })
  const on = (usage, extra) => decide({ enabled: true, active: 'pool', saved: Object.keys(usage), usage: new Map(Object.entries(usage)), poolAvailable: true, now: NOW, poolOut: true, company: new Set(['C']), ...extra })
  assert.deepEqual([on({ A: u(0, 95) }).to, on({ A: u(0, 95) }, { poolOut: false }).action], ['A', 'none'])
  assert.equal(on({ A: u(0, 95), B: u(0, 70) }).to, 'B')
  assert.equal(on({ A: u(0, 100), C: u(60, 60) }).to, 'C')
  assert.equal(on({ A: u(0, 95) }, { enabled: false }).why, 'off')
})

test('roomNow: the kept reading past its reset', () => {
  const room = (o) => roomNow({ profile: 'personal', reading: { at: NOW, error: 'Token expired', ...o }, changedAt: NOW - MIN })
  assert.equal(room({}), false)
  assert.equal(room({ assumedRoom: true }), true)
  assert.equal(room({ assumedRoom: true, at: NOW - 2 * MIN }), false)
})
