// Jobs cut off by the network (it is away, it refuses the connection, the computer slept) stop with an error that is no
// limit: nothing is out, but they wait until somebody tells them to go on. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { STAGGER_MS } from '../server/limit-resume.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, AWAY, createWorld, HALFWAY, PENDING, SLEPT, MIN, H } from './pause-world.mjs'

const JOBS = ['j1', 'j2', 'j3', 'j4']
const ROOM = { A: acct({ five: 10, week: 20 }), B: acct({ week: 100 }) } // A has plenty, B is out for days
/** Four jobs at work, each at its own second of the minute, on an account with room; the pool works too. */
const scene = (name, { todo, ...options }, body) => test(name, { todo }, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, accounts: ROOM, pool: 'up', stopped: [], burn: 0.02, jitter: (a) => JOBS.indexOf(a.name) * 10_000 + 5000, ...options })
  try {
    await w.run(10 * MIN)
    assert.deepEqual([w.sent, w.switches, working(w)], [[], [], 4], 'before')
    await body(w)
  } finally { w.done() }
})
const working = (w) => w.agents.filter((a) => a.bucket === 'building' && !a.waiting).length
const cutOff = (w) => w.agents.filter((a) => a.failedAt).length
const told = (w, after = 0) => w.agents.map((a) => w.continues(a.name).filter((m) => m.at >= after).length)
const until = async (w, max, done, what) => { for (const end = w.t + max; !done(); await w.minute()) assert.ok(w.t < end, `not within ${max / MIN} min: ${what}`) }
/** The network is away for `ms`, and nobody hears anything while it is. */
const away = async (w, ms) => {
  const before = w.sent.length
  w.offline = true
  await w.run(ms)
  assert.equal(w.sent.length, before, 'told while the network is away')
  w.offline = false
  return w.t
}
/** Every job is at work again within 10 min, each told once since `at`, and not all at once. */
const back = async (w, at) => {
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  assert.deepEqual(told(w, at), [1, 1, 1, 1])
  const times = w.sent.filter((m) => m.at >= at).map((m) => m.at)
  for (const [i, x] of times.slice(1).entries()) assert.ok(x - times[i] >= STAGGER_MS, `${x - times[i]} ms between two`)
}
/** Another hour in which nothing happens. */
const quiet = async (w) => {
  const was = [w.sent.length, w.switches.length]
  await w.run(H)
  assert.deepEqual([w.sent.length, w.switches.length, w.state()], [...was, 'running'])
}

for (const text of AWAY) {
  scene(`the network is away ("${text.slice(11, 33)}…"): when it is back each job is told once to go on`, { todo: PENDING }, async (w) => {
    w.cutOffText = text
    const at = await away(w, 40 * MIN)
    assert.deepEqual([cutOff(w), w.switches], [4, []])
    await back(w, at)
    await quiet(w)
    assert.deepEqual(w.switches, [])
  })
}

for (const text of HALFWAY) {
  scene(`one answer stops halfway ("${text.slice(11, 33)}…") while the others go on: that job is told once to go on`, { todo: PENDING }, async (w) => {
    w.cutOff(w.agents[1], text)
    await until(w, 10 * MIN, () => working(w) === 4, 'the job at work again')
    await quiet(w)
    assert.deepEqual([told(w), w.switches], [[0, 1, 0, 0], []])
  })
}

scene('every answer stops halfway at once: each job is told once, not all at the same time', { todo: PENDING }, async (w) => {
  for (const [i, a] of w.agents.entries()) w.cutOff(a, HALFWAY[i])
  await back(w, w.t)
  await quiet(w)
})

scene('the computer slept, and the network comes back some minutes after it: each job is told once, not before', { todo: PENDING }, async (w) => {
  await w.pass(3 * H) // no tick, no request
  for (const a of w.agents) w.cutOff(a, SLEPT)
  const at = await away(w, 3 * MIN)
  await back(w, at)
  await quiet(w)
  assert.deepEqual(w.switches, [])
})

