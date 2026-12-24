// Everybody is stopped or waits, so nobody works who could show that requests work again: one job at a time is asked to go
// on, and its reply lifts the pause for the rest. Also what a "continue" may never do: come before the job's own limit is
// reset, or more than 3 times in 5 hours without an answer. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { POOL_DOWN_NOTICE } from '../server/autoswitch.mjs'
import { PAUSE_TEXT, RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H, DAY, OPUS, SONNET } from './pause-world.mjs'

const JOBS = ['j1', 'j2', 'j3', 'j4']
const OUT = { A: acct({ week: 100 }), B: acct({ week: 100 }) } // out for days
const EVERY = 45 * MIN
const scene = (name, options, body) => test(name, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, ...options })
  try { await body(w) } finally { w.done() }
})
const working = (w) => w.agents.filter((a) => a.bucket === 'building' && !a.waiting).length
const told = (w, after = 0) => w.agents.map((a) => w.continues(a.name).filter((m) => m.at >= after).length)
const limits = (w) => w.notices.filter((n) => n.type === 'limit')
/** `ms` pass minute by minute with the fleet in `state` all the time. */
const stays = async (w, state, ms) => { for (const end = w.t + ms; w.t < end;) { await w.minute(); assert.equal(w.state(), state, `${(w.t - NOW) / MIN} min`) } }
const until = async (w, max, done) => { for (const end = w.t + max; !done(); await w.minute()) assert.ok(w.t < end, `not within ${max / MIN} min`) }
/** Every message since `after` is a probe, each at least 45 min after the one before, and none left out for much longer. */
const probesOnly = (w) => {
  assert.deepEqual([...new Set(w.sent.map((m) => m.by))], ['probe'])
  for (const [i, m] of w.sent.slice(1).entries()) { const gap = m.at - w.sent[i].at; assert.ok(gap >= EVERY && gap <= EVERY + 2 * MIN, `${gap / MIN} min between two`) }
}

// ---- the pool is out ----

scene('the pool is out and recovers while every job waits: one job asked every 45 min, its reply lifts the pause, everybody is told once', { accounts: OUT, active: 'pool', pool: 'out' }, async (w) => {
  await w.run(6 * MIN)
  await stays(w, 'paused', 3 * H)
  probesOnly(w)
  assert.equal(w.sent.length, 4) // at 43, 88, 133 and 178 min
  const at = w.t
  w.pool = 'up'
  await until(w, 48 * MIN, () => w.agents.some((a) => a.replyAt > at))
  const reply = Math.max(...w.agents.map((a) => a.replyAt))
  await until(w, 4 * MIN, () => w.state() === 'running')
  assert.ok(w.t - reply <= 3 * MIN, `lifted ${(w.t - reply) / MIN} min after the reply`)
  await stays(w, 'running', H)
  assert.equal(working(w), 4)
  assert.deepEqual(told(w, at), [1, 1, 1, 1])
  assert.equal(w.sent.filter((m) => m.at >= at && m.by === 'probe').length, 1)
  assert.deepEqual(w.switches, [])
})

scene('the pool stays out for 8 hours: only the asked job hears anything, none more than 3 times in 5 hours', { accounts: OUT, active: 'pool', pool: 'out' }, async (w) => {
  await w.run(6 * MIN)
  await stays(w, 'paused', 8 * H)
  probesOnly(w)
  assert.equal(w.sent.length, 10)
  assert.ok(w.most() <= 3, `${w.most()} to one job in 5 hours`)
  for (const { id } of w.agents) assert.ok(limits(w).filter((n) => n.id === id).length <= 1, `one notice for ${id}`)
})

scene('the same with one job: asked 3 times, then one notice and nothing until 5 hours after the first', { accounts: OUT, active: 'pool', pool: 'out', agents: ['j1'] }, async (w) => {
  await w.run(5 * H)
  assert.equal(w.sent.length, 3)
  const [n, ...more] = limits(w)
  assert.deepEqual(more, [])
  assert.deepEqual([n.id, n.tries, n.retryAt], ['claude-code:j1', 3, w.sent[0].at + 5 * H])
  await w.run(4 * H)
  assert.equal(w.state(), 'paused')
  assert.equal(w.sent.length, 6)
  assert.ok(w.sent[3].at >= n.retryAt)
  assert.deepEqual(w.tooMany(), [])
  assert.equal(limits(w).length, 1, 'said once')
})

