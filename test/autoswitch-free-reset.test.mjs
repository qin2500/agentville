/**
 * Auto-switch: when every account is out, a free limit reset is spent before the shared pool (free-reset.mjs).
 * createSampler() against a fake account, clock and reset spender. No network, Keychain or Claude Code.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, POOL_NOTE } from '../server/autoswitch.mjs'
import { RESET_RETRY_MS, spendReset } from '../server/free-reset.mjs'
import { useLimitReset } from '../server/limit-reset.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3, H = 3600e3, DAY = 24 * H
const w = (used, resetsIn = 3 * H) => ({ used, resetsAt: NOW + resetsIn })
const grant = (o = {}) => ({ id: 'full-reset-2612', type: 'full', label: 'One full limit reset (December 2026)', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: NOW + 2 * DAY, clears: ['five_hour', 'seven_day'], why: null, ...o })
const withReset = (u, g = grant()) => ({ ...u, resets: { atLimit: true, grants: [g] } })

/** Every account out: D active on its 5-hour window, A/B/C out on their weeks. */
function rig({ usage, reading = { fiveHour: w(100, 50 * MIN), weekly: w(27, 5 * DAY) }, spend, pool = false, active = 'D' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-auto-reset-'))
  let clock = NOW
  const env = { active, reading, usage: new Map(usage || [
    ['A', { fiveHour: w(0), weekly: w(99, 30 * H) }],
    ['B', { fiveHour: w(0), weekly: w(98, 10 * H) }],
    ['C', { fiveHour: w(100, 2 * H), weekly: w(50, 3 * DAY) }],
  ]), agents: [], changeAt: NOW - 3 * H, pool }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', account: active, restored: false }) + '\n')
  const calls = [], spent = []
  const list = ['A', 'B', 'C', 'D'].map((id) => ({ id, label: id.toLowerCase(), quarantine: false, orgKind: 'personal' }))
  const account = {
    profile: async () => (env.active === 'pool' ? 'pool' : 'acct'),
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    poolAvailable: () => env.pool,
    async switchTo(body) { calls.push(body); env.active = body.to; env.changeAt = clock; return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => ({ id: env.active, saved: true, ...env.reading }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async () => ({ accounts: [...env.usage].map(([id, x]) => ({ id, ...x })) }),
    },
  }
  const freeReset = { async spend(id, grantId) { spent.push([id, grantId]); return spend ? spend(id, env) : { outcome: 'used', message: 'ok' } } }
  const sampler = createSampler({ dataDir, account, network: null, freeReset, agents: async () => env.agents, nudge: async (ids) => ids, now: () => clock, sleep: async (ms) => { clock += ms } })
  return { sampler, env, calls, spent, advance: (ms) => { clock += ms }, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}

test('every account out: a free reset on another account comes first, then a switch there', async () => {
  const r = rig({ spend: (id, env) => { env.usage.set(id, { fiveHour: w(0), weekly: w(0) }); return { outcome: 'used', message: 'Free reset used' } } })
  try {
    r.env.usage.set('B', withReset(r.env.usage.get('B')))
    const d = await r.sampler.tick()
    assert.deepEqual(r.spent, [['B', 'full-reset-2612']])
    assert.deepEqual(r.calls, [{ to: 'B' }])
    assert.equal(d.action, 'switch')
    assert.equal(d.result.note, 'free reset used on b')
    const info = await r.sampler.info()
    assert.equal(info.lastReset.outcome, 'used')
    assert.equal(info.lastReset.id, 'B')
    assert.equal(info.blocked, null)
  } finally { r.done() }
})

test('the active account has the reset: it is refilled where it is, no switch', async () => {
  const r = rig({ reading: withReset({ fiveHour: w(100, 50 * MIN), weekly: w(27, 5 * DAY) }) })
  try {
    // The usage list carries the active account too (the menu's readings).
    r.env.usage.set('D', withReset({ fiveHour: w(100, 50 * MIN), weekly: w(27, 5 * DAY) }))
    const d = await r.sampler.tick()
    assert.deepEqual(r.spent, [['D', 'full-reset-2612']])
    assert.equal(r.calls.length, 0)
    assert.deepEqual([d.action, d.why], ['none', 'free reset used'])
    assert.equal((await r.sampler.info()).last.why, 'free_reset')
  } finally { r.done() }
})

test('the pool is available: the reset still comes first', async () => {
  const r = rig({ pool: true })
  try {
    r.env.usage.set('A', withReset(r.env.usage.get('A')))
    await r.sampler.tick()
    assert.deepEqual(r.spent.map((x) => x[0]), ['A'])
    assert.deepEqual(r.calls, [{ to: 'A' }], 'not the pool')
  } finally { r.done() }
})

test('a reset that is not used: on to the pool, and that account is not retried for a while', async () => {
  const r = rig({ pool: true, spend: () => ({ outcome: 'unavailable', message: 'Claude Code says no reset is available right now' }) })
  try {
    r.env.usage.set('A', withReset(r.env.usage.get('A')))
    const d = await r.sampler.tick()
    assert.deepEqual(r.spent.map((x) => x[0]), ['A'])
    assert.deepEqual(r.calls, [{ to: 'pool' }])
    assert.equal(d.result.note, POOL_NOTE)
    assert.equal((await r.sampler.info()).lastReset.outcome, 'unavailable')
  } finally { r.done() }
})

test('a reset that is not used, no pool: blocked as before; retried only after RESET_RETRY_MS', async () => {
  const r = rig({ spend: () => ({ outcome: 'failed', message: 'x' }) })
  try {
    r.env.usage.set('A', withReset(r.env.usage.get('A')))
    let d = await r.sampler.tick()
    assert.equal(d.blocked?.why, 'all accounts low')
    r.advance(MIN); await r.sampler.tick()
    assert.equal(r.spent.length, 1, 'not again within the retry time')
    r.advance(RESET_RETRY_MS); d = await r.sampler.tick()
    assert.equal(r.spent.length, 2)
  } finally { r.done() }
})

test('Claude Code gives no answer after "Yes": the second account is not tried, nor the first one again', async () => {
  let yes = 0, show
  const spawnPty = () => ({ onData: (f) => { show = f; f('❯ ') }, onExit: () => {}, kill: () => {}, write: (k) => { if (k === '\r') show('Use a full reset?\n ❯ 1. Yes, use my full reset\n   2. No, keep it\n'); else if (k === '1') yes++ } })
  const spend = (id, env) => spendReset({ id, bin: async () => '/fake/claude', use: (o) => useLimitReset({ ...o, spawnPty, startupMs: 500, timeoutMs: 800 }),
    accounts: { load: async () => [{ id, label: id }], slotLogin: async () => ({ accessToken: 'at', refreshToken: 'rt' }), saveSlotLogin: async () => {}, readingFor: async () => env.usage.get(id) } })
  const r = rig({ spend })
  try {
    r.env.usage.set('A', withReset(r.env.usage.get('A'), grant({ endsAt: NOW + DAY })))
    r.env.usage.set('B', withReset(r.env.usage.get('B'), grant({ endsAt: NOW + 2 * DAY })))
    await r.sampler.tick()
    r.advance(MIN); await r.sampler.tick()
    assert.deepEqual([r.spent.map((x) => x[0]), yes, r.calls], [['A'], 1, []])
    const { lastReset } = await r.sampler.info()
    assert.equal(lastReset.outcome, 'unconfirmed')
    assert.match(lastReset.message, /may have been used/)
  } finally { r.done() }
})

test('two accounts with resets: the second is tried when the first uses nothing', async () => {
  let n = 0
  const r = rig({ spend: () => (n++ === 0 ? { outcome: 'unavailable', message: 'no' } : { outcome: 'used', message: 'ok' }) })
  try {
    r.env.usage.set('A', withReset(r.env.usage.get('A'), grant({ endsAt: NOW + DAY })))
    r.env.usage.set('B', withReset(r.env.usage.get('B'), grant({ endsAt: NOW + 2 * DAY })))
    await r.sampler.tick()
    assert.deepEqual(r.spent.map((x) => x[0]), ['A', 'B'], 'the one ending sooner first')
    assert.deepEqual(r.calls, [{ to: 'B' }])
  } finally { r.done() }
})

test('auto-switch off: no reset is spent', async () => {
  const r = rig()
  try {
    r.env.usage.set('A', withReset(r.env.usage.get('A')))
    await r.sampler.setEnabled(false)
    await r.sampler.tick()
    assert.equal(r.spent.length, 0)
    assert.equal(r.calls.length, 0)
  } finally { r.done() }
})

test('an account with room: plain switch, no reset spent', async () => {
  const r = rig()
  try {
    r.env.usage.set('A', withReset({ fiveHour: w(0), weekly: w(30) }))
    await r.sampler.tick()
    assert.equal(r.spent.length, 0)
    assert.deepEqual(r.calls, [{ to: 'A' }])
  } finally { r.done() }
})

test('on the pool with no account free: a free reset gets off the pool', async () => {
  const r = rig({ active: 'pool', pool: true })
  try {
    r.env.usage.set('D', { fiveHour: w(100, 50 * MIN), weekly: w(27, 5 * DAY) })
    r.env.usage.set('B', withReset(r.env.usage.get('B')))
    const d = await r.sampler.tick()
    assert.deepEqual(r.spent.map((x) => x[0]), ['B'])
    assert.deepEqual(r.calls.map((c) => c.to), ['B'])
    assert.equal(d.result.note, 'free reset used on b')
  } finally { r.done() }
})
