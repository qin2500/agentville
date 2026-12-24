// A pause that lasts longer than a day. The jobs told to wait are quiet all the time, and after 24 hours they rest for the list and
// the village (classify.mjs). They still wait, so they go on to count for auto-switch until the pause ends: the user hears every
// 12 hours that the agents stand, one of them is asked once the account was reset but can't be read, and the fleet doesn't move
// to an account without the model that most of them use. Also one whose last turn before it stopped counts as done, but not a job
// that was done or quiet before the pause, which never told it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { PROBE_EVERY_MS, STUCK_NOTICE } from '../server/autoswitch.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUsagePause, mayWait, RESUME_TEXT } from '../server/usage-pause.mjs'
import { acct, createWorld, NOW, MIN, H, DAY } from './pause-world.mjs'

const JOBS = ['j1', 'j2', 'j3', 'j4'], OUT = 57 * H
const scene = (name, options, body) => test(name, async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: JOBS, stopped: [], burn: 0.02, turn: () => MIN, ...options })
  try { await body(w) } finally { w.done() }
})
/** The week is used up for `OUT`, and the jobs are told to wait before they hit the limit. */
const usedUp = (o = {}) => acct({ five: 10, week: 99, weekIn: OUT, limitAt: 200, ...o })
const until = async (w, ms) => { while (w.t < NOW + ms) await w.minute() }
const stuck = (w) => w.notices.filter((n) => n.message?.startsWith(STUCK_NOTICE.message))
const hours = (w) => stuck(w).map((n) => Math.round((n.at - NOW) / H))
const names = (ids) => ids.map((id) => id.slice('claude-code:'.length)).sort()
const told = (w) => w.agents.map((a) => w.continues(a.name).length)
const resting = (w) => w.scan().then((all) => names(all.filter((a) => a.bucket === 'resting').map((a) => a.id)))

for (const restarts of [false, true]) {
  scene(`every account is out for 57 hours: the notice every 12 hours, on all jobs${restarts ? ', also after the server starts again' : ''}`, { accounts: { A: usedUp() } }, async (w) => {
    await until(w, 30 * H)
    assert.deepEqual(await resting(w), JOBS, 'quiet for a day, they rest for everybody else')
    if (restarts) { w.stop(); w.start() }
    await until(w, 50 * H)
    assert.deepEqual(hours(w), [0, 12, 24, 36, 48])
    assert.ok(stuck(w).every((n) => names(n.ids).join() === JOBS.join()), 'all four show it')
    assert.deepEqual(told(w), [0, 0, 0, 0])
    await until(w, OUT + 30 * MIN)
    assert.equal(w.state(), 'running')
    assert.deepEqual(told(w), [1, 1, 1, 1], 'one "continue" each, after more than two days')
    assert.ok(w.agents.every((a) => a.replyAt > NOW + OUT))
  })

  scene(`the account's token runs out during such a pause: after the reset one is asked, and the fleet goes on${restarts ? ', also after the server starts again' : ''}`, { accounts: { A: usedUp({ tokenIn: 8 * H }) } }, async (w) => {
    await until(w, 40 * H)
    if (restarts) { w.stop(); w.start() }
    await until(w, OUT - MIN)
    assert.deepEqual(told(w), [0, 0, 0, 0], 'nobody is asked before the reset')
    await until(w, OUT + 30 * MIN)
    assert.equal(w.by('probe').length, 1)
    assert.equal(w.state(), 'running')
    assert.deepEqual(told(w), [1, 1, 1, 1])
    assert.ok(w.agents.every((a) => a.replyAt > NOW + OUT))
  })
}

scene('such a pause, and the other account has room but not the model that most of them use: no move there before that model is back', {
  accounts: { A: acct({ five: 10, week: 40, opusOut: NOW + 50 * H }), B: acct({ five: 0, week: 95, weekIn: 5 * DAY, limitAt: 200 }) }, models: { j4: 'sonnet' } }, async (w) => {
  await until(w, 49 * H)
  assert.deepEqual(w.switches.map((s) => s.to), ['B'], 'Opus is out on A, and then B is used up')
  assert.equal(w.state(), 'paused')
  await until(w, 51 * H)
  assert.deepEqual(w.switches.map((s) => s.to), ['B', 'A'])
  await until(w, 52 * H)
  assert.ok(w.agents.every((a) => a.replyAt > NOW + 50 * H))
})

