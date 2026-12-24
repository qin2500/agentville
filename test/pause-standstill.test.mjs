/**
 * Standstills with fixed times, each on the simulated fleet of pause-world.mjs: jobs that wait, whose processes have ended or stayed on the login from
 * before a move, and a pool that works again before the account in use does. The random nights of pause-sim.test.mjs reach such an hour only by chance, and another one
 * after every change of the server. Minutes count from the start. Fake clock and temp dirs only.
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, MIN, H, HALFWAY, OPUS, SONNET, NOW, DAY } from './pause-world.mjs'

const NAMES = ['j1', 'j2', 'j3']
mock.method(console, 'warn', () => {})

/** The minutes since the start: of a time, of the first reply after `from`, of the messages, of the notices (`left`: the ones that name a job). */
const clock = (w) => {
  const start = w.t, min = (at) => (at - start) / MIN
  const to = async (minute) => { await w.run(minute * MIN - (w.t - start)) }
  const reply = async (from, until) => { while (min(w.t) < until) { await w.minute(); const at = Math.min(...w.agents.map((a) => a.replyAt).filter((t) => min(t) > from)); if (at < Infinity) return min(at) } return null }
  const left = (from, until) => w.notices.filter((n) => n.type === 'left' && min(n.at) >= from && min(n.at) <= until).flatMap((n) => n.ids || [n.id]).map((id) => w.agents.find((a) => a.id === id).name).sort()
  const stopped = () => w.notices.filter((n) => n.title === 'Agents stopped').map((n) => min(n.at))
  return { start, min, to, reply, left, stopped }
}
const between = (value, low, high, what) => assert.ok(value !== null && value >= low && value <= high, `${what}: minute ${value}, not ${low} to ${high}`)

/**
 * Minute 5: the pool refuses all three (`refuse`); 25: their processes end; 30: account B has room again, but neither of their models, which
 * nobody knows yet, and the fleet moves there; 60: the user opens all three, and B refuses them; 90: the pool works.
 */
async function strandedOnB(refuse) {
  const w = createWorld({ accounts: { A: acct({ week: 95, weekIn: 90 * H }), B: acct({ five: 100, fiveIn: 20 * H }) }, active: 'pool', pool: 'up', agents: NAMES, ends: NAMES, stopped: [], models: { j3: 'sonnet' } })
  const c = clock(w)
  await c.to(5)
  Object.assign(w, refuse)
  for (const a of w.agents) w.message(a, false, true)
  await c.to(25)
  for (const a of w.agents) { Object.assign(a, { live: false, liveBefore: a.liveSince, liveSince: 0, endedAt: w.t, answering: null }); w.ended.push({ id: a.id, name: a.name, at: w.t }) }
  await c.to(30)
  Object.assign(w.accounts.B, { five: 0, fiveAt: w.t + 5 * H, opusOut: c.start + 30 * H, sonnetOut: c.start + 30 * H })
  await c.to(60)
  assert.equal(w.active, 'B')
  for (const a of w.agents) w.open(a)
  await c.to(90)
  Object.assign(w, { pool: 'up', poolAdmin: false })
  return { w, ...c }
}

test('after an administrator stop the pool is tried again 45 minutes later, also when the jobs that showed it have ended', async () => {
  const { w, reply } = await strandedOnB({ poolAdmin: true })
  between(await reply(60, 400), 90, 115, 'somebody works') // 5 hours after the stop while that was forgotten with the last process
  await w.run(5 * MIN)
  assert.equal(w.active, 'pool')
  assert.ok(w.agents.every((a) => a.replyAt > w.t - 20 * MIN), 'all three work')
  w.done()
})

