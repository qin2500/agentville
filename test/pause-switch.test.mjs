// Switches in the order account.mjs makes them (pause-world.mjs drives its real switchTo): the new login is in place and
// recorded (S), then the jobs that are stopped or between two turns restart, then the busy ones as their turns end. Also a
// switch that is cut short: a restart that fails, a job open in a terminal, a server that stops in the middle.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H, SESSION } from './pause-world.mjs'

const JOBS = ['j1', 'j2', 'j3', 'j4']
const scene = (name, options, body) => test(name, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, ...options })
  try { await body(w) } finally { w.done() }
})
const working = (w) => w.agents.filter((a) => a.bucket === 'building' && !a.waiting).length
const targets = (w) => w.switches.map((s) => s.to)
const restarted = (w) => w.restarts.map((r) => r.name).sort()
const told = (w) => w.agents.map((a) => w.continues(a.name).length)
const log = (w) => fs.readFileSync(path.join(w.dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
/** `ms` pass minute by minute, and all the time the fleet runs and the pool is not taken for out. */
const runsFor = async (w, ms) => { for (const end = w.t + ms; w.t < end;) { await w.minute(); assert.equal(w.state(), 'running'); assert.equal(w.poolOut(), false) } }

scene('the order: the change first (S), then the VPN, then stopped and idle jobs, a busy one at the end of its turn', {
  accounts: { A: acct({ limitAt: 200 }) }, pool: 'up', stopped: ['j1', 'j2'], burn: 0.1, vpnMs: 20e3, turn: (a) => (a.name === 'j4' ? 3 * MIN : 0) }, async (w) => {
  while (w.active !== 'pool') await w.minute()
  assert.deepEqual(w.agents.filter((a) => a.liveSince < w.changedAt).map((a) => a.name), ['j4'], 'only the busy one still runs on the old login')
  assert.ok(w.restarts.length === 3 && w.restarts.every((r) => r.at >= w.changedAt + 20e3))
  await w.run(5 * MIN)
  assert.deepEqual(w.restarts.map((r) => r.name), JOBS)
  assert.ok(w.agents.every((a) => a.env === 'pool' && a.liveSince > w.changedAt))
  assert.equal(await w.account.lastChangeAt(), w.changedAt)
  w.start()
  assert.equal(await w.account.lastChangeAt(), w.changedAt, 'the same after a restart of the server')
})

for (const stops of [false, true]) {
  scene(`the log: the switch line at S names the jobs to restart, ${stops ? 'also when the server stops right after it' : 'their results come in a later line'}`, {
    accounts: { A: acct() }, pool: 'up', vpnMs: 20e3 }, async (w) => {
    if (stops) w.stopAfterRestarts(0)
    await w.minute()
    const [, line, ...rest] = log(w).filter((l) => l.action !== 'switching'), jobs = w.agents.map((a) => a.jobId)
    assert.deepEqual([line.action, line.at, line.results], ['switch', w.changedAt, undefined])
    assert.deepEqual([...line.restart.jobs].sort(), jobs)
    if (stops) assert.deepEqual(rest, [])
    else assert.deepEqual(rest.map((l) => [l.action, l.switchAt, l.results.map((x) => [x.id, x.status])]), [['restart', w.changedAt, jobs.map((id) => [id, 'respawned'])]])
  })
}

// 1: a job restarted by the switch itself is on the new login too.
scene('1a: into a pool that is out, every job stopped before the switch: the fleet pauses', {
  accounts: { A: acct(), B: acct() }, pool: 'out' }, async (w) => {
  await w.run(15 * MIN)
  assert.equal(w.state(), 'paused', `${working(w)} of 4 work, ${w.most()} "continue"`)
  await w.run(8 * H)
  assert.deepEqual(w.tooMany(), [])
})

scene('1b: into a pool that works, jobs stopping on the old account while the switch runs: all of them go on, one "continue" each', {
  accounts: { A: acct({ five: 99.5, limitAt: 200 }), B: acct() }, pool: 'up', stopped: ['j1'], burn: 0.01, vpnMs: 20e3, turn: () => H }, async (w) => {
  w.after(10e3, () => { w.accounts.A.limitAt = 0; for (const a of w.agents.slice(1)) w.request(a) }) // the switch waits for the VPN then
  while (w.active !== 'pool') await w.minute()
  assert.ok(w.agents.slice(1).every((a) => a.liveSince > w.changedAt))
  await runsFor(w, 15 * MIN)
  assert.equal(working(w), 4)
  assert.deepEqual(told(w), [1, 1, 1, 1])
})

scene('1c: into a pool that works, one refusal later while the others work on it: the pool is not out, and that job goes on', {
  accounts: { A: acct({ limitAt: 200 }), B: acct() }, pool: 'up', stopped: ['j2'], burn: 0.1, turn: (a) => (a.name === 'j1' ? 3 * MIN : 0) }, async (w) => {
  while (w.active !== 'pool') await w.minute()
  assert.deepEqual(w.agents.filter((a) => a.liveSince < w.changedAt).map((a) => a.name), ['j1'])
  await w.run(30 * MIN)
  assert.equal(working(w), 4)
  w.refuse(w.agents[0])
  await runsFor(w, 10 * MIN)
  assert.equal(working(w), 4)
  assert.deepEqual(told(w), [1, 1, 0, 0])
})

scene('8 hours on a pool that is out, each refusal taking a minute and a half: the message limit holds, one pause message at most', {
  accounts: { A: acct({ limitAt: 200, week: 100 }), B: acct({ week: 100 }) }, pool: 'out', burn: 0.1, stopped: [], turn: () => 2 * MIN, answer: () => 90e3 }, async (w) => {
  await w.run(8 * H)
  assert.deepEqual(w.tooMany(), [])
  assert.ok(w.most(true) <= 1, `${w.most(true)} pause messages to one job`)
})

// 2: a real stop on the account the pool was left for counts, whatever its windows say.
scene('2: off the pool, then the account\'s Opus limit is hit with its windows half empty: on to the next account', {
  accounts: { A: acct({ five: 0, fiveIn: 5 * H, week: 30 }), B: acct({ five: 0, week: 40 }) }, active: 'pool', pool: 'up', stopped: [], burn: 0.1 }, async (w) => {
  while (w.active === 'pool') await w.minute()
  const first = w.active
  await w.run(5 * MIN)
  w.accounts[first].opusOut = true
  await w.run(15 * MIN)
  assert.notEqual(w.active, first)
  await w.run(8 * H)
  assert.deepEqual(w.tooMany(), [])
})

// 3: a job that answers a message shows no stop until it is refused: that is not a job at work.
scene('3: paused on a pool that is out, the user writes to one job and it is refused after a minute: still paused, nobody told to go on', {
  accounts: { A: acct({ limitAt: 200 }), B: acct() }, pool: 'out', burn: 0.1, stopped: [], turn: () => 2 * MIN, answer: () => 90e3 }, async (w) => {
  for (let i = 0; i < 60 && w.state() !== 'paused'; i++) await w.minute()
  assert.equal(w.state(), 'paused')
  await w.run(5 * MIN)
  const sent = w.sent.length
  w.message(w.agents[0])
  for (let i = 0; i < 10; i++) { await w.minute(); assert.equal(w.state(), 'paused', `${i + 1} min after the message`) }
  assert.equal(w.sent.slice(sent).filter((m) => m.text === RESUME_TEXT).length, 0)
})

// ---- account to account: no restart, a request already under way ends on the old login ----

const slow = { accounts: { A: acct({ five: 95.5, limitAt: 95 }), B: acct({ five: 0, fiveIn: 5 * H }), C: acct({ five: 0, fiveIn: 5 * H }) }, stopped: [], burn: 0.1, answer: () => 90e3 }
scene('a refusal that left on the old account and arrives 90 s after the switch: the new account has room, nobody moves on', slow, async (w) => {
  for (const a of w.agents) w.message(a) // on their way when the first tick switches
  await w.run(2 * MIN)
  const [first] = targets(w)
  assert.equal(w.switches.length, 1)
  assert.ok(w.agents.every((a) => a.refusals.length === 1 && a.limitStopAt === w.changedAt + 90e3), 'refused later than Claude\'s login cache lasts')
  await w.run(15 * MIN)
  assert.deepEqual(targets(w), [first])
  assert.equal(working(w), 4)
  assert.deepEqual(told(w), [1, 1, 1, 1])
  assert.deepEqual(w.restarts, [])
})

scene('the same for one job while the others already work on the new account', { ...slow, answer: (a) => (a.name === 'j1' ? 90e3 : 1000), burn: 0.1 }, async (w) => {
  for (const a of w.agents) w.message(a)
  await w.run(2 * MIN)
  const [first] = targets(w)
  assert.equal(w.agents[0].refusals.at(-1), w.changedAt + 90e3)
  await w.run(15 * MIN)
  assert.deepEqual(targets(w), [first])
  assert.equal(working(w), 4)
})

scene('a refusal for Sonnet that left on the old account and arrives 90 s after the switch: the only Sonnet job goes on after a minute, not at that account\'s reset', {
  accounts: { A: acct({ five: 95.5, sonnetOut: NOW + 15 * H }), B: acct({ five: 0 }) }, models: { j1: 'sonnet' }, stopped: [], burn: 0.1, answer: (a) => (a.name === 'j1' ? 90e3 : 1000) }, async (w) => {
  const [a] = w.agents
  for (const x of w.agents) w.message(x)
  await w.run(2 * MIN)
  assert.ok(a.refusedOn === 'A' && a.refusals.at(-1) === w.changedAt + 90e3 && a.refusedReset === NOW + 15 * H)
  await w.run(5 * MIN)
  assert.deepEqual(told(w), [1, 0, 0, 0])
  assert.equal(working(w), 4)
  assert.deepEqual(targets(w), ['B'])
})

scene('the same when it is the new account that is out of Sonnet: one "continue", then nothing until the reset', {
  accounts: { A: acct({ five: 95.5 }), B: acct({ five: 0, sonnetOut: NOW + 3 * H }) }, models: { j1: 'sonnet' }, stopped: [], burn: 0.05, jitter: () => 40e3 }, async (w) => {
  const [a] = w.agents
  await w.run(2 * MIN)
  assert.ok(a.refusedOn === 'B' && a.refusals[0] === w.changedAt + 40e3)
  await w.run(176 * MIN)
  assert.deepEqual(told(w), [1, 0, 0, 0])
  assert.equal(a.refusals.length, 2)
  assert.ok(w.sent[0].oneTry && w.sent[0].at <= NOW + 3 * MIN)
  assert.deepEqual(w.tooEarly(), [])
  await w.run(40 * MIN)
  assert.deepEqual(told(w), [2, 0, 0, 0])
  assert.equal(working(w), 4)
  assert.deepEqual(targets(w), ['B'])
})

scene('the same refusal by the new account itself, whose reading has room: it counts at once, on to the third', slow, async (w) => {
  await w.run(15 * MIN)
  const [first] = targets(w)
  w.accounts[first].limitAt = 0
  await w.run(5 * MIN)
  assert.equal(w.switches.length, 2)
  assert.notEqual(w.active, first)
  await w.run(10 * MIN)
  assert.equal(working(w), 4)
})

// ---- a switch cut short ----

for (const [how, stopped] of [['stopped', JOBS], ['at work', []]]) {
  scene(`a restart that fails twice on the way to the pool (the jobs ${how}): restarted later and goes on, and the pool is never taken for out`, {
    accounts: { A: acct({ limitAt: stopped.length ? 100 : 200 }), B: acct() }, pool: 'up', stopped, burn: 0.1 }, async (w) => {
    const j2 = w.agents[1]
    j2.respawnFails = 2
    await runsFor(w, 20 * MIN)
    assert.equal(j2.respawnFails, 0)
    assert.deepEqual(restarted(w), JOBS, 'each once')
    assert.ok(w.agents.every((a) => a.env === 'pool'))
    assert.equal(working(w), 4)
    assert.deepEqual(told(w), stopped.length ? [1, 1, 1, 1] : [0, 0, 0, 0])
  })
}

scene('a restart that fails again and again with an old stop: that stop never counts against the pool', {
  accounts: { A: acct(), B: acct() }, pool: 'up', burn: 0.1 }, async (w) => {
  w.agents[1].respawnFails = Infinity
  await runsFor(w, 3 * H)
  assert.deepEqual(restarted(w), ['j1', 'j3', 'j4'])
  assert.equal(w.continues('j2').length, 0, 'nothing to a job that still runs on the old login')
})

for (const known of [true, false]) {
  scene(`a job open in a terminal at a switch to the pool (${known ? 'known before it' : 'found out by the restart'}): one notice, and no pause because of it`, {
    accounts: { A: acct(), B: acct() }, pool: 'up', burn: 0.1 }, async (w) => {
    w.openTerminal(w.agents[0], known)
    await runsFor(w, 3 * H)
    assert.deepEqual(w.notices.map((n) => [n.type, n.jobs]), [['terminal', ['j1']]])
    assert.deepEqual(restarted(w), ['j2', 'j3', 'j4'])
    assert.deepEqual(told(w).slice(1), [1, 1, 1])
    assert.ok(w.continues('j1').length <= 1, `${w.continues('j1').length} to the one in the terminal, whose account is out`)
    assert.equal(working(w), 3)
  })
}

for (const n of [0, 1]) {
  scene(`the server stops in the middle of a switch to the pool, after ${n} of 4 restarts: the rest restart once it is back, nobody twice, one "continue" each`, {
    accounts: { A: acct(), B: acct() }, pool: 'up', burn: 0.1 }, async (w) => {
    w.stopAfterRestarts(n)
    await w.run(3 * MIN)
    assert.equal(w.active, 'pool')
    assert.equal(w.restarts.length, n)
    assert.deepEqual(w.sent, [])
    w.start()
    await runsFor(w, 15 * MIN)
    assert.deepEqual(restarted(w), JOBS)
    assert.equal(working(w), 4)
    assert.deepEqual(told(w), [1, 1, 1, 1])
    assert.equal(w.switches.length, 1)
  })
}

scene('the server restarts while a busy job still waits for its restart: it restarts at the end of its turn all the same', {
  accounts: { A: acct({ limitAt: 200 }) }, pool: 'up', stopped: [], burn: 0.1, turn: (a) => (a.name === 'j4' ? 8 * MIN : 0) }, async (w) => {
  while (w.active !== 'pool') await w.minute()
  assert.equal(w.agents[3].env, 'personal')
  w.start()
  await runsFor(w, 20 * MIN)
  assert.deepEqual(restarted(w), JOBS)
  assert.equal(w.agents[3].env, 'pool')
})

scene('the last line of the log is in the old format and every job is older: a restart of the server restarts nobody', {
  accounts: { A: acct() }, active: 'pool', pool: 'up', stopped: ['j1'], burn: 0.1, lastChange: { at: NOW - H, from: 'personal' } }, async (w) => {
  assert.ok(w.agents.every((a) => a.liveSince < w.changedAt))
  await w.run(5 * MIN)
  w.start()
  await w.run(H)
  assert.deepEqual(w.restarts, [])
})

for (const undone of [false, true]) {
  scene(`the last switch is in the new format${undone ? ' but was undone: nobody restarts' : ': only a live job it names that is still older restarts'}`, {
    accounts: { A: acct() }, active: 'pool', pool: 'up', stopped: [], burn: 0.1, lastChange: { at: NOW - H, from: 'personal', restart: { jobs: ['00000001', '00000003', '00000004'], profile: true } } }, async (w) => {
    w.agents[2].live = false
    w.agents[3].liveSince = NOW - 30 * MIN
    if (undone) fs.appendFileSync(path.join(w.dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 30 * MIN, action: 'undo', profile: 'pool' }) + '\n')
    w.start()
    await w.run(H)
    assert.deepEqual(restarted(w), undone ? [] : ['j1'])
  })
}

// ---- auto-switch off: a switch by hand, and a pause that began before ----

scene('auto-switch off, a switch to the pool by hand: every restart is finished, the busy and the failed one too', {
  accounts: { A: acct() }, pool: 'up', auto: false, stopped: ['j1', 'j2'], burn: 0, turn: (a) => (a.name === 'j4' ? 4 * MIN : 0) }, async (w) => {
  w.agents[1].respawnFails = 1
  await w.run(3 * MIN)
  assert.deepEqual(w.switches, [])
  await w.switchTo('pool')
  await w.run(15 * MIN)
  assert.deepEqual(restarted(w), JOBS)
  assert.ok(w.agents.every((a) => a.env === 'pool'))
  assert.equal(w.by('probe').length, 0)
  assert.deepEqual(targets(w), ['pool'])
})

scene('auto-switch turned off during a pause on a pool that is out: nobody is asked, and a reply still lifts it', {
  accounts: { A: acct({ week: 100 }), B: acct({ week: 100 }) }, active: 'pool', pool: 'out' }, async (w) => {
  await w.run(10 * MIN)
  assert.equal(w.state(), 'paused')
  await w.sampler.setEnabled(false)
  for (let i = 0; i < 180; i++) { await w.minute(); assert.equal(w.state(), 'paused') }
  assert.deepEqual(w.sent, [])
  w.pool = 'up'
  await w.run(H)
  assert.deepEqual(w.sent, [])
  w.message(w.agents[2]) // the user tries one
  await w.run(5 * MIN)
  assert.equal(w.state(), 'running')
  assert.equal(working(w), 4)
  assert.ok(told(w).every((n, i) => n === 1 || (i === 2 && n === 0)), JSON.stringify(told(w)))
  assert.deepEqual(w.switches, [])
})
