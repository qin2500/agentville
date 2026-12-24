// Agentville stops in the middle of a switch, after the login has changed and before the line that says so is in the
// account log. After it starts again the settings and the log must name the same login, or every later decision is about the
// wrong one: putting the old login back or adding the line are both fine. See pause-world.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { acct, createWorld, MIN, H, WEEKLY } from './pause-world.mjs'

const TODO = 'a switch whose line is missing in the log is not noticed'
const JOBS = ['j1', 'j2', 'j3', 'j4']
const OUT = acct({ week: 100 }), ROOM = acct({ five: 0, week: 40 })
const scene = (name, { todo, ...options }, body) => test(name, { todo }, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, burn: 0.02, jitter: (a) => JOBS.indexOf(a.name) * 10_000 + 5000, ...options })
  try { await body(w) } finally { w.done() }
})
const working = (w) => w.agents.filter((a) => a.bucket === 'building' && !a.waiting).length
/** The login the log names. */
const logged = (w) => {
  const line = fs.readFileSync(path.join(w.dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).findLast((e) => e.to && !e.restored)
  return line.to === 'personal' ? line.account || w.login : line.to
}
/** The next switch, to `to`, ends with Agentville: the login has changed, the log doesn't know it, nothing was restarted. */
const dieInSwitch = async (w, to) => {
  const from = w.active
  w.stopInSwitch('log')
  for (let i = 0; w.up(); i++) { assert.ok(i < 10, 'no switch within 10 min'); await w.minute() }
  assert.deepEqual([w.active, logged(w), w.restarts], [to, from, []])
}
/** Settings and log agree, and every job runs on the login they name, at work, restarted once at most. */
const settled = (w) => {
  assert.equal(logged(w), w.active, 'the log names the login of the settings')
  assert.deepEqual(w.agents.map((a) => a.env), JOBS.map(() => (w.active === 'pool' ? 'pool' : 'personal')), 'where the jobs run')
  for (const name of JOBS) assert.ok(w.restarts.filter((r) => r.name === name).length <= 1, `${name} restarted once`)
  assert.equal(working(w), 4)
}

const OFF_POOL = { accounts: { A: OUT, B: ROOM }, active: 'pool', pool: 'up', stopped: [] }

scene('off the pool: after the restart settings and log agree, and every job runs there, restarted once', { todo: TODO, ...OFF_POOL }, async (w) => {
  await dieInSwitch(w, 'B')
  await w.run(5 * MIN)
  w.start()
  await w.run(20 * MIN)
  settled(w)
  const n = w.restarts.length
  await w.run(2 * H)
  settled(w)
  assert.equal(w.restarts.length, n)
})

scene('off the pool, two jobs in a long turn: they too move, each at its end', { todo: TODO, ...OFF_POOL, turn: (a) => (['j1', 'j2'].includes(a.name) ? 40 * MIN : 0) }, async (w) => {
  await dieInSwitch(w, 'B')
  w.start()
  await w.run(90 * MIN)
  settled(w)
})

scene('off the pool, and the user restarts a job before Agentville runs again: that one is not restarted a second time', { todo: TODO, ...OFF_POOL }, async (w) => {
  await dieInSwitch(w, 'B')
  await w.run(5 * MIN)
  Object.assign(w.agents[0], { liveSince: w.t, env: 'personal' })
  await w.run(5 * MIN)
  w.start()
  await w.run(30 * MIN)
  settled(w)
  if (w.active === 'B') assert.deepEqual(w.restarts.map((r) => r.name).sort(), ['j2', 'j3', 'j4'])
})

scene('to the pool: after the restart settings and log agree, and every job runs there, restarted once', { todo: TODO, accounts: { A: OUT, B: OUT }, pool: 'up', text: WEEKLY }, async (w) => {
  await dieInSwitch(w, 'pool')
  await w.run(5 * MIN)
  w.start()
  await w.run(20 * MIN)
  settled(w)
  for (const name of JOBS) assert.equal(w.continues(name).length, 1, `${name} told once to go on`)
  await w.run(2 * H)
  settled(w)
  assert.ok(JOBS.every((name) => w.continues(name).length === 1), 'nor later')
})

scene('to the pool while the jobs still work: the same', { todo: TODO, accounts: { A: acct({ five: 99.5, limitAt: 110, week: 20 }), B: OUT }, pool: 'up', stopped: [] }, async (w) => {
  await dieInSwitch(w, 'pool')
  w.start()
  await w.run(20 * MIN)
  settled(w)
})

scene('from one account to another: after the restart the log names the new one, and no job is restarted for it', { todo: TODO, accounts: { A: OUT, B: ROOM }, text: WEEKLY }, async (w) => {
  await dieInSwitch(w, 'B')
  await w.run(5 * MIN)
  w.start()
  await w.run(20 * MIN)
  settled(w)
  assert.deepEqual(w.restarts, [])
})

scene('off the pool, but only the stored login has changed yet: the fleet leaves in the end, each job restarted once', OFF_POOL, async (w) => {
  w.stopInSwitch('login')
  for (let i = 0; w.up(); i++) { assert.ok(i < 10, 'no switch within 10 min'); await w.minute() }
  assert.deepEqual([w.login, w.active, logged(w)], ['B', 'pool', 'pool'])
  w.start()
  await w.run(20 * MIN)
  assert.equal(w.active, 'B')
  settled(w)
})