// KNOWN GAP: a pool that refused without naming a reset isn't tried again for 5 hours, although it works from minute 90, and by then nobody
// is left to go on. So they stand until the user opens one. What this keeps: the user is told, by name, and then it goes on. Rare: none of 112
// refusals of a real pool in 60 days came without a reset. Once the pool is tried sooner, `null` here becomes a minute.
test('after a quota without a reset nobody goes on by itself (known gap), but the user hears of every job and can go on', async () => {
  const { w, to, reply, left, stopped } = await strandedOnB({ pool: 'out', poolBackAt: null })
  assert.equal(await reply(60, 300), null)
  between(stopped()[0], 5, 10, 'told that all stopped')
  between(stopped()[1], 60, 75, 'told again after they were refused on B')
  assert.deepEqual(left(30, 60), NAMES)
  assert.deepEqual(left(230, 260), NAMES) // the fleet has moved to A, which has room
  await to(300)
  w.open(w.agents[0])
  between(await reply(300, 360), 300, 305, 'the job that the user opens works')
  w.done()
})

test('while the network is away nobody else is asked, also when the job that it cut off has ended', async () => {
  const w = createWorld({ accounts: { A: acct({ five: 100, fiveIn: 5 * H }), B: acct({ week: 100, weekIn: 60 * H }) }, active: 'pool', pool: 'up', agents: NAMES, ends: ['j1'], stopped: [] })
  const { start, min, to, reply } = clock(w)
  await to(5)
  Object.assign(w, { pool: 'out', poolBackAt: start + 40 * MIN, poolSays: null })
  for (const a of w.agents) w.message(a, false, true)
  await to(38)
  Object.assign(w, { offline: true, apiAway: true }) // the job asked at the reset, minute 40, is cut off, and its process ends an hour later
  await to(170)
  assert.deepEqual(w.ended.map((e) => e.name), ['j1'])
  assert.deepEqual(w.sent.filter((m) => min(m.at) > 38).map((m) => m.id), [w.agents[0].id])
  w.offline = false // Anthropic's own host stays away, which the pool doesn't need
  between(await reply(170, 360), 170, 210, 'somebody works') // 266 while the cut-off was forgotten with its job
  w.done()
})

test('a job that a failed restart left on the pool goes on once the reset that the pool named is over', async () => {
  // Minute 5: the pool, where only j3 still is, refuses it until minute 180; 30: the fleet moves from A to B for a model, which doesn't reach j3.
  const w = createWorld({ accounts: { A: acct({ five: 20 }), B: acct({ five: 10 }) }, active: 'A', pool: 'up', agents: NAMES, stopped: [], models: { j3: 'sonnet' }, lastChange: { from: 'pool', to: 'A', restart: { jobs: [] } } })
  const { start, min, to } = clock(w), [j1, j2, j3] = w.agents
  Object.assign(j3, { env: 'pool', liveSince: start - 8 * H, respawnFails: Infinity })
  await to(5)
  Object.assign(w, { pool: 'out', poolBackAt: start + 180 * MIN })
  w.message(j3, false, true)
  await to(30)
  w.accounts.A.opusOut = true
  for (const a of [j1, j2]) w.refuse(a, OPUS)
  await to(179)
  assert.equal(w.active, 'B')
  assert.ok(w.sent.filter((m) => m.id === j3.id).length <= 2, 'no more than two messages that can\'t help') // known: a refusal there counts as one from before the move
  await to(230)
  between(min(j3.replyAt), 180, 225, 'j3 works')
  w.done()
})

test('when nobody runs, the fleet stays on the pool rather than move to an account known to lack the models of the jobs', async () => {
  // Minute 5: account B lacks both models, so the fleet goes to the pool; 20: that is out until 200; 40: every process ends. B has room all the time.
  const w = createWorld({ accounts: { A: acct({ week: 100, weekIn: 90 * H }), B: acct({ five: 10 }) }, active: 'B', pool: 'up', agents: NAMES, ends: NAMES, stopped: [], models: { j3: 'sonnet' } })
  const { start, to, reply } = clock(w)
  await to(5)
  Object.assign(w.accounts.B, { opusOut: start + 30 * H, sonnetOut: start + 30 * H })
  for (const a of w.agents) w.refuse(a, a.model === 'opus' ? OPUS : SONNET)
  await to(20)
  assert.equal(w.active, 'pool')
  Object.assign(w, { pool: 'out', poolBackAt: start + 200 * MIN })
  for (const a of w.agents) w.message(a, false, true)
  await to(40)
  for (const a of w.agents) { Object.assign(a, { live: false, liveBefore: a.liveSince, liveSince: 0, endedAt: w.t, answering: null }); w.ended.push({ id: a.id, name: a.name, at: w.t }) }
  await to(200)
  assert.deepEqual(w.switches.map((s) => s.to), ['pool'])
  await to(220)
  for (const a of w.agents) w.open(a)
  between(await reply(220, 400), 220, 225, 'the jobs that the user opens work') // on B they'd be refused, and the pool isn't tried again at once
  w.done()
})

