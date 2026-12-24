// Outages where the active account can't be read, and a pool that is out: a pause must lift, but a network failure
// alone must never move the fleet, reach the pool or call a login dead. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { decide, limitModel, roomNow } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H, DAY, WEEKLY } from './pause-world.mjs'

const scene = (name, opts, fn) => test(name, async () => { const w = createWorld(opts); try { await fn(w) } finally { w.done() } })
/** The pause is lifted, and every agent works after exactly one "continue" each, next to the `asked` that got no reply. */
const lifted = (w, asked = []) => {
  assert.equal(w.state(), 'running', 'the pause lifted')
  assert.ok(w.agents.every((a) => a.bucket === 'building'), 'every agent works again')
  for (const a of w.agents) assert.equal(w.continues(a.name).length, 1 + asked.filter((m) => m.id === a.id).length, `"continue" for ${a.name}`)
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

scene('the token turns out to be dead when one job is asked: still paused, nobody asked again until an account is back', {
  accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H, revoked: true }), B: acct({ fiveIn: 5 * H }) }, stopped: [] }, async (w) => {
  while (w.t < NOW + 4 * H) { await w.minute(); assert.equal(w.state(), 'paused') }
  const asked = w.sent.filter((m) => m.text === RESUME_TEXT)
  assert.equal(asked.length, 1)
  await w.run(65 * MIN)
  assert.deepEqual(targets(w), ['B'])
  lifted(w, asked)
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

scene('a token that really cannot be renewed is still found by the replies after it expired', { accounts: { A: acct({ five: 10, fiveIn: 5 * H, tokenIn: 10 * MIN }), B: acct({ five: 0 }) }, stopped: [] }, async (w) => {
  await w.run(15 * MIN)
  for (const a of w.agents) Object.assign(a, { lastActivityAt: w.t, replyAt: w.t }) // replies, and the stored token stayed expired
  await w.run(10 * MIN)
  assert.deepEqual(w.switches.map((s) => [s.to, s.why]), [['B', 'login_expired']])
})

scene('a long tool step after the token expired needs no login: it is no evidence that the token cannot be renewed', { accounts: { A: acct({ five: 10, fiveIn: 5 * H, tokenIn: 10 * MIN }), B: acct({ five: 0 }) }, stopped: [] }, async (w) => {
  for (let i = 0; i < 60; i++) { for (const a of w.agents) a.lastActivityAt = w.t; await w.minute() }
  assert.deepEqual(w.switches, [])
  poke(w)
  await w.run(5 * MIN)
  assert.deepEqual(w.switches, [])
})

// ---- the active account can't be read for another reason ----

for (const [how, opts] of [['every job stopped', {}], ['no job stopped, only the reading saying out', { limitAt: 200 }]]) {
  const rest = { stopped: opts.limitAt ? [] : undefined }
  scene(`a 403 for the usage of the active account past its reset (${how}): one job is asked, its reply lifts the pause, nobody moves`, {
    accounts: { A: acct({ fiveIn: 40 * MIN, brokenIn: 20 * MIN, ...opts }), B: acct({ fiveIn: 2 * H }) }, ...rest }, async (w) => {
    await w.run(40 * MIN)
    assert.equal(w.state(), 'paused')
    assert.equal(w.sent.filter((m) => m.text === RESUME_TEXT).length, 0)
    await w.run(5 * MIN)
    assert.equal(w.by('probe').length, 1)
    lifted(w)
    w.pool = 'up'
    await w.run(90 * MIN)
    assert.deepEqual(w.switches, [])
    lifted(w)
  })

  scene(`the same with its requests refused too (${how}): another account that comes back is taken, the pool is not`, {
    accounts: { A: acct({ fiveIn: 40 * MIN, brokenIn: 20 * MIN, shut: true, ...opts }), B: acct({ fiveIn: 2 * H }) }, ...rest }, async (w) => {
    await w.run(60 * MIN)
    w.pool = 'up'
    await w.run(50 * MIN)
    assert.equal(w.state(), 'paused')
    assert.deepEqual(w.switches, [])
    const asked = w.sent.filter((m) => m.text === RESUME_TEXT)
    assert.ok(asked.length > 0 && asked.every((m) => m.by === 'probe' && m.at >= NOW + 40 * MIN))
    for (const [i, m] of asked.slice(1).entries()) assert.ok(m.at - asked[i].at >= 10 * MIN, `asked again after ${(m.at - asked[i].at) / MIN} min`)
    await w.run(15 * MIN)
    assert.deepEqual(targets(w), ['B'])
    lifted(w, asked)
  })
}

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
    assert.deepEqual(w.sent, [])
    w.offline = false
    await w.run(5 * MIN)
    // Its reset has passed: the account itself is used, unless it can't be read and another one can (B is back by then too).
    assert.deepEqual(targets(w), tokenIn > DAY ? [] : ['B'])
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

// Planned ahead of the limit: every job is busy, waits for its restart, and stops on the old account meanwhile. That stop
// is still there after the restart, and says nothing about the pool.
const busy = { accounts: { A: acct({ five: 94, fiveIn: 2 * H, limitAt: 99 }), B: acct() }, agents: ['j1', 'j2', 'j3', 'j4'], stopped: [], burn: 0.5, turn: () => 4 * MIN }
scene('review 6: jobs stopping on the old account while they wait for their restart: a healthy pool is not out, each gets one "continue"', { ...busy, pool: 'up' }, async (w) => {
  await w.run(20 * MIN)
  assert.deepEqual(targets(w), ['pool'])
  assert.notEqual(w.switches[0].why, 'limit')
  assert.equal(w.poolOut(), false)
  lifted(w)
  for (const a of w.agents) assert.ok(w.restarts.some((r) => r.name === a.name && r.at < w.continues(a.name)[0].at), `${a.name} is told once it runs on the pool`)
  assert.equal(w.by('pause').length, 0, 'never paused')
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
  for (const a of w.agents) assert.ok(w.continues(a.name).length <= 1)
})

scene('off the pool, a job open in a terminal and never restarted: its limit stop moves and pauses nobody while the reading has room, and it goes on after the reset', {
  accounts: { A: acct({ five: 90, fiveIn: 40 * MIN, week: 30, limitAt: 96 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', agents: ['j1'], burn: 1 }, async (w) => {
  const [a] = w.agents
  a.env = 'personal'
  w.openTerminal(a)
  while (w.active !== 'A') await w.minute() // A is near its limit, but the pool is out
  w.request(a)
  for (let i = 0; i < 30; i++) { await w.minute(); assert.equal(w.state(), 'running', `${i + 1} min`) }
  assert.ok(a.limitStopAt && a.liveSince < w.changedAt)
  assert.deepEqual(w.sent, [], 'nothing before its own reset')
  assert.equal(w.windows('A').fiveHour.used, 96)
  assert.deepEqual(targets(w), ['A'])
  await w.run(15 * MIN)
  assert.equal(a.bucket, 'building')
})

scene('jobs that still show their old stop 5 min after the "continue" on the pool: a healthy pool is not out', {
  accounts: { A: acct(), B: acct() }, pool: 'up', carryMs: 40e3 }, async (w) => {
  for (const a of w.agents) a.deaf = true
  while (w.active !== 'pool') await w.minute()
  for (let i = 0; i < 6; i++) { await w.minute(); assert.equal(w.poolOut(), false) }
  assert.ok(w.agents.every((a) => a.limitStopAt && a.limitStopAt < w.changedAt && a.recordAt > w.changedAt), 'only the scheduler writes it again')
  for (const a of w.agents) { a.deaf = false; w.request(a) }
  await w.run(5 * MIN)
  assert.equal(w.poolOut(), false)
  assert.equal(w.by('pause').length, 0)
})

scene('off the pool onto an account whose own limit is hit: still noticed', { accounts: { A: acct({ five: 0, fiveIn: 5 * H, week: 30 }), B: acct({ five: 0 }) }, active: 'pool', pool: 'up', stopped: [], burn: 1 }, async (w) => {
  while (w.active !== 'A' && w.active !== 'B') await w.minute()
  const first = w.active
  await w.run(5 * MIN)
  w.accounts[first].limitAt = 0
  await w.run(5 * MIN)
  assert.notEqual(w.active, first)
})

scene('auto-switch turned off on the pool while a stopped job still waits for its restart: nothing is sent until it has restarted', { ...busy, pool: 'up' }, async (w) => {
  const a = w.agents[0]
  while (w.active !== 'pool') await w.minute()
  a.held = true
  await w.sampler.setEnabled(false)
  await w.run(5 * MIN)
  assert.ok(a.limitStopAt && a.liveSince < w.changedAt, 'it stopped on the old account and waits')
  await w.run(20 * MIN)
  assert.equal(w.continues('j1').length, 0)
  a.held = false
  await w.run(5 * MIN)
  assert.equal(a.env, 'pool')
  assert.equal(w.by('probe').length, 0)
  assert.equal(w.switches.length, 1)
  assert.equal(w.continues('j1').length, 1)
  assert.equal(a.bucket, 'building')
})

scene('a pool that counts as out, and one of its stopped jobs works on it again: not out any more, everyone goes on', { accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', agents: ['j1', 'j2', 'j3'] }, async (w) => {
  await w.run(30 * MIN)
  assert.equal(w.state(), 'paused')
  assert.equal(w.poolOut(), true)
  w.pool = 'up'
  w.request(w.agents[0]) // the user tried it
  await w.run(5 * MIN)
  assert.equal(w.poolOut(), false)
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((x) => x.bucket === 'building'))
})

scene('review 4: a pool known to be out is not entered again as nearly empty accounts run out', {
  accounts: { A: acct({ week: 100, five: 30 }), B: acct({ week: 95.5, five: 0 }), C: acct({ week: 95.5, five: 0 }) }, active: 'pool', pool: 'out', burn: 0.5 }, async (w) => {
  await w.run(6 * H)
  assert.equal(w.switches.filter((s) => s.to === 'pool' && s.at < NOW + 5 * H - 10 * MIN).length, 0)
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
  w.request(w.agents[1])
  await w.run(H)
  assert.equal(w.state(), 'running')
  assert.deepEqual(w.switches, [])
})

// Every refusal by the pool names the model it was for.
for (const other of ['sonnet', 'opus']) {
  scene(`review 5: the pool refuses Opus and the other job works on ${other === 'opus' ? 'Opus too: that is the pool, left for an account with some room' : 'Sonnet: the pool is not out, nobody moves'}`, {
    accounts: { A: acct({ week: 75, five: 0 }), B: acct() }, active: 'pool', pool: 'up', stopped: ['j1'], models: { j2: other }, burn: 0.1 }, async (w) => {
    w.poolRefuses = 'opus'
    await w.run(H)
    assert.equal(w.state(), 'running')
    assert.deepEqual(targets(w), other === 'opus' ? ['A'] : [])
    assert.equal(w.agents[1].bucket, 'building')
  })
}

test('limitModel: the model an account\'s limit names, none for a plain one', () => {
  assert.equal(limitModel("You've hit your Opus weekly limit"), 'opus')
  for (const plain of [WEEKLY, "You've hit your limit"]) assert.equal(limitModel(plain), '')
})

// null: its last reply is further back in the transcript than the part that is read.
for (const replyAt of [NOW - 10 * MIN, null]) {
  scene(`the pool is out: a job busy with a long step meanwhile (last reply ${replyAt ? 'before the stops' : 'unknown'}) neither hides that nor lifts the pause`, {
    accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', agents: ['j1', 'j2', 'j3'], stopped: ['j1', 'j2'] }, async (w) => {
    Object.assign(w.agents[2], { lastActivityAt: NOW - 10 * MIN, replyAt, replyModel: replyAt ? 'opus' : '', deaf: true })
    await w.run(6 * MIN)
    assert.equal(w.state(), 'paused')
    for (let i = 0; i < 30; i++) { w.agents[2].lastActivityAt = w.t; await w.run(MIN); assert.equal(w.state(), 'paused') }
    assert.equal(w.sent.filter((m) => m.text === RESUME_TEXT).length, 0)
  })
}

scene('a long step of over 5 min on a pool that works, one other job stopped: once it replies, not out and nobody waits', {
  accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'up', stopped: ['j1'] }, async (w) => {
  Object.assign(w.agents[1], { replyAt: NOW - 10 * MIN, deaf: true })
  await w.run(20 * MIN)
  w.agents[1].deaf = false
  w.request(w.agents[1])
  await w.run(4 * MIN)
  assert.equal(w.poolOut(), false)
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((a) => a.bucket === 'building'))
  assert.equal(w.continues('j1').length, 1)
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

test('roomNow: an account that cannot be read has room only once an agent got a reply since its reset; a pool that is out has none', () => {
  const room = (reading, profile = 'personal') => roomNow({ profile, reading: { at: NOW, ...reading }, changedAt: NOW - MIN })
  assert.equal(room({ error: 'Token expired' }), false)
  assert.equal(room({ error: 'Token expired', assumedRoom: true }), false, 'nothing is assumed any more')
  assert.equal(room({ error: 'Token expired', replied: true }), true)
  assert.equal(room({ error: 'Token expired', replied: true, at: NOW - 2 * MIN }), false, 'read before the change')
  assert.equal(room({ id: 'pool', pool: true, out: true }, 'pool'), false)
  assert.equal(room({ id: 'pool', pool: true, out: false }, 'pool'), true)
})
