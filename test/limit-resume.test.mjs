// server/limit-resume.mjs: the "usage is back, continue" safety net. Fakes, temp dirs and a fake clock only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLimitResume, stoppedAgents, FAR_FRESH_MS, NET_FRESH_MS, REPEAT_MS, STAGGER_MS, TRIES_MAX, MAX_AGE_MS, NET_MAX_AGE_MS, SETTLE_MS } from '../server/limit-resume.mjs'
import { PROBE_HOLD_MS } from '../server/autoswitch.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'

const MIN = 60e3
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-limit-resume-'))
const job = (id, extra = {}) => ({ id, name: `n-${id}`, harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: 0, ...extra })

function rig({ dataDir = tmp(), agents = [] } = {}) {
  const w = { dataDir, t: 1_000_000_000, agents, room: false, readAt: 0, changedAt: 0, blocked: null, holding: false, owners: {}, sent: [], deliverOk: true, logs: [] }
  w.make = (extra = {}) => createLimitResume({
    dataDir,
    agents: async () => w.agents.map((a) => ({ ...a })),
    canRequest: async () => w.room,
    readingAt: () => w.readAt,
    changedAt: () => w.changedAt,
    blocked: async () => w.blocked,
    holding: () => w.holding,
    owner: (id) => w.owners[id] || 'pause',
    deliverTo: async (id, text) => { if (!w.deliverOk) return false; w.sent.push({ id, text }); return true },
    log: (e) => w.logs.push(e),
    now: () => w.t,
    sleep: async (ms) => { w.t += ms },
    ...extra,
  })
  /** Usage back: room on the active account, a fresh reading taken now. */
  w.back = () => { w.room = true; w.readAt = w.t }
  w.count = (id) => w.sent.filter((m) => m.id === id).length
  return w
}

test('stoppedAgents: only live top-level Claude agents stopped on the limit, newer than their last continue', () => {
  const now = 1_000_000_000
  const list = [
    job('claude-code:a', { limitStopAt: now - MIN }),
    job('claude-code:sub', { limitStopAt: now - MIN, kind: 'subagent' }),
    job('claude-code:x:sub:y', { limitStopAt: now - MIN }),
    job('claude-code:hid', { limitStopAt: now - MIN, hidden: true }),
    job('claude-code:self', { limitStopAt: now - MIN }),
    job('gemini:g', { limitStopAt: now - MIN, harness: 'gemini-cli', provider: 'gemini' }),
    job('claude-code:dead', { limitStopAt: now - MIN, live: false }),
    job('claude-code:rest', { limitStopAt: now - MIN, bucket: 'resting' }),
    job('claude-code:old', { limitStopAt: now - MAX_AGE_MS - 1 }),
    job('claude-code:old-pool', { poolDownAt: now - MAX_AGE_MS - 1 }),
    job('claude-code:old-busy', { tempStop: { at: now - MAX_AGE_MS - 1 } }),
    job('claude-code:old-both', { limitStopAt: now - MAX_AGE_MS - 1, netStopAt: now - MAX_AGE_MS - 2 }),
    job('claude-code:old-net', { netStopAt: now - NET_MAX_AGE_MS - 1 }),
    job('claude-code:told', { limitStopAt: now - 2 * MIN }),
    job('claude-code:fine'),
  ]
  const ids = stoppedAgents(list, { now, selfId: 'claude-code:self', told: { 'claude-code:told': now - MIN } }).map((a) => a.id)
  assert.deepEqual(ids, ['claude-code:a'])
})

test('never while still out: no room, auto-switch blocked, no reading since the stop, or inside the credential cache', async () => {
  const w = rig({ agents: [job('claude-code:a')] })
  const lr = w.make()
  w.t += MIN; w.agents[0].limitStopAt = w.t
  w.t += MIN
  await lr.tick()
  assert.equal(w.sent.length, 0, 'no room')
  w.room = true; w.readAt = w.agents[0].limitStopAt - 1 // the only reading predates the stop
  await lr.tick()
  assert.equal(w.sent.length, 0, 'no reading since the stop says room')
  w.readAt = w.t; w.blocked = { why: 'all accounts low', until: w.t + 3600e3 }
  await lr.tick()
  assert.equal(w.sent.length, 0, 'auto-switch says every account is out')
  w.blocked = null; w.changedAt = w.t - SETTLE_MS + 1000
  await lr.tick()
  assert.equal(w.sent.length, 0, 'Claude may still serve the old login')
  w.t += 2000
  await lr.tick()
  assert.deepEqual(w.sent, [{ id: 'claude-code:a', text: RESUME_TEXT }])
})