scene('the network is away for a night and the login\'s token expires in it: each job is told once, on the same account', { todo: PENDING, accounts: { A: acct({ five: 10, week: 20, tokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  const at = await away(w, 11 * H)
  await back(w, at)
  await quiet(w)
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

scene('the same with no pool, and one job had finished: nobody is asked before the network is back, and the finished one never', { todo: PENDING, pool: 'none', accounts: { A: acct({ five: 10, week: 20, tokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  const [finished, ...cut] = w.agents
  finished.bucket = 'stalled'
  const at = await away(w, 11 * H)
  await until(w, 10 * MIN, () => working(w) === 3, 'every cut-off job at work again')
  assert.deepEqual(told(w, at), [0, 1, 1, 1])
  assert.deepEqual([cut.filter((a) => a.netStopAt).length, w.switches, w.active], [0, [], 'A'])
})

scene('back, but Anthropic doesn\'t say how much is used (a 403): one job is asked, and its answer starts the others, each told once', { todo: PENDING, accounts: { A: acct({ five: 10, week: 20, brokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  await back(w, await away(w, 2 * H))
  await quiet(w)
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})

scene('the network goes away three times in two hours: each job is told once each time', { todo: PENDING }, async (w) => {
  for (let i = 0; i < 3; i++) {
    await back(w, await away(w, 10 * MIN))
    await w.run(30 * MIN)
  }
  assert.deepEqual([told(w), w.switches], [[3, 3, 3, 3], []])
})

scene('the network is back for a minute only: no job hears anything after that until it is back for good', { todo: PENDING }, async (w) => {
  await away(w, 20 * MIN)
  await w.minute()
  await back(w, await away(w, 30 * MIN))
  assert.ok(w.most() <= 2, `${w.most()} to one job`)
  await quiet(w)
  assert.deepEqual(w.switches, [])
})

scene('one job still can\'t get through while the others can: told at most 3 times in 5 hours, the user hears of it once', { todo: PENDING }, async (w) => {
  w.agents[1].offline = true
  await w.run(6 * H)
  assert.ok(w.continues('j2').length, 'told to go on')
  assert.ok(w.most() <= 3, `${w.most()} in 5 hours`)
  assert.deepEqual([w.tooMany(), told(w).filter((n, i) => i !== 1), w.switches, w.state()], [[], [0, 0, 0], [], 'running'])
  assert.deepEqual(w.notices.filter((n) => n.type === 'limit').map((n) => n.id), ['claude-code:j2'])
})

scene('only the job that was cut off is told: not one that had finished, nor one the user stopped after it was cut off', { todo: PENDING }, async (w) => {
  const [, finished, interrupted, stopped] = w.agents
  finished.bucket = 'stalled' // its turn is over
  await w.minute()
  w.offline = true
  await w.run(3 * MIN)
  assert.deepEqual(w.agents.map((a) => a.failedAt > 0), [true, false, true, true])
  Object.assign(interrupted, { failedAt: 0, netStopAt: 0 }) // Esc is the last word there now
  stopped.bucket = 'resting' // `claude stop`, its process still there
  const at = await away(w, 30 * MIN)
  await until(w, 10 * MIN, () => working(w) === 1, 'the job at work again')
  await quiet(w)
  assert.deepEqual(told(w, at), [1, 0, 0, 0])
})

scene('a job that goes on by itself is not told to', { todo: PENDING }, async (w) => {
  const at = await away(w, 30 * MIN)
  w.request(w.agents[0]) // its own retry
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  await quiet(w)
  assert.deepEqual(told(w, at), [0, 1, 1, 1])
})

scene('told something after its answer stopped halfway, or done with a later turn: nothing for either', { todo: PENDING, answer: (a) => (a.name === 'j1' ? 8 * MIN : 1000) }, async (w) => {
  const [slow, finished, waits] = w.agents
  for (const a of [slow, finished, waits]) w.cutOff(a, HALFWAY[0])
  w.message(slow) // the user's: its answer takes 8 minutes
  w.message(finished)
  await w.pass(2000)
  assert.ok(finished.replyAt > w.t - 2000)
  finished.bucket = 'stalled'
  await until(w, 10 * MIN, () => working(w) === 3, 'the job nobody told anything at work again')
  await quiet(w)
  assert.deepEqual(told(w), [0, 0, 1, 0])
})

scene('Agentville restarts while the network is away: each job is told once when it is back', { todo: PENDING }, async (w) => {
  await away(w, 20 * MIN)
  w.start()
  await back(w, await away(w, 20 * MIN))
  await quiet(w)
})

scene('on the pool: each job is told once there, and the fleet stays', { todo: PENDING, active: 'pool', accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) } }, async (w) => {
  const at = await away(w, 40 * MIN)
  await back(w, at)
  await quiet(w)
  assert.deepEqual([w.switches, w.active, w.poolOut()], [[], 'pool', false])
})

scene('auto-switch off: each job is told once all the same', { todo: PENDING, auto: false }, async (w) => {
  await back(w, await away(w, 40 * MIN))
  await quiet(w)
  assert.deepEqual(w.switches, [])
})

scene('the account has run out when the network is back, and no other has room: nobody hears anything before its reset, then each job once', { todo: PENDING, pool: 'none', accounts: { A: acct({ five: 10, fiveIn: 3 * H, week: 20 }), B: acct({ week: 100 }) } }, async (w) => {
  w.accounts.A.five = 100 // used elsewhere
  const at = await away(w, 40 * MIN)
  assert.equal(cutOff(w), 4)
  await w.run(w.accounts.A.fiveAt - w.t - MIN)
  assert.deepEqual(w.sent, [])
  await back(w, at)
  await quiet(w)
  assert.equal(w.sent.length, 4)
})

scene('the account has run out when the network is back, and another one has room: the fleet moves there and each job is told once', { todo: PENDING, accounts: { A: acct({ five: 10, week: 20 }), B: acct({ fiveIn: 30 * MIN }) } }, async (w) => {
  w.accounts.A.five = 100
  await back(w, await away(w, 40 * MIN))
  await quiet(w)
  assert.deepEqual([w.switches.map((s) => s.to), w.active], [['B'], 'B'])
})

scene('the network is away for hours with every other account out: the fleet never moves to the pool for it', { accounts: { A: acct({ five: 90, fiveIn: 2 * H, week: 20, tokenIn: H }), B: acct({ week: 100 }) } }, async (w) => {
  for (let i = 0; i < 4; i++) { w.offline = true; await w.run(90 * MIN); w.offline = false; await w.run(3 * MIN) }
  assert.deepEqual([w.switches, w.active], [[], 'A'])
})
