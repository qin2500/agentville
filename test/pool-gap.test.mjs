/**
 * The shared pool is a gap filler only. decide() takes it when the active account is really out, every other personal
 * account is out (low-priority ones down to their reserve) and no company seat is usable, and only while one is
 * available; never while a personal account (even with fallback room) or a usable seat exists, never for a soft
 * reason. On the pool it moves back to a personal account with target room (cooldown and a manual pick notwithstanding),
 * else to a usable company seat; with only fallback room it stays (no bounce). Pure decide(), then the sampler with a
 * fake account, a fake clock and a temp dataDir: no real ~/.claude, ~/.config, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decide, createSampler, OUT_AT, SWITCH_AT, NO_TARGET_WHY, LAST_RESORT_NOTE, AUTO_POOL, POOL_NOTE, OFF_POOL_NOTE, POOL_RETRY_MS, COMPANY_OUT_AT } from '../server/autoswitch.mjs'
import { shouldPause } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week) => ({ fiveHour: five, weekly: week })
/** A company seat's reading as accounts.mjs gives it: windows, receivedAt (fresh) and extra usage off. */
const cu = (five, week, extra = { enabled: false }) => ({ ...u(five, week), extraUsage: extra, receivedAt: NOW,
  windows: [{ key: 'five_hour', used: five.used, resetsAt: five.resetsAt }, { key: 'seven_day', used: week.used, resetsAt: week.resetsAt }] })
const ROOMY = u(w(10, 3 * H), w(50, 5 * DAY))
const OUT = u(w(100, 2 * H), w(OUT_AT, 3 * DAY))
const LOW_OUT = u(w(10, 2 * H), w(87, 3 * DAY)) // a low-priority account down to its 10 % reserve
const FALLBACK = u(w(50, 3 * H), w(95, 5 * DAY)) // only fallback room (5 % of the week)
const CO_ROOMY = cu(w(0, 4 * H), w(10, 6 * DAY))
const LOW = new Set(['L'])
const COMPANY = new Set(['C'])

// A is the active personal account and really out; B and L (low priority) are the other personal accounts.
const base = {
  enabled: true, active: 'A', saved: ['A', 'B', 'L'], limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW,
  activeUsage: u(w(OUT_AT, 2 * H), w(40, 4 * DAY)), lowPriority: LOW, company: new Set(),
}
const withUsage = (entries, extra = {}) => ({ ...base, usage: new Map(entries), ...extra })
const onPool = (entries, extra = {}) => withUsage(entries, { active: 'pool', activeUsage: null, ...extra })

test('seams: AUTO_POOL is on, the notes are strings, the retry is a positive number of ms', () => {
  assert.equal(AUTO_POOL, true)
  assert.equal(typeof POOL_NOTE, 'string'); assert.ok(POOL_NOTE)
  assert.equal(typeof OFF_POOL_NOTE, 'string'); assert.ok(OFF_POOL_NOTE)
  assert.equal(typeof POOL_RETRY_MS, 'number'); assert.ok(POOL_RETRY_MS > 0)
})

test('really out with every personal account out and no seat: the pool, when available', () => {
  const entries = [['B', OUT], ['L', LOW_OUT]]
  let d = decide(withUsage(entries))
  assert.deepEqual([d.action, d.to, d.pool, d.note], ['switch', 'pool', true, POOL_NOTE])
  assert.ok(d.why, 'the out reason as usual')
  // Either kind of "really out": a weekly reading, a limit hit.
  d = decide(withUsage(entries, { activeUsage: u(w(10, 2 * H), w(OUT_AT, 4 * DAY)) }))
  assert.deepEqual([d.action, d.to], ['switch', 'pool'])
  d = decide(withUsage(entries, { activeUsage: u(w(10, 2 * H), w(10, 4 * DAY)), limitHit: true }))
  assert.deepEqual([d.action, d.to], ['switch', 'pool'])
  // The low-priority account at 87 % is out on either window.
  d = decide(withUsage([['B', OUT], ['L', u(w(87, 2 * H), w(10, 3 * DAY))]]))
  assert.deepEqual([d.action, d.to], ['switch', 'pool'])
})

