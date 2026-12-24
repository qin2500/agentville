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
import { decide, createSampler, OUT_AT, SWITCH_AT, NO_TARGET_WHY, LAST_RESORT_NOTE, OFF_COMPANY_NOTE, OFF_COMPANY_MODEL_NOTE, PARK_NOTE, AUTO_POOL, POOL_NOTE, OFF_POOL_NOTE, POOL_RETRY_MS, POOL_DOUBT_MS, POOL_STOP_MS, PROBE_EVERY_MS, PROBE_GAP_MS, PROBE_HOLD_MS, COMPANY_OUT_AT, limitModel } from '../server/autoswitch.mjs'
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
function rig({ net, active, profile = 'personal', reading, usage, list, poolAvailable = true, switchFails = false, agents = [], line = { restart: { jobs: [] } }, restartDue, sampler: extra = {} }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-auto-pool-'))
  const env = { active, profile, reading, usage, changeAt: NOW - 3 * H, switchFails, at: NOW }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', auto: true, to: active, restored: false, ...line }) + '\n')
  const calls = []
  const rows = (m) => ({ accounts: [...m].map(([id, x]) => ({ id, ...x })) })
  const account = {
    profile: async () => env.profile,
    poolAvailable: async () => poolAvailable,
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    restartDue,
    async switchTo(body, agents, meta) {
      calls.push({ body, meta })
      if (env.switchFails) throw Object.assign(new Error('boom'), typeof env.switchFails === 'string' && { code: env.switchFails })
      env.active = body.to; env.profile = body.to === 'pool' ? 'pool' : 'personal'; env.changeAt = env.at
      return { restored: false, results: [] }
    },
    accounts: {
      activeUsage: async () => (env.profile === 'pool' ? null : { id: env.active, saved: true, ...env.reading }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async () => rows(env.usage),
      cachedUsage: () => env.usage,
      ...(net && { reachable: async () => { net.checks++; if (net.up === null) throw new Error('boom'); return net.up } }),
    },
  }
  env.agents = agents
  const start = () => createSampler({ dataDir, account, network: null, agents: async () => env.agents, now: () => env.at, ...extra })
  return { sampler: start(), again: start, env, calls, dataDir, list, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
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
    { ...stop('old-stop', since - 5 * MIN, since + 20 * MIN), refusals: [since - 5 * MIN], replyAt: since - H }, // restarted onto the pool; its stop is from before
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

// ---- what the agents on the pool show about it: one model at a time (login-evidence.mjs) ----
const SINCE = NOW - 3 * H // rig: the pool came on then
const ALL_OUT = new Map([['A', OUT], ['B', OUT], ['L', LOW_OUT]])
/** A job on the pool: at work, its last reply 1 min ago. */
const job = (id, extra = {}) => ({ id: `claude-code:${id}`, jobId: id, harness: 'claude-code', provider: 'claude', kind: 'job', role: 'lead', live: true, bucket: 'building', liveSince: SINCE + MIN, limitStopAt: 0, limitText: '', authStopAt: 0,
  replyAt: NOW - MIN, replyModel: 'opus', refusals: [], refusedModel: '', refusedReset: null, tempStop: null, poolDownAt: 0, ...extra })
/** The same, refused by the pool at `at` for its model; that is reset at `reset`. */
const refused = (id, at, reset = null, extra = {}) => { const model = extra.replyModel ?? 'opus'; return job(id, { bucket: 'stalled', replyAt: at - H, refusals: [at], refusedModel: model, refusedReset: reset, limitStopAt: at, limitText: `Quota exhausted for ${model}`, ...extra }) }
/** The sampler on the pool with these agents; `probed`: whom it asked, `notices`: what it said. */
function onThePool(agents, extra = {}) {
  const probed = [], notices = []
  const r = rig({ active: 'pool', profile: 'pool', list: LIST, usage: ALL_OUT, agents, ...extra, sampler: { probe: async (id) => { probed.push(id.slice(12)); return extra.reach?.(id) ?? true }, notice: async (ids, n) => { notices.push({ ids, at: r.env.at, ...n }); return extra.heard?.(ids) ?? ids }, ...(extra.lost && { lost: extra.lost }) } })
  /** One tick `ms` later. -> [the pool is out, the fleet has nowhere to go] */
  r.tick = async (ms = 0) => { r.env.at += ms; await r.sampler.tick(); return [r.sampler.reading().out, Boolean((await r.sampler.info()).blocked)] }
  return { ...r, probed, notices }
}

test('off a pool that is out to one of several accounts that can only just run: the usual order', () => {
  const off = (entries, extra = {}) => decide(onPool(entries, { saved: entries.map(([id]) => id), lowPriority: new Set(['L']), poolOut: true, ...extra }))
  const left = (room, signInBy) => ({ ...u(w(5, 3 * H), w(100 - room, 5 * DAY)), ...(signInBy && { signInBy }) }), soon = NOW + 2 * H
  for (const [name, entries, extra, to] of [
    ['the most room', [['A', left(6)], ['B', left(5)]], {}, 'A'],
    ['quarantine first off the work Wi-Fi', [['A', left(6)], ['B', left(5)]], { quarantine: new Set(['B']) }, 'B'],
    ['quarantine never on it', [['A', left(5)], ['B', left(6)]], { quarantine: new Set(['B']), onWork: true }, 'A'],
    ['low priority counts for less, with more room too', [['A', left(5)], ['L', left(18)]], {}, 'A'],
    ['low priority before a pool that is out', [['L', left(18)]], {}, 'L'],
    ['a tie: the sign-in that lasts', [['A', left(5, soon)], ['B', left(5)]], {}, 'B'],
    ['more room comes before the date', [['A', left(6, soon)], ['B', left(5)]], {}, 'A'],
    ['quarantine comes before the date', [['A', left(5, soon)], ['B', left(5)]], { quarantine: new Set(['A']) }, 'A'],
  ]) {
    const d = off(entries, extra)
    assert.deepEqual([d.action, d.to, d.why, d.fallback], ['switch', to, 'off_pool', true], name)
    assert.equal(off(entries, { ...extra, poolOut: false }).action, 'none', `${name}: a pool that works is not left for so little`)
  }
})

test('the pool: every job on it refused, at once; one of several, only after POOL_DOUBT_MS without a reply', async () => {
  const all = onThePool([refused('j1', NOW - MIN), refused('j2', NOW - MIN)])
  const one = onThePool([refused('j1', NOW - MIN), job('j2', { replyAt: NOW - 2 * MIN })])
  try {
    assert.deepEqual(await all.tick(), [true, true])
    assert.equal(await all.sampler.projection(), null, 'the pool has no windows to project')
    assert.deepEqual(await one.tick(), [false, false])
    one.env.agents[0].refusals.push(NOW + 3 * MIN) // it keeps trying: the wait counts from the first refusal
    assert.deepEqual(await one.tick(POOL_DOUBT_MS - MIN - 1), [false, false])
    assert.deepEqual(await one.tick(1), [true, true])
    one.env.agents[1].replyAt = one.env.at
    assert.deepEqual(await one.tick(MIN), [false, false], 'a reply ends it')
  } finally { all.done(); one.done() }
})

test('the pool: opus out while a sonnet job gets replies is a limit of opus, not of the pool; a turn in progress is no reply', async () => {
  const r = onThePool([refused('j1', NOW - H, NOW + H), refused('j2', NOW - H, NOW + H), job('s1', { replyModel: 'sonnet', replyAt: NOW - 20 * MIN })])
  try {
    assert.deepEqual(await r.tick(), [false, false])
    r.env.agents[0].refusals.push(r.env.at) // opus is tried again; the sonnet job is busy, but never answered
    assert.deepEqual(await r.tick(POOL_DOUBT_MS - 1), [false, false])
    assert.deepEqual(await r.tick(1), [true, true])
    r.env.agents[2].replyAt = r.env.at // it answers the message to wait: that says nothing about opus
    assert.deepEqual(await r.tick(MIN), [true, true])
    r.env.agents[0] = job('j1', { replyAt: r.env.at })
    assert.deepEqual(await r.tick(MIN), [false, false], 'a reply from opus does')
  } finally { r.done() }
})

test('the pool: a plain stop (no model named) is contradicted by any reply; both models out is the pool', async () => {
  const plain = onThePool([refused('j1', NOW - H, null, { refusedModel: '', limitText: '' }), job('s1', { replyModel: 'sonnet', replyAt: NOW - 30 * MIN })])
  const both = onThePool([refused('j1', NOW - H), refused('s1', NOW - H, null, { replyModel: 'sonnet' })])
  try {
    assert.deepEqual(await plain.tick(), [false, false])
    assert.deepEqual(await both.tick(), [true, true])
  } finally { plain.done(); both.done() }
})

test('the pool stays out without its stopped jobs, until nobody there uses that model', async () => {
  const r = onThePool([refused('j1', NOW - H), job('j2', { bucket: 'active', replyAt: NOW - 2 * H }), job('s1', { bucket: 'active', replyModel: 'sonnet', replyAt: NOW - 2 * H })])
  try {
    assert.deepEqual(await r.tick(), [true, true])
    r.env.agents.shift()
    assert.deepEqual(await r.tick(MIN), [true, true])
    r.env.agents.shift()
    assert.deepEqual(await r.tick(MIN), [false, false])
  } finally { r.done() }
})

test('the probe on the pool: one job, at the reset it named; PROBE_EVERY_MS after one that was refused again, and without a reset', async () => {
  const r = onThePool([refused('j1', NOW - 2 * MIN, NOW + 29 * MIN), refused('j2', NOW - MIN, NOW + 30 * MIN), job('s1', { bucket: 'active', replyModel: 'sonnet', replyAt: NOW - 2 * H })])
  try {
    await r.tick(29 * MIN)
    assert.deepEqual(r.probed, [], 'the last refusal is the one that counts')
    await r.tick(MIN)
    assert.deepEqual(r.probed, ['j1'])
    r.env.agents[0] = refused('j1', r.env.at, r.env.at + 3 * MIN) // refused again, for three minutes
    await r.tick(5 * MIN)
    assert.deepEqual(r.probed, ['j1'])
    await r.tick(PROBE_EVERY_MS - 5 * MIN - 1)
    assert.deepEqual(r.probed, ['j1'], "that reset wasn't kept, so the next one doesn't count either")
    await r.tick(1)
    assert.deepEqual(r.probed, ['j1', 'j2'], 'the other one now, never the sonnet job')
    r.env.agents[1] = refused('j2', r.env.at)
    await r.tick(PROBE_EVERY_MS - MIN)
    assert.equal(r.probed.length, 2)
    await r.tick(MIN)
    assert.deepEqual(r.probed, ['j1', 'j2', 'j1'])
  } finally { r.done() }
})

test('the probe: a job that can\'t be reached is passed over, and none goes out with auto-switch off', async () => {
  const r = onThePool([refused('j1', NOW - H, NOW), refused('j2', NOW - H, NOW)], { reach: (id) => id.endsWith('j2') })
  const off = onThePool([refused('j1', NOW - H, NOW)])
  try {
    await r.tick()
    assert.deepEqual(r.probed, ['j1', 'j2'])
    await r.tick(MIN)
    assert.equal(r.probed.length, 2)
    await off.sampler.setEnabled(false)
    assert.equal((await off.tick())[0], true, 'still known to be out')
    assert.deepEqual(off.probed, [])
  } finally { r.done(); off.done() }
})

test('the probe on the pool: held back while the network is away, once it has cut a job off there since the last reply; then sent at once', async () => {
  const cut = (at, extra = {}) => refused('j1', NOW - H, null, { netStopAt: at, ...extra }), net = { up: false, checks: 0 }
  for (const [name, agents, held] of [
    ['cut off on the pool', [cut(NOW - 2 * MIN), refused('j2', NOW - H)], true],
    ['nobody is cut off: only the API host can\'t be reached', [refused('j1', NOW - H), refused('j2', NOW - H)], false],
    ['cut off, but another got a reply since', [cut(NOW - 20 * MIN), refused('j2', NOW - 5 * MIN, null, { replyAt: NOW - 10 * MIN })], false],
    ['cut off before the change to the pool', [cut(SINCE - MIN), refused('j2', NOW - H)], false],
    ['cut off on the login before, its restart is to come', [cut(NOW - 2 * MIN, { liveSince: SINCE - MIN }), refused('j2', NOW - H)], false]]) {
    const r = onThePool(agents, { net })
    try {
      Object.assign(net, { up: false, checks: 0 })
      for (let i = 0; i < H / MIN; i++) await r.tick(i && MIN)
      assert.equal(r.probed.length > 0, !held, name)
      if (!held) continue
      net.up = null
      await r.tick(MIN)
      assert.deepEqual(r.probed, [], 'not known')
      const { checks } = net
      net.up = true
      await r.tick(MIN)
      assert.deepEqual([r.probed.length, net.checks], [1, checks + 1])
      await r.tick(MIN)
      assert.equal(net.checks, checks + 1, 'asked only when a probe is due')
    } finally { r.done() }
  }
})

test('the probe asks each stopped job in turn, the one stopped longest first: one the network cut off as well as one refused, before one told to wait', async () => {
  const r = onThePool([job('waits', { bucket: 'stalled', replyAt: NOW - 3 * H }), refused('j1', NOW - H), ...[50, 90].map((min, i) => job(`j${i + 2}`, { bucket: 'stalled', replyAt: NOW - 2 * H, netStopAt: NOW - min * MIN }))], { net: { up: true, checks: 0 } })
  try {
    for (let i = 0; i < 4 * PROBE_EVERY_MS / MIN; i++) await r.tick(MIN)
    assert.deepEqual(r.probed.slice(0, 4), ['j3', 'j1', 'j2', 'j3'])
  } finally { r.done() }
})

test('the API host stays away: a due probe is held back for 2 hours at most, also over a restart of the server, as the pool may work without it', async () => {
  for (const [name, reset, due] of [['no reset named', null, NOW - H + PROBE_EVERY_MS], ['at the reset it named', NOW + 30 * MIN, NOW + 30 * MIN]]) {
    const net = { up: false, checks: 0 }, sent = []
    const r = onThePool([refused('j1', NOW - H, reset, { netStopAt: NOW - 2 * MIN }), refused('j2', NOW - H, reset)], { net, reach: () => { sent.push(r.env.at); return true } })
    try {
      const minutes = async (sampler, until) => { while (r.env.at < until) { r.env.at += MIN; await sampler.tick() } }
      await r.tick()
      await minutes(r.sampler, NOW + H)
      const again = r.again() // the server restarts while it is held back
      await minutes(again, NOW + 9 * H)
      const first = due + PROBE_HOLD_MS, gap = PROBE_EVERY_MS + PROBE_HOLD_MS
      assert.equal(sent[0], first, `${name}: ${(sent[0] - NOW) / MIN} min`)
      assert.deepEqual(sent.slice(1).map((at, i) => at - sent[i]), Array(sent.length - 1).fill(gap), `${name}: then each time the same`)
      assert.equal(sent.length, 1 + Math.floor((NOW + 9 * H - first) / gap), name)
    } finally { r.done() }
  }
})

test('a pool that is out is not entered again before the reset it named, or within POOL_STOP_MS without one', async () => {
  for (const [reset, back] of [[NOW + 40 * MIN, 40 * MIN], [null, POOL_STOP_MS - MIN]]) {
    const r = onThePool([refused('j1', NOW - MIN, reset)])
    try {
      await r.tick()
      const out = u(w(100, 9 * H), w(OUT_AT, 3 * DAY))
      Object.assign(r.env, { active: 'A', profile: 'personal', reading: out, changeAt: NOW, agents: [job('j1')], usage: new Map([['A', out], ['B', out], ['L', LOW_OUT]]) })
      await r.tick(back - MIN)
      assert.equal(r.calls.length, 0)
      await r.tick(MIN)
      assert.deepEqual(r.calls.map((c) => c.body.to), ['pool'])
    } finally { r.done() }
  }
})

test('the same once the jobs that it refused have ended: 45 minutes after it could not sign in to its own accounts, as long as before after a quota', async () => {
  const down = job('j1', { bucket: 'stalled', replyAt: NOW - H, poolDownAt: NOW - 2 * MIN })
  for (const [name, agents, back] of [
    ['its own accounts', [down], PROBE_EVERY_MS - 2 * MIN],
    ['a quota that names no reset', [refused('j1', NOW - 2 * MIN)], POOL_STOP_MS - 2 * MIN],
    ['its own accounts, then such a quota', [down, refused('j2', NOW - MIN)], POOL_STOP_MS - MIN],
    ['such a quota, then its own accounts', [{ ...down, poolDownAt: NOW - MIN }, refused('j2', NOW - 2 * MIN)], PROBE_EVERY_MS - MIN],
  ]) {
    const r = onThePool(agents, { lost: (a) => !a.live })
    try {
      assert.deepEqual((await r.tick())[0], true, name)
      r.env.agents = agents.map((a) => ({ ...a, live: false, liveSince: 0 }))
      assert.deepEqual((await r.tick(MIN))[0], true, `${name}: still out for them`)
      const out = u(w(100, 9 * H), w(OUT_AT, 3 * DAY))
      Object.assign(r.env, { active: 'A', profile: 'personal', reading: out, changeAt: r.env.at, agents: [job('j3')], usage: new Map([['A', out], ['B', out], ['L', LOW_OUT]]) })
      while (!r.calls.length && r.env.at < NOW + 6 * H) await r.tick(MIN)
      assert.deepEqual([(r.env.at - NOW) / MIN, r.calls.map((c) => c.body.to)], [back / MIN, ['pool']], name)
    } finally { r.done() }
  }
})

test('the pool cannot sign in to its own accounts: out like one that refuses every model, and one notice until a reply', async () => {
  const r = onThePool([job('j2', { bucket: 'stalled', replyAt: NOW - H }), job('j1', { bucket: 'stalled', replyAt: NOW - H, poolDownAt: NOW - MIN })])
  try {
    const [j2, j1] = r.env.agents
    for (let i = 0; i < 4; i++) assert.deepEqual(await r.tick(i && MIN), [false, false], 'the other may get a reply')
    assert.equal(await r.sampler.over(j1), 0)
    assert.deepEqual(await r.tick(MIN), [true, true], 'nobody did')
    for (let i = 0; i < 39; i++) await r.tick(MIN)
    assert.deepEqual(r.probed, [])
    await r.tick(MIN)
    assert.deepEqual(r.probed, ['j1'], 'the refused one, 45 min after it')
    j2.replyAt = r.env.at
    assert.deepEqual(await r.tick(MIN), [false, false])
    assert.equal(await r.sampler.over(j1), true, 'it may go on')
    assert.deepEqual(r.notices.map((n) => n.title), ['Pool needs its administrator'], 'and none over it that says less')
    j1.poolDownAt = r.env.at
    assert.deepEqual([await r.tick(MIN), r.notices.length], [[false, false], 1], 'the other may still get replies')
    assert.deepEqual([await r.tick(5 * MIN), r.notices.length], [[true, true], 2], 'it is out again, after a reply')
    j1.replyAt = r.env.at
    await r.tick(MIN)
    j1.poolDownAt = r.env.at
    await r.tick(MIN)
    assert.equal(r.notices.length, 3, 'it worked in between: a new one')
    await r.tick(6 * H)
    assert.equal(r.notices.length, 3, 'nobody got anything else since')
  } finally { r.done() }
})

test('every agent refused, some by the pool\'s own login and some for a quota: out at once, left for little room, and entered again 45 min later', async () => {
  const r = onThePool([job('j1', { bucket: 'stalled', replyAt: NOW - H, poolDownAt: NOW - MIN }), refused('j2', NOW - 2 * MIN, NOW + 20 * MIN)])
  try {
    assert.deepEqual(await r.tick(), [true, true])
    r.env.usage = new Map([...ALL_OUT, ['B', FALLBACK]])
    await r.tick(MIN)
    assert.deepEqual(r.calls.map((c) => c.body.to), ['B'])
    Object.assign(r.env, { reading: OUT, usage: ALL_OUT, agents: [job('j1')] })
    await r.tick(PROBE_EVERY_MS - 3 * MIN)
    assert.equal(r.calls.length, 1)
    await r.tick(MIN)
    assert.deepEqual(r.calls.map((c) => c.body.to), ['B', 'pool'], 'it may have been fixed')
  } finally { r.done() }
})

test('back on a pool that could not sign in: no second notice until somebody got another answer there', async () => {
  for (const [name, answer, notices] of [['still the same', (a, at) => { a.poolDownAt = at }, 1], ['a reply, then the same again', (a, at) => { a.replyAt = at }, 2],
    ['a used-up quota, then the same again', (a, at) => Object.assign(a, refused('j1', at, at + H)), 2]]) {
    const r = onThePool([job('j1', { bucket: 'stalled', replyAt: NOW - H, poolDownAt: NOW - MIN })])
    try {
      await r.tick()
      const S = r.env.at += H // off it and on it again meanwhile
      r.env.changeAt = S
      fs.appendFileSync(path.join(r.dataDir, 'account-log.jsonl'), [{ at: S - 30 * MIN, to: 'personal' }, { at: S, from: 'personal', to: 'pool' }].map((e) => JSON.stringify({ action: 'switch', auto: true, restart: { jobs: ['j1'], profile: true }, ...e }) + '\n').join(''))
      r.env.agents = [job('j1', { bucket: 'building', liveSince: S + MIN, replyAt: S - 20 * MIN, refusals: [S - 10 * MIN] })] // on the account
      await r.tick(2 * MIN)
      answer(r.env.agents[0], S + 3 * MIN)
      await r.tick(2 * MIN)
      r.env.agents = [job('j1', { bucket: 'stalled', liveSince: S + MIN, replyAt: r.env.agents[0].replyAt, poolDownAt: S + 5 * MIN })]
      await r.tick(2 * MIN)
      assert.equal(r.notices.filter((n) => n.title === 'Pool needs its administrator').length, notices, name)
    } finally { r.done() }
  }
})

test('the pool cannot sign in to some of its accounts: one notice while the others work, until the agents it refused get another answer', async () => {
  const down = (id, at, extra) => job(id, { bucket: 'stalled', replyAt: NOW - 2 * H, poolDownAt: at, ...extra }), answering = (id) => job(id, { bucket: 'building', replyAt: NOW - 2 * H })
  const works = (at) => job('w', { bucket: 'building', replyAt: at })
  for (const [name, after, notices, last = 'j1'] of [
    ['still refused', (at) => [down('j1', at), down('j2', at)], 1], ['one of them', (at) => [down('j1', at), job('j2', { replyAt: at })], 1],
    ['both got a reply, then refused again', (at) => [down('j1', at, { replyAt: at - 1 }), down('j2', at, { replyAt: at - 1 })], 2],
    ['a used-up quota for the one, the other is gone, then a new refusal', (at) => [refused('j1', at - 1, at + H, { replyAt: NOW - 2 * H }), down('j3', at)], 2, 'j3']]) {
    const r = onThePool([down('j1', NOW - 1), down('j2', NOW - 1), works(NOW - MIN)])
    try {
      await r.tick()
      r.env.agents[2] = works(NOW + 1)
      await r.tick(29 * MIN)
      r.env.agents = [answering('j1'), answering('j2'), works(r.env.at)]
      await r.tick(MIN)
      r.env.agents = [...after(r.env.at + 1000), works(r.env.at)]
      await r.tick(MIN)
      assert.deepEqual(r.notices.map((n) => n.title), Array(notices).fill('Pool needs its administrator'), name)
      for (let i = 0; i < 3; i++) { // refused again every 3 h, once just after the last reply of the others
        r.env.agents = [answering(last), works(r.env.at + 3 * H)]
        await r.tick(3 * H)
        r.env.agents = [down(last, r.env.at + 1), works(r.env.at)]
        await r.tick(MIN)
      }
      assert.equal(r.notices.length, notices, `${name}: the same outage`)
      r.env.agents[1] = works(r.env.at)
      await r.tick(MIN)
      r.env.agents.push(down('j4', r.env.at + 5 * H))
      await r.tick(5 * H)
      assert.equal(r.notices.length, notices + 1, `${name}: 5 h later`)
    } finally { r.done() }
  }
})

test('the whole pool cannot sign in: nobody works, so the user has heard of it since the last reply there, or hears of it now', async () => {
  const jobs = (at) => ['j1', 'j2', 'j3'].map((id) => ({ id, at })), out = (r, list, old = NOW - 9 * H) => { r.env.agents = list.map(({ id, at }) => job(id, { bucket: 'stalled', replyAt: old, poolDownAt: at })) }
  const run = async (body) => {
    const r = onThePool([job('j1')])
    /** One tick a minute until `to`; everybody but `silent` gets replies. */
    r.work = async (to, silent = []) => { while (r.env.at < to) { for (const a of r.env.agents) if (!silent.includes(a.id.slice(12))) Object.assign(a, { replyAt: r.env.at + 1000, poolDownAt: 0, bucket: 'building' }); await r.tick(MIN) } }
    try { await body(r); return r.notices.map((n) => [n.title, (n.at - NOW) / MIN]) } finally { r.done() }
  }
  const told = (...at) => at.map((x) => ['Pool needs its administrator', x])
  assert.deepEqual(await run(async (r) => {
    out(r, jobs(NOW - 1))
    for (let i = 0; i < 30; i++) await r.tick(i && MIN)
    await r.work(NOW + 119 * MIN, ['j3'])
    out(r, jobs(NOW + 119 * MIN + 1), NOW + 119 * MIN)
    r.env.agents[2].replyAt = NOW - 9 * H
    for (let i = 0; i < 30; i++) await r.tick(MIN)
  }), told(0, 120), 'fixed, then out again, and one never got an answer')
  assert.deepEqual(await run(async (r) => {
    out(r, jobs(NOW - 1))
    Object.assign(r.env.agents[0], { replyAt: NOW - MIN, poolDownAt: 0, bucket: 'building' })
    Object.assign(r.env.agents[1], { replyAt: NOW - MIN, poolDownAt: 0, bucket: 'building' })
    await r.tick()
    await r.work(NOW + 179 * MIN, ['j3'])
    out(r, jobs(NOW + 179 * MIN + 1), NOW + 179 * MIN)
    for (let i = 0; i < 30; i++) await r.tick(MIN)
  }), told(0, 180), 'one refused, 3 h later all of them')
  for (const [back, fixed, ...at] of [[2, false, 0], [5, false, 0, 301], [2, true, 0, 121]]) {
    assert.deepEqual(await run(async (r) => {
      out(r, jobs(NOW - 1))
      await r.tick()
      if (fixed) await r.work(NOW + H, ['j3'])
      const S = r.env.changeAt = NOW + back * H
      fs.appendFileSync(path.join(r.dataDir, 'account-log.jsonl'), [{ at: S - 30 * MIN, to: 'personal' }, { at: S, from: 'personal', to: 'pool' }].map((e) => JSON.stringify({ action: 'switch', auto: true, restart: { jobs: ['j1', 'j2', 'j3'], profile: true }, ...e }) + '\n').join(''))
      out(r, jobs(S + 30_000), S - H)
      for (const a of r.env.agents) a.liveSince = S + 1000
      r.env.at = S
      for (let i = 0; i < 30; i++) await r.tick(MIN)
    }), told(...at), `left ${fixed ? 'after' : 'during'} the outage, back ${back} h after it began, refused before the first look`)
  }
})

test('the whole pool cannot sign in and the notice reaches nobody at first: it is raised until it does, then not again', async () => {
  const r = onThePool([job('j1', { bucket: 'stalled', replyAt: NOW - H, poolDownAt: NOW - 1 })], { heard: (ids) => {
    if (r.env.at === NOW + MIN) throw new Error('boom')
    return r.env.at < NOW + 3 * MIN ? [] : ids
  } })
  try {
    for (let i = 0; i < 90; i++) await r.tick(i && MIN)
    assert.deepEqual(r.notices.map((n) => [n.title, (n.at - NOW) / MIN]), [0, 1, 2, 3].map((at) => ['Pool needs its administrator', at]))
  } finally { r.done() }
})

test('a switch line from before the restarts were logged on their own cannot tell which jobs are on the pool: their stops count', async () => {
  const r = onThePool([refused('j1', NOW - H, null, { liveSince: SINCE - MIN })], { line: {} })
  try { assert.deepEqual(await r.tick(), [true, true]) } finally { r.done() }
})

test('early: a "continue" waits for the verdict on the pool, and for a restart that still comes', async () => {
  const r = onThePool([refused('j1', NOW - MIN), job('j2')], { restartDue: (jobId) => jobId === 'j1' })
  try {
    await r.tick()
    const [a] = r.env.agents
    assert.equal(await r.sampler.early(a), true)
    assert.equal(await r.sampler.early({ ...a, refusedReset: NOW + H }), false, 'its reset says when')
    r.env.at += POOL_DOUBT_MS
    assert.equal(await r.sampler.early(a), false)
    for (const [jobId, due] of [['j1', true], ['j2', false]]) assert.equal(await r.sampler.early({ ...a, jobId, liveSince: SINCE - MIN }), due, 'still on the login before: only if its restart is coming')
    for (const [jobId, due] of [['j1', true], ['j2', false]]) assert.equal(await r.sampler.early({ ...a, jobId, live: false, liveSince: 0 }), due, 'not running: in the middle of its restart, or stopped')
  } finally { r.done() }
})

test('limitModel reads how a pool refusal is worded here', () => {
  assert.deepEqual([limitModel('Quota exhausted for opus'), limitModel('Quota exhausted')], ['opus', ''])
})

// ---- on an account: which model is out where (`state.modelOut`), and a refusal that somebody else's reply answers ----
/** The sampler on account A, which has room, since 3 h; B has room too. */
const onAccount = (agents, usage = [['A', ROOMY], ['B', ROOMY], ['L', LOW_OUT]], extra = {}) => {
  const r = rig({ active: 'A', reading: ROOMY, usage: new Map(usage), list: LIST, poolAvailable: false, agents, ...extra })
  r.tick = async (ms = 0) => { r.env.at += ms; const before = r.calls.length; await r.sampler.tick(); return r.calls.slice(before).map((c) => c.body.to).join() }
  return r
}
/** Refused on an account for Opus, whose week ends in 2 days. */
const opusOut = (id, at, extra = {}) => refused(id, at, NOW + 2 * DAY, { limitText: "You've hit your Opus limit", ...extra })

test('opus out on both accounts: one try on the other, no hop back and forth every hour; again once it is reset', async () => {
  const r = onAccount([opusOut('j1', NOW - MIN), opusOut('j2', NOW - MIN)])
  try {
    assert.equal(await r.tick(), 'B')
    r.env.agents = [opusOut('j1', NOW + 2 * MIN), opusOut('j2', NOW + 2 * MIN)] // there too
    const hops = []
    for (let i = 0; i < 24; i++) hops.push(await r.tick(H))
    assert.deepEqual(hops.filter(Boolean), [], 'a day, no switch')
    assert.equal((await r.sampler.info()).blocked ?? null, null, "one model's limit doesn't pause the fleet")
    r.env.agents.forEach((a) => { a.refusedReset = NOW + 5 * DAY }) // B's opus week ends later than A's
    assert.equal(await r.tick(DAY + MIN), 'A', 'A has opus again')
  } finally { r.done() }
})

test('opus out on both accounts: a free reset of the other (its week drops) makes it a target again', async () => {
  const r = onAccount([opusOut('j1', NOW - MIN)])
  try {
    assert.equal(await r.tick(), 'B')
    r.env.agents = [opusOut('j1', NOW + 2 * MIN)]
    assert.equal(await r.tick(2 * H), '')
    r.env.usage = new Map([...r.env.usage, ['A', u(w(0, 4 * H), w(0, 6 * DAY))]])
    assert.equal(await r.tick(MIN), 'A')
  } finally { r.done() }
})

test('a reply after a refusal answers it: from anyone for a plain one, from that model for a limit on one model', async () => {
  const late = (extra = {}) => refused('j1', NOW - 3 * MIN, null, { refusedModel: '', limitText: "You've hit your session limit", ...extra })
  const opus = (extra = {}) => opusOut('j1', NOW - 3 * MIN, extra)
  for (const [name, a, other, to] of [
    ['plain, answered', late(), { replyModel: 'sonnet' }, ''],
    ['plain, nobody since', late(), { replyAt: NOW - 4 * MIN }, 'B'],
    ['opus, an opus reply', opus(), {}, ''],
    ['opus, a sonnet reply', opus(), { replyModel: 'sonnet' }, 'B'],
  ]) {
    const r = onAccount([a, job('j2', other)])
    try {
      assert.equal(await r.tick(), to, name)
      if (!to) assert.equal(await r.sampler.over(a), true, `${name}: it may go on`)
    } finally { r.done() }
  }
})

/** Models known to be out on an account: { model: until }, noted an hour ago with half its week used. */
const known = (o) => Object.fromEntries(Object.entries(o).map(([m, until]) => [m, { at: NOW - H, until, week: 50, ends: NOW + 5 * DAY }]))
const LIST_CO = [...LIST, { id: 'C', label: 'c', orgKind: 'team' }]
/** On account A, where the agents were refused; B, the low-priority L and the company seat C have room, but no opus for days (`out`). */
const opusOutEverywhere = (agents, { out = { B: known({ opus: NOW + DAY }), L: known({ opus: NOW + 3 * DAY }), C: known({ opus: NOW + 3 * DAY }) }, ...extra } = {}) => {
  const r = onAccount(agents, [['A', ROOMY], ['B', ROOMY], ['L', ROOMY], ['C', cu(w(0, 4 * H), w(50, 5 * DAY))]], { list: [...LIST_CO], poolAvailable: true, ...extra })
  fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, modelOut: out }))
  return r
}
const sonnet = (id, extra = {}) => job(id, { replyModel: 'sonnet', ...extra })