scene('a job that was done before the pause, and one that was quiet for a day by then: never told, they rest, and neither shows the notice nor is asked. One done since counts, one stopped since doesn\'t', { agents: [...JOBS, 'j5'], accounts: { A: usedUp({ tokenIn: 8 * H }) } }, async (w) => {
  Object.assign(w.agents[2], { done: true, waiting: true })
  Object.assign(w.agents[3], { waiting: true, turnEnds: NOW - 30 * H, replyAt: NOW - 30 * H, liveSince: NOW - 31 * H })
  await until(w, 2 * H)
  w.agents[0].done = true
  w.agents[4].stopped = true
  await until(w, OUT + 30 * MIN)
  assert.deepEqual(hours(w), [0, 12, 24, 36, 48])
  assert.deepEqual(stuck(w).map((n) => names(n.ids).join()), ['j1,j2,j5', ...Array(4).fill('j1,j2')])
  assert.deepEqual(w.by('probe').map((m) => m.id), ['claude-code:j2'], 'the one that isn\'t done first')
  assert.deepEqual(told(w).slice(0, 4), [1, 1, 0, 0])
  assert.deepEqual(w.sent.filter((m) => /j[34]$/.test(m.id)), [])
})

for (const restarts of [false, true]) scene(`the only agent is told to wait, and its last turn counts as done: the notice every 12 hours, and it is asked after the reset${restarts ? ', also after the server starts again' : ''}`, { agents: ['j1'], accounts: { A: usedUp({ tokenIn: 8 * H }) } }, async (w) => {
  while (!w.by('pause').length) await w.minute()
  await w.minute()
  w.agents[0].done = true
  assert.deepEqual(await resting(w), ['j1'])
  await until(w, 30 * H)
  if (restarts) { w.stop(); w.start() }
  await until(w, OUT + 30 * MIN)
  assert.deepEqual(hours(w), [0, 12, 24, 36, 48])
  assert.deepEqual([w.by('probe').length, w.state(), told(w)], [1, 'running', [1]])
  assert.ok(w.agents[0].replyAt > NOW + OUT)
})

scene('stopped while the server is off, by a refusal that names no reset, on an account that can\'t be read since: one is asked after a day, not after the week it speaks of, and then at the reset, which the account named meanwhile', {
  accounts: { A: acct({ five: 10, week: 40, weekIn: OUT, unnamed: true, tokenIn: 30 * MIN }) } }, async (w) => {
  await until(w, H)
  w.stop()
  w.accounts.A.week = 100
  await until(w, 11 * H)
  assert.ok(w.accounts.A.tokenAt < w.t && w.agents.every((a) => a.limitStopAt && !a.refusedReset))
  w.start()
  await until(w, 24 * H)
  assert.deepEqual([w.state(), told(w)], ['paused', [0, 0, 0, 0]])
  await until(w, OUT + 30 * MIN)
  assert.deepEqual(w.by('probe').map((m) => Math.round((m.at - NOW) / H)), [25, 57])
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((a) => a.replyAt > NOW + OUT))
})

scene('refused at 97 % of the week, by a refusal that names no reset, on an account that can be read: it stands until the week starts again, then each is told once', {
  accounts: { A: acct({ five: 10, week: 96, weekIn: OUT, limitAt: 97, unnamed: true }) }, burn: 0.5 }, async (w) => {
  await until(w, 3 * H)
  assert.ok(w.agents.every((a) => a.limitStopAt && !a.refusedReset) && w.windows('A').weekly.used < 99, 'all are refused, and the reading alone says there is room')
  const before = told(w)
  await until(w, OUT - MIN)
  assert.deepEqual([w.state(), told(w)], ['paused', before])
  await until(w, OUT + 30 * MIN)
  assert.deepEqual([w.state(), told(w)], ['running', before.map((n) => n + 1)])
  assert.ok(w.agents.every((a) => a.replyAt > NOW + OUT))
})

scene('refused by "weekly limit" at 40 % of the week, with no reset named: the reading can\'t be what it speaks of, so it stands for a day and not until the week starts again', {
  accounts: { A: acct({ five: 10, week: 40, weekIn: 6 * DAY, limitAt: 40, unnamed: true }) } }, async (w) => {
  await until(w, 2 * H)
  assert.ok(w.agents.every((a) => a.limitStopAt && !a.refusedReset))
  w.accounts.A.limitAt = 200 // it was one model's limit, say, and is over
  const before = told(w)
  await until(w, 23 * H)
  assert.deepEqual([w.state(), told(w)], ['paused', before])
  await until(w, 25 * H)
  assert.deepEqual([w.state(), told(w)], ['running', before.map((n) => n + 1)])
  assert.ok(w.agents.every((a) => a.replyAt > NOW + 23 * H))
})

