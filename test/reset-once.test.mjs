// One free reset at a time: the usage can go on saying "100 %" for minutes after one was used, or can't be read just then, and a
// spent reset can't be undone. So for RESET_SHOWS_MS an old reading spends no other one and moves nobody; what happened since still counts.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { RESET_SHOWS_MS } from '../server/autoswitch.mjs'
import { RESET_RETRY_MS } from '../server/free-reset.mjs'
import { acct, createWorld, DAY, H, MIN, NOW, OPUS } from './pause-world.mjs'

const FULL = ['five_hour', 'seven_day']
const resets = (endsIn = 5 * DAY, clears = FULL) => ({ atLimit: true, grants: [{ id: `g${endsIn}`, type: 'full', label: 'full', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: NOW + endsIn, startsAt: null, clears, why: '' }] })
/** Every account is out for hours and has a reset, A's ends first; the agents have just stopped on A. `shows`: ms until the usage shows a reset that was used (or by account). */
function world(t, { ids = ['A', 'B'], shows = 0, outcome = () => 'used', accounts = {}, ...o } = {}) {
  const w = createWorld({ agents: ['j1', 'j2', 'j3'], ...o, accounts: Object.fromEntries(ids.map((id, i) => [id, acct({ resets: resets((i + 2) * DAY), ...accounts[id] })])),
    freeReset: async (w, id) => {
      const x = w.accounts[id], is = outcome(id)
      w.spent.push(id)
      if (is !== 'used') return { outcome: is, message: '' }
      const clears = x.resets.grants[0].clears, full = () => Object.assign(x, { limitAt: 100, ...(x.lifts && { opusOut: false }), ...(clears.includes('five_hour') && { five: 0 }), ...(clears.includes('seven_day') && { week: 0 }) })
      x.resets = null
      const late = shows[id] ?? (Number(shows) || 0)
      if (late) { x.limitAt = Infinity; w.after(late, full) } else full()
      return { outcome: 'used', message: '' }
    } })
  w.spent = []
  t.after(() => w.done())
  return w
}
const moves = (w) => w.switches.map((s) => s.to), works = (w) => w.agents.every((a) => a.bucket === 'building')

for (const first of ['A', 'B']) for (const restart of [false, true]) test(`five accounts, and the usage shows a reset 6 minutes late: one is spent (on ${first}), no more${restart ? ', also when the server restarts meanwhile' : ''}`, async (t) => {
  const w = world(t, { ids: ['A', 'B', 'C', 'D', 'E'], shows: 6 * MIN, pool: 'up', accounts: { [first]: { resets: resets(DAY) } } })
  await w.run(3 * MIN)
  if (restart) w.start()
  await w.run(H)
  assert.deepEqual(w.spent, [first])
  assert.deepEqual(moves(w), first === 'A' ? [] : ['B'], 'nor the pool')
  assert.ok(works(w))
})