test('opus out everywhere: into the pool once more than half of the live agents use opus, whatever a few others do', async () => {
  const opus = (n) => Array.from({ length: n }, (_, i) => (i ? job(`j${i}`) : opusOut('j0', NOW - MIN))), sonnets = (n) => Array.from({ length: n }, (_, i) => sonnet(`s${i}`))
  for (const [name, agents, to] of [
    ['20 on opus, 1 on sonnet', [...opus(20), sonnet('s')], 'pool'], ['2 and 1', [...opus(2), sonnet('s')], 'pool'],
    ['2 and 2', [...opus(2), ...sonnets(2)], ''], ['1 and 3', [...opus(1), ...sonnets(3)], ''],
    ['the others rest or are gone', [...opus(1), sonnet('s1', { bucket: 'resting' }), sonnet('s2', { live: false })], 'pool'],
    ['nobody knows what the others use', [...opus(2), job('x', { replyModel: '' }), job('y', { replyModel: '' })], ''],
    ['their sub-agents do not count', [...opus(1), job('x', { id: 'claude-code:j0:sub:x', kind: 'subagent', role: 'sub', replyModel: undefined })], 'pool'],
  ]) {
    const r = opusOutEverywhere(agents)
    try { assert.equal(await r.tick(), to, name) } finally { r.done() }
  }
})

