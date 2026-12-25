// The pool can't sign in to its own accounts ("Gateway upstream account authentication failed", 503). That may be one of
// them, so a job that was refused goes on when another one gets a reply there; with every job refused the pool is out, like
// one whose quota is used up. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { POOL_DOWN_NOTICE } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H } from './pause-world.mjs'

const JOBS = ['j1', 'j2', 'j3', 'j4']
const OUT = { A: acct({ week: 100 }), B: acct({ week: 100 }) } // out for days
const LITTLE = { A: acct({ week: 100 }), B: acct({ five: 80, fiveIn: 3 * H }) } // B has 20 % left: too little to leave a pool that works
/** Four jobs at work on a pool that works, each at its own second of the minute. */
const scene = (name, options, body) => test(name, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, active: 'pool', pool: 'up', stopped: [], burn: 0.1, jitter: (a) => JOBS.indexOf(a.name) * 10_000 + 5000, ...options })
  try {
    await w.run(10 * MIN)
    assert.deepEqual([w.active, w.sent, w.switches, working(w)], ['pool', [], [], 4], 'before')
    await body(w)
  } finally { w.done() }
})
const working = (w) => w.agents.filter((a) => a.bucket === 'building' && !a.waiting).length
const refused = (w) => w.agents.filter((a) => a.poolDownAt).length
const told = (w, after = 0) => w.agents.map((a) => w.continues(a.name).filter((m) => m.at >= after).length)
const pauses = (w) => w.sent.filter((m) => m.text !== RESUME_TEXT)
/** `ms` pass minute by minute with the fleet in `state` all the time. */
const stays = async (w, state, ms) => { for (const end = w.t + ms; w.t < end;) { await w.minute(); assert.equal(w.state(), state, `${(w.t - NOW) / MIN} min`) } }
const until = async (w, max, done, what) => { for (const end = w.t + max; !done(); await w.minute()) assert.ok(w.t < end, `not within ${max / MIN} min: ${what}`) }
/** Each message since `after` asks one job to go on, and long after the one before: its answer is known. */
const oneAtATime = (w, after = 0) => {
  const asked = w.sent.filter((m) => m.at >= after)
  assert.deepEqual([...new Set(asked.map((m) => m.text))], [RESUME_TEXT])
  for (const [i, m] of asked.slice(1).entries()) assert.ok(m.at - asked[i].at >= 10 * MIN, `${(m.at - asked[i].at) / MIN} min between two`)
}
/** The pool refuses every job from now on, and each has tried. */
const refuseAll = async (w) => { w.poolAdmin = true; await until(w, 2 * MIN, () => refused(w) === 4, 'every job refused') }

// ---- one job is refused, the others still get replies ----

scene('one job is refused while the others still get replies: it is told to go on once, after the next reply there', { accounts: OUT }, async (w) => {
  const a = w.agents[1]
  w.poolAdmin = ['j2']
  await until(w, 2 * MIN, () => a.poolDownAt, 'j2 refused')
  w.poolAdmin = false
  const at = a.poolDownAt
  await until(w, 10 * MIN, () => w.sent.length, 'told to go on')
  assert.ok(w.agents.some((x) => x !== a && x.replyAt > at && x.replyAt < w.sent[0].at + MIN))
  await stays(w, 'running', H)
  assert.deepEqual(told(w), [0, 1, 0, 0])
  assert.deepEqual([pauses(w), w.switches, working(w)], [[], [], 4])
})

scene('nobody gets a reply for some minutes: the refused job hears nothing until somebody does', { accounts: OUT }, async (w) => {
  const a = w.agents[1]
  w.poolAdmin = ['j2']
  await until(w, 2 * MIN, () => a.poolDownAt, 'j2 refused')
  w.poolAdmin = false
  for (const x of w.agents) if (x !== a) x.replyAt = Math.min(x.replyAt, a.poolDownAt - 1000) // theirs came before
  w.burn = 0 // the others are each in a long step
  await stays(w, 'running', 3 * MIN)
  assert.deepEqual(w.sent, [])
  w.burn = 0.1
  await until(w, 10 * MIN, () => w.sent.length, 'told to go on')
  await stays(w, 'running', 30 * MIN)
  assert.deepEqual([told(w), w.switches, working(w)], [[0, 1, 0, 0], [], 4])
})

scene('one job is refused each time and the others never: it is told 3 times in 5 hours, the pool is not out', { accounts: { A: acct({ week: 100 }), B: acct({ five: 0, week: 80 }) } }, async (w) => {
  w.poolAdmin = ['j2']
  await stays(w, 'running', 6 * H)
  assert.ok(w.continues('j2').length, 'told to go on')
  assert.ok(w.most() <= 3, `${w.most()} in 5 hours`)
  assert.deepEqual([told(w).filter((_, i) => i !== 1), pauses(w), w.tooMany()], [[0, 0, 0], [], []])
  assert.ok(w.notices.filter((n) => n.type === 'limit').length <= 1, 'the user hears of it once')
  assert.deepEqual([w.poolOut(), w.switches, working(w)], [false, [], 3])
})