scene('the asked job never reads its message: another one is asked 45 min later', { accounts: OUT, active: 'pool', pool: 'out' }, async (w) => {
  for (const a of w.agents) a.deaf = true
  await until(w, H, () => w.sent.length === 1)
  w.pool = 'up'
  await stays(w, 'paused', 30 * MIN)
  for (const a of w.agents) a.deaf = a.id === w.sent[0].id
  await until(w, 20 * MIN, () => w.state() === 'running')
  assert.notEqual(w.by('probe')[1].id, w.sent[0].id)
  assert.equal(w.by('probe').length, 2)
  await w.run(5 * MIN)
  assert.equal(working(w), 3)
})

scene('the server restarts 10 min after it asked a job: the next one is asked 45 min after that one, not at once', { accounts: OUT, active: 'pool', pool: 'out' }, async (w) => {
  await until(w, H, () => w.sent.length === 1)
  await w.run(10 * MIN)
  w.start()
  await stays(w, 'paused', 2 * H)
  probesOnly(w)
})

scene('a job at work when the pool runs out is told to wait, the stopped ones hear nothing; asked later one at a time', {
  accounts: OUT, active: 'pool', pool: 'out', stopped: ['j1', 'j2', 'j3'], answer: () => 1000 }, async (w) => {
  Object.assign(w.agents[3], { replyAt: NOW - 10 * MIN })
  await w.run(40 * MIN)
  assert.equal(w.state(), 'paused')
  assert.deepEqual(w.sent.map((m) => [m.id, m.text]), [['claude-code:j4', PAUSE_TEXT]])
})

scene('one job tries again and again on a pool that is out, each time refused after a minute: the 5 min run from its first refusal', {
  accounts: OUT, active: 'pool', pool: 'out', agents: ['j1', 'j2'], stopped: ['j1'], answer: () => MIN }, async (w) => {
  Object.assign(w.agents[1], { replyAt: NOW - 10 * MIN, deaf: true }) // in a long tool step
  for (let i = 0; i < 120; i++) {
    if (i % 2 === 0) w.message(w.agents[0]) // the user, not Agentville
    await w.minute()
    if (i >= 5) assert.equal(w.state(), 'paused', `${i + 1} min`)
  }
  assert.ok(w.agents[0].refusals.length > 15)
})

scene('the pool names a reset and keeps it: one job asked then and not before, everybody goes on', { accounts: OUT, active: 'pool', pool: 'out', poolBackIn: 2 * H }, async (w) => {
  await stays(w, 'paused', 2 * H)
  assert.deepEqual(w.sent, [])
  await until(w, 5 * MIN, () => w.state() === 'running')
  await w.run(5 * MIN)
  assert.equal(w.by('probe').length, 1)
  assert.deepEqual(told(w), [1, 1, 1, 1])
  assert.equal(working(w), 4)
})

scene('the pool names a reset 2 min away each time and stays out for 8 hours: 10 min between two, the message limit holds', { accounts: OUT, active: 'pool', pool: 'out' }, async (w) => {
  w.poolSays = 2 * MIN
  await w.run(6 * MIN)
  await stays(w, 'paused', 8 * H)
  assert.deepEqual([...new Set(w.sent.map((m) => m.by))], ['probe'])
  for (const [i, m] of w.sent.slice(1).entries()) assert.ok(m.at - w.sent[i].at >= 10 * MIN)
  assert.deepEqual(w.tooMany(), [])
})