test('a move for a model that only some agents need comes once an hour at most, between accounts as well as off the pool; not held back off a pool that is out, nor for an account that has every model', async () => {
  const roomy = (id) => [id, u(w(0, 30 * H), w(60, 6 * DAY))], started = { liveSince: NOW + MIN, replyAt: NOW + 2 * MIN }
  const into = async (extra) => {
    const r = opusOutEverywhere([opusOut('j1', NOW - MIN), job('j2'), sonnet('s1')], extra)
    r.env.usage = new Map([...r.env.usage, roomy('B')])
    assert.equal(await r.tick(), 'pool')
    r.env.usage.set('A', OUT)
    r.env.agents = [job('j1', started), job('j2', started), sonnet('s1', started)]
    return r
  }
  let r = await into()
  try {
    assert.equal(await r.tick(30 * MIN), '')
    r.env.agents.pop() // the one on sonnet rests, another starts
    r.env.agents.push(sonnet('s1', started), sonnet('s2', started))
    assert.equal(await r.tick(29 * MIN), '', 'half of them could go on elsewhere')
    assert.equal(await r.tick(MIN), 'B')
    r.env.agents = [opusOut('j1', r.env.at + MIN), job('j2'), sonnet('s1')]
    assert.equal(await r.tick(59 * MIN), 'pool', 'opus is out there, and most use it again')
  } finally { r.done() }
  r = await into()
  try {
    r.env.usage = new Map([...r.env.usage, roomy('D')])
    r.env.agents = [job('j1', started), sonnet('s1', started)]
    assert.equal(await r.tick(20 * MIN), '')
    r.list.push({ id: 'D', label: 'd', orgKind: 'personal' })
    assert.equal(await r.tick(MIN), 'D', 'it has opus and sonnet')
    r.list.push({ id: 'E', label: 'e', orgKind: 'personal' })
    r.env.usage = new Map([...r.env.usage, roomy('E')])
    r.env.agents = [opusOut('j1', r.env.at + MIN), sonnet('s1')]
    assert.equal(await r.tick(38 * MIN), '')
    assert.equal(await r.tick(MIN), 'E', 'an hour after the first, as that one was not for a model')
  } finally { r.done() }
  r = await into()
  try {
    r.env.agents = [refused('j1', NOW + 9 * MIN, NOW + 9 * H, { liveSince: NOW + MIN }), refused('s1', NOW + 9 * MIN, NOW + 9 * H, { liveSince: NOW + MIN, replyModel: 'sonnet' })]
    assert.equal(await r.tick(10 * MIN), 'B', 'the pool is out')
    r.list.push({ id: 'D', label: 'd', orgKind: 'personal' })
    r.env.usage = new Map([...r.env.usage, roomy('D')])
    r.env.agents = [opusOut('j1', r.env.at + MIN), sonnet('s1')]
    assert.equal(await r.tick(49 * MIN), '')
    assert.equal(await r.tick(MIN), 'D', 'nor was this one')
  } finally { r.done() }
})