test('pool not available: nothing to switch to, as before', () => {
  const d = decide(withUsage([['B', OUT], ['L', LOW_OUT]], { poolAvailable: false }))
  assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY])
})

test('order: personal room (even fallback), then a usable company seat, then the pool', () => {
  const co = { saved: ['A', 'B', 'L', 'C'], company: COMPANY }
  // Fallback room on a regular account beats the pool.
  let d = decide(withUsage([['B', FALLBACK], ['L', LOW_OUT]]))
  assert.deepEqual([d.action, d.to, d.fallback], ['switch', 'B', true])
  // Target room on a low-priority account beats the pool.
  d = decide(withUsage([['B', OUT], ['L', u(w(0, 4 * H), w(20, 6.5 * DAY))]]))
  assert.deepEqual([d.action, d.to], ['switch', 'L'])
  // Personal fallback room beats a usable seat and the pool.
  d = decide(withUsage([['B', FALLBACK], ['L', LOW_OUT], ['C', CO_ROOMY]], co))
  assert.deepEqual([d.action, d.to], ['switch', 'B'])
  // No personal room: the seat, as the last resort, and not the pool.
  d = decide(withUsage([['B', OUT], ['L', LOW_OUT], ['C', CO_ROOMY]], co))
  assert.deepEqual([d.action, d.to, d.lastResort, d.note], ['switch', 'C', true, LAST_RESORT_NOTE])
  assert.notEqual(d.pool, true)
  // The same seat unusable (extra usage on, stale, or at its limit): the pool.
  for (const bad of [cu(w(0), w(10, DAY), { enabled: true }), { ...CO_ROOMY, receivedAt: NOW - 6 * MIN }, cu(w(COMPANY_OUT_AT), w(10, DAY))]) {
    d = decide(withUsage([['B', OUT], ['L', LOW_OUT], ['C', bad]], co))
    assert.deepEqual([d.action, d.to, d.pool], ['switch', 'pool', true], JSON.stringify(bad))
  }
})

test('never the pool when the active account is not really out', () => {
  const entries = [['B', OUT], ['L', LOW_OUT]]
  for (const extra of [{ activeUsage: u(w(SWITCH_AT, 2 * H), w(40, 4 * DAY)) }, { activeUsage: u(w(50, 2 * H), w(SWITCH_AT, 4 * DAY)) },
    { activeUsage: u(w(60, 2 * H), w(40, 5 * DAY)), projectedMs: MIN }]) {
    const d = decide(withUsage(entries, extra))
    assert.equal(d.action === 'switch' && d.to === 'pool', false, JSON.stringify(extra))
    assert.equal(d.action, 'none', JSON.stringify(extra))
  }
})

test('on an unusable company seat with no personal room: the pool, not a park', () => {
  const co = { active: 'C', saved: ['A', 'B', 'L', 'C'], company: COMPANY, manual: true }
  for (const seat of [cu(w(COMPANY_OUT_AT), w(10, DAY)), cu(w(100), w(10, DAY), { enabled: true, used: 12, limit: 500 })]) {
    const d = decide(withUsage([['A', OUT], ['B', OUT], ['L', LOW_OUT]], { ...co, activeUsage: seat }))
    assert.deepEqual([d.action, d.to, d.pool], ['switch', 'pool', true], JSON.stringify(seat))
    assert.notEqual(d.park, true)
  }
  // With a personal account that has room it still goes there.
  const d = decide(withUsage([['A', OUT], ['B', ROOMY], ['L', LOW_OUT]], { ...co, activeUsage: cu(w(COMPANY_OUT_AT), w(10, DAY)) }))
  assert.deepEqual([d.action, d.to], ['switch', 'B'])
})

