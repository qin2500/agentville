/**
 * Automatic pool fallback and return: when every Claude account is really out (personal + company),
 * auto-switch moves to the pool if configured; while on the pool after an automatic fallback, it
 * watches saved personal accounts and switches back once one has TARGET_MIN_ROOM % room again.
 * A manual switch to the pool stays on the pool. Pure decide() plus createSampler() against fakes:
 * no real ~/.claude, ~/.config, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  decide, createSampler, AUTO_POOL, OUT_AT, TARGET_MIN_ROOM, NO_TARGET_WHY,
  POOL_FALLBACK_NOTE, POOL_RETURN_NOTE, PARK_NOTE,
} from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = 2 * H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week) => ({ fiveHour: five, weekly: week })
const cu = (five, week, extra = { enabled: false }, receivedAt = NOW) => ({
  ...u(five, week), extraUsage: extra, receivedAt,
  windows: [{ key: 'five_hour', used: five.used, resetsAt: five.resetsAt }, { key: 'seven_day', used: week.used, resetsAt: week.resetsAt }],
})
const OUT = u(w(100, 2 * H), w(OUT_AT, 3 * DAY))
const ROOMY = u(w(0, 4 * H), w(10, 5 * DAY))

const base = {
  enabled: true, active: 'A', saved: ['A', 'B', 'L', 'C'], limitHit: false, busy: false, lastAutoAt: 0,
  poolAvailable: true, now: NOW, activeUsage: OUT, lowPriority: new Set(['L']), company: new Set(['C']),
}

test('decide: pool return only leaves an automatic pool fallback for a personal account with TARGET_MIN_ROOM', () => {
  assert.equal(AUTO_POOL, true)
  const onPool = (entries, extra = {}) => decide({ ...base, active: 'pool', manual: false, usage: new Map(entries), ...extra })
  // Manual pool pick stays put even when a regular personal account is roomy.
  assert.deepEqual(onPool([['A', ROOMY], ['B', OUT]], { manual: true }), { action: 'none', why: 'on the pool' })
  // Guards: toggle off, busy, backoff.
  assert.equal(onPool([['A', ROOMY]], { enabled: false }).why, 'off')
  assert.equal(onPool([['A', ROOMY]], { busy: true }).why, 'a switch is running')
  assert.equal(onPool([['A', ROOMY]], { retryAt: NOW + MIN }).why, 'backoff')
  // Company seat alone is never a return target from the pool.
  assert.deepEqual(onPool([['A', OUT], ['B', OUT], ['L', OUT], ['C', cu(w(0, 4 * H), w(10, 5 * DAY))]]), { action: 'none', why: 'on the pool' })
  // Only fallback room (< TARGET_MIN_ROOM) on personal accounts: stay on the pool (hysteresis).
  assert.deepEqual(onPool([['A', u(w(85, 2 * H), w(50, 4 * DAY))], ['B', u(w(10, 2 * H), w(85, 4 * DAY))]]), { action: 'none', why: 'on the pool' })
  // Personal account reaches TARGET_MIN_ROOM: return to it.
  assert.deepEqual(onPool([['A', OUT], ['B', u(w(100 - TARGET_MIN_ROOM, 2 * H), w(100 - TARGET_MIN_ROOM, 4 * DAY))]]),
    { action: 'switch', to: 'B', why: 'pool_return', note: POOL_RETURN_NOTE })
  // Low-priority account respects its reserve: 75 % used leaves only 12 % above its stop line (< 20 % target).
  assert.deepEqual(onPool([['A', OUT], ['B', OUT], ['L', u(w(0, 4 * H), w(75, 5 * DAY))]]), { action: 'none', why: 'on the pool' })
  // Low-priority account with >= 20 % above its reserve (e.g. 50 % used) IS eligible when no regular account has room.
  assert.deepEqual(onPool([['A', OUT], ['B', OUT], ['L', u(w(0, 4 * H), w(50, 5 * DAY))]]),
    { action: 'switch', to: 'L', why: 'pool_return', note: 'low priority, but no regular account has room' })
  // Quarantine account is excluded on the work Wi-Fi, preferred off it.
  assert.deepEqual(onPool([['A', OUT], ['B', ROOMY]], { onWork: true, quarantine: new Set(['B']) }), { action: 'none', why: 'on the pool' })
  assert.equal(onPool([['A', ROOMY], ['B', ROOMY]], { onWork: false, quarantine: new Set(['B']) }).to, 'B')
})

function rig({ active = 'A', profile = 'personal', poolAvailable = true, log = [], reading = OUT, usage = new Map(), list = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-auto-pool-'))
  let clock = NOW
  const entries = list || [
    { id: 'A', label: 'a@example.com', orgKind: 'personal' },
    { id: 'B', label: 'b@example.com', orgKind: 'personal' },
    { id: 'C', label: 'c@example.com', orgKind: 'company' },
  ]
  const env = { active, profile, poolAvailable, reading, usage, agents: [], changeAt: NOW - 3 * H, holding: false }
  const logFile = path.join(dataDir, 'account-log.jsonl')
  if (log.length) fs.writeFileSync(logFile, log.map((e) => JSON.stringify(e)).join('\n') + '\n')
  const calls = [], freshCalls = []
  const account = {
    profile: async () => env.profile,
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    poolAvailable: () => env.poolAvailable,
    async switchTo(body, _agents, meta) {
      calls.push({ to: body.to, auto: Boolean(meta?.auto) })
      const from = env.profile === 'pool' ? 'pool' : 'personal'
      const to = body.to === 'pool' ? 'pool' : 'personal'
      if (body.to === 'pool') {
        env.profile = 'pool'
        env.poolAvailable = false
      } else {
        env.profile = 'personal'
        env.active = body.to
        if (from === 'pool') env.poolAvailable = true
      }
      env.changeAt = clock
      fs.appendFileSync(logFile, JSON.stringify({ at: clock, action: 'switch', from, to, account: body.to === 'pool' ? null : body.to, auto: Boolean(meta?.auto), restored: false }) + '\n')
      return { restored: false, results: [] }
    },
    accounts: {
      activeUsage: async () => ({ id: env.active, saved: true, ...env.reading }),
      load: async () => entries,
      list: async () => ({ active: env.profile === 'pool' ? 'pool' : env.active }),
      usage: async (opts) => {
        if (opts?.fresh) freshCalls.push(clock)
        return { accounts: [...env.usage].map(([id, x]) => ({ id, ...x })) }
      },
      cachedUsage: () => new Map(env.usage),
    },
  }
  const sampler = createSampler({
    dataDir, account, network: null,
    agents: async () => env.agents,
    holding: () => env.holding,
    now: () => clock, sleep: async (ms) => { clock += ms },
  })
  return {
    sampler, env, calls, freshCalls,
    advance: (ms) => { clock += ms },
    done: () => fs.rmSync(dataDir, { recursive: true, force: true }),
  }
}

test('sampler: manual switch to the pool stays put even when personal accounts have room', async () => {
  const r = rig({
    profile: 'pool', poolAvailable: false,
    log: [{ at: NOW - 10 * MIN, action: 'switch', from: 'personal', to: 'pool', auto: false, restored: false }],
    usage: new Map([['A', ROOMY], ['B', ROOMY]]),
  })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', 'on the pool'])
    assert.equal(r.calls.length, 0)
    assert.equal(r.freshCalls.length, 0)
  } finally { r.done() }
})

test('sampler: auto pool fallback clears blocked state and auto-returns when a personal reset passes', async () => {
  const r = rig({
    active: 'A', profile: 'personal', poolAvailable: true,
    reading: u(w(100, 30 * MIN), w(40, 4 * DAY)),
    usage: new Map([
      ['A', u(w(100, 30 * MIN), w(40, 4 * DAY))],
      ['B', u(w(100, 2 * H), w(50, 4 * DAY))],
      ['C', cu(w(95, 2 * H), w(20, 4 * DAY))], // unusable company seat
    ]),
  })
  try {
    // Tick 1: all Claude accounts out -> automatically switches to pool.
    let d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why, d.note], ['switch', 'pool', 'five_hour', POOL_FALLBACK_NOTE])
    assert.equal(r.env.profile, 'pool')
    assert.equal((await r.sampler.info()).blocked, null)

    // Tick 2 (10 min later): still out -> stays on pool without firing a fresh confirmation read.
    r.advance(10 * MIN)
    const freshBefore = r.freshCalls.length
    d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', 'on the pool'])
    assert.equal(r.freshCalls.length, freshBefore)

    // Tick 3 (past A's 30 min 5-hour reset): cached reset fires a fresh confirmation and returns to A!
    r.advance(25 * MIN)
    r.env.usage.set('A', u(w(0, 5 * H), w(40, 4 * DAY)))
    d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why, d.note], ['switch', 'A', 'pool_return', POOL_RETURN_NOTE])
    assert.equal(r.env.profile, 'personal')
    assert.equal(r.env.active, 'A')
    assert.equal(r.env.poolAvailable, true)
    assert.equal((await r.sampler.info()).last.fromLabel, 'Pool')
    assert.equal((await r.sampler.info()).last.toLabel, 'a@example.com')
  } finally { r.done() }
})

test('sampler: leaving an unusable company seat parks off the company credential first, then falls back to the pool', async () => {
  const r = rig({
    active: 'C', profile: 'personal', poolAvailable: true,
    reading: cu(w(92, 2 * H), w(20, 4 * DAY)), // >= COMPANY_OUT_AT: unusable company seat
    usage: new Map([
      ['A', u(w(100, 30 * MIN), w(50, 4 * DAY))],
      ['B', u(w(100, 2 * H), w(50, 4 * DAY))],
      ['C', cu(w(92, 2 * H), w(20, 4 * DAY))],
    ]),
  })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual(r.calls, [{ to: 'A', auto: true }, { to: 'pool', auto: true }], 'parks off company seat onto A, then moves to pool')
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'pool', 'company'])
    assert.equal(r.env.profile, 'pool')
    assert.equal(r.env.active, 'A', 'stored Keychain login is personal A, never the company seat')
    assert.equal((await r.sampler.info()).blocked, null, 'fleet is not paused')
  } finally { r.done() }
})

test('sampler: park() on shutdown does NOT switch to the pool (only parks off the company seat)', async () => {
  const r = rig({
    active: 'C', profile: 'personal', poolAvailable: true,
    reading: cu(w(20, 2 * H), w(20, 4 * DAY)),
    usage: new Map([
      ['A', u(w(100, 30 * MIN), w(50, 4 * DAY))],
      ['B', u(w(100, 2 * H), w(50, 4 * DAY))],
      ['C', cu(w(20, 2 * H), w(20, 4 * DAY))],
    ]),
  })
  try {
    const d = await r.sampler.park('shutdown')
    assert.deepEqual(r.calls, [{ to: 'A', auto: true }], 'only parks on A, never enters pool on shutdown')
    assert.equal(r.env.profile, 'personal')
    assert.equal(d.note, PARK_NOTE)
  } finally { r.done() }
})

test('sampler: with no pool configured, still reports blocked with NO_TARGET_WHY', async () => {
  const r = rig({
    active: 'A', profile: 'personal', poolAvailable: false,
    reading: u(w(100, 45 * MIN), w(40, 4 * DAY)),
    usage: new Map([['A', u(w(100, 45 * MIN), w(40, 4 * DAY))], ['B', OUT]]),
  })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY])
    assert.equal(r.calls.length, 0)
    assert.deepEqual((await r.sampler.info()).blocked, { why: 'all accounts low', until: NOW + 45 * MIN })
  } finally { r.done() }
})