test('holding (fleet paused) and handoff ownership both keep it silent', async () => {
  const w = rig({ agents: [job('claude-code:a'), job('claude-code:h'), job('claude-code:p')] })
  const lr = w.make()
  for (const a of w.agents) a.limitStopAt = w.t
  w.t += MIN; w.back()
  w.holding = true
  await lr.tick()
  assert.equal(w.sent.length, 0)
  w.holding = false
  w.owners = { 'claude-code:h': 'handoff', 'claude-code:p': 'pending' }
  await lr.tick()
  assert.deepEqual(w.sent.map((m) => m.id), ['claude-code:a'])
})

test('one continue per outage: a re-stop soon after it waits REPEAT_MS; a later outage gets one more', async () => {
  const w = rig({ agents: [job('claude-code:a')] })
  const lr = w.make()
  w.agents[0].limitStopAt = w.t
  w.t += MIN; w.back()
  await lr.tick(); await lr.tick()
  assert.equal(w.count('claude-code:a'), 1)
  w.t += MIN; w.agents[0].limitStopAt = w.t // stopped again right away (e.g. a model limit, or the old login)
  w.t += MIN; w.back()
  for (let i = 0; i < 10; i++) { await lr.tick(); w.t += MIN; w.back() }
  assert.equal(w.count('claude-code:a'), 1, 'not repeated inside REPEAT_MS')
  w.t += REPEAT_MS; w.back()
  await lr.tick()
  assert.equal(w.count('claude-code:a'), 2)
})

test('noteSent from another path covers the stop: no second continue', async () => {
  const w = rig({ agents: [job('claude-code:a')] })
  const lr = w.make()
  w.agents[0].limitStopAt = w.t
  w.t += MIN
  await lr.noteSent(['claude-code:a']) // auto-switch or usage-pause already said continue
  w.back()
  await lr.tick()
  assert.equal(w.sent.length, 0)
})

test('a failed delivery is retried, at most MAX_TRIES times per stop', async () => {
  const w = rig({ agents: [job('claude-code:a')] })
  const lr = w.make()
  w.agents[0].limitStopAt = w.t
  w.t += MIN; w.back()
  w.deliverOk = false
  for (let i = 0; i < 6; i++) { await lr.tick(); w.t += MIN; w.back() }
  const tries = w.logs.flatMap((l) => l.results || []).map((r) => r.status)
  assert.deepEqual(tries, ['retry', 'retry', 'failed'])
  w.deliverOk = true
  await lr.tick()
  assert.equal(w.sent.length, 0, 'given up for this stop')
})

test('restart: state survives, never sent twice (also when the restart falls between save and send)', async () => {
  const dataDir = tmp()
  const w = rig({ dataDir, agents: [job('claude-code:a'), job('claude-code:b')] })
  for (const a of w.agents) a.limitStopAt = w.t
  w.t += MIN; w.back()
  // The process dies while the first send is out.
  const dying = w.make({ deliverTo: () => new Promise(() => {}) })
  dying.tick()
  await new Promise((r) => setTimeout(r, 20))
  const after = w.make()
  await after.tick(); await after.tick()
  assert.equal(w.count('claude-code:a'), 0, 'recorded before the send: skipped, not repeated')
  assert.equal(w.count('claude-code:b'), 1)
  const again = w.make()
  await again.tick()
  assert.equal(w.count('claude-code:b'), 1)
  assert.ok(JSON.parse(fs.readFileSync(path.join(dataDir, 'limit-resume.json'), 'utf8')).told['claude-code:b'] > 0)
})