const LATER = u(w(10, 3 * H), w(50, 6 * DAY)) // room too, but its week ends after ROOMY's
test('every agent on opus, moved for it to an account that turns out to lack it too: on to the next with room at once, else the user is told', async () => {
  for (const [name, others, extra, next] of [
    ['a third account has room', [job('j2')], { usage: [['A', ROOMY], ['B', ROOMY], ['D', LATER]] }, 'D'],
    ['only the pool has', [job('j2')], { poolAvailable: true }, 'pool'],
    ['nothing has', [job('j2')], {}, ''],
    ['half of them use sonnet', [sonnet('s1')], { usage: [['A', ROOMY], ['B', ROOMY], ['D', LATER]] }, null]]) {
    const notices = [], { usage = [['A', ROOMY], ['B', ROOMY], ['L', LOW_OUT]], ...rest } = extra
    const r = onAccount([opusOut('j1', NOW - MIN), ...others], usage, { list: [...LIST, { id: 'D', label: 'd', orgKind: 'personal' }], ...rest, sampler: { notice: async (ids, n) => { notices.push(n.title); return ids } } })
    try {
      assert.equal(await r.tick(), 'B', name)
      r.env.agents = [opusOut('j1', NOW + 2 * MIN), ...others.map((a) => (a.replyModel === 'sonnet' ? { ...a, replyAt: NOW + 2 * MIN } : opusOut('j2', NOW + 2 * MIN)))]
      assert.equal(await r.tick(12 * MIN), next || '', name) // a refusal just after a switch is not trusted for 10 min
      assert.deepEqual(notices, next === '' ? ['Agents stopped'] : [], name)
      if (next === null) assert.deepEqual([await r.tick(47 * MIN), await r.tick(MIN)], ['', 'D'], `${name}: an hour after the first`)
    } finally { r.done() }
  }
})

