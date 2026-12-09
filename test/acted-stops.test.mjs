import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { actedStops, loadActedStops, WINDOW_MS, MAX_ENTRIES } from '../server/acted-stops.mjs'
import { makeHome } from './fixtures/make-home.mjs'
import { createServer } from '../server/serve.mjs'

const NOW = 1_800_000_000_000
const H = 3600e3
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const agents = [
  { id: `claude-code:${U1}`, jobId: 'abcd1234', limitStopAt: NOW - 3 * H },
  { id: `claude-code:${U2}`, jobId: 'ffff0000' },
]

test('limit-resume told: continue entry with ids, stopAt from the agent when known', () => {
  const r = actedStops({ limitResume: { told: { [`claude-code:${U1}`]: NOW - H, [`claude-code:${U2}`]: NOW - 2 * H } }, agents, now: NOW })
  assert.deepEqual(r[0], { jobId: 'abcd1234', sessionId: U1, agentId: `claude-code:${U1}`, action: 'continue', source: 'limit-resume', stopAt: NOW - 3 * H, actedAt: NOW - H })
  assert.equal(r[1].stopAt, null)
  assert.equal(r.length, 2)
})

test('unknown agent keeps nulls; session id still comes from the agent id', () => {
  const r = actedStops({ limitResume: { told: { [`claude-code:${U2}`]: NOW - H, 'weird': NOW - H } }, agents: [], now: NOW })
  const byAgent = Object.fromEntries(r.map((e) => [e.agentId, e]))
  assert.equal(byAgent[`claude-code:${U2}`].jobId, null)
  assert.equal(byAgent[`claude-code:${U2}`].sessionId, U2)
  assert.equal(byAgent.weird.sessionId, null)
})

test('usage-pause: checkpoint and continue; failed/skipped/handoff are not acts; missing resume time is skipped', () => {
  const up = { since: NOW - 5 * H, agents: [{ id: `claude-code:${U1}`, at: NOW - 5 * H + 1000 }, { id: `claude-code:${U2}` }],
    resumed: [{ id: `claude-code:${U1}`, status: 'sent', at: NOW - H }, { id: `claude-code:${U2}`, status: 'failed', at: NOW - H },
      { id: 'x', status: 'handoff', at: NOW - H }, { id: 'y', status: 'sent' }] }
  const r = actedStops({ usagePause: up, agents, now: NOW })
  const key = (e) => `${e.action}:${e.agentId.slice(-4)}`
  assert.deepEqual(r.map(key), ['continue:1111', 'checkpoint:1111', 'checkpoint:2222'])
  assert.equal(r.filter((e) => e.action === 'continue').length, 1)
  const cp = r.find((e) => e.action === 'checkpoint' && e.agentId.endsWith(U2))
  assert.equal(cp.actedAt, NOW - 5 * H)
  assert.ok(r.every((e) => e.source === 'usage-pause' && e.stopAt === NOW - 5 * H))
})

test('account log: respawned switch results only, mapped by job id', () => {
  const log = [
    { at: NOW - H, action: 'switch', results: [{ id: 'abcd1234', status: 'respawned' }, { id: 'ffff0000', status: 'unchanged' }, { id: 'zzzz9999', status: 'respawned' }] },
    { at: NOW - 2 * H, action: 'drift', results: [{ id: 'abcd1234', status: 'respawned' }] },
    { at: NOW - 3 * H, action: 'restart', results: [{ id: 'ffff0000', status: 'respawned' }] },
    { at: NOW - H, action: 'switch' }, null,
  ]
  const r = actedStops({ accountLog: log, agents, now: NOW })
  assert.equal(r.length, 3)
  assert.deepEqual(r[0], { jobId: 'abcd1234', sessionId: U1, agentId: `claude-code:${U1}`, action: 'respawn', source: 'account-switch', stopAt: null, actedAt: NOW - H })
  const unk = r.find((e) => e.jobId === 'zzzz9999')
  assert.equal(unk.agentId, null); assert.equal(unk.sessionId, null)
})

test('window, order, cap, and garbage input', () => {
  const told = { a: NOW - WINDOW_MS - 1, b: NOW - WINDOW_MS, c: NOW - 10, d: 'x', e: -5, f: NOW + 10 * 60e3 }
  assert.deepEqual(actedStops({ limitResume: { told }, now: NOW }).map((e) => e.agentId), ['c', 'b'])
  const many = {}; for (let i = 0; i < 600; i++) many[`id${i}`] = NOW - 1000 - i
  const r = actedStops({ limitResume: { told: many }, now: NOW })
  assert.equal(r.length, MAX_ENTRIES); assert.equal(r[0].agentId, 'id0')
  assert.deepEqual(actedStops({}), [])
  assert.deepEqual(actedStops({ limitResume: 5, usagePause: 'x', accountLog: {}, agents: 7, now: NOW }), [])
})

test('no message text leaks: only the documented keys', () => {
  const r = actedStops({ usagePause: { since: NOW - H, agents: [{ id: 'q', name: 'secret name', at: NOW - H }] }, now: NOW })
  assert.deepEqual(Object.keys(r[0]).sort(), ['actedAt', 'action', 'agentId', 'jobId', 'sessionId', 'source', 'stopAt'])
})

test('loadActedStops never throws on missing or corrupt files', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'acted-stops-'))
  try {
    assert.deepEqual(loadActedStops({ dataDir: d, now: NOW }), { generatedAt: NOW, windowMs: WINDOW_MS, entries: [] })
    fs.writeFileSync(path.join(d, 'limit-resume.json'), '{bad')
    fs.writeFileSync(path.join(d, 'usage-pause.json'), '[]')
    fs.writeFileSync(path.join(d, 'account-log.jsonl'), 'nope\n' + JSON.stringify({ at: NOW - H, action: 'switch', results: [{ id: 'abcd1234', status: 'respawned' }] }) + '\n{"at":')
    const r = loadActedStops({ dataDir: d, agents: agents, now: NOW })
    assert.equal(r.entries.length, 1); assert.equal(r.entries[0].jobId, 'abcd1234')
    assert.doesNotThrow(() => loadActedStops({ dataDir: undefined }))
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

test('GET /api/acted-stops returns the shape', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-acted-'))
  Object.assign(process.env, makeHome(root))
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const now = Date.now()
  fs.writeFileSync(path.join(dataDir, 'limit-resume.json'), JSON.stringify({ told: { [`claude-code:${U1}`]: now - 1000 } }))
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/acted-stops`)
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.windowMs, 86400000)
    assert.equal(typeof j.generatedAt, 'number')
    assert.equal(j.entries.length, 1)
    assert.deepEqual(j.entries[0], { jobId: null, sessionId: U1, agentId: `claude-code:${U1}`, action: 'continue', source: 'limit-resume', stopAt: null, actedAt: now - 1000 })
  } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }) }
})
