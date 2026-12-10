import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { poolPressure, loadPoolPressure, readGateRoles, readGateRolesChecked, matchesGate, FILE_NAME } from '../server/pool-pressure.mjs'
import { makeHome } from './fixtures/make-home.mjs'
import { createServer } from '../server/serve.mjs'

const NOW = 1_800_000_000_000
const M = 60e3
const acct = (id, extra = {}) => ({ id, label: `${id}@example.com`, email: `${id}@example.com`, orgKind: 'personal', ...extra })
const read = (id, five, week, ageMs = 10e3, extra = {}) => ({ id, fiveHour: { used: five }, weekly: { used: week }, receivedAt: NOW - ageMs, ...extra })
const run = (o = {}) => poolPressure({ accounts: [acct('a')], usage: [read('a', 10, 70)], profile: 'personal', accountLog: [], agents: [], gateRoles: [], blocked: false, usagePause: 'running', now: NOW, ...o })
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'pool-pressure-'))

test('GREEN: room 30, personal profile, no flip, no gate stop', () => {
  const r = run()
  assert.equal(r.level, 'GREEN'); assert.deepEqual(r.reasons, [])
  assert.deepEqual(r.inputs, { onPool: false, bestRoom: 30, bestRoomAgeMs: 10e3, lastPoolFlipAt: null, allLow: false, gateLimitStops60m: 0, stale: false, lastGateStopAt: null, lastBlockedAt: null })
  assert.deepEqual([r.state, r.R, r.profile, r.readingAgeS, r.blocked, r.usagePause, r.lastPoolStopAt], ['GREEN', 30, 'personal', 10, false, 'running', null])
})

test('room boundary: 30 is GREEN, 29.9 is AMBER', () => {
  assert.equal(run({ usage: [read('a', 10, 70)] }).level, 'GREEN')
  const r = run({ usage: [read('a', 10, 70.1)] })
  assert.equal(r.level, 'AMBER'); assert.deepEqual(r.reasons, ['room_below_30'])
})

test('the smaller of the two windows counts', () => {
  assert.equal(run({ usage: [read('a', 85, 10)] }).inputs.bestRoom, 15)
})

test('best account wins; company, quarantine and unreadable accounts are ignored', () => {
  const r = run({
    accounts: [acct('a'), acct('b'), acct('c', { orgKind: 'team' }), acct('d', { quarantine: true })],
    usage: [read('a', 90, 90), read('b', 20, 40), read('c', 0, 0), read('d', 0, 0)] })
  assert.equal(r.inputs.bestRoom, 60)
})

test('reserves apply: low priority and weekly reserve shrink the room', () => {
  // weekly reserve 20: reads out at 77 % used (shift 22), so 50 % used shows 28 room left
  assert.equal(run({ accounts: [acct('a', { weeklyReserve: 20 })], usage: [read('a', 0, 50)] }).inputs.bestRoom, 28)
  const low = run({ accounts: [acct('a', { lowPriority: true })], usage: [read('a', 0, 50)] })
  assert.equal(low.inputs.bestRoom, 50 - 12) // OUT_AT 99 - LOW_PRIORITY_STOP_AT 87
  assert.equal(run({ usage: [read('a', 0, 50)] }).inputs.bestRoom, 50)
})

test('reading age: 5 min counts, older is stale and RED', () => {
  const ok = run({ usage: [read('a', 10, 70, 5 * M)] })
  assert.equal(ok.level, 'GREEN'); assert.equal(ok.inputs.bestRoomAgeMs, 5 * M)
  const old = run({ usage: [read('a', 10, 70, 5 * M + 1)] })
  assert.equal(old.level, 'RED'); assert.equal(old.inputs.stale, true); assert.equal(old.inputs.bestRoom, null)
  assert.deepEqual(old.reasons, ['stale']); assert.equal(old.inputs.allLow, false)
  assert.equal(run({ usage: [read('a', 10, 70, 1000, { stale: true })] }).level, 'RED')
  assert.equal(run({ usage: [] }).level, 'RED')
  assert.equal(run({ accounts: [], usage: [] }).level, 'RED')
})