scene('off a pool that is out until 2 h, onto an account that runs out before: the pool is entered again only then', {
  accounts: { A: acct({ fiveIn: 20 * MIN }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out', poolBackIn: 2 * H, burn: 1 }, async (w) => {
  await w.run(110 * MIN)
  assert.deepEqual(w.switches.map((s) => s.to), ['A'])
  assert.equal(w.state(), 'paused')
  await w.run(20 * MIN)
  assert.deepEqual(w.switches.map((s) => s.to), ['A', 'pool'])
  assert.ok(w.switches[1].at >= NOW + 2 * H)
  assert.equal(w.state(), 'running')
  assert.equal(working(w), 4)
})

// ---- on the pool, but no refusal ----

scene('one job is throttled once: one "continue" after its wait, nobody else hears anything, no pause', { accounts: OUT, active: 'pool', pool: 'up', stopped: [], burn: 0.1 }, async (w) => {
  const [a] = w.agents
  a.throttled = { times: 1, reset: 4 * MIN }
  await stays(w, 'running', 2 * MIN)
  const { at, retryAt } = a.tempStop
  assert.equal(retryAt - at, 4 * MIN)
  await stays(w, 'running', 20 * MIN)
  assert.deepEqual(told(w), [1, 0, 0, 0])
  assert.ok(w.sent[0].at >= retryAt && w.sent[0].at <= retryAt + 2 * MIN, `${(w.sent[0].at - retryAt) / MIN} min after its wait`)
  assert.equal(working(w), 4)
  assert.equal(w.poolOut(), false)
})

scene('every job is throttled at once: no pause either, one "continue" each', { accounts: OUT, active: 'pool', pool: 'up', stopped: [], burn: 0.1 }, async (w) => {
  for (const a of w.agents) a.throttled = 1
  await stays(w, 'running', 30 * MIN)
  assert.deepEqual(told(w), [1, 1, 1, 1])
  assert.equal(working(w), 4)
  assert.equal(w.poolOut(), false)
})

scene('one job is throttled again and again: 3 "continue" in 5 hours, one notice, the others work on', { accounts: OUT, active: 'pool', pool: 'up', stopped: [], burn: 0.1 }, async (w) => {
  w.agents[0].throttled = Infinity
  await stays(w, 'running', 5 * H)
  assert.deepEqual(told(w), [3, 0, 0, 0])
  assert.deepEqual(limits(w).map((n) => n.id), ['claude-code:j1'])
  assert.equal(working(w), 3)
})

scene('the pool needs its administrator: one notice for as long as it lasts, another only after it worked again', { accounts: OUT, active: 'pool', pool: 'up', stopped: [], burn: 0.1 }, async (w) => {
  const admin = () => w.notices.filter((n) => n.title === POOL_DOWN_NOTICE.title)
  w.poolAdmin = true
  await until(w, 5 * MIN, () => w.state() === 'paused')
  assert.ok(w.agents.every((a) => a.poolDownAt && !a.limitStopAt && !a.refusals.length))
  await stays(w, 'paused', 6 * H)
  assert.deepEqual(w.by('pause'), [], 'nobody is told to wait')
  assert.equal(admin().length, 1)
  assert.ok(admin()[0].type === 'agents' && admin()[0].ids.length > 0 && admin()[0].message)
  w.poolAdmin = false
  await until(w, H, () => working(w) === 4)
  await stays(w, 'running', 30 * MIN)
  assert.equal(admin().length, 1)
  w.poolAdmin = true
  await until(w, 5 * MIN, () => w.state() === 'paused')
  assert.equal(admin().length, 2)
})

// ---- the account can't be read ----

scene('the token expires during the pause: nobody is asked before the reset, then exactly one job, and its reply lifts the pause', {
  accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H }), B: acct({ fiveIn: 6 * H }) } }, async (w) => {
  await stays(w, 'paused', 119 * MIN)
  assert.deepEqual(w.sent, [])
  await until(w, 4 * MIN, () => w.by('probe').length > 0)
  assert.ok(w.by('probe')[0].at >= NOW + 2 * H)
  await until(w, 3 * MIN, () => w.state() === 'running')
  await stays(w, 'running', H)
  assert.equal(w.by('probe').length, 1)
  assert.deepEqual(told(w), [1, 1, 1, 1])
  assert.equal(working(w), 4)
  assert.deepEqual(w.switches, [])
})

scene('the same when that job is refused (someone else used the new window up): the others hear nothing, and one is asked after the next reset', {
  accounts: { A: acct({ fiveIn: 2 * H, tokenIn: H }), B: acct({ fiveIn: 9 * H }) }, answer: () => 1000 }, async (w) => {
  await stays(w, 'paused', 119 * MIN)
  Object.assign(w.accounts.A, { five: 100, fiveAt: NOW + 3 * H }) // the reading that is kept still says 2 h
  await stays(w, 'paused', 50 * MIN)
  assert.deepEqual(w.sent.map((m) => m.by), ['probe'])
  await until(w, 15 * MIN, () => w.state() === 'running')
  await w.run(5 * MIN)
  assert.equal(working(w), 4)
  assert.ok(told(w).every((n) => n <= 2) && w.sent.length <= 6, JSON.stringify(told(w)))
})