test('the account can\'t be read after its reset: no other one is spent, and the agents go on once it can', async (t) => {
  const w = world(t)
  await w.minute()
  assert.deepEqual(w.spent, ['A'])
  w.accounts.A.erroring = true
  await w.run(RESET_SHOWS_MS - 3 * MIN)
  w.accounts.A.erroring = false
  await w.run(5 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  assert.ok(works(w))
})

for (const late of [false, true]) test(`it can't be read for longer than those minutes, also over a restart: the last good reading, ${late ? 'a late one' : 'from before the reset'}, never says it is out; a refusal does`, async (t) => {
  const w = world(t, { ids: ['A', 'B', 'C'], shows: late ? 3 * MIN : 0 })
  await w.run((late ? 3 : 1) * MIN)
  w.accounts.A.erroring = true
  await w.run(20 * MIN)
  w.start()
  await w.run(20 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  Object.assign(w.accounts.A, { five: 100, fiveAt: w.t + 5 * H })
  for (const a of w.agents) w.request(a)
  assert.ok(w.agents[0].limitStopAt)
  await w.run(3 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A', 'B'], ['B']])
})

test('used before anyone was stopped, then unreadable: out for as long as a refusal since says, not for as long as the reading from before the reset did', async (t) => {
  const w = world(t, { stopped: [], accounts: { B: { resets: null } } })
  await w.minute()
  assert.deepEqual(w.spent, ['A'])
  Object.assign(w.accounts.A, { erroring: true, five: 100, fiveAt: w.t + 30 * MIN })
  for (const a of w.agents) w.request(a)
  await w.run(5 * MIN)
  assert.equal(w.state(), 'paused')
  await w.run(30 * MIN)
  w.accounts.B.resets = resets()
  await w.run(5 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
})

test('the week ended by itself and reads as unused, with no end; the refusal named none: unreadable after that, it stays over', async (t) => {
  const w = world(t, { stopped: [], accounts: { A: { five: 0, week: 100, weekIn: 10 * MIN, unnamed: true, resets: null }, B: { resets: null } }, answer: () => 5 * MIN })
  for (const a of w.agents) w.request(a)
  await w.run(11 * MIN)
  assert.equal(w.state(), 'running')
  w.accounts.B.resets = resets()
  w.accounts.A.erroring = true
  await w.run(15 * MIN)
  assert.deepEqual([w.spent, moves(w)], [[], []])
  assert.ok(works(w))
})

test('nor does an old reading move them: not to an account that is reset by itself, nor off for a pace from before', async (t) => {
  const w = world(t, { shows: 8 * MIN, accounts: { B: { fiveIn: 3 * MIN } } })
  await w.run(H)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  assert.ok(works(w))
})

/** 20 s into the next minute agent j1 asks for something, and account A refuses it: `limitAt` 100. */
const refusedSoon = (w) => w.after(20e3, () => { w.accounts.A.limitAt = 100; w.request(w.agents[0]); assert.ok(w.agents[0].limitStopAt) })

test('really out again while the usage is old: a refusal that names its window counts only after those minutes, then the next one is spent, once', async (t) => {
  const w = world(t, { ids: ['A', 'B', 'C'], shows: { A: 5 * H } })
  await w.run(2 * MIN)
  assert.deepEqual(w.spent, ['A'])
  refusedSoon(w)
  await w.run(RESET_SHOWS_MS - 3 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  await w.run(4 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A', 'B'], ['B']])
  await w.run(H)
  assert.deepEqual([w.spent, moves(w)], [['A', 'B'], ['B']])
})

for (const restart of [false, true]) test(`a refusal while the usage is old is over once that shows the reset${restart ? ', also when the server restarts meanwhile' : ''}`, async (t) => {
  const w = world(t, { ids: ['A', 'B', 'C'], shows: 6 * MIN })
  await w.run(2 * MIN)
  refusedSoon(w)
  await w.run(2 * MIN)
  if (restart) w.start()
  await w.run(H)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  assert.ok(works(w))
})

for (const shows of [0, 6 * MIN]) test(`a model's limit from before the reset ends with it, the week at 97 %, ${shows ? 'the usage late' : 'the usage at once'}`, async (t) => {
  const w = world(t, { shows, stopped: [], models: { j2: 'sonnet', j3: 'sonnet' }, accounts: { A: { five: 20, week: 97, opusOut: true, lifts: true } } })
  w.request(w.agents[0])
  assert.equal(w.agents[0].limitText, OPUS)
  await w.run(2 * MIN)
  assert.deepEqual(w.spent, [])
  w.accounts.A.five = 100
  await w.run(shows + 5 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  assert.ok(works(w), 'also the one that uses Opus')
})

for (const [five, week] of [[100, 92], [96, 93]]) test(`a low-priority account at ${five}/${week} % (it counts as out from 87 %): its old usage spends no other reset either`, async (t) => {
  const w = world(t, { shows: 6 * MIN, accounts: { A: { five, week, limitAt: five, lowPriority: true } } })
  await w.run(H)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
})

for (const clears of [FULL, ['five_hour']]) for (const read of [true, false]) test(`the user tells them to go on while the ${read ? 'reading is old' : 'account can\'t be read'}: what refused them before the reset of ${clears.length > 1 ? 'both windows' : 'the 5-hour window'} is over`, async (t) => {
  const w = world(t, { shows: 8 * MIN, answer: () => 90e3, accounts: { A: { resets: resets(DAY, clears) } } })
  await w.run(2 * MIN)
  w.accounts.A.erroring = !read
  for (const a of w.agents) w.message(a, false, true)
  await w.run(6 * MIN) // under way in the first tick: the scan doesn't show the text of the refusal then
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  assert.ok(works(w))
})

for (const week of [40, 97]) test(`a refusal of one model since the reset (the week at ${week} % before it) is no more than that, and stands`, async (t) => {
  const w = world(t, { shows: 8 * MIN, models: { j2: 'sonnet', j3: 'sonnet' }, accounts: { A: { week } } })
  await w.run(2 * MIN)
  for (const a of w.agents) w.message(a) // the user tells them to go on
  w.accounts.A.opusOut = true
  await w.minute()
  assert.equal(w.agents[0].limitText, OPUS)
  const told = w.continues('j1').length
  await w.run(4 * MIN)
  assert.equal(w.agents[0].limitText, OPUS)
  assert.equal(w.continues('j1').length, told, 'not told to go on')
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
})

test('a model that most of them need runs out after the reset, the week at 97 % before it: they move to an account that has it', async (t) => {
  const w = world(t, { shows: 9 * MIN, accounts: { A: { week: 97 }, B: { resets: null } } })
  await w.run(2 * MIN)
  Object.assign(w.accounts.A, { opusOut: true })
  Object.assign(w.accounts.B, { five: 0 })
  for (const a of w.agents) w.message(a)
  await w.run(4 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], ['B']])
})

test('a login that dies after the reset is left as always', async (t) => {
  const w = world(t, { shows: 8 * MIN })
  await w.run(2 * MIN)
  w.accounts.A.dead = true
  await w.run(3 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A', 'B'], ['B']])
})

test('a window that the reset doesn\'t clear counts as it reads', async (t) => {
  const w = world(t, { accounts: { A: { week: 90, resets: resets(DAY, ['five_hour']) } } })
  await w.run(3 * MIN)
  assert.deepEqual(w.spent, ['A'])
  w.accounts.A.week = 100
  await w.run(3 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A', 'B'], ['B']])
})

test('still used up after those minutes: it is out, as before', async (t) => {
  const w = world(t, { shows: 5 * H })
  await w.run(RESET_SHOWS_MS)
  assert.deepEqual(w.spent, ['A'])
  await w.run(3 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A', 'B'], ['B']])
})

for (const pool of ['none', 'up']) test(`a reset that may have been used (unconfirmed): no other one for those minutes, and not that account again, ${pool === 'up' ? 'the pool takes them meanwhile' : 'they wait'}`, async (t) => {
  const w = world(t, { ids: ['A', 'B', 'C'], pool, outcome: (id) => (id === 'A' ? 'unconfirmed' : 'used') })
  await w.minute()
  assert.deepEqual([w.spent, moves(w)], [['A'], pool === 'up' ? ['pool'] : []])
  assert.equal(w.state(), pool === 'up' ? 'running' : 'paused')
  w.start()
  await w.run(RESET_SHOWS_MS - 2 * MIN)
  assert.deepEqual(w.spent, ['A'])
  await w.run(4 * MIN)
  assert.deepEqual([w.spent, moves(w).at(-1)], [['A', 'B'], 'B'], 'then the next one')
})

test('an unconfirmed one is not tried again soon, also after a restart', async (t) => {
  const w = world(t, { ids: ['A'], outcome: () => 'unconfirmed' })
  await w.minute()
  w.start()
  await w.run(RESET_RETRY_MS - 3 * MIN)
  assert.deepEqual(w.spent, ['A'])
  await w.run(5 * MIN)
  assert.deepEqual(w.spent, ['A', 'A'])
})

test('an unconfirmed one that shows later: they go on there', async (t) => {
  const w = world(t, { outcome: () => 'unconfirmed' })
  await w.run(4 * MIN)
  Object.assign(w.accounts.A, { five: 0, week: 0, resets: null })
  await w.run(5 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['A'], []])
  assert.equal(w.state(), 'running')
  assert.ok(works(w))
})

test('the switch to the refilled account fails: no other reset while its usage is old', async (t) => {
  const w = world(t, { ids: ['A', 'B', 'C'], shows: 8 * MIN, accounts: { B: { resets: resets(DAY) } } })
  const real = w.account.switchTo
  let failed = 0
  w.account.switchTo = async () => { failed++; throw Object.assign(new Error('no'), { status: 500 }) }
  await w.run(5 * MIN)
  assert.deepEqual([w.spent, failed], [['B'], 1])
  w.account.switchTo = real
  await w.run(20 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['B'], ['B']])
  assert.ok(works(w))
})

test('only the usage says that this account is out, nobody has stopped yet: a reset on another account, or an unconfirmed one here, changes nothing about that', async (t) => {
  const w = world(t, { shows: 3 * MIN, stopped: [], accounts: { B: { resets: resets(DAY) } } }), real = w.account.switchTo
  w.account.switchTo = async () => { throw Object.assign(new Error('no'), { status: 500 }) }
  await w.minute()
  w.account.switchTo = real
  await w.run(6 * MIN)
  assert.deepEqual([w.spent, moves(w)], [['B'], ['B']], 'it goes there as soon as the usage shows the reset')
  const x = world(t, { stopped: [], outcome: () => 'unconfirmed' })
  await x.run(5 * MIN)
  assert.deepEqual([x.spent, x.state()], [['A'], 'paused'])
  assert.equal((await x.sampler.info()).blocked?.why, 'all accounts low')
})

test('the last one is known from the file: also as an older version wrote it, and not from the future (the clock was set back)', async (t) => {
  for (const [at, spent] of [[NOW - MIN, []], [NOW + H, ['A']]]) {
    const w = world(t)
    fs.writeFileSync(path.join(w.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, lastReset: { at, id: 'A', outcome: 'used', auto: true } }))
    Object.assign(w.accounts.A, { limitAt: Infinity })
    for (const a of w.agents) w.request(a) // they work, only the usage is old
    w.start()
    await w.run(2 * MIN)
    assert.deepEqual(w.spent, spent)
  }
})