test('unknown profile fails closed', () => {
  const r = run({ profile: null })
  assert.equal(r.level, 'RED'); assert.equal(r.inputs.stale, true)
})

test('on the pool is RED', () => {
  const r = run({ profile: 'pool' })
  assert.equal(r.level, 'RED'); assert.deepEqual(r.reasons, ['on_pool']); assert.equal(r.inputs.onPool, true)
})

test('all accounts low is RED', () => {
  const r = run({ accounts: [acct('a'), acct('b')], usage: [read('a', 96, 10), read('b', 20, 99)] })
  assert.equal(r.level, 'RED'); assert.equal(r.inputs.allLow, true)
  assert.ok(r.reasons.includes('all_low') && r.reasons.includes('room_below_30'))
  // one with room clears it
  assert.equal(run({ accounts: [acct('a'), acct('b')], usage: [read('a', 96, 10), read('b', 20, 50)] }).inputs.allLow, false)
})

test('pool flip: 29 min ago is AMBER, 31 min ago is GREEN, either direction', () => {
  const flip = (minsAgo, extra = {}) => [{ at: NOW - minsAgo * M, action: 'switch', from: 'a', to: 'pool', ...extra }]
  const recent = run({ accountLog: flip(29) })
  assert.equal(recent.level, 'AMBER'); assert.deepEqual(recent.reasons, ['recent_flip']); assert.equal(recent.inputs.lastPoolFlipAt, NOW - 29 * M)
  const old = run({ accountLog: flip(31) })
  assert.equal(old.level, 'GREEN'); assert.equal(old.inputs.lastPoolFlipAt, NOW - 31 * M)
  assert.equal(run({ accountLog: [{ at: NOW - 5 * M, action: 'switch', from: 'pool', to: 'a' }] }).level, 'AMBER')
  // not flips: a non-pool switch, a restored one, another provider
  assert.equal(run({ accountLog: [{ at: NOW - 5 * M, action: 'switch', from: 'a', to: 'b' }, ...flip(5, { restored: true }), ...flip(5, { provider: 'gemini' })] }).inputs.lastPoolFlipAt, null)
  assert.equal(run({ accountLog: [...flip(40), ...flip(50)] }).inputs.lastPoolFlipAt, NOW - 40 * M)
})

test('gate roles: exact names and a * prefix; only stops in the last 60 min', () => {
  const agents = [
    { id: '1', name: 'Alpha', limitStopAt: NOW - 10 * M },
    { id: '2', name: 'Beta Two', limitStopAt: NOW - 20 * M },
    { id: '3', name: 'Beta Three', limitStopAt: NOW - 61 * M },
    { id: '4', name: 'Gamma', limitStopAt: NOW - 5 * M },
    { id: '5', name: 'Alpha Two', limitStopAt: 0 },
    { id: '6', name: 'Beta Four', limitStop: { at: NOW - 59 * M } },
  ]
  assert.equal(run({ agents, gateRoles: ['Alpha'] }).inputs.gateLimitStops60m, 1)
  assert.equal(run({ agents, gateRoles: ['Alph'] }).inputs.gateLimitStops60m, 0)
  assert.equal(run({ agents, gateRoles: ['Beta*'] }).inputs.gateLimitStops60m, 2)
  const both = run({ agents, gateRoles: ['Alpha', 'Beta*'] })
  assert.equal(both.inputs.gateLimitStops60m, 3); assert.equal(both.level, 'RED'); assert.ok(both.reasons.includes('gate_limit_stop'))
  assert.equal(run({ agents, gateRoles: [] }).level, 'GREEN')
  assert.equal(matchesGate('Gate One', ['Gate*']), true); assert.equal(matchesGate('Gate One', ['gate one']), false); assert.equal(matchesGate(undefined, ['*']), false)
})