// ---- every job is refused ----

scene('every job is refused: the fleet leaves for an account with little room and each job is told once; it tries the pool again only 45 min after the last refusal', { accounts: LITTLE }, async (w) => {
  await refuseAll(w)
  await until(w, 10 * MIN, () => w.active === 'B', 'off the pool')
  const [move] = w.moves
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  assert.deepEqual(told(w), [1, 1, 1, 1])
  assert.ok(w.sent.every((m) => m.at > move), 'after the move')
  assert.ok(w.agents.every((a) => a.env === 'personal'))
  await until(w, 2 * H, () => working(w) === 0, 'the account is out too')
  await w.run(w.accounts.B.fiveAt - w.t + 15 * MIN) // its reset
  for (const s of w.switches.filter((x) => x.to === 'pool')) assert.ok(s.at - s.poolAdminAt >= 45 * MIN, `back ${(s.at - s.poolAdminAt) / MIN} min after a refusal`)
  assert.deepEqual([w.active, working(w), w.state()], ['B', 4, 'running'])
  assert.deepEqual([w.tooMany(), w.tooEarly()], [[], []])
})

scene('the pool works again after 20 min, and by then no account has room: the fleet is back there an hour after it was refused', { accounts: { A: acct({ week: 100 }), B: acct({ five: 87, fiveIn: 4 * H }) } }, async (w) => {
  await refuseAll(w)
  const at = w.poolAdminAt
  await until(w, 10 * MIN, () => w.active === 'B', 'off the pool')
  w.burn = 0.5
  await w.run(at + 20 * MIN - w.t)
  w.poolAdmin = false
  await until(w, 20 * MIN, () => working(w) === 0, 'the account is out too')
  await w.run(at + H - w.t)
  assert.deepEqual([w.active, w.switches.map((s) => s.to)], ['pool', ['B', 'pool']])
  await until(w, 5 * MIN, () => working(w) === 4, 'every job at work again')
  assert.deepEqual([w.state(), w.tooMany()], ['running', []])
})

scene('two jobs are refused this way and two for their quota: that is every job too', { accounts: LITTLE, models: { j3: 'sonnet', j4: 'sonnet' } }, async (w) => {
  w.poolAdmin = ['j1', 'j2']
  w.poolRefuses = 'sonnet'
  await until(w, 10 * MIN, () => w.active === 'B', 'off the pool')
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  assert.deepEqual([told(w), w.switches.length], [[1, 1, 1, 1], 1])
})

scene('Agentville restarts right after the last refusal: the same', { accounts: LITTLE }, async (w) => {
  w.stop()
  await refuseAll(w)
  assert.deepEqual(w.switches, [])
  w.start()
  await until(w, 10 * MIN, () => w.active === 'B', 'off the pool')
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  await w.run(20 * MIN)
  assert.deepEqual([told(w), w.switches.length], [[1, 1, 1, 1], 1])
})

scene('every job is refused and no account has room: one job is asked at a time, and a reply starts all the others', { accounts: OUT }, async (w) => {
  await refuseAll(w)
  await until(w, 10 * MIN, () => w.state() === 'paused', 'the pool is out')
  assert.equal(w.poolOut(), true)
  await stays(w, 'paused', 3 * H)
  assert.ok(w.sent.length >= 2, 'asked now and then')
  oneAtATime(w)
  const at = w.t
  w.poolAdmin = false
  await until(w, H, () => working(w) === 4, 'every job at work again')
  await stays(w, 'running', H)
  assert.deepEqual([told(w, at), working(w), w.switches], [[1, 1, 1, 1], 4, []])
  assert.deepEqual(pauses(w), [], 'all were stopped: nobody is told to wait')
})

scene('the pool refuses for 11 hours: 3 questions in 5 hours to one job, one notice, and it all goes on after it', { accounts: OUT }, async (w) => {
  await refuseAll(w)
  await until(w, 10 * MIN, () => w.state() === 'paused', 'the pool is out')
  await stays(w, 'paused', 11 * H)
  oneAtATime(w)
  assert.ok(w.most() <= 3, `${w.most()} to one job in 5 hours`)
  assert.deepEqual(w.tooMany(), [])
  assert.ok(w.t - w.sent.at(-1).at <= H, 'still asked at the end')
  assert.equal(w.notices.filter((n) => n.title === POOL_DOWN_NOTICE.title).length, 1)
  w.poolAdmin = false
  await until(w, H, () => working(w) === 4, 'every job at work again')
  assert.deepEqual(w.switches, [])
})