/**
 * Minute 5: the network cuts off j1 (opus), the pool refuses the two others (sonnet) until 75, and the fleet pauses; 20: j1's process ends, at about 65 theirs.
 * At about 80 the user hears that nobody is left who could try the pool, and opens j2 and j3 (`open`), which stop again while the network is `away`, or the pool
 * is out; they end (`ends`), and from `back` on everything works, but nobody runs. For days nobody would.
 */
for (const { what, quota = false, away, open, ends, back } of [
  { what: 'cut off by the network again', away: 100, open: 110, ends: 130, back: 250 },
  { what: 'refused by the pool again', quota: true, away: 100, open: 110, ends: 130, back: 250 },
  { what: 'cut off again within the hour', away: 82, open: 84, ends: 90, back: 95 },
]) test(`when the jobs that the user opened after "nobody is left" have stopped again, the user hears of all that wait, at most once an hour: ${what}`, async () => {
  const w = createWorld({ accounts: { A: acct({ week: 100, weekIn: 90 * H }) }, active: 'pool', pool: 'up', agents: NAMES, ends: NAMES, stopped: [], models: { j2: 'sonnet', j3: 'sonnet' } })
  const { start, to, min, left } = clock(w), [j1, j2, j3] = w.agents
  const end = (a) => { if (a.live) { Object.assign(a, { live: false, liveBefore: a.liveSince, liveSince: 0, endedAt: w.t, answering: null }); w.ended.push({ id: a.id, name: a.name, at: w.t }) } }
  const rounds = (from, until) => [...new Set(w.notices.filter((n) => n.type === 'left' && min(n.at) >= from && min(n.at) <= until).map((n) => Math.round(min(n.at))))]
  await to(5)
  Object.assign(w, { poolRefuses: 'sonnet', poolBackAt: start + 75 * MIN })
  j1.offline = 1e6
  w.cutOff(j1, HALFWAY[0])
  for (const a of [j2, j3]) w.message(a, false, true)
  await to(20)
  end(j1)
  await to(75)
  Object.assign(w, { pool: 'up', poolRefuses: '', poolBackAt: null })
  await to(away)
  assert.deepEqual(left(75, away), NAMES) // also j1, which the pool never refused
  Object.assign(w, quota ? { pool: 'out', poolBackAt: start + back * MIN } : { offline: true, apiAway: true })
  await to(open)
  for (const a of [j2, j3]) w.open(a)
  await to(ends)
  for (const a of [j2, j3]) end(a)
  await to(back)
  Object.assign(w, { offline: false, apiAway: false, pool: 'up', poolBackAt: null })
  await to(780) // 12 hours after the first one it may come again anyway
  const [first, second, ...more] = rounds(75, 780)
  between(second ?? null, Math.max(ends, first + 60), Math.max(back, first + 60) + 25, 'the user hears of it again')
  assert.deepEqual(left(second - 1, second + 1), NAMES)
  assert.deepEqual(more, []) // nothing has changed since
  w.done()
})

test('a job whose model is out for 20 hours goes on after that reset, and one whose process has ended meanwhile is named once', async () => {
  // Minute 5: sonnet is out on the only account for 20 hours; j2 and j3 use it. 60: j2's process ends.
  const w = createWorld({ accounts: { A: acct({ five: 5, week: 10 }) }, active: 'A', pool: 'none', agents: NAMES, ends: [], stopped: [], models: { j2: 'sonnet', j3: 'sonnet' } })
  const { start, to, min } = clock(w), [, j2, j3] = w.agents, over = 5 + 20 * 60
  w.burn = 0.01
  await to(5)
  w.accounts.A.sonnetOut = start + over * MIN
  for (const a of [j2, j3]) w.message(a, false, true)
  await to(60)
  Object.assign(j2, { live: false, liveBefore: j2.liveSince, liveSince: 0, endedAt: w.t, answering: null })
  w.ended.push({ id: j2.id, name: j2.name, at: w.t })
  await to(over)
  assert.ok(min(j3.limitStopAt) < 10) // 20 hours ago: older than a stop may be, counted from the stop
  await to(over + 20)
  between(min(j3.replyAt), over, over + 20, 'j3 works again')
  await to(over + 10 * 60)
  const own = w.notices.filter((n) => n.type === 'left' && (n.ids || [n.id]).includes(j2.id)).map((n) => min(n.at)) // the one with the names, on the row of one that works, doesn't count
  assert.equal(own.length, 1, `told at ${own}`)
  between(own[0], over, over + 20, 'j2 is named')
  w.done()
})