test('readGateRoles: a missing, corrupt or non-list file is empty', () => {
  const d = tmp()
  try {
    assert.deepEqual(readGateRoles(d), [])
    fs.writeFileSync(path.join(d, 'gate-roles.json'), '{bad'); assert.deepEqual(readGateRoles(d), [])
    fs.writeFileSync(path.join(d, 'gate-roles.json'), '{"a":1}'); assert.deepEqual(readGateRoles(d), [])
    fs.writeFileSync(path.join(d, 'gate-roles.json'), '["X","Y*",3,""]'); assert.deepEqual(readGateRoles(d), ['X', 'Y*'])
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

test('loadPoolPressure reads config and log, writes the file atomically, and leaks no emails', async () => {
  const d = tmp()
  try {
    fs.writeFileSync(path.join(d, 'gate-roles.json'), '["Gate*"]')
    fs.writeFileSync(path.join(d, 'account-log.jsonl'), 'junk\n' + JSON.stringify({ at: NOW - 3 * M, action: 'switch', from: 'a@example.com', to: 'pool', fromLabel: 'me@example.com' }) + '\n')
    const agents = [{ id: 'x', name: 'Gate One', label: 'boss@example.com', limitStopAt: NOW - M }]
    const body = await loadPoolPressure({ dataDir: d, now: NOW, agents,
      read: async () => ({ accounts: [acct('a'), acct('b')], usage: [read('a', 1, 1), read('b', 1, 1)], profile: 'pool', blocked: false, usagePause: 'running' }) })
    assert.equal(body.level, 'RED')
    assert.deepEqual(body.reasons, ['on_pool', 'gate_limit_stop', 'recent_flip'])
    assert.equal(body.inputs.gateLimitStops60m, 1)
    assert.equal(JSON.stringify(body).includes('@'), false)
    const file = path.join(d, FILE_NAME)
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), body)
    assert.equal(fs.readFileSync(file, 'utf8').includes('@'), false)
    assert.deepEqual(fs.readdirSync(d).filter((f) => f.endsWith('.tmp')), [])
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

test('loadPoolPressure fails closed when the account read throws or the data dir is missing', async () => {
  const d = path.join(tmp(), 'nested')
  try {
    const body = await loadPoolPressure({ dataDir: d, now: NOW, agents: [], read: async () => { throw new Error('boom me@example.com') } })
    assert.equal(body.level, 'RED'); assert.equal(body.inputs.stale, true); assert.equal(body.state, 'RED'); assert.equal(JSON.stringify(body).includes('@'), false)
    assert.ok(fs.existsSync(path.join(d, FILE_NAME)))
  } finally { fs.rmSync(path.dirname(d), { recursive: true, force: true }) }
})

test('GET /api/pool-pressure returns the shape and writes the file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-pressure-'))
  Object.assign(process.env, makeHome(root))
  const dataDir = path.join(root, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/pool-pressure`)
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.deepEqual(Object.keys(j), ['generatedAt', 'level', 'state', 'reasons', 'R', 'profile', 'readingAgeS', 'blocked', 'usagePause', 'lastPoolStopAt', 'inputs'])
    assert.equal(typeof j.generatedAt, 'number')
    assert.ok(['GREEN', 'AMBER', 'RED'].includes(j.level))
    assert.ok(Array.isArray(j.reasons) && j.reasons.every((x) => typeof x === 'string'))
    assert.deepEqual(Object.keys(j.inputs), ['onPool', 'bestRoom', 'bestRoomAgeMs', 'lastPoolFlipAt', 'allLow', 'gateLimitStops60m', 'stale', 'lastGateStopAt', 'lastBlockedAt'])
    assert.equal(j.level, 'RED') // no readings in the fixture home: fail closed
    assert.equal(JSON.stringify(j).includes('@'), false)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, FILE_NAME), 'utf8')), j)
  } finally { server.close(); fs.rmSync(root, { recursive: true, force: true }) }
})

test('a gate stop that disappears from the agents holds RED for 60 min, seeded from the file', async () => {
  const d = tmp()
  const src = { accounts: [acct('a')], usage: [read('a', 10, 70)], profile: 'personal', blocked: false, usagePause: 'running' }
  try {
    fs.writeFileSync(path.join(d, 'gate-roles.json'), '["Gate*"]')
    const memory = {}
    const seen = await loadPoolPressure({ dataDir: d, now: NOW, memory, read: async () => src, agents: [{ name: 'Gate One', limitStop: { at: NOW - M, kind: 'api' } }] })
    assert.equal(seen.level, 'RED')
    const gone = await loadPoolPressure({ dataDir: d, now: NOW + 30 * M, memory, read: async () => ({ ...src, usage: [read('a', 10, 70)].map((u) => ({ ...u, receivedAt: NOW + 30 * M - 1000 })) }), agents: [] })
    assert.equal(gone.level, 'RED'); assert.ok(gone.reasons.includes('gate_limit_stop'))
    // a restart: fresh memory, seeded from the file
    const restarted = await loadPoolPressure({ dataDir: d, now: NOW + 40 * M, memory: {}, read: async () => ({ ...src, usage: [{ ...read('a', 10, 70), receivedAt: NOW + 40 * M - 1000 }] }), agents: [] })
    assert.equal(restarted.level, 'RED')
    const after = await loadPoolPressure({ dataDir: d, now: NOW + 61 * M + 1, memory: {}, read: async () => ({ ...src, usage: [{ ...read('a', 10, 70), receivedAt: NOW + 61 * M }] }), agents: [] })
    assert.equal(after.level, 'GREEN')
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

test('blocked, usage pause, failed reads and unreadable gate file', async () => {
  assert.deepEqual(run({ blocked: true }).reasons.includes('blocked'), true)
  assert.equal(run({ blocked: true }).level, 'RED'); assert.equal(run({ blocked: true }).blocked, true)
  assert.equal(run({ blocked: null }).level, 'RED')
  assert.equal(run({ usagePause: 'paused' }).level, 'RED'); assert.ok(run({ usagePause: 'paused' }).reasons.includes('usage_paused'))
  assert.equal(run({ usagePause: null }).level, 'RED')
  assert.equal(run({ agents: null }).level, 'RED'); assert.ok(run({ agents: null }).reasons.includes('stale'))
  assert.equal(run({ gateRolesOk: false }).level, 'RED'); assert.ok(run({ gateRolesOk: false }).reasons.includes('gate_roles_unreadable'))
  const recent = run({ lastBlockedAt: NOW - 10 * M })
  assert.equal(recent.level, 'AMBER'); assert.deepEqual(recent.reasons, ['recent_blocked'])
  assert.equal(run({ lastBlockedAt: NOW - 61 * M }).level, 'GREEN')
  const d = tmp()
  try {
    assert.deepEqual(readGateRolesChecked(d), { roles: [], ok: true })
    fs.writeFileSync(path.join(d, 'gate-roles.json'), '{bad'); assert.equal(readGateRolesChecked(d).ok, false)
    const body = await loadPoolPressure({ dataDir: d, now: NOW, agents: [], read: async () => ({ accounts: [acct('a')], usage: [read('a', 1, 1)], profile: 'personal', blocked: false, usagePause: 'running' }) })
    assert.equal(body.level, 'RED'); assert.ok(body.reasons.includes('gate_roles_unreadable'))
  } finally { fs.rmSync(d, { recursive: true, force: true }) }
})

test('a window missing from a reading means no usable room; lastPoolStopAt comes from the log', () => {
  assert.equal(run({ usage: [{ id: 'a', fiveHour: null, weekly: { used: 10 }, receivedAt: NOW - 1000 }] }).inputs.bestRoom, null)
  assert.equal(run({ usage: [{ id: 'a', fiveHour: { none: true }, weekly: { used: 10 }, receivedAt: NOW - 1000 }] }).inputs.bestRoom, 90)
  const r = run({ accountLog: [{ at: NOW - 5 * M, action: 'autoswitch_blocked', account: 'pool' }, { at: NOW - 2 * M, action: 'autoswitch_blocked', account: 'someid' }] })
  assert.equal(r.lastPoolStopAt, NOW - 5 * M)
  assert.equal(JSON.stringify(r).includes('someid'), false)
})

test('the route and timer read cached usage only (no fetching usage(), no list())', () => {
  const src = fs.readFileSync(new URL('../server/serve.mjs', import.meta.url), 'utf8')
  const block = src.slice(src.indexOf('const poolPressureNow'), src.indexOf('const poolPressureTimer'))
  assert.ok(block.includes('cachedUsage()') && block.includes('accounts.load()'))
  assert.ok(!/accounts\.usage\(|accounts\.list\(/.test(block))
})