test('on the pool: back to a personal account with target room, cooldown and a manual pick notwithstanding', () => {
  const entries = [['A', OUT], ['B', ROOMY], ['L', LOW_OUT]]
  for (const extra of [{}, { lastAutoAt: NOW - MIN }, { manual: true }, { manual: true, lastAutoAt: NOW - MIN }]) {
    const d = decide(onPool(entries, extra))
    assert.deepEqual([d.action, d.to, d.why, d.note], ['switch', 'B', 'off_pool', OFF_POOL_NOTE], JSON.stringify(extra))
  }
  // The best one: the roomier of two.
  const d = decide(onPool([['A', u(w(0, 4 * H), w(60, 5 * DAY))], ['B', u(w(0, 4 * H), w(20, 5 * DAY))], ['L', LOW_OUT]]))
  assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'off_pool'])
  // A low-priority account counts once it has target room beyond its reserve.
  const l = decide(onPool([['A', OUT], ['B', OUT], ['L', u(w(0, 4 * H), w(20, 6.5 * DAY))]]))
  assert.deepEqual([l.action, l.to, l.why], ['switch', 'L', 'off_pool'])
  // ... but not at 80 % (only 7 % left past its reserve).
  assert.equal(decide(onPool([['A', OUT], ['B', OUT], ['L', u(w(0, 4 * H), w(80, 6.5 * DAY))]])).action, 'none')
})

test('on the pool: the guards still hold (off, busy)', () => {
  const entries = [['A', OUT], ['B', ROOMY], ['L', LOW_OUT]]
  assert.equal(decide(onPool(entries, { enabled: false })).why, 'off')
  assert.equal(decide(onPool(entries, { enabled: false })).action, 'none')
  assert.equal(decide(onPool(entries, { busy: true })).action, 'none')
})

test('on the pool: only fallback room on a personal account is no reason to leave (no bounce)', () => {
  for (const reading of [FALLBACK, u(w(85, 3 * H), w(50, 5 * DAY))]) {
    const d = decide(onPool([['A', OUT], ['B', reading], ['L', LOW_OUT]]))
    assert.equal(d.action, 'none', JSON.stringify(reading))
  }
})

test('on the pool: no personal room but a usable company seat: off to it', () => {
  const co = { saved: ['A', 'B', 'L', 'C'], company: COMPANY }
  const d = decide(onPool([['A', OUT], ['B', OUT], ['L', LOW_OUT], ['C', CO_ROOMY]], co))
  assert.deepEqual([d.action, d.to, d.why], ['switch', 'C', 'off_pool'])
  // An unusable seat (extra usage on) is not a way off.
  const x = decide(onPool([['A', OUT], ['B', OUT], ['L', LOW_OUT], ['C', cu(w(0), w(10, DAY), { enabled: true })]], co))
  assert.equal(x.action, 'none')
  // Personal room wins over the seat.
  const p = decide(onPool([['A', OUT], ['B', ROOMY], ['L', LOW_OUT], ['C', CO_ROOMY]], co))
  assert.deepEqual([p.action, p.to], ['switch', 'B'])
})

test('on the pool with nothing to go to: stay, and say why', () => {
  const d = decide(onPool([['A', OUT], ['B', OUT], ['L', LOW_OUT]]))
  assert.equal(d.action, 'none')
  assert.match(d.why, /pool/)
})

// ---- the sampler, with a fake account and clock ----
function rig({ active, profile = 'personal', reading, usage, list, poolAvailable = true, switchFails = false, agents = [] }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-auto-pool-'))
  const env = { active, profile, reading, usage, changeAt: NOW - 3 * H, switchFails, at: NOW }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', auto: true, to: active, restored: false }) + '\n')
  const calls = []
  const rows = (m) => ({ accounts: [...m].map(([id, x]) => ({ id, ...x })) })
  const account = {
    profile: async () => env.profile,
    poolAvailable: async () => poolAvailable,
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    async switchTo(body, agents, meta) {
      calls.push({ body, meta })
      if (env.switchFails) throw new Error('boom')
      env.active = body.to; env.profile = body.to === 'pool' ? 'pool' : 'personal'; env.changeAt = env.at
      return { restored: false, results: [] }
    },
    accounts: {
      activeUsage: async () => (env.profile === 'pool' ? null : { id: env.active, saved: true, ...env.reading }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async () => rows(env.usage),
      cachedUsage: () => env.usage,
    },
  }
  env.agents = agents
  const sampler = createSampler({ dataDir, account, network: null, agents: async () => env.agents, now: () => env.at })
  return { sampler, env, calls, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}
const LIST = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }, { id: 'L', label: 'l', orgKind: 'personal', lowPriority: true }]