scene('Agentville restarts while the pool refuses: nobody is asked sooner for it', { accounts: OUT }, async (w) => {
  await refuseAll(w)
  await until(w, 2 * H, () => w.sent.length === 1, 'the first question')
  w.start()
  await stays(w, 'paused', 2 * H)
  oneAtATime(w)
  w.poolAdmin = false
  await until(w, H, () => working(w) === 4, 'every job at work again')
})

scene('an account has room again while the pool refuses: the fleet leaves for it, each job is told once', { accounts: { A: acct({ week: 100 }), B: acct({ fiveIn: 2 * H }) } }, async (w) => {
  await refuseAll(w)
  await until(w, 10 * MIN, () => w.state() === 'paused', 'the pool is out')
  await until(w, 2 * H, () => w.active === 'B', 'off the pool')
  assert.ok(w.t >= NOW + 2 * H)
  const [move] = w.moves
  await until(w, 10 * MIN, () => working(w) === 4, 'every job at work again')
  await stays(w, 'running', 30 * MIN)
  assert.deepEqual([told(w, move), w.switches.length], [[1, 1, 1, 1], 1])
})

// ---- auto-switch off ----

for (const [what, accounts] of [['an account has room', LITTLE], ['no account has room', OUT]]) {
  scene(`auto-switch off, every job is refused and ${what}: no switch, and nobody is asked anything`, { accounts, auto: false }, async (w) => {
    await refuseAll(w)
    await stays(w, 'running', 6 * H)
    assert.deepEqual([w.sent, w.switches, w.active, refused(w)], [[], [], 'pool', 4])
  })
}

scene('auto-switch off, one job is refused while the others get replies: it is told once all the same', { accounts: OUT, auto: false }, async (w) => {
  w.poolAdmin = ['j2']
  await until(w, 2 * MIN, () => w.agents[1].poolDownAt, 'j2 refused')
  w.poolAdmin = false
  await until(w, 10 * MIN, () => w.sent.length, 'told to go on')
  await stays(w, 'running', H)
  assert.deepEqual([told(w), pauses(w), w.switches, working(w)], [[0, 1, 0, 0], [], [], 4])
})

// ---- the notice about its administrator ----

const ONE = () => ({ accounts: { A: acct({ five: 100, fiveIn: 50 * MIN }) } })
const notices = (w) => w.notices.filter((n) => n.title === POOL_DOWN_NOTICE.title).length
/** The pool refuses `a` while the others are each in a long step, so nobody has had a reply there since. */
const refuse = async (w, a) => {
  w.poolAdmin = [a.name]
  await until(w, 9 * MIN, () => a.poolDownAt, `${a.name} refused`)
  for (const x of w.agents) if (x !== a) x.replyAt = Math.min(x.replyAt, a.poolDownAt - 1000)
  w.burn = 0; await w.run(3 * MIN); w.burn = 0.1
}
/** From the pool to A once that has room, and 15 minutes of work there; then A is used up. */
const visitA = async (w) => { await until(w, H, () => w.active === 'A', 'A has room again'); await w.run(15 * MIN); w.accounts.A.five = 100 }

for (const pause of [0, 3]) scene(`one job is refused, the fleet leaves the pool and is back within the hour, that job ${pause ? 'between two turns' : 'at work'} just then: the user hears of the same outage once`, ONE(), async (w) => {
  const a = w.agents[2]
  await refuse(w, a)
  assert.equal(notices(w), 1)
  await visitA(w)
  await until(w, 9 * MIN, () => { if (pause && w.active === 'A') w.finishTurn(a, pause * MIN); return w.active === 'pool' }, 'back on the pool')
  await refuse(w, a)
  await w.run(5 * MIN)
  assert.equal(notices(w), 1, 'the same outage')
})

for (const [when, between] of [['', async () => {}], [', the server started again in between', async (w) => { w.start(); await w.run(5 * MIN) }], [' 3 hours later', (w) => w.run(3 * H)]]) scene(`the job that was refused is done with its work, the pool works again, and it refuses another one${when}: the user hears of the second outage too`, ONE(), async (w) => {
  const [a, , done] = w.agents
  await refuse(w, done)
  assert.equal(notices(w), 1)
  await until(w, H, () => w.active === 'A', 'A has room again')
  await w.run(5 * MIN)
  w.finishTurn(done, 12 * H)
  w.poolAdmin = false
  await visitA(w)
  await until(w, 9 * MIN, () => w.active === 'pool', 'back on the pool')
  await w.run(10 * MIN)
  await between(w)
  assert.deepEqual([w.active, notices(w), done.poolDownAt, w.agents.filter((x) => x !== done && x.env === 'pool' && x.replyAt > w.changedAt).length], ['pool', 1, 0, 3], 'the pool works for the others')
  await refuse(w, a)
  assert.equal(notices(w), 2, 'another outage')
})