test('stopped on a model\'s limit with nowhere to go: the user is told once, not every hour, and nobody is paused', async () => {
  for (const [name, agents, extra, title] of [['half of them', [opusOut('j1', NOW - MIN), sonnet('s1')], {}, 'Agents stopped'], ['most of them, no pool', [opusOut('j1', NOW - MIN)], { poolAvailable: false }, 'Agents stopped'],
    ['most of them, the switch to the pool fails', [opusOut('j1', NOW - MIN)], { switchFails: true }, 'Agents stopped'], ['nobody is stopped on it', [job('j1'), sonnet('s1')], {}],
    ['one has it, but the switch there fails', [opusOut('j1', NOW - MIN), sonnet('s1')], { out: { L: known({ opus: NOW + DAY }) }, switchFails: true }]]) {
    const notices = []
    const r = opusOutEverywhere(agents, { ...extra, sampler: { notice: async (ids, n) => { notices.push([r.env.at - NOW, n.title]); return ids } } })
    try {
      for (let i = 0; i < 12; i++) { await r.tick(i && 10 * MIN); assert.equal((await r.sampler.info()).blocked, null, `${name}, ${i}`) }
      assert.deepEqual(notices, title ? [[0, title]] : [], name)
      if (!title) continue
      r.env.agents = [job('j1', { replyAt: r.env.at }), sonnet('s1')]
      await r.tick(MIN)
      r.env.agents = [opusOut('j1', r.env.at), sonnet('s1')]
      r.env.switchFails = true
      await r.tick(MIN)
      assert.equal(notices.length, 2, `${name}: it worked in between`)
    } finally { r.done() }
  }
})

test('every agent on opus and no account with opus left: into the pool, until one has opus again and room for it', async () => {
  const r = opusOutEverywhere([opusOut('j1', NOW - MIN), job('j2')])
  try {
    assert.equal(await r.tick(), 'pool', 'they have room, but none can run any of the agents')
    r.env.agents = [job('j1', { liveSince: NOW + MIN, replyAt: NOW + 2 * MIN }), job('j2', { liveSince: NOW + MIN, replyAt: NOW + 2 * MIN })]
    for (let i = 0; i < 23; i++) assert.equal(await r.tick(H), '', `${i + 1} h`)
    const B = (used) => { r.env.usage = new Map([...r.env.usage, ['B', u(w(0, 30 * H), w(used, 6 * DAY))]]) }
    B(61)
    assert.equal(await r.tick(2 * H), '', 'opus is back on B, with 39 % left')
    B(60)
    assert.equal(await r.tick(MIN), 'B')
  } finally { r.done() }
})

