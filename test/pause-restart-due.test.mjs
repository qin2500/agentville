// The pause ends with a switch, and a job still runs on the login from before it: its restart is to come. A "continue" now
// would be refused by the old login, or cut off by that restart, so the job waits for it (server/usage-pause.mjs, `early`).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUsagePause, ANSWER_MS, DEFER_MAX_MS, RESUME_TEXT, STAGGER_MS } from '../server/usage-pause.mjs'
import { createLimitResume } from '../server/limit-resume.mjs'
import { acct, createWorld, NOW as START } from './pause-world.mjs'

const MIN = 60e3, H = 3600e3, NOW = 1_800_000_000_000
/** Two or more paused jobs; the pause has just ended with a switch at NOW, and the restarts of those in `due` are to come. Usage-pause and limit-resume run as in serve.mjs, once a minute. */
async function lifted(t, { due = ['b'], jobs = ['a', 'b'], stopped = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-restart-due-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const w = { t: NOW - H, blocked: { why: 'all accounts low' }, changedAt: 0, due: new Set(due), sent: [], onSleep: null }
  w.agents = jobs.map((id) => ({ id, name: id, role: 'lead', hidden: false, live: true, bucket: 'stalled', replyAt: NOW - 2 * H, personAt: NOW - 3 * H, limitStopAt: stopped.includes(id) ? NOW - 2 * H : 0 }))
  const agents = async () => w.agents.map((a) => ({ ...a })), now = () => w.t, sleep = async (ms) => { w.t += ms; await w.onSleep?.() }
  const early = async (a) => w.due.has(a.id), blocked = async () => w.blocked, canRequest = async () => true
  const deliver = (id, text, by) => { w.sent.push(`${id} ${text === RESUME_TEXT ? 'continue' : 'pause'}${by}`); return true }
  w.server = () => {
    w.lr = createLimitResume({ dataDir: dir, agents, blocked, canRequest, now, sleep, early, readingAt: () => w.t, changedAt: () => w.changedAt, holding: () => w.up.holding(), deliverTo: async (id, text) => deliver(id, text, ' (limit-resume)') })
    w.up = createUsagePause({ dataDir: dir, agents, blocked, canRequest, now, sleep, early, toldAt: (id) => w.lr.info().told[id] || 0,
      deliverTo: async (id, text) => (text === RESUME_TEXT ? w.lr.noting(id, () => deliver(id, text, '')) : deliver(id, text, '')) })
  }
  w.tick = async () => { await w.up.tick(); await w.lr.tick() }
  w.run = async (ms) => { for (const end = w.t + ms; w.t < end;) { w.t += MIN; await w.tick() } }
  w.job = (id) => w.agents.find((a) => a.id === id)
  /** The restart of `id` is done: a new process, a moment ago. */
  w.restarted = (id) => { w.due.delete(id); Object.assign(w.job(id), { live: true, liveSince: w.t }) }
  /** Everybody told so far works again. */
  w.answer = () => { for (const a of w.agents) if (w.sent.some((m) => m.startsWith(`${a.id} continue`))) Object.assign(a, { bucket: 'building', limitStopAt: 0, replyAt: w.t }) }
  w.server()
  await w.tick()
  Object.assign(w, { t: NOW, changedAt: NOW, blocked: null, sent: [] })
  await w.tick()
  assert.equal(w.up.info().state, 'running')
  assert.deepEqual(w.sent, jobs.filter((id) => !due.includes(id)).map((id) => `${id} continue`))
  w.answer()
  return w
}

test('a job whose restart is to come is told once, after it, and nobody else waits for that; also when the server restarts meanwhile', async (t) => {
  for (const stopped of [[], ['b']]) for (const server of [false, true]) {
    const w = await lifted(t, { stopped })
    await w.run(40 * MIN)
    if (server) w.server()
    await w.run(H)
    assert.deepEqual(w.sent, ['a continue'], 'not before its restart')
    w.job('b').live = false // in the middle of it
    await w.run(2 * MIN)
    assert.deepEqual(w.sent, ['a continue'])
    w.restarted('b')
    if (server) w.server()
    await w.tick()
    assert.deepEqual(w.sent, ['a continue', 'b continue'])
    w.answer()
    await w.run(DEFER_MAX_MS + H)
    assert.equal(w.sent.length, 2, 'once')
    assert.deepEqual(w.up.info().deferred, [])
  }
})

test('the scan does not show the new process yet: told once the job is back', async (t) => {
  const w = await lifted(t)
  w.job('b').live = false
  w.due.delete('b')
  await w.run(3 * MIN)
  assert.deepEqual(w.sent, ['a continue'])
  w.restarted('b')
  await w.run(H)
  assert.deepEqual(w.sent, ['a continue', 'b continue'])
})

test('the restart comes just when the waiting ends: told once', async (t) => {
  for (const [name, at, want] of [['a minute before', DEFER_MAX_MS - MIN, DEFER_MAX_MS - MIN], ['with it', DEFER_MAX_MS, DEFER_MAX_MS], ['a minute after', DEFER_MAX_MS + MIN, DEFER_MAX_MS], ['never', Infinity, DEFER_MAX_MS]]) {
    const w = await lifted(t)
    while (w.t < NOW + DEFER_MAX_MS + 2 * H) {
      w.t += MIN
      if (w.t === NOW + at) w.restarted('b')
      const n = w.sent.length, tick = w.t
      await w.tick()
      if (w.sent.length > n) assert.equal(tick - NOW, want, name)
    }
    assert.deepEqual(w.sent, ['a continue', 'b continue'], name)
  }
  const w = await lifted(t)
  await w.run(DEFER_MAX_MS - MIN)
  w.job('b').live = false
  await w.run(2 * MIN)
  assert.deepEqual(w.sent, ['a continue'], 'it is in the middle of it as the waiting ends')
  w.restarted('b')
  await w.run(H)
  assert.deepEqual(w.sent, ['a continue', 'b continue'])
})

test('a job that was stopped meanwhile is left alone, also when it is opened again later', async (t) => {
  for (const [name, stop] of [['its process ends', (b) => { b.live = false }], ['it is gone', (b, w) => { w.agents = w.agents.filter((a) => a !== b) }]]) for (const due of [true, false]) {
    const w = await lifted(t), b = w.job('b')
    await w.run(10 * MIN)
    stop(b, w)
    if (!due) w.due.delete('b')
    await w.run(ANSWER_MS + 2 * MIN)
    w.due.delete('b')
    Object.assign(b, { live: true, liveSince: w.t })
    if (!w.job('b')) w.agents.push(b)
    await w.run(H)
    assert.deepEqual(w.sent, ['a continue'], name)
    assert.deepEqual(w.up.info().deferred, [])
  }
})

test('a job that was told something meanwhile is left alone, whoever told it', async (t) => {
  for (const [name, happens, told] of [
    ['a message, and it works on it', (b, w) => Object.assign(b, { personAt: w.t, bucket: 'building' }), false],
    ['a message and its answer', (b, w) => Object.assign(b, { personAt: w.t - 2000, replyAt: w.t - 1000 }), false],
    ['a message, its answer, and then it was interrupted', (b, w) => Object.assign(b, { personAt: w.t, replyAt: w.t - 1000 }), false],
    ['a "continue" from elsewhere', (b, w) => w.lr.noteSent(['b'], w.t), false],
    ['only a command, like /compact', (b, w) => Object.assign(b, { personAt: w.t }), true],
    ['a sub-agent\'s report, and its answer to that', (b, w) => Object.assign(b, { promptAt: w.t - 2000, replyAt: w.t - 1000 }), true],
    ['only its answer to the pause message', (b, w) => Object.assign(b, { replyAt: w.t }), true],
    ['a message that the old login refused', (b, w) => Object.assign(b, { personAt: w.t - 1000, limitStopAt: w.t }), true]]) {
    const w = await lifted(t), b = w.job('b')
    await w.run(10 * MIN)
    await happens(b, w)
    await w.run(2 * MIN)
    b.bucket = 'stalled'
    w.restarted('b')
    for (let i = 0; i < 60; i++) { w.t += MIN; await w.tick(); if (w.sent.length > 1) w.answer() }
    assert.deepEqual(w.sent, told ? ['a continue', 'b continue'] : ['a continue'], name)
  }
})

test('several restarts done at once: told a moment apart, and one that limit-resume told meanwhile is not told again', async (t) => {
  const w = await lifted(t, { due: ['b', 'c', 'd'], jobs: ['a', 'b', 'c', 'd'] })
  for (const id of ['b', 'c', 'd']) w.restarted(id)
  const at = [w.t += MIN]
  w.onSleep = async () => { at.push(w.t); if (at.length === 2) await w.lr.noteSent(['c'], w.t) }
  await w.up.tick()
  assert.deepEqual(w.sent, ['a continue', 'b continue', 'd continue'])
  assert.ok(at.length > 1 && at.slice(1).every((x, i) => x - at[i] === STAGGER_MS))
})

test('usage is out again while a job waits for its restart: no second pause message, and one "continue" in the end', async (t) => {
  const w = await lifted(t)
  await w.run(10 * MIN)
  w.blocked = { why: 'all accounts low' }
  await w.run(10 * MIN)
  assert.equal(w.up.info().state, 'paused')
  assert.deepEqual(w.sent, ['a continue', 'a pause'])
  w.blocked = null
  await w.run(10 * MIN)
  assert.deepEqual(w.sent, ['a continue', 'a pause', 'a continue'])
  w.restarted('b')
  await w.run(H)
  assert.deepEqual(w.sent, ['a continue', 'a pause', 'a continue', 'b continue'])
})

test('usage is out again after limit-resume told a job that waited: it is told to pause like the others', async (t) => {
  const w = await lifted(t)
  await w.run(10 * MIN)
  await w.lr.noteSent(['b'], w.t)
  Object.assign(w.job('b'), { bucket: 'building', replyAt: w.t })
  await w.run(MIN)
  w.blocked = { why: 'all accounts low' }
  await w.run(MIN)
  assert.deepEqual(w.sent, ['a continue', 'a pause', 'b pause'])
})

test('the real switch: the pause ends on the pool, and the restart of one job fails at first: it is told on the pool, and goes on at once', async (t) => {
  t.mock.method(console, 'warn', () => {})
  const w = createWorld({ agents: ['j1', 'j2', 'j3', 'j4'], accounts: { A: acct(), B: acct({ week: 100 }) }, pool: 'none', burn: 0.02 })
  try {
    await w.run(10 * MIN)
    assert.equal(w.state(), 'paused')
    w.agents[1].respawnFails = 1
    w.pool = 'up'
    for (const end = w.t + 40 * MIN; w.active !== 'pool'; await w.minute()) assert.ok(w.t < end, 'to the pool')
    await w.run(10 * MIN)
    assert.deepEqual(w.agents.map((a) => a.env), Array(4).fill('pool'))
    const at = w.switches.at(-1).at, told = w.agents.map((a) => w.continues(a.name).filter((m) => m.at >= at))
    assert.deepEqual(told.map((l) => l.map((m) => m.on)), Array(4).fill(['pool']), `told on the pool, ${(w.t - START) / MIN} min`)
    assert.ok(w.agents.every((a) => a.bucket === 'building' && !a.waiting))
  } finally { w.done() }
})