// ---- a limit of one model ----

const mixed = { models: { j3: 'sonnet', j4: 'sonnet' }, burn: 0.1 }
scene('Opus is out on the only account with room and the Sonnet jobs work: no pause, and their replies don\'t send the Opus jobs on', {
  ...mixed, accounts: { A: acct({ five: 5, opusOut: true }), B: acct({ week: 100 }) }, stopped: ['j1', 'j2'], text: OPUS }, async (w) => {
  await stays(w, 'running', 4 * H)
  assert.equal(working(w), 2)
  assert.deepEqual(w.sent, [])
  assert.deepEqual(w.switches, [])
})

scene('the same with another account that has room: over to it, and only the stopped ones are told', {
  ...mixed, accounts: { A: acct({ five: 5, opusOut: true }), B: acct({ five: 0 }) }, stopped: ['j1', 'j2'], text: OPUS }, async (w) => {
  await stays(w, 'running', 15 * MIN)
  assert.deepEqual(w.switches.map((s) => s.to), ['B'])
  assert.equal(working(w), 4)
  assert.deepEqual(told(w), [1, 1, 0, 0])
})

scene('a switch to a pool that refuses Opus: the Opus jobs get there first, the Sonnet jobs after them are not made to wait', {
  ...mixed, accounts: { A: acct({ five: 99 }), B: acct({ week: 100 }) }, pool: 'up', stopped: ['j1', 'j2'], answer: (a) => (a.model === 'sonnet' ? 90e3 : 1000) }, async (w) => {
  Object.assign(w, { poolRefuses: 'opus', poolBackAt: NOW + 2 * H })
  for (const a of w.agents.slice(2)) w.message(a) // at work, so restarted later
  await stays(w, 'running', H)
  assert.deepEqual(w.switches.map((s) => s.to), ['pool'])
  assert.equal(working(w), 2)
  assert.deepEqual(told(w).slice(2), [0, 0])
})

for (const models of [{}, mixed.models]) {
  scene(`Opus is out on both accounts, no pool${models.j3 ? ', and two jobs work on Sonnet' : ''}: one "continue" at most in 8 hours, no hopping; they go on after the reset`, {
    models, burn: 0.05, accounts: { A: acct({ five: 5, opusOut: NOW + 9 * H }), B: acct({ five: 0, opusOut: NOW + 30 * H }) }, stopped: Object.keys(models).length ? ['j1', 'j2'] : JOBS, text: OPUS }, async (w) => {
    await w.run(8 * H)
    assert.ok(w.switches.length <= 1, JSON.stringify(w.switches.map((s) => s.to)))
    assert.ok(told(w).every((n, i) => n <= (models[JOBS[i]] ? 0 : 1)), JSON.stringify(told(w)))
    if (models.j3) assert.equal(working(w), 2)
    await w.run(100 * MIN)
    assert.equal(working(w), 4)
    assert.ok(told(w).every((n, i) => n <= (models[JOBS[i]] ? 0 : 2)), JSON.stringify(told(w)))
  })
}

scene('Opus is known to be out on one account and the other nears the end of its week: nobody goes back there, all work on', {
  accounts: { A: acct({ five: 5, opusOut: NOW + 20 * H }), B: acct({ five: 0, week: 94 }) }, text: OPUS, burn: 0.2 }, async (w) => { // slow enough for the switch cooldown to be over
  await w.run(5 * MIN)
  assert.deepEqual(w.switches.map((s) => s.to), ['B'])
  while (w.windows('B').weekly.used < 98.5) { await w.minute(); assert.equal(working(w), 4, `B at ${w.windows('B').weekly.used} %`) }
  assert.deepEqual(w.switches.map((s) => s.to), ['B'])
  assert.deepEqual(told(w), [1, 1, 1, 1])
})

scene('the week ends while Sonnet is out until later: the Sonnet job goes on at its own reset, not at the end of the week', {
  models: { j1: 'sonnet' }, burn: 0.1, accounts: { A: acct({ five: 5, week: 60, weekIn: 10 * MIN, sonnetOut: NOW + H }), B: acct({ week: 100 }) }, stopped: ['j1'], text: SONNET }, async (w) => {
  await w.run(59 * MIN)
  assert.ok(w.windows('A').weekly.used < 10, 'a new week')
  assert.deepEqual(w.sent, [])
  await w.run(35 * MIN)
  assert.deepEqual(told(w), [1, 0, 0, 0])
  assert.equal(working(w), 4)
})