test('noting: a "continue" counts from before its send, so a stop during a slow one is new; one that failed is taken back', async () => {
  const w = rig({ agents: [job('claude-code:a')] })
  const lr = w.make(), started = w.t
  assert.equal(await lr.noting('claude-code:a', async () => { w.t += 20_000; w.agents[0].limitStopAt = w.t - 5000; return true }), true)
  assert.equal(lr.info().told['claude-code:a'], started)
  assert.equal(stoppedAgents(w.agents, { told: lr.info().told, now: w.t }).length, 1, 'the stop is newer than the "continue"')
  w.t += MIN
  assert.equal(await lr.noting('claude-code:a', async () => false), false)
  assert.equal(lr.info().told['claude-code:a'], started, 'as before')
  await assert.rejects(lr.noting('claude-code:b', async () => { throw new Error('x') }))
  assert.equal(lr.info().told['claude-code:b'], undefined)
})

/** Agents that the network cut off a minute ago, with room on the account since; `w.up`: the API host answers, `w.checks`: how often it was asked. */
function cutOff(n, extra = {}) {
  const w = rig({ agents: Array.from({ length: n }, (_, i) => job(`claude-code:${i}`, { netStopAt: 1_000_000_000 - MIN, replyAt: 1_000_000_000 - 2 * MIN })) })
  Object.assign(w, { up: false, checks: 0, limited: [] })
  const lr = w.make({ online: async () => { w.checks++; if (w.up === null) throw new Error('boom'); return w.up }, onLimit: (id) => { w.limited.push(id) }, ...extra })
  w.back()
  /** One tick a minute later (its reading a moment old). -> who was told. */
  w.tick = async (ms = MIN) => { w.t += ms; w.readAt = w.t; const from = w.sent.length; await lr.tick(); return w.sent.slice(from).map((m) => m.id.slice(12)) }
  return w
}

test('cut off by the network: told to go on once each, a moment apart, once the network worked in two ticks in a row', async () => {
  const w = cutOff(3)
  assert.deepEqual([await w.tick(), await w.tick()], [[], []], 'it is still away')
  w.up = null
  assert.deepEqual([await w.tick(), await w.tick()], [[], []], 'nobody knows')
  for (const up of [true, false, true]) { w.up = up; assert.deepEqual(await w.tick(), [], 'it comes and goes') }
  const from = w.t + MIN
  assert.deepEqual(await w.tick(), ['0', '1', '2'])
  assert.equal(w.t - from, 2 * STAGGER_MS)
  assert.deepEqual([await w.tick(), await w.tick(REPEAT_MS)], [[], []], 'nothing new happened to them')
  assert.ok(w.sent.every((m) => m.text === RESUME_TEXT))
})

test('a reply on any agent since the last such error shows that the network works, for a minute; the API host is asked only when one is to be told', async () => {
  const w = cutOff(2)
  w.agents.push(job('claude-code:w', { bucket: 'building' }))
  const replied = (ago) => { w.agents[2].replyAt = w.t + MIN - ago }
  replied(1000)
  await w.tick()
  assert.equal(w.checks, 0)
  replied(NET_FRESH_MS)
  assert.deepEqual([await w.tick(), w.checks], [[], 1], 'too old')
  replied(1000)
  w.agents[1].netStopAt = w.t + MIN - 500
  assert.deepEqual([await w.tick(), w.checks], [[], 2], 'one was cut off after it')
  for (const told of [[], ['0', '1']]) { replied(1000); assert.deepEqual(await w.tick(), told) }
  assert.equal(w.checks, 2)
  for (const a of w.agents) a.netStopAt = 0
  await w.tick()
  assert.equal(w.checks, 2, 'nobody is cut off')
  Object.assign(w.agents[0], { replyAt: w.t + 1, netStopAt: w.t + 2 })
  w.room = false
  await w.tick()
  assert.equal(w.checks, 2, 'no room: nobody could go on anyway')
  w.room = w.up = true
  assert.deepEqual([await w.tick(), await w.tick()], [[], ['0']])
  Object.assign(w.agents[0], { replyAt: w.t + 1, netStopAt: w.t + 2 })
  await w.tick()
  for (const gone of [() => { w.holding = true }, () => { w.holding = w.up = false }]) { gone(); assert.deepEqual(await w.tick(), []) }
  w.up = true
  assert.deepEqual([await w.tick(), await w.tick()], [[], ['0']], 'twice in a row')
  const { checks } = w
  w.agents = [job('claude-code:busy', { tempStop: { at: w.t, retryAt: w.t + 30_000 } })]
  assert.deepEqual([await w.tick(), w.checks], [['busy'], checks], 'no matter for a job stopped for another reason')
})