test('opus and sonnet agents, and only opus out everywhere: the fleet stays, and the opus agents go on when it is reset', async () => {
  const j1 = opusOut('j1', NOW - MIN), spent = []
  const r = opusOutEverywhere([j1, sonnet('s1')], { out: Object.fromEntries(['B', 'L', 'C'].map((id) => [id, known({ opus: NOW + 3 * DAY })])), sampler: { freeReset: { spend: async (id) => { spent.push(id); return { outcome: 'used' } } } } })
  r.env.usage.set('B', { ...ROOMY, resets: { grants: [{ id: 'g', left: 1, usableNow: true, clears: ['five_hour', 'seven_day', 'seven_day_opus'] }] } })
  try {
    for (let i = 0; i < 47; i++) assert.equal(await r.tick(i && H), '', `${i} h`)
    assert.equal((await r.sampler.info()).blocked, null, 'no pause either')
    assert.equal(await r.sampler.over(j1), 0)
    await r.tick(2 * H)
    assert.equal(await r.sampler.over(j1), NOW + 2 * DAY)
    assert.deepEqual(spent, [])
  } finally { r.done() }
})

test('a limit on one model does not keep the fleet on the pool, nor lead it to a company seat', async () => {
  const on = (agents) => {
    const r = onThePool(agents, { usage: new Map([['A', ROOMY], ['B', OUT], ['L', LOW_OUT]]) })
    fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, modelOut: { A: known({ opus: NOW + DAY }) } }))
    return r
  }
  for (const [name, agents, to] of [['sonnet works on A', [job('j1'), sonnet('s1')], ['A']], ['only opus', [job('j1')], []],
    ['the pool is out, sonnet works on A', [refused('j1', NOW - MIN, NOW + H), refused('s1', NOW - MIN, NOW + H, { replyModel: 'sonnet' })], ['A']], ['the pool is out, only opus', [refused('j1', NOW - MIN, NOW + H)], []]]) {
    const r = on(agents)
    try { await r.tick(); assert.deepEqual(r.calls.map((c) => c.body.to), to, name) } finally { r.done() }
  }
  const out = { B: known({ opus: NOW + DAY }), L: known({ opus: NOW + DAY }) } // the seat has opus
  for (const [name, agents, to] of [['sonnet works on A', [opusOut('j1', NOW - MIN), sonnet('s1')], ''], ['only opus', [opusOut('j1', NOW - MIN)], 'C']]) {
    const r = opusOutEverywhere(agents, { out })
    try { assert.equal(await r.tick(), to, name) } finally { r.done() }
  }
})

test('every agent on opus and opus out everywhere: a free reset is spent only if it says that it lifts that limit', async () => {
  for (const [name, clears, spends, to] of [['5 hours and the week', ['five_hour', 'seven_day'], [], 'pool'], ['says nothing', [], [], 'pool'], ['opus too', ['five_hour', 'seven_day', 'seven_day_opus'], ['A'], '']]) {
    const spent = [], j1 = opusOut('j1', NOW - MIN)
    const r = opusOutEverywhere([j1], { sampler: { freeReset: { spend: async (id) => { spent.push(id); return { outcome: 'used' } } } } })
    r.env.usage.set('A', { ...ROOMY, resets: { grants: [{ id: 'g', left: 1, usableNow: true, clears }] } })
    try {
      assert.equal(await r.tick(), to, name)
      assert.deepEqual(spent, spends, name)
      if (!spends.length) continue
      assert.equal(await r.tick(MIN), '', 'opus works on A again')
      assert.equal(await r.sampler.over(j1), NOW, 'and the refused agent may go on')
      assert.deepEqual(spent, spends)
      assert.equal(JSON.parse(fs.readFileSync(path.join(r.dataDir, 'autoswitch.json'), 'utf8')).modelOut.A, undefined)
    } finally { r.done() }
  }
})

test('most agents on opus and opus out everywhere: a free reset has to lift that, not the limit of a model that still works', async () => {
  const spent = []
  const r = opusOutEverywhere([opusOut('j1', NOW - MIN), job('j2'), sonnet('s1')], { sampler: { freeReset: { spend: async (id) => { spent.push(id); return { outcome: 'used' } } } } })
  r.env.usage.set('A', { ...ROOMY, resets: { grants: [{ id: 'g', left: 1, usableNow: true, clears: ['seven_day_opus'] }] } })
  try {
    assert.equal(await r.tick(), '')
    assert.deepEqual(spent, ['A'])
  } finally { r.done() }
})

test('a free reset for a model takes a minute: what is refused meanwhile is over too, and no second one is spent there soon', async () => {
  const spent = [], j1 = opusOut('j1', NOW - MIN), grants = [{ id: 'g', left: 2, usableNow: true, clears: ['five_hour', 'seven_day', 'seven_day_opus'] }]
  let r
  const spend = async (id) => { spent.push(id); r.env.at += 50e3; if (spent.length === 1) j1.refusals = [...j1.refusals, r.env.at - 5e3]; return { outcome: 'used' } }
  r = opusOutEverywhere([j1], { poolAvailable: false, sampler: { freeReset: { spend } } })
  r.env.usage.set('A', { ...ROOMY, resets: { grants } })
  try {
    await r.tick()
    await r.tick(MIN)
    assert.equal(await r.sampler.over(j1), NOW + 50e3, 'refused while it was spent')
    Object.assign(j1, opusOut('j1', NOW + 5 * MIN)) // it lifted nothing after all
    for (let i = 0; i < 28; i++) await r.tick(MIN)
    assert.deepEqual(spent, ['A'])
    assert.equal(JSON.parse(fs.readFileSync(path.join(r.dataDir, 'autoswitch.json'), 'utf8')).lastReset.at, NOW + 50e3, 'a restart knows it')
    await r.tick(2 * MIN)
    assert.deepEqual(spent, ['A', 'A'])
  } finally { r.done() }
})

test('a refusal that may be the login before\'s does not lead into the pool: the agent has its one try first', async () => {
  const S = NOW - 3 * MIN, late = (extra = {}) => opusOut('j1', S + MIN, { replyAt: S - MIN, ...extra })
  const at = (agent, state = {}) => {
    const r = opusOutEverywhere([agent], { line: { at: S, from: 'B', restart: { jobs: [] } } })
    r.env.changeAt = S
    fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(r.dataDir, 'autoswitch.json'), 'utf8')), ...state }))
    return r
  }
  const r = at(late())
  try {
    assert.equal(await r.tick(), '')
    assert.equal(await r.tick(6 * MIN), '')
    assert.equal(await r.tick(2 * MIN), 'pool', '10 min after the switch it stands')
  } finally { r.done() }
  for (const [name, agent, state] of [['refused again', late({ refusals: [S + MIN, S + 2 * MIN] })], ['it had a reply here', late({ replyAt: S + 40e3 })],
    ['told to go on here', late(), { stale: { for: S, nudged: { 'claude-code:j1': S + 35e3 }, respawned: [] } }]]) {
    const q = at(agent, state)
    try { assert.equal(await q.tick(), 'pool', name) } finally { q.done() }
  }
})

test('a model\'s limit never pauses the fleet, also when the switch for it fails', async () => {
  for (const [name, agents, extra, to] of [['into the pool', [opusOut('j1', NOW - MIN)], {}, 'pool'], ['to the account that has opus', [opusOut('j1', NOW - MIN), sonnet('s1')], { out: { L: known({ opus: NOW + DAY }) } }, 'B'],
    ['to one whose login turns out to be dead', [opusOut('j1', NOW - MIN), sonnet('s1')], { out: { L: known({ opus: NOW + DAY }) }, switchFails: 'login_expired' }, 'B']]) {
    const r = opusOutEverywhere(agents, { switchFails: true, ...extra })
    try {
      for (let i = 0; i < 8; i++) { await r.tick(i && 10 * MIN); assert.equal((await r.sampler.info()).blocked, null, `${name}, ${i}`) }
      assert.equal(r.calls[0].body.to, to)
    } finally { r.done() }
  }
})