scene('off the pool, and on to a second account that is out of Sonnet too, while one Sonnet job still works on its old pool process: its replies send nobody on', {
  models: { j1: 'sonnet', j3: 'sonnet' }, burn: 0.1, active: 'pool', pool: 'up', stopped: [],
  accounts: { A: acct({ five: 5, sonnetOut: NOW + 5 * H }), B: acct({ five: 70, sonnetOut: NOW + 6 * H }) } }, async (w) => {
  const [a] = w.agents
  a.held = true // busy, so its restart waits
  await until(w, 10 * MIN, () => w.switches.length === 2)
  assert.deepEqual(w.switches.map((s) => s.to), ['A', 'B'])
  await w.run(50 * MIN) // the next move for a model that only half of them use comes an hour after this one
  assert.ok(a.env === 'pool' && a.replyAt > w.t - 3 * MIN && a.replyModel === 'sonnet')
  const j3 = w.agents[2]
  assert.ok(j3.limitStopAt && j3.refusedOn === 'B' && j3.refusedReset === NOW + 6 * H)
  assert.deepEqual(told(w), [0, 0, 1, 0])
  assert.deepEqual(w.tooEarly(), [])
  assert.equal(w.switches.length, 2)
})

scene('an Opus limit and a Sonnet limit at once, resetting at different times: each job goes on after its own, never before', {
  ...mixed, accounts: { A: acct({ five: 5, opusOut: NOW + H, sonnetOut: NOW + 3 * H }), B: acct({ week: 100 }) }, stopped: [] }, async (w) => {
  for (const a of w.agents) w.request(a)
  assert.deepEqual(w.agents.map((a) => a.limitText), [OPUS, OPUS, SONNET, SONNET])
  await w.run(4 * H)
  assert.equal(working(w), 4)
  assert.deepEqual(told(w), [1, 1, 1, 1])
  for (const [i, a] of w.agents.entries()) {
    const at = w.continues(a.name)[0].at - NOW, reset = i < 2 ? H : 3 * H
    assert.ok(at >= reset && at <= reset + 35 * MIN, `${a.name} told ${at / MIN} min after the start`)
  }
})

scene('the pool refuses Opus and takes Sonnet: it is not out, nobody waits, and an Opus job is asked 3 times in 5 hours', {
  ...mixed, accounts: OUT, active: 'pool', pool: 'up', stopped: ['j1'], text: OPUS }, async (w) => {
  w.poolRefuses = 'opus'
  for (let i = 0; i < 300; i++) { await w.minute(); assert.equal(w.poolOut(), false); assert.equal(w.state(), 'running') }
  assert.ok(w.agents.slice(0, 2).every((a) => a.refusedModel === 'opus'))
  assert.ok(told(w)[0] <= 3 && told(w)[1] <= 3, JSON.stringify(told(w)))
  assert.deepEqual(told(w).slice(2), [0, 0])
  assert.deepEqual(w.tooMany(), [])
  assert.deepEqual(w.switches, [])
})

scene('the pool refuses Opus and a Sonnet job stays busy without ever getting an answer: no reply for 5 min, so the pool is out', {
  ...mixed, accounts: OUT, active: 'pool', pool: 'up', stopped: ['j1', 'j2'], burn: 0, answer: (a) => (a.model === 'sonnet' ? 3 * H : 1000) }, async (w) => {
  w.poolRefuses = 'opus'
  for (const a of w.agents.slice(2)) { a.replyAt = NOW - 10 * MIN; w.message(a) } // its turn goes on and on
  await stays(w, 'running', 3 * MIN) // the first refusal was 2 min before the start
  await w.run(2 * MIN)
  assert.equal(w.poolOut(), true)
  await stays(w, 'paused', 35 * MIN)
  assert.deepEqual(w.sent.map((m) => [m.id, m.text]), [['claude-code:j3', PAUSE_TEXT], ['claude-code:j4', PAUSE_TEXT]])
})