test('auto-switch off: a job the network cut off is not told, and nobody asks for the network; one stopped for another reason is', async () => {
  let on = false
  const w = cutOff(1, { auto: async () => { if (on === null) throw new Error('boom'); return on } })
  w.up = true
  w.agents.push(job('claude-code:busy', { tempStop: { at: w.t, retryAt: w.t + 30_000 } }), job('claude-code:out', { limitStopAt: w.t }))
  assert.deepEqual([await w.tick(), await w.tick(), await w.tick(REPEAT_MS)], [['busy', 'out'], [], []])
  on = null
  assert.deepEqual([await w.tick(), w.checks], [[], 0], 'nor when it is not known')
  on = true
  assert.deepEqual([await w.tick(), await w.tick()], [[], ['0']], 'on again: twice in a row')
})

/** The same on the pool, where the API host that is asked says nothing. Job 0 was cut off first, each other one a second later. `at`: minutes since then. */
const onPool = (n, extra = {}) => {
  const w = cutOff(n, { pool: async () => true, ...extra }), from = w.t - MIN
  for (const [i, a] of w.agents.entries()) a.netStopAt = from + i * 1000
  /** A tick every minute until `at`; each one told is cut off again a moment later, or `answers`. -> [[minute, id]]. */
  w.until = async (at, { answers = () => false } = {}) => {
    const told = []
    while (w.t + MIN <= from + at * MIN) for (const id of await w.tick()) { told.push([Math.round((w.t - from) / MIN), id]); w.agents[id][answers(id) ? 'replyAt' : 'netStopAt'] = w.t + 10 }
    return told
  }
  return w
}
const HOLD = PROBE_HOLD_MS / MIN

test('on the pool with the API host away: one job is asked 2 hours after the cut-off, the next one 2 hours after that; the reply of one brings the others back', async () => {
  const w = onPool(3)
  assert.deepEqual(await w.until(HOLD), [], 'not before')
  assert.deepEqual(await w.until(3 * HOLD + 10), [[HOLD + 1, '0'], [2 * HOLD + 2, '1'], [3 * HOLD + 3, '2']], 'in turn')
  assert.deepEqual(await w.until(4 * HOLD + 10, { answers: () => true }), [[4 * HOLD + 4, '0'], [4 * HOLD + 6, '1'], [4 * HOLD + 6, '2']], 'after two ticks')
  assert.deepEqual(await w.until(9 * HOLD), [], 'nobody is stopped any more')
})

test('on the pool one short reply is enough for the others, but not an old one', async () => {
  for (const [ago, told] of [[FAR_FRESH_MS - 3 * MIN, ['1', '2']], [FAR_FRESH_MS, []]]) {
    const w = onPool(3)
    Object.assign(w.agents[0], { netStopAt: 0, replyAt: w.t + MIN - ago }) // it was done after that
    for (const i of [1, 2]) Object.assign(w.agents[i], { netStopAt: w.agents[0].replyAt - 1000, replyAt: 0 })
    assert.deepEqual([await w.tick(), await w.tick()], [[], told])
  }
})

test('nobody is asked on an account, with auto-switch off, or when it is not known where the requests go', async () => {
  for (const extra of [{ pool: async () => false }, { auto: async () => false }, { pool: async () => { throw new Error('boom') } }]) {
    assert.deepEqual(await onPool(2, extra).until(4 * HOLD), [])
  }
})