test('an account where a model the agents use is out comes after one the user\'s settings treat alike; not after a low-priority one', () => {
  const first = u(w(5, 3 * H), w(40, DAY)), lacks = { ...first, lacks: true }, other = u(w(5, 3 * H), w(60, 5 * DAY)), ends = { ...other, signInBy: NOW + 2 * H }
  const saved = ['A', 'B', 'D', 'L'], to = (entries, extra = {}) => decide(withUsage(entries, { saved, ...extra })).to
  assert.equal(to([['B', first], ['D', other]]), 'B', 'its week ends first')
  assert.equal(to([['B', lacks], ['D', other]]), 'D')
  assert.equal(to([['B', lacks], ['D', { ...other, lacks: true }]]), 'B')
  assert.equal(to([['B', lacks]]), 'B')
  assert.equal(to([['B', lacks], ['L', other]]), 'B', 'low priority')
  assert.equal(to([['B', lacks], ['D', other]], { quarantine: new Set(['B']) }), 'B', 'quarantine first')
  assert.equal(to([['B', lacks], ['D', ends]]), 'D', 'better a sign-in that ends soon than no model')
  assert.equal(to([['B', { ...first, signInBy: NOW + 2 * H }], ['D', { ...other, lacks: true }]]), 'D', 'the sign-in that lasts comes first')
  assert.equal(decide(withUsage([['B', { ...first, signInBy: NOW + 2 * H, lacks: true }], ['D', { ...other, lacks: true }], ['E', ends]], { saved: ['A', 'B', 'D', 'E'] })).to, 'D', 'also when both go')
  assert.equal(to([['B', { ...FALLBACK, lacks: true }], ['D', FALLBACK]]), 'D', 'the last resort: as much room')
  assert.equal(to([['B', { ...FALLBACK, lacks: true }], ['D', u(w(50, 3 * H), w(96, 5 * DAY))]]), 'B', 'more room')
})

test('off a company seat: not for an account where every model in use is out, unless the seat may not be used, and then the note says so', async () => {
  const full = cu(w(95, 3 * H), w(95, 3 * DAY))
  for (const [name, seat, agents, to, note, { poolAvailable = false, usage = [] } = {}] of [
    ['only opus', CO_ROOMY, [job('j1')], ''], ['sonnet too', CO_ROOMY, [job('j1'), sonnet('s1')], 'B', OFF_COMPANY_NOTE],
    ['the seat is out', full, [job('j1')], 'B', OFF_COMPANY_MODEL_NOTE], ['the seat is out, and half of them can go on', full, [job('j1'), sonnet('s1')], 'B', OFF_COMPANY_NOTE],
    ['the seat is out, only a low-priority account has room', full, [job('j1')], 'L', OFF_COMPANY_MODEL_NOTE, { usage: [['B', OUT], ['L', ROOMY]] }],
    ['the seat is out, and no account has room', full, [job('j1')], 'B', PARK_NOTE, { usage: [['B', u(w(100, H), w(50, 5 * DAY))]] }],
    ['the pool works', full, [job('j1')], 'pool', POOL_NOTE, { poolAvailable: true }]]) {
    const r = onAccount(agents, [['A', OUT], ['B', ROOMY], ['L', LOW_OUT], ['C', seat], ...usage], { active: 'C', reading: seat, list: LIST_CO, poolAvailable })
    fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, modelOut: { B: known({ opus: NOW + DAY }), L: known({ opus: NOW + DAY }) } }))
    try { assert.equal(await r.tick(), to, name); assert.equal(r.calls[0]?.meta.why.note, note, name) } finally { r.done() }
  }
})

test('by choice to a quarantine account off the work Wi-Fi: not to one where every model in use is out', async () => {
  const list = [LIST[0], { ...LIST[1], quarantine: true }], network = { status: async () => ({ work: ['office'], current: { id: 'home', work: false } }) }
  for (const [name, agents, to] of [['only opus', [job('j1')], []], ['sonnet too', [job('j1'), sonnet('s1')], ['B']]]) {
    const r = onAccount(agents, [['A', ROOMY], ['B', ROOMY]], { list, sampler: { network } })
    fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, modelOut: { B: known({ opus: NOW + DAY }) } }))
    try { await r.sampler.enforce(); assert.deepEqual(r.calls.map((c) => c.body.to), to, name) } finally { r.done() }
  }
})

test('a reply from a model on an account clears what was remembered about it there', async () => {
  const r = onAccount([opusOut('j1', NOW - MIN)], [['A', ROOMY], ['B', OUT], ['L', LOW_OUT]])
  try {
    assert.equal(await r.tick(), '', 'nowhere to go')
    r.env.agents = [job('j1', { replyAt: NOW + 30 * MIN })] // its limit was lifted early
    assert.equal(await r.tick(H), '')
    Object.assign(r.env, { active: 'B', changeAt: NOW + H + MIN, usage: new Map([['A', ROOMY], ['B', ROOMY], ['L', LOW_OUT]]) }) // moved to B by hand
    r.env.agents = [opusOut('j1', NOW + H + 5 * MIN)]
    assert.equal(await r.tick(10 * MIN), 'A')
  } finally { r.done() }
})

test('just after a switch, a stop on the login before gets its "continue"; one model\'s limit on this login does not', async () => {
  const S = NOW - 5 * MIN
  for (const [name, a, want] of [
    ['the login before', refused('j1', S + 5000, null, { refusedModel: '', limitText: "You've hit your session limit" }), ['claude-code:j1']],
    ['opus on this one', opusOut('j1', S + 2 * MIN), []],
  ]) {
    const nudged = []
    const r = onAccount([a], [['A', ROOMY], ['B', OUT], ['L', LOW_OUT]], { line: { at: S, from: 'B', restart: { jobs: [] } }, sampler: { nudge: async (ids) => { nudged.push(...ids); return ids } } })
    r.env.changeAt = S
    try { await r.tick(); assert.deepEqual(nudged, want, name) } finally { r.done() }
  }
  // Both at once: the old stop doesn't hide the limit on this login.
  const r = onAccount([refused('j1', S + 5000, null, { refusedModel: '', limitText: "You've hit your session limit" }), opusOut('j2', S + 2 * MIN)], undefined, { line: { at: S, from: 'B', restart: { jobs: [] } } })
  r.env.changeAt = S
  try { assert.equal(await r.tick(), 'B') } finally { r.done() }
})

test('a process from before a change to the pool, never restarted: a refusal since stands until its own reset, an older one is history', async () => {
  const old = { liveSince: SINCE - H }
  const r = onThePool([job('j2')])
  try {
    await r.tick()
    assert.equal(await r.sampler.over(refused('j1', SINCE - MIN, NOW + H, old)), true, 'before the change')
    assert.equal(await r.sampler.over(refused('j1', NOW - H, NOW + H, old)), 0)
    assert.equal(await r.sampler.over(refused('j1', NOW - H, null, old)), 0, 'no reset named: the reading decides (limit-resume.mjs)')
    assert.equal(await r.sampler.over(refused('j1', NOW - H, NOW - MIN, old)), NOW - MIN)
  } finally { r.done() }
})

test('a model refused again after a free reset of that account is out there again', async () => {
  const fresh = u(w(0, 4 * H), w(0, 6 * DAY))
  const r = onAccount([opusOut('j1', NOW - MIN)], [['A', ROOMY], ['B', OUT], ['L', LOW_OUT]])
  try {
    assert.equal(await r.tick(), '')
    r.env.reading = fresh // the week starts again, but opus is refused once more
    assert.equal(await r.tick(H), '')
    r.env.agents = [opusOut('j1', NOW + 2 * H - MIN)]
    assert.equal(await r.tick(H), '')
    Object.assign(r.env, { active: 'B', changeAt: r.env.at, reading: ROOMY, usage: new Map([['A', fresh], ['B', ROOMY], ['L', LOW_OUT]]) })
    r.env.agents = [opusOut('j1', r.env.at + 5 * MIN)]
    assert.equal(await r.tick(10 * MIN), '', 'opus is out on A too')
  } finally { r.done() }
})

test("on the pool a passed reset starts an agent's count of tries again; refused again after one, the next only lets it go on", async () => {
  const j1 = refused('j1', NOW - H, NOW - MIN)
  const r = onThePool([j1])
  try {
    await r.tick()
    assert.equal(await r.sampler.over(j1), NOW - MIN)
    j1.refusals.push(NOW)
    j1.refusedReset = NOW + 5 * MIN
    await r.tick(MIN)
    assert.equal(await r.sampler.over(j1), 0)
    await r.tick(4 * MIN)
    assert.equal(await r.sampler.over(j1), true)
  } finally { r.done() }
})

test('every agent on the pool is stopped: at once also when the switch line still names a job that has restarted already', async () => {
  const at = (liveSince) => onThePool([refused('j1', NOW - MIN, NOW + H, { liveSince }), refused('j2', NOW - MIN, NOW + H)], { restartDue: (short) => short === 'j1' })
  for (const [liveSince, out] of [[SINCE + MIN, true], [SINCE - H, false]]) { // Agentville restarted: it has only the line and the start times
    const r = at(liveSince)
    try { assert.deepEqual(await r.tick(), [out, out]) } finally { r.done() }
  }
})