test('nobody hears that all accounts are out while another one has room: the fleet goes there', async () => {
  const w = createWorld({ accounts: { A: acct({ five: 50 }), B: acct({ five: 10 }) }, active: 'A', pool: 'none', agents: NAMES, ends: [], stopped: [] })
  const { to, min, stopped } = clock(w)
  w.burn = 0.02
  await to(5)
  Object.assign(w.accounts.A, { five: 100 })
  for (const a of w.agents) w.message(a, false, true)
  await to(120)
  assert.deepEqual(w.switches.map((s) => s.to), ['B'])
  between(min(w.switches[0].at), 0, 10, 'the fleet moves')
  assert.deepEqual(stopped(), [])
  assert.ok(w.agents.every((a) => min(a.replyAt) > 100))
  w.done()
})

test('after a free reset that may have been used no second one is spent while the usage still shows the old numbers', async () => {
  // All three accounts are out for their week. B and C have one free reset each; the one on B works, but the answer doesn't say so, and B's usage shows it 8 minutes later.
  const grant = (id) => ({ atLimit: true, grants: [{ id: `free-${id}`, type: 'full', label: 'Free reset', left: 1, total: 1, usableNow: true, needsLimit: false, startsAt: null, endsAt: NOW + 9 * DAY, clears: ['five_hour', 'seven_day'] }] })
  const freeReset = (world, id) => { world.accounts[id].resets = { atLimit: true, grants: [] }; world.refill(id, { lag: 8 * MIN }); return { outcome: 'unconfirmed', message: '' } }
  const out = { week: 100, weekIn: 90 * H }, w = createWorld({ accounts: { A: acct({ five: 5, week: 50 }), B: acct({ ...out, resets: grant('B') }), C: acct({ ...out, resets: grant('C') }) }, freeReset, active: 'A', pool: 'none', agents: NAMES, ends: [], stopped: [] })
  const { min, to, reply } = clock(w)
  w.burn = 0.01
  await to(5)
  w.accounts.A.week = 100
  for (const a of w.agents) w.message(a, false, true)
  between(await reply(6, 60), 6, 25, 'somebody works again')
  await to(60)
  assert.equal(w.freeResets.length, 1, `free resets: ${JSON.stringify(w.freeResets.map((x) => [x.id, min(x.at)]))}`)
  w.done()
})

test('a job told to go on after a move is told again only once its process has started anew', async () => {
  // Minute 5: A is out, the fleet goes to B, and all are told. A little later j1 is refused once more, as by the login from before.
  const w = createWorld({ accounts: { A: acct({ five: 50 }), B: acct({ five: 10 }) }, active: 'A', pool: 'none', agents: NAMES, ends: [], stopped: [] })
  const { min, to } = clock(w), [j1] = w.agents, told = () => w.sent.filter((m) => m.id === j1.id && m.text === RESUME_TEXT).map((m) => m.at)
  w.burn = 0.02
  await to(5)
  w.accounts.A.five = 100
  for (const a of w.agents) w.message(a, false, true)
  await w.pass(10e3) // the refusals come before the move, so that the move itself tells them
  while (!told().length && min(w.t) < 30) await w.minute()
  assert.equal(w.active, 'B')
  await w.run(MIN)
  w.refuse(j1)
  await to(60)
  assert.equal(told().length, 2)
  assert.ok(w.restarts.some((r) => r.name === 'j1' && r.at > told()[0] && r.at <= told()[1]), `told at ${told().map(min)}, restarted at ${w.restarts.map((r) => `${r.name} ${min(r.at)}`)}`)
  assert.ok(min(j1.replyAt) > 50)
  w.done()
})