test('a restart of the server neither starts the 2 hours again nor asks at once', async () => {
  const w = onPool(3)
  let lr
  const restart = () => { lr = w.make({ online: async () => false, pool: async () => true }) }
  w.tick = async () => { w.t += MIN; w.readAt = w.t; const n = w.sent.length; await lr.tick(); return w.sent.slice(n).map((m) => m.id.slice(12)) }
  restart()
  assert.deepEqual(await w.until(HOLD - 1), [])
  restart()
  assert.deepEqual(await w.until(HOLD + 1), [[HOLD + 1, '0']])
  restart()
  assert.deepEqual(await w.until(2 * HOLD + 1), [])
  restart()
  assert.deepEqual(await w.until(3 * HOLD), [[2 * HOLD + 2, '1']])
})

test('a job that got a "continue" on another path is not asked again, and nobody else is for 2 hours', async () => {
  let lr
  const w = onPool(3)
  w.tick = async () => { w.t += MIN; w.readAt = w.t; const n = w.sent.length; await lr.tick(); return w.sent.slice(n).map((m) => m.id.slice(12)) }
  lr = w.make({ online: async () => false, pool: async () => true })
  await w.until(HOLD - 10)
  await lr.noting('claude-code:0', async () => true) // it never reacts
  assert.deepEqual(await w.until(3 * HOLD), [[2 * HOLD - 10, '1'], [3 * HOLD - 9, '2']])
})

test('asked is the job stopped longest that may be told: not one a person stopped or told something, nor one that had its three tries', async () => {
  const pick = async (change) => { const w = onPool(2); await change(w); return (await w.until(HOLD + 1)).map(([, id]) => id) }
  assert.deepEqual(await pick((w) => { w.agents[1].netStopAt -= 5000 }), ['1'], 'not the first of the list')
  for (const change of [
    (w) => { w.agents[0].bucket = 'resting' }, // `claude stop`
    (w) => { w.agents[0].netStopAt = 0 }, // Esc, or a new prompt: the cut-off isn't the last word there any more
    (w) => { w.agents[0].live = false },
    (w) => { w.owners['claude-code:0'] = 'handoff' },
    (w) => { fs.writeFileSync(path.join(w.dataDir, 'limit-resume.json'), JSON.stringify({ asked: { 'claude-code:0': Array(TRIES_MAX).fill(w.t + 60 * MIN) } })); const lr = w.make({ online: async () => false, pool: async () => true }); w.tick = async () => { w.t += MIN; w.readAt = w.t; const n = w.sent.length; await lr.tick(); return w.sent.slice(n).map((m) => m.id.slice(12)) } },
  ]) assert.deepEqual(await pick(change), ['1'], String(change))
})

for (const hours of [11, 13]) {
  test(`20 jobs on the pool, which can be reached again after ${hours} hours: the next answer brings all of them back, each told once; nobody whom a person closed or told something`, async () => {
    const w = onPool(24), back = hours * 60
    const before = await w.until(back)
    assert.deepEqual(before.map(([, id]) => id), Array.from({ length: Math.floor(back / (HOLD + 1)) }, (_, i) => String(i)), 'one in two hours')
    Object.assign(w.agents[20], { bucket: 'resting' })
    Object.assign(w.agents[21], { live: false })
    Object.assign(w.agents[22], { netStopAt: 0 }) // told something: it works, or has had its answer
    Object.assign(w.agents[23], { netStopAt: 0, bucket: 'resting' })
    const after = await w.until(back + HOLD + 10, { answers: () => true })
    assert.deepEqual(after.map(([, id]) => Number(id)).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i))
    assert.deepEqual(await w.until(NET_MAX_AGE_MS / MIN * 2), [], 'and never again')
  })
}

test('on an account that can be reached again after 13 hours each job is told once; after 24 hours nobody is, and one that did not react never again', async () => {
  const w = cutOff(3)
  w.agents[2].netStopAt -= 12 * 60 * MIN // cut off 12 hours before the others
  while (w.t < 1_000_000_000 + 13 * 60 * MIN) assert.deepEqual(await w.tick(), [])
  w.up = true
  assert.deepEqual([await w.tick(), await w.tick()], [[], ['0', '1']])
  for (let i = 0; i < 40; i++) assert.deepEqual(await w.tick(60 * MIN), [], `${i} hours later`)
})