scene('refused again after the week\'s end that the last reading named, with no reset named, on an account that can\'t be read since: one is asked a day later', {
  accounts: { A: acct({ five: 10, week: 99, weekIn: 5 * H, brokenIn: 3 * H }) } }, async (w) => {
  await until(w, 4 * H)
  assert.deepEqual([w.state(), told(w)], ['paused', [0, 0, 0, 0]])
  Object.assign(w.accounts.A, { limitAt: 0, unnamed: true })
  await until(w, 7 * H)
  assert.deepEqual(w.by('probe').map((m) => Math.round((m.at - NOW) / H)), [5], 'asked at the end of that week, and refused again')
  assert.ok(w.agents.some((a) => a.limitStopAt > NOW + 5 * H && !a.refusedReset))
  w.accounts.A.limitAt = 200
  await until(w, 30 * H)
  assert.deepEqual(w.by('probe').map((m) => Math.round((m.at - NOW) / H)), [5, 29])
  assert.equal(w.state(), 'running')
  assert.ok(w.agents.every((a) => a.replyAt > NOW + 28 * H))
})

scene('a login refused once, long before the reset, doesn\'t count for longer than its job does elsewhere: one is asked after the reset all the same', {
  accounts: { A: acct({ five: 10, week: 40, weekIn: OUT, tokenIn: 8 * H }) } }, async (w) => {
  await until(w, H)
  Object.assign(w.agents[0], { bucket: 'stalled', authStopAt: w.t, recordAt: w.t, turnEnds: w.t, waiting: true }) // the reading is good, so nothing comes of it
  await until(w, 2 * H)
  w.accounts.A.week = 100
  await until(w, 3 * H)
  assert.equal(w.state(), 'paused')
  assert.ok(w.agents.some((a) => a.limitStopAt && a.refusedReset === NOW + OUT), 'one is stopped on the limit until the reset')
  await until(w, OUT + 30 * MIN)
  assert.equal(w.state(), 'running')
  assert.deepEqual(told(w), [1, 1, 1, 1])
})

test('which resting agents may still wait for the end of a pause: one that rests only for being quiet, and one whose last turn counts as done', () => {
  const says = (x) => mayWait({ kind: 'job', live: true, lifecycle: 'idle', lastActivityAt: NOW - 25 * H, ...x }, NOW)
  assert.deepEqual([says({}), says({ lifecycle: 'failed' }), says({ lifecycle: 'done' }), says({ lifecycle: 'done', lastActivityAt: NOW - MIN })], ['quiet', 'quiet', 'done', 'done'])
  for (const x of [{ lastActivityAt: NOW - MIN }, { kind: 'teammate' }, { kind: 'teammate', lastActivityAt: NOW - H }, ...['stopped', 'closed', 'replaced', 'superseded'].map((lifecycle) => ({ lifecycle }))]) assert.equal(says(x), '', JSON.stringify(x))
})

test('which agents wait for the end of a pause: those on its list, and after it the ones kept waiting, also after a restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-pause-quiet-')), list = ['a', 'b'].map((id) => ({ id, live: true, harness: 'claude-code', bucket: 'stalled' }))
  let out = { why: 'all accounts low', until: null }, owner = 'pending', t = NOW
  const start = () => createUsagePause({ dataDir, agents: async () => list, blocked: async () => out, canRequest: async () => true, deliverTo: async () => true, now: () => t, staggerMs: 0, owner: (id) => (id === 'b' ? owner : 'pause') })
  const which = () => ['a', 'b', 'c'].filter((id) => pause.has(id))
  let pause = start()
  assert.deepEqual(which(), [])
  await pause.tick()
  assert.deepEqual([pause.info().state, which()], ['paused', ['a', 'b']])
  pause = start()
  assert.deepEqual(which(), ['a', 'b'])
  out = null
  await pause.tick()
  assert.deepEqual([pause.info().state, which()], ['running', ['b']], 'b is in the middle of a handoff')
  pause = start()
  assert.deepEqual(which(), ['b'])
  owner = 'pause'
  t += MIN
  await pause.tick()
  assert.deepEqual(which(), [])
  fs.rmSync(dataDir, { recursive: true, force: true })
})

scene('such a pause on a pool that is out: on the second day nobody goes there, or is asked there, sooner than on the first', { accounts: { A: usedUp() }, active: 'pool', pool: 'out' }, async (w) => {
  await until(w, 48 * H)
  const asked = w.by('probe').map((m) => m.at), gaps = asked.slice(1).map((at, i) => at - asked[i])
  assert.ok(asked.length > 40 && gaps.every((ms) => ms >= PROBE_EVERY_MS), `${asked.length} questions, ${Math.min(...gaps) / MIN} min apart`)
  assert.deepEqual([w.switches.length, w.tooMany()], [0, []])
  assert.ok(w.sent.filter((m) => m.text === RESUME_TEXT).every((m) => m.on === 'pool'), 'none on an account that is out')
})
