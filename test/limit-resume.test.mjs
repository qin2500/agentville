// server/limit-resume.mjs: the "usage is back, continue" safety net. Fakes, temp dirs and a fake clock only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLimitResume, stoppedAgents, REPEAT_MS, MAX_AGE_MS, SETTLE_MS } from '../server/limit-resume.mjs'
import { RESUME_TEXT } from '../server/usage-pause.mjs'

const MIN = 60e3
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agv-limit-resume-'))
const job = (id, extra = {}) => ({ id, name: `n-${id}`, harness: 'claude-code', provider: 'claude', kind: 'job', live: true, bucket: 'stalled', limitStopAt: 0, ...extra })

function rig({ dataDir = tmp(), agents = [] } = {}) {
  const w = { dataDir, t: 10_000_000, agents, room: false, readAt: 0, changedAt: 0, blocked: null, holding: false, owners: {}, sent: [], deliverOk: true, logs: [] }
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
  const now = 10_000_000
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