test('a job that never reacts is told once: a "continue" is remembered as long as its stop counts', async () => {
  const w = cutOff(2), other = w.agents[1]
  w.up = true
  assert.deepEqual([await w.tick(), await w.tick()], [[], ['0', '1']])
  for (const hours of [13, 5, 5, 5]) {
    Object.assign(other, { replyAt: w.t + 10, netStopAt: w.t + 20 })
    assert.deepEqual([await w.tick(hours * 60 * MIN), await w.tick(), await w.tick()], [[], ['1'], []], 'the other one, cut off again')
  }
})

test('asking one holds nobody back who stopped for another reason', async () => {
  const w = onPool(2)
  await w.until(HOLD)
  w.agents.push(job('claude-code:2', { tempStop: { at: w.t, retryAt: w.t + 30_000 } }), job('claude-code:3', { limitStopAt: w.t }))
  assert.deepEqual((await w.tick()).sort(), ['0', '2', '3'])
})

test('a network that comes and goes: with a reply each time the job is told again at once, but three times in an hour at most, then every REPEAT_MS', async () => {
  const w = cutOff(1), a = w.agents[0], other = job('claude-code:1', { bucket: 'building' }), from = w.t, at = [], again = []
  w.agents.push(other)
  w.up = true
  /** Told, it gets a reply and is cut off again within the minute. */
  const run = async (until) => { while (w.t < until) for (const id of await w.tick()) { (id === '0' ? at : again).push(Math.round((w.t - from) / MIN)); Object.assign(w.agents[id], { replyAt: w.t + 10, netStopAt: w.t + 20 }) } }
  await run(from + 40 * MIN)
  assert.deepEqual(at, [2, 4, 6, 37], 'REPEAT_MS, and the network has to be seen twice again')
  const lr = w.make({ online: async () => true }) // the count outlives a restart of the server
  w.tick = async () => { w.t += MIN; w.readAt = w.t; const n = w.sent.length; await lr.tick(); return w.sent.slice(n).map((m) => m.id.slice(12)) }
  Object.assign(other, { replyAt: w.t + 10, netStopAt: w.t + 20, bucket: 'stalled' })
  await run(from + 100 * MIN)
  assert.deepEqual(at.slice(4), [65, 67, 98], 'the first two are an hour ago then, and at 67 there are three again')
  assert.deepEqual(again.slice(0, 4).map((x) => x - again[0]), [0, 2, 4, 35], 'each job has its own count')
})

test('the network goes away again while they are told: the rest wait', async () => {
  const n = 2 * NET_FRESH_MS / STAGGER_MS, w = cutOff(n)
  w.up = true
  await w.tick()
  let left = 2 // the check of the tick, and one a minute into the sending
  Object.defineProperty(w, 'up', { get: () => left-- > 0 })
  const told = await w.tick()
  assert.ok(told.length > NET_FRESH_MS / STAGGER_MS && told.length < n, `${told.length} of ${n}`)
  left = 9
  assert.deepEqual(await w.tick(), [], 'it has to work twice again')
  assert.equal(new Set([...told, ...await w.tick()]).size, n)
  assert.equal(w.sent.length, n, 'each once')
})

test('cut off again: told again at once after a reply, else after REPEAT_MS and at most TRIES_MAX times; one stopped for another reason does not wait for the network', async () => {
  const w = cutOff(1), a = w.agents[0]
  w.up = true
  await w.tick()
  assert.deepEqual(await w.tick(), ['0'])
  const again = (reply) => { if (reply) a.replyAt = w.t + 10; a.netStopAt = w.t + 20 }
  again(true)
  assert.deepEqual([await w.tick(), await w.tick()], [[], ['0']])
  for (let i = 1; i < TRIES_MAX; i++) {
    again(false)
    assert.deepEqual([await w.tick(), await w.tick(), await w.tick(REPEAT_MS - 3 * MIN)], [[], [], []], 'no reply')
    await w.tick()
    assert.deepEqual(await w.tick(), ['0'])
  }
  again(false)
  for (let i = 0; i < 4; i++) assert.deepEqual(await w.tick(REPEAT_MS), [])
  assert.deepEqual(w.limited, ['claude-code:0'], 'the user hears of it once')
  w.up = false
  w.agents.push(job('claude-code:busy', { tempStop: { at: w.t, retryAt: w.t + 30_000 } }))
  assert.deepEqual(await w.tick(), ['busy'])
})