test('just after a switch, a late refusal from the login before moves nobody off an account taken with little of its week left', async () => {
  const S = NOW - 5 * MIN
  for (const [week, to] of [[95.1, ''], [97.1, 'pool']]) {
    const left = u(w(0, 4 * H), w(week, DAY))
    const r = onAccount([refused('j1', S + 60e3, null, { refusedModel: '', limitText: "You've hit your session limit" })], [['A', left], ['B', OUT], ['L', LOW_OUT]], { reading: left, poolAvailable: true, line: { at: S, from: 'B', restart: { jobs: [] } } })
    r.env.changeAt = S
    try { assert.equal(await r.tick(), to, String(week)) } finally { r.done() }
  }
})

test('an account that cannot be read past its reset: the probe asks no agent whose model is known to be out there', async () => {
  const probed = []
  const s1 = job('s1', { replyModel: 'sonnet', replyAt: NOW - 30 * MIN })
  const r = onAccount([opusOut('j1', NOW - 40 * MIN), s1], [['A', ROOMY], ['B', OUT], ['L', LOW_OUT]], { reading: u(w(100, H), w(50, 5 * DAY)), sampler: { probe: async (id) => { probed.push(id.slice(12)); return true } } })
  try {
    assert.equal(await r.tick(), '')
    assert.ok((await r.sampler.info()).blocked, 'the 5-hour window is used up')
    r.env.agents[1] = { ...s1, bucket: 'waiting' } // told to pause
    await r.tick(MIN)
    r.env.reading = { fiveHour: null, weekly: null, error: 'Token expired' } // nobody works, so nobody renews it
    await r.tick(H)
    assert.deepEqual(probed, ['s1'], 'j1 has been stopped for longer, but only on opus')
  } finally { r.done() }
})

test('no optional move to an account without a model the agents use', async () => {
  const mine = u(w(10, 3 * H), w(40, 6 * DAY)), soonest = u(w(0, 4 * H), w(40, DAY)) // B's week ends first: use it up before
  for (const [name, agents, to] of [['opus in use', [job('j1')], ''], ['sonnet too', [job('j1'), job('s1', { replyModel: 'sonnet' })], ''], ['only sonnet', [job('j1', { replyModel: 'sonnet' })], 'B']]) {
    const r = onAccount(agents, [['A', mine], ['B', soonest], ['L', LOW_OUT]], { reading: mine })
    fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, modelOut: { B: { opus: { at: NOW - H, until: NOW + DAY, week: 40 } } } }))
    try { assert.equal(await r.tick(), to, name) } finally { r.done() }
  }
})

test("one model's limit outlasts the week's own end, on this account and as a target; a free reset before that lifts it", async () => {
  const week = (used, end) => u(w(5, 3 * H), w(used, end))
  for (const [name, ends, lifted] of [["the week's own end", H, false], ['a free reset', 3 * DAY, true]]) {
    const j1 = opusOut('j1', NOW - MIN)
    const here = onAccount([j1], [['A', ROOMY], ['B', OUT], ['L', LOW_OUT]], { reading: week(60, ends) })
    const there = onAccount([opusOut('j1', NOW - MIN)], [['A', ROOMY], ['B', ROOMY], ['L', LOW_OUT]], { reading: week(60, ends) })
    try {
      await here.tick()
      here.env.reading = week(0, 7 * DAY)
      await here.tick(2 * H)
      assert.equal(await here.sampler.over(j1), lifted ? NOW + 2 * H : 0, name)
      assert.equal(await there.tick(), 'B')
      Object.assign(there.env, { reading: ROOMY, agents: [opusOut('j1', NOW + 2 * MIN)], usage: new Map([['A', week(0, 7 * DAY)], ['B', ROOMY], ['L', LOW_OUT]]) })
      assert.equal(await there.tick(2 * H), lifted ? 'A' : '', `${name}, on the other account`)
    } finally { here.done(); there.done() }
  }
})

test('off an account that is nearly used up: not to one where every model in use is known to be out', async () => {
  const near = u(w(20, 3 * H), w(96.6, DAY)), out = u(w(20, 3 * H), w(100, DAY))
  for (const [name, reading, agents, to, blocked] of [
    ['only opus', near, [job('j1')], '', false],
    ['sonnet too', near, [job('j1'), job('j2', { replyModel: 'sonnet' })], 'B', false],
    ['only opus, and really out', out, [job('j1')], '', true],
  ]) {
    const r = onAccount(agents, [['A', reading], ['B', ROOMY], ['L', LOW_OUT]], { reading })
    fs.writeFileSync(path.join(r.dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, modelOut: { B: { opus: { at: NOW - H, until: NOW + DAY, week: 50, ends: NOW + 5 * DAY } } } }))
    try {
      assert.equal(await r.tick(), to, name)
      assert.equal(Boolean((await r.sampler.info()).blocked), blocked, name)
    } finally { r.done() }
  }
})

test('two changes in a row: the replies of a job that still runs on the pool say nothing about the account', async () => {
  const S = NOW - 30 * MIN
  for (const [name, moved, want] of [['still on the pool', NOW - H - MIN, 0], ['on this account', NOW - 50 * MIN, true]]) {
    const j1 = opusOut('j1', NOW - 5 * MIN, { liveSince: NOW - 50 * MIN }), j2 = job('j2', { liveSince: moved })
    const r = onAccount([j1, j2], [['A', ROOMY], ['B', OUT], ['L', LOW_OUT]])
    const line = (at, from, to, extra) => JSON.stringify({ at, action: 'switch', auto: true, from, to, restored: false, ...extra }) + '\n'
    fs.writeFileSync(path.join(r.dataDir, 'account-log.jsonl'), line(NOW - H, 'pool', 'personal', { restart: { jobs: ['j1', 'j2'], profile: true } }) + line(S, 'personal', 'personal', { restart: { jobs: ['j2'], profile: true } }))
    r.env.changeAt = S
    try { await r.tick(); assert.equal(await r.sampler.over(j1), want, name) } finally { r.done() }
  }
})

test('off the pool: a refusal just before the restart was the pool\'s, also when the change was an Undo', async () => {
  const S = NOW - 20 * MIN, put = (r, ...lines) => fs.writeFileSync(path.join(r.dataDir, 'account-log.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''))
  const off = { at: S, action: 'switch', auto: true, from: 'pool', to: 'personal', restored: false, restart: { jobs: ['j1'], profile: true } }
  for (const [name, born, to] of [['before its restart', S + 3 * MIN, ''], ['after it', S + MIN, 'B']]) {
    const r = onAccount([refused('j1', S + 2 * MIN, null, { liveSince: born, refusedModel: '', limitText: "You've hit your session limit" })])
    put(r, off)
    r.env.changeAt = S
    try { assert.equal(await r.tick(), to, name) } finally { r.done() }
  }
  // Undone: back on the pool, and a job that was never restarted never left it.
  const r = onThePool([refused('j1', S + 5 * MIN, NOW + H, { liveSince: S - H })])
  put(r, off, { at: S + MIN, action: 'undo', profile: 'pool' })
  r.env.changeAt = S + MIN
  try { assert.deepEqual(await r.tick(), [true, true]) } finally { r.done() }
})

test("one model refused as a job's first answer after an account change may be the account before's: one try, then its reset", async () => {
  const S = NOW - 5 * MIN, r = onAccount([job('j2', { replyModel: 'sonnet' })])
  r.env.changeAt = S
  const j1 = (at, extra = {}) => opusOut('j1', at, { replyAt: S - MIN, ...extra })
  try {
    await r.tick()
    const over = (a, told) => r.sampler.over(a, told)
    assert.equal(await over(j1(S + MIN)), true)
    assert.equal(await over(j1(S + MIN), S - MIN), true, 'told before the change')
    assert.equal(await over(j1(S + MIN), S + 40e3), 0, 'told since: that request went out here')
    assert.equal(await over(j1(S + 3 * MIN, { refusals: [S + MIN, S + 3 * MIN] })), 0, 'refused again')
    assert.equal(await over(j1(S + 3 * MIN, { replyAt: S + 2 * MIN })), 0, 'it had an answer here')
    assert.equal(await over(j1(S + 11 * MIN)), 0, 'too late for a request from before')
  } finally { r.done() }
  const off = onAccount([job('j2', { replyModel: 'sonnet' })], undefined, { line: { at: S, from: 'pool', restart: { jobs: ['j1'], profile: true } } })
  off.env.changeAt = S
  try { await off.tick(); assert.equal(await off.sampler.over(j1(S + MIN, { liveSince: S + 10e3 })), 0, 'off the pool a restart ends every request of before') } finally { off.done() }
})