scene('the same with a reset 48 min on: the Opus jobs go on then, the Sonnet jobs never hear anything', {
  ...mixed, accounts: OUT, active: 'pool', pool: 'up', poolBackIn: 48 * MIN, stopped: ['j1', 'j2'] }, async (w) => {
  w.poolRefuses = 'opus'
  for (let i = 0; i < 48; i++) { await w.minute(); assert.equal(w.poolOut(), false); assert.equal(w.state(), 'running') }
  assert.deepEqual(w.sent, [])
  await stays(w, 'running', 5 * MIN)
  assert.deepEqual(told(w), [1, 1, 0, 0])
  assert.equal(working(w), 4)
})

scene('the pool refuses Opus and every job runs on Opus: paused, one job asked at the reset, all go on', {
  accounts: OUT, active: 'pool', pool: 'up', poolBackIn: 48 * MIN }, async (w) => {
  w.poolRefuses = 'opus'
  await stays(w, 'paused', 48 * MIN)
  assert.deepEqual(w.sent, [])
  await until(w, 5 * MIN, () => w.state() === 'running')
  await stays(w, 'running', H)
  assert.equal(w.by('probe').length, 1)
  assert.deepEqual(told(w), [1, 1, 1, 1])
  assert.equal(working(w), 4)
})

// ---- the message limit, and a job's own reset ----

for (const pauses of [true, false]) {
  const how = pauses ? 'the pause sends it' : 'pauses turned off'
  for (const refused of [false, true]) {
    scene(`four resets within 5 hours${refused ? ', the new window used up by someone else each time' : ''} (${how}): every job is told each time, and no notice`, {
      accounts: { A: acct({ fiveIn: H }) }, answer: () => 1000 }, async (w) => {
      const A = w.accounts.A, message = w.message
      if (!pauses) await w.pause.setEnabled(false)
      if (refused) w.message = (a, wait) => { if (A.fiveAt <= w.t) Object.assign(A, { five: 100, fiveAt: w.t + 50 * MIN }); message(a, wait) }
      for (let i = 1; i <= 4; i++) {
        const reset = A.fiveAt
        await w.run(reset - w.t - 30e3)
        assert.deepEqual(told(w), JOBS.map(() => i - 1), `before reset ${i}`)
        while (w.t < reset + MIN) await w.minute()
        await until(w, 6 * MIN, () => told(w).every((n) => n === i))
        await w.run(MIN)
        assert.equal(working(w), refused ? 0 : 4)
        if (refused) continue
        Object.assign(A, { five: 100, fiveAt: w.t + 40 * MIN })
        for (const a of w.agents) w.request(a)
      }
      assert.ok(w.t < NOW + 5 * H)
      assert.deepEqual(limits(w), [])
    })
  }

  scene(`stopped on a limit its reading doesn't show (${how}): nothing before that limit's own reset, then one "continue" each`, {
    accounts: { A: acct({ five: 90, limitAt: 90, fiveIn: 2 * H }), B: acct({ week: 100 }) } }, async (w) => {
    if (!pauses) await w.pause.setEnabled(false)
    await w.run(118 * MIN)
    assert.deepEqual(w.sent, [])
    await w.run(37 * MIN)
    assert.deepEqual(told(w), [1, 1, 1, 1])
    assert.equal(working(w), 4)
  })

  scene(`the same, and another account comes back first (${how}): on it they are told at once`, {
    accounts: { A: acct({ five: 90, limitAt: 90, fiveIn: 3 * H }), B: acct({ fiveIn: 30 * MIN }) } }, async (w) => {
    if (!pauses) await w.pause.setEnabled(false)
    await w.run(29 * MIN)
    assert.deepEqual(w.sent, [])
    await w.run(6 * MIN)
    assert.deepEqual(w.switches.map((s) => s.to), ['B'])
    assert.deepEqual(told(w), [1, 1, 1, 1])
    assert.equal(working(w), 4)
  })
}

scene('three "continue" without an answer, then a switch: told again on the new login, no notice left standing in the way', {
  accounts: { A: acct({ week: 100 }), B: acct({ five: 0, week: 100, weekIn: 3 * H }) }, active: 'pool', pool: 'out', agents: ['j1'] }, async (w) => {
  await w.run(3 * H - MIN)
  assert.equal(w.sent.length, 3)
  await w.run(6 * MIN)
  assert.deepEqual(w.switches.map((s) => s.to), ['B'])
  assert.equal(w.sent.length, 4)
  assert.equal(working(w), 1)
})