/** Job a has no process, and this login refused it until `reset`; the account can't be read (`unread`), but Anthropic answers. */
const blindRig = (extra = {}) => {
  const w = rig(), at = w.t, reset = at + 60 * MIN
  w.agents = [job('claude-code:a', { live: false, ended: true, limitStopAt: at, refusedReset: reset, ...extra })]
  Object.assign(w, { t: at + MIN, reset, unread: true, up: true, asked: 0, left: [], over: () => (w.t >= reset ? reset : 0) })
  w.start = () => { w.lr = w.make({ unread: () => w.unread, online: async () => { w.asked++; return w.up }, over: (a) => w.over(a), onLeft: async (l) => { w.left.push(...l.map((a) => [a.id.slice(12), (w.t - reset) / MIN])); return l.map((a) => a.id) } }) }
  w.until = async (min) => { while (w.t < reset + min * MIN) { await w.lr.tick(); w.t += MIN } }
  w.start()
  return w
}

test('an ended job on an account that can\'t be read is named after the reset its refusal named: once, also when the account can be read again and after a restart', async () => {
  const w = blindRig()
  await w.until(0)
  assert.deepEqual([w.left, w.asked], [[], 0], 'not before, and nobody asks for the network')
  await w.until(5)
  assert.deepEqual(w.left, [['a', 1]])
  w.start()
  await w.until(30)
  Object.assign(w, { room: true, readAt: w.t, unread: false })
  await w.until(200)
  assert.deepEqual([w.left, w.sent], [[['a', 1]], []])
})

test('a restart between the two ticks that must reach Anthropic: named a tick later, once', async () => {
  const w = blindRig()
  await w.until(1)
  w.start()
  await w.until(30)
  assert.deepEqual(w.left, [['a', 2]])
})

for (const [why, set, extra] of [
  ['its refusal named no reset', {}, { refusedReset: null }],
  ['another login refused it (a switch since)', { over: () => true }],
  ['its refusal still counts', { over: () => 0 }],
  ['the account can be read', { unread: false }],
  ['the pool throttled it', {}, { limitStopAt: 0, tempStop: { at: 1_000_000_000, retryAt: 1_000_000_000 + 60 * MIN } }],
  ['the fleet is paused', { holding: true }],
  ['every account is out', { blocked: { why: 'all accounts low', until: 0 } }],
  ['a handoff has it', { owners: { 'claude-code:a': 'handoff' } }],
]) test(`an ended job on an account that can't be read is not named without a reading: ${why}`, async () => {
  const w = blindRig(extra)
  Object.assign(w, set)
  await w.until(120)
  assert.deepEqual(w.left, [])
  Object.assign(w, { room: true, readAt: w.t, unread: false, over: () => true, holding: false, blocked: null, owners: {} })
  await w.until(130)
  assert.equal(w.left.length, 1, 'but once there is room')
})

test('an ended job on an account that can\'t be read waits for the reset its refusal named, also if usage was back earlier', async () => {
  const w = blindRig()
  w.over = () => w.reset - 40 * MIN
  await w.until(10)
  assert.deepEqual(w.left, [['a', 1]])
})

test('of two ended jobs on an account that can\'t be read, only the one is named whose reset has passed', async () => {
  const w = blindRig()
  w.agents.push({ ...w.agents[0], id: 'claude-code:b', name: 'n-b', refusedReset: null })
  w.over = (a) => (a.id === 'claude-code:b' ? true : w.t >= w.reset && w.reset)
  await w.until(100)
  assert.deepEqual(w.left, [['a', 1]])
})

test('an ended job on an account that can\'t be read is not named while the network is away, nor for one moment of it', async () => {
  const w = blindRig()
  w.up = false
  await w.until(60)
  w.up = true; await w.until(61); w.up = false; await w.until(90)
  assert.deepEqual(w.left, [])
  w.up = true
  await w.until(100)
  assert.deepEqual(w.left, [['a', 91]])
})