test('sampler: on the pool with a roomy saved personal account: one auto switch to it', async () => {
  const r = rig({ active: 'pool', profile: 'pool', list: LIST, usage: new Map([['A', OUT], ['B', ROOMY], ['L', LOW_OUT]]) })
  try {
    await r.sampler.tick()
    assert.equal(r.calls.length, 1)
    assert.equal(r.calls[0].body.to, 'B')
    assert.equal(r.calls[0].meta.auto, true)
    await r.sampler.tick() // now on B: nothing more to do
    assert.equal(r.calls.length, 1)
  } finally { r.done() }
})

test('sampler: on the pool with nothing roomy: no switch', async () => {
  const r = rig({ active: 'pool', profile: 'pool', list: LIST, usage: new Map([['A', OUT], ['B', FALLBACK], ['L', LOW_OUT]]) })
  try {
    await r.sampler.tick()
    assert.equal(r.calls.length, 0)
  } finally { r.done() }
})

test('sampler: on the pool, only limit stops from agents already running on it mean the pool is out', async () => {
  const since = NOW - 3 * H // rig: the pool came on then
  const stop = (id, limitStopAt, liveSince) => ({ id, live: true, bucket: 'stalled', limitStopAt, liveSince })
  const r = rig({ active: 'pool', profile: 'pool', list: LIST, usage: new Map([['A', OUT], ['B', OUT], ['L', LOW_OUT]]), agents: [
    stop('old-login', since + 10 * MIN, since - H), // never restarted: still on the old login
    stop('carried', since + 20 * MIN + 2000, since + 20 * MIN), // a respawn carrying its old limit message forward
  ] })
  try {
    await r.sampler.tick()
    assert.equal((await r.sampler.info()).blocked, null, 'neither says anything about the pool')
    r.env.agents = [...r.env.agents, stop('on-pool', since + 30 * MIN, since + 20 * MIN)] // restarted, then stopped again
    await r.sampler.tick()
    assert.ok((await r.sampler.info()).blocked, 'a stop on the pool itself: blocked')
    r.env.agents = [stop('unknown-start', since + 10 * MIN, 0)]
    await r.sampler.tick()
    assert.ok((await r.sampler.info()).blocked, 'no start time known: the stop time alone counts, as before')
  } finally { r.done() }
})

test('sampler: every personal account out and the pool available: auto switch to the pool', async () => {
  const r = rig({ active: 'A', reading: OUT, list: LIST, usage: new Map([['B', OUT], ['L', LOW_OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to], ['switch', 'pool'])
    assert.equal(r.calls.length, 1)
    assert.equal(r.calls[0].body.to, 'pool')
    assert.equal(r.calls[0].meta.auto, true)
  } finally { r.done() }
  // Pool not available: nothing is switched, and the fleet is reported blocked.
  const s = rig({ active: 'A', reading: OUT, list: LIST, poolAvailable: false, usage: new Map([['B', OUT], ['L', LOW_OUT]]) })
  try {
    const d = await s.sampler.tick()
    assert.equal(d.action, 'none')
    assert.equal(s.calls.length, 0)
    assert.ok((await s.sampler.info()).blocked)
  } finally { s.done() }
})

test('sampler: a failed switch to the pool is not retried within POOL_RETRY_MS, and the fleet is reported blocked', async () => {
  const r = rig({ active: 'A', reading: OUT, list: LIST, switchFails: true, usage: new Map([['B', OUT], ['L', LOW_OUT]]) })
  try {
    await r.sampler.tick()
    assert.equal(r.calls.length, 1)
    assert.equal(r.calls[0].body.to, 'pool')
    const info = await r.sampler.info()
    assert.ok(info.blocked, 'the usage pause starts')
    assert.equal(shouldPause({ blocked: info.blocked, now: NOW }), true)
    r.env.at = NOW + Math.floor(POOL_RETRY_MS / 2)
    await r.sampler.tick()
    assert.equal(r.calls.length, 1, 'no second try inside POOL_RETRY_MS')
    assert.ok((await r.sampler.info()).blocked)
  } finally { r.done() }
})