test('the notice that nobody is left to ask does not come again with every return of the network', async () => {
  // A is out until minute 60, its login can't be read from 50 on, and every process ends at 40. From 90 to 570 the network drops for 3 minutes every 20 minutes.
  const w = createWorld({ accounts: { A: acct({ five: 100, fiveIn: H, tokenIn: 50 * MIN }) }, active: 'A', pool: 'none', agents: NAMES, ends: NAMES, stopped: [] })
  const { to, min } = clock(w), told = (a) => w.notices.filter((n) => n.type === 'left' && (n.ids || [n.id]).includes(a.id)).map((n) => Math.round(min(n.at)))
  await to(5)
  for (const a of w.agents) w.message(a, false, true)
  await to(40)
  for (const a of w.agents) if (a.live) { Object.assign(a, { live: false, liveBefore: a.liveSince, liveSince: 0, endedAt: w.t, answering: null }); w.ended.push({ id: a.id, name: a.name, at: w.t }) }
  await to(90)
  for (let m = 90; m < 570; m += 20) {
    Object.assign(w, { offline: true, apiAway: true })
    await to(m + 3)
    Object.assign(w, { offline: false, apiAway: false })
    await to(m + 20)
  }
  for (const a of w.agents) assert.equal(told(a).length, 1, `${a.name}: told at ${told(a)}`)
  w.done()
})

test('the reset that "Agents stopped" names is one after which somebody can go on, not that of one model on an account that is out', async () => {
  // Minute 5: j1's model is out until 100, and there is no other account. Minute 30: this one is out until 240, so at 100 nobody can work.
  const w = createWorld({ accounts: { A: acct({ five: 5, week: 10 }) }, active: 'A', pool: 'none', agents: NAMES, ends: [], stopped: [], models: { j2: 'sonnet', j3: 'sonnet' } })
  const { start, to, min, stopped } = clock(w), [j1] = w.agents, inWords = (at) => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  const names = () => w.notices.filter((n) => n.title === 'Agents stopped').map((n) => [100, 240].filter((m) => n.message.includes(inWords(start + m * MIN))).join())
  w.burn = 0.01
  await to(5)
  w.accounts.A.opusOut = start + 100 * MIN
  w.message(j1, false, true)
  await to(30)
  assert.deepEqual(names(), ['100'])
  w.accounts.A.five = 100
  for (const a of w.agents.slice(1)) w.message(a, false, true)
  await to(95)
  assert.deepEqual(names(), ['100', '240'], `told at ${stopped()}`)
  assert.equal(min(w.accounts.A.fiveAt), 240)
  w.done()
})

test('a job that waited for its model while Agentville was off, until more than 12 hours after the reset, is named once', async () => {
  // Minute 5: j1's model is out until 60, the others work on. From 30 to 810 Agentville is off. The processes stay.
  const w = createWorld({ accounts: { A: acct({ five: 5, week: 10 }) }, active: 'A', pool: 'none', agents: NAMES, ends: [], stopped: [], models: { j2: 'sonnet', j3: 'sonnet' } })
  const { start, to, min } = clock(w), [j1] = w.agents, own = () => w.notices.filter((n) => n.type === 'left' && (n.ids || [n.id]).includes(j1.id)).map((n) => Math.round(min(n.at)))
  w.burn = 0.01
  await to(5)
  w.accounts.A.opusOut = start + 60 * MIN
  w.message(j1, false, true)
  await to(30)
  w.stop()
  await to(60 + 12.5 * 60)
  await w.start()
  await to(60 + 15 * 60)
  assert.equal(own().length, 1, `named at ${own().slice(0, 5)}, told at ${w.sent.filter((m) => m.id === j1.id).map((m) => `${min(m.at).toFixed(1)} ${m.by}`)}`)
  between(own()[0], 60 + 12.5 * 60, 60 + 12.5 * 60 + 10, 'j1 is named')
  w.done()
})
