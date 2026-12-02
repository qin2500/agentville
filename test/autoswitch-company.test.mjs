/**
 * Company (Team/Enterprise) seats: the last resort. decide() takes one only when no personal account (regular or
 * low priority) has room, never for a soft reason, a rebalance or `prefer`, and only while companyBlock says it is
 * usable (fresh, extra usage off, under 90 % on every window). It leaves one as soon as a personal account has room;
 * an unusable one is left for a personal account, else parked on the one that frees up soonest, and the sampler
 * reports the fleet blocked (usage-pause and the Gemini handoff take over).
 * Also the display-only `extraUsage` on a usage reading. Pure decide(), a fake account and clock, and a fake fetch:
 * no real ~/.claude, ~/.config, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decide, hardOut, createSampler, companyOf, OUT_AT, SWITCH_AT, NO_TARGET_WHY, LAST_RESORT_NOTE, OFF_COMPANY_NOTE, PARK_NOTE, COMPANY_OUT_AT } from '../server/autoswitch.mjs'
import { extraUsageOf, usageReader } from '../server/accounts.mjs'
import { shouldPause } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week, extra) => ({ fiveHour: five, weekly: week, ...(extra && { extraUsage: extra }) })
/** A company seat's reading as accounts.mjs gives it: windows, receivedAt (fresh by default) and extra usage OFF. */
const cu = (five, week, extra = { enabled: false }, receivedAt = NOW) => ({ ...u(five, week, extra), receivedAt,
  windows: [{ key: 'five_hour', used: five.used, resetsAt: five.resetsAt }, { key: 'seven_day', used: week.used, resetsAt: week.resetsAt }] })
const ROOMY = u(w(0, 4 * H), w(10, 6 * DAY))
const CO_ROOMY = cu(w(0, 4 * H), w(10, 6 * DAY))
const OUT = u(w(100, 2 * H), w(OUT_AT, 3 * DAY))
const EXTRA_ON = { enabled: true, used: 12, limit: 500 }
const COMPANY = new Set(['C'])
const LOW = new Set(['L'])
const base = {
  enabled: true, active: 'A', saved: ['A', 'B', 'L', 'C'], limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW,
  activeUsage: u(w(OUT_AT, 2 * H), w(40, 4 * DAY)), lowPriority: LOW, company: COMPANY,
}
const withUsage = (entries, extra = {}) => ({ ...base, usage: new Map(entries), ...extra })

test('companyOf: every Claude entry that is not orgKind personal (unknown counts as company); never another provider', () => {
  const list = [{ id: 'a', orgKind: 'personal' }, { id: 'b', orgKind: 'company' }, { id: 'c' }, { id: 'd', orgKind: 'Company' }, { id: 'e', orgKind: null }]
  assert.deepEqual([...companyOf(list)], ['b', 'c', 'd', 'e'])
  assert.deepEqual([...companyOf(list, 'gemini')], [])
})

test('never picked while any personal account has room', () => {
  // A regular account with target room.
  let d = decide(withUsage([['B', u(w(10, 3 * H), w(50, 5 * DAY))], ['L', OUT], ['C', CO_ROOMY]]))
  assert.deepEqual([d.action, d.to], ['switch', 'B'])
  // A regular account with only fallback room (5 % of the week) loses to a usable company seat (2026-12-01).
  d = decide(withUsage([['B', u(w(50, 3 * H), w(95, 5 * DAY))], ['L', OUT], ['C', CO_ROOMY]]))
  assert.deepEqual([d.action, d.to, d.lastResort], ['switch', 'C', true])
  // A low-priority account (far from its reset, so held back against regular ones) still beats it.
  d = decide(withUsage([['B', OUT], ['L', u(w(0, 4 * H), w(20, 6.5 * DAY))], ['C', CO_ROOMY]]))
  assert.deepEqual([d.action, d.to], ['switch', 'L'])
  d = decide(withUsage([['B', OUT], ['L', u(w(80, 4 * H), w(96, 6.5 * DAY))], ['C', CO_ROOMY]]))
  assert.deepEqual([d.action, d.to], ['switch', 'C'], 'a low-priority account with only fallback room loses too')
  // Nearly out (SWITCH_AT on a window) with no personal room: the usable seat now (2026-12-01).
  for (const extra of [{ activeUsage: u(w(SWITCH_AT, 2 * H), w(40, 4 * DAY)) }, { activeUsage: u(w(50, 2 * H), w(SWITCH_AT, 4 * DAY)) }]) {
    d = decide(withUsage([['B', OUT], ['L', OUT], ['C', CO_ROOMY]], extra))
    assert.deepEqual([d.action, d.to, d.lastResort], ['switch', 'C', true], JSON.stringify(extra))
  }
  // Only projected to run out: still stay.
  for (const extra of [{ activeUsage: u(w(50, 2 * H), w(40, 4 * DAY)), projectedMs: MIN }]) {
    d = decide(withUsage([['B', OUT], ['L', OUT], ['C', CO_ROOMY]], extra))
    assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY], JSON.stringify(extra))
  }
  // An unreadable personal account isn't "room", but a readable one with room still wins.
  d = decide(withUsage([['B', { error: 'x', fiveHour: null, weekly: null }], ['L', u(w(0, 4 * H), w(20, 6.5 * DAY))], ['C', CO_ROOMY]]))
  assert.equal(d.to, 'L')
})

test('picked when every personal account is out (really out only), with lastResort and a note', () => {
  const all = [['B', OUT], ['L', u(w(OUT_AT, 2 * H), w(30, 2 * DAY))], ['C', CO_ROOMY]]
  for (const extra of [{}, { activeUsage: u(w(10, 2 * H), w(OUT_AT, 4 * DAY)) }, { activeUsage: u(w(10, 2 * H), w(10, 4 * DAY)), limitHit: true }, { manual: true }]) {
    const d = decide(withUsage(all, extra))
    assert.deepEqual([d.action, d.to, d.lastResort, d.note], ['switch', 'C', true, LAST_RESORT_NOTE], JSON.stringify(extra))
  }
  // A personal account with less than fallback room counts as out (2 % weekly, 5 % of the 5-hour window).
  const d = decide(withUsage([['B', u(w(10, H), w(98, DAY))], ['L', u(w(95, H), w(10, DAY))], ['C', CO_ROOMY]]))
  assert.deepEqual([d.to, d.lastResort], ['C', true])
  // Two company accounts: the one with the most weekly room, never one that is out itself.
  const two = { saved: ['A', 'B', 'C', 'D'], company: new Set(['C', 'D']) }
  assert.equal(decide(withUsage([['B', OUT], ['C', cu(w(0), w(60, DAY))], ['D', cu(w(0), w(20, DAY))]], two)).to, 'D')
  assert.equal(decide(withUsage([['B', OUT], ['C', cu(w(0), w(60, DAY))], ['D', cu(w(COMPANY_OUT_AT), w(20, DAY))]], two)).to, 'C')
  // The same seat with extra usage on, unknown, no windows, or a stale reading: never a target.
  for (const bad of [cu(w(0), w(10, DAY), { enabled: true }), cu(w(0), w(10, DAY), null), u(w(0), w(10, DAY), { enabled: false }), cu(w(0), w(10, DAY), undefined, NOW - 6 * MIN)]) {
    assert.deepEqual(decide(withUsage([['B', OUT], ['L', OUT], ['C', bad]])).why, NO_TARGET_WHY, JSON.stringify(bad))
  }
})

test('a company account at COMPANY_OUT_AT on either window is out: with no personal room the login is parked, never held', () => {
  const frees = [['A', u(w(100, 30 * MIN), w(50, DAY))], ['B', u(w(100, 3 * H), w(50, DAY))], ['L', OUT]]
  for (const r of [cu(w(COMPANY_OUT_AT), w(10, DAY)), cu(w(100), w(10, DAY)), cu(w(10), w(COMPANY_OUT_AT, DAY)), cu(w(10), w(100, DAY)), cu(w(100), w(10, DAY), EXTRA_ON)]) {
    // Active on it with no personal room: parked on the personal account that frees up soonest (A), out or not.
    const d = decide(withUsage(frees, { active: 'C', activeUsage: r, manual: true }))
    assert.deepEqual([d.action, d.to, d.why, d.park, d.note], ['switch', 'A', 'company', true, PARK_NOTE], JSON.stringify(r))
    // Never a target at its limit either.
    const t = decide(withUsage([['B', OUT], ['L', OUT], ['C', r]]))
    assert.deepEqual([t.action, t.why], ['none', NO_TARGET_WHY])
  }
  // Within the cooldown too: a really-out company account is never held on.
  const d = decide(withUsage(frees, { active: 'C', activeUsage: cu(w(COMPANY_OUT_AT), w(10, DAY)), lastAutoAt: NOW - MIN }))
  assert.deepEqual([d.action, d.park], ['switch', true])
  // No personal account at all: nowhere to go (the sampler reports blocked).
  const none = decide({ ...base, active: 'C', saved: ['C'], activeUsage: cu(w(COMPANY_OUT_AT), w(10, DAY)), usage: new Map() })
  assert.deepEqual([none.action, none.why], ['none', NO_TARGET_WHY])
})

test('switched away from as soon as a personal account has room (cooldown and a manual pick notwithstanding)', () => {
  const onC = { active: 'C', activeUsage: cu(w(30, 2 * H), w(20, 4 * DAY)) }
  let d = decide(withUsage([['A', OUT], ['B', u(w(0, 4 * H), w(30, 5 * DAY))], ['L', OUT]], onC))
  assert.deepEqual([d.action, d.to, d.why, d.note], ['switch', 'B', 'rebalance', OFF_COMPANY_NOTE])
  d = decide(withUsage([['A', OUT], ['B', u(w(0, 4 * H), w(30, 5 * DAY))], ['L', OUT]], { ...onC, manual: true, lastAutoAt: NOW - MIN }))
  assert.deepEqual([d.action, d.to], ['switch', 'B'], 'manual and within the cooldown: still leaves')
  // Only fallback room on a personal account: stays on the usable seat (no bounce into a near-empty account).
  d = decide(withUsage([['A', OUT], ['B', u(w(85, 4 * H), w(95, 5 * DAY))], ['L', OUT]], onC))
  assert.deepEqual([d.action, d.why], ['none', 'not out'])
  // A low-priority account counts as personal room.
  d = decide(withUsage([['A', OUT], ['B', OUT], ['L', u(w(0, 4 * H), w(20, 6.5 * DAY))]], onC))
  assert.deepEqual([d.action, d.to, d.note], ['switch', 'L', 'low priority, but no regular account has room'])
  // Soft-out on the company account with a personal one to go to: the same.
  d = decide(withUsage([['A', OUT], ['B', u(w(0, 4 * H), w(30, 5 * DAY))], ['L', OUT]], { ...onC, activeUsage: cu(w(SWITCH_AT), w(20, DAY)) }))
  assert.deepEqual([d.action, d.to, d.why], ['switch', 'B', 'company'])
  // No personal room: stay while it isn't out.
  d = decide(withUsage([['A', OUT], ['B', OUT], ['L', OUT]], onC))
  assert.deepEqual([d.action, d.why], ['none', 'not out'])
  // Turned off, busy or backing off: the guards still hold.
  const room = [['A', OUT], ['B', ROOMY], ['L', OUT]]
  assert.equal(decide(withUsage(room, { ...onC, enabled: false })).why, 'off')
  assert.equal(decide(withUsage(room, { ...onC, busy: true })).why, 'a switch is running')
  assert.equal(decide(withUsage(room, { ...onC, retryAt: NOW + MIN })).why, 'backoff')
  // Not on the work Wi-Fi rule's banned accounts: a quarantine personal account on the work Wi-Fi is no room.
  d = decide(withUsage([['A', OUT], ['B', ROOMY], ['L', OUT]], { ...onC, onWork: true, quarantine: new Set(['B']) }))
  assert.deepEqual([d.action, d.why], ['none', 'not out'])
})

test('never picked for rebalance, projected or prefer', () => {
  // Rebalance off an auto-chosen personal account: a company account resetting much sooner is not taken.
  const soon = u(w(0, 4 * H), w(10, 6 * H))
  let d = decide(withUsage([['B', OUT], ['L', OUT], ['C', soon]], { activeUsage: u(w(10, 2 * H), w(40, 5 * DAY)), rebalance: true }))
  assert.deepEqual([d.action, d.why], ['none', 'not out'])
  // The same with C personal would rebalance: the company flag is what stops it.
  d = decide(withUsage([['B', OUT], ['L', OUT], ['C', soon]], { activeUsage: u(w(10, 2 * H), w(40, 5 * DAY)), rebalance: true, company: new Set() }))
  assert.deepEqual([d.action, d.to, d.why], ['switch', 'C', 'rebalance'])
  // Projected to fill within 5 min: not really out, so no company account.
  d = decide(withUsage([['B', OUT], ['L', OUT], ['C', CO_ROOMY]], { activeUsage: u(w(60, 2 * H), w(40, 5 * DAY)), projectedMs: MIN }))
  assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY])
  // prefer (off the work Wi-Fi, to a quarantine account): a quarantine company account is never preferred.
  d = decide(withUsage([['B', OUT], ['L', OUT], ['C', CO_ROOMY]], { activeUsage: null, prefer: true, quarantine: new Set(['C']) }))
  assert.equal(d.action, 'none')
  // The work Wi-Fi ban: off a quarantine account to any regular personal one first, used up or not ...
  const q = { active: 'Q', saved: ['Q', 'B', 'C'], activeUsage: null, onWork: true, quarantine: new Set(['Q']) }
  d = decide(withUsage([['B', OUT], ['C', CO_ROOMY]], q))
  assert.deepEqual([d.action, d.to], ['switch', 'B'])
  // ... a company account only when no personal one exists, and only one that isn't out.
  d = decide(withUsage([['C', CO_ROOMY]], { ...q, saved: ['Q', 'C'] }))
  assert.deepEqual([d.action, d.to, d.lastResort], ['switch', 'C', true])
  for (const bad of [cu(w(COMPANY_OUT_AT), w(10, DAY)), cu(w(10), w(10, DAY), EXTRA_ON), cu(w(10), w(10, DAY), undefined, NOW - 6 * MIN)]) {
    d = decide(withUsage([['C', bad]], { ...q, saved: ['Q', 'C'] }))
    assert.equal(d.action, 'none', JSON.stringify(bad))
  }
})

// ---- the sampler, with a fake account and clock ----
function rig({ active, reading, usage, fresh: freshUsage = usage, list, manual = false, lastAutoAt = 0 }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-auto-company-'))
  const env = { active, reading, usage, freshUsage, changeAt: NOW - 3 * H, reads: [] }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', auto: !manual, to: active, restored: false }) + '\n')
  if (lastAutoAt) fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled: true, lastAutoAt }) + '\n')
  const calls = []
  const rows = (m) => ({ accounts: [...m].map(([id, x]) => ({ id, ...x })) })
  const account = {
    profile: async () => 'acct',
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    async switchTo(body, _agents, meta) { calls.push({ body, meta }); env.active = body.to; env.changeAt = NOW; return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => ({ id: env.active, saved: true, ...env.reading }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async (o = {}) => { env.reads.push(o.fresh ? 'fresh' : 'cached'); return rows(o.fresh ? env.freshUsage : env.usage) },
      cachedUsage: () => env.usage,
    },
  }
  const sampler = createSampler({ dataDir, account, network: null, agents: async () => [], now: () => NOW })
  return { sampler, env, calls, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}
const LIST = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }, { id: 'C', label: 'work', orgKind: 'company' }]

test('sampler: on the company account, leaves as soon as a personal account has room (confirmed by a fresh read)', async () => {
  const r = rig({ active: 'C', reading: cu(w(30, 2 * H), w(20, 4 * DAY)), list: LIST, manual: true, lastAutoAt: NOW - MIN,
    usage: new Map([['A', OUT], ['B', u(w(0, 4 * H), w(40, 5 * DAY))]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why, d.note], ['switch', 'B', 'rebalance', OFF_COMPANY_NOTE])
    assert.deepEqual(r.env.reads, ['cached', 'fresh'])
    assert.equal(r.calls[0].body.to, 'B')
  } finally { r.done() }
  // The cache says room but the fresh read says no: stay.
  const s = rig({ active: 'C', reading: cu(w(30, 2 * H), w(20, 4 * DAY)), list: LIST,
    usage: new Map([['A', OUT], ['B', ROOMY]]), fresh: new Map([['A', OUT], ['B', OUT]]) })
  try {
    const d = await s.sampler.tick()
    assert.equal(d.action, 'none')
    assert.equal(s.calls.length, 0)
  } finally { s.done() }
  // No personal room: one cached look, no fresh read, no switch.
  const t = rig({ active: 'C', reading: cu(w(30, 2 * H), w(20, 4 * DAY)), list: LIST, usage: new Map([['A', OUT], ['B', OUT]]) })
  try {
    const d = await t.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', 'not out'])
    assert.deepEqual(t.env.reads, ['cached'])
  } finally { t.done() }
})

test('sampler: a company account at its plan limit with extra usage on and no personal room: parked, then the fleet is blocked', async () => {
  const r = rig({ active: 'C', reading: cu(w(100, 2 * H), w(50, 4 * DAY), EXTRA_ON), list: LIST, usage: new Map([['A', OUT], ['B', OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why, d.park], ['switch', 'company', true])
    assert.equal(d.blocked?.why, 'all accounts low', 'the signal usage-pause and the handoff (provider-switch) act on')
    const info = await r.sampler.info()
    assert.equal(info.blocked.why, 'all accounts low')
    assert.equal(shouldPause({ blocked: info.blocked, now: NOW }), true)
    assert.equal(r.calls.length, 1)
    assert.ok(['A', 'B'].includes(r.calls[0].body.to), 'off the company login, onto a personal one')
  } finally { r.done() }
  // Personal account out, company account roomy: the switch goes there, not a block.
  const s = rig({ active: 'A', reading: OUT, list: LIST, usage: new Map([['B', OUT], ['C', CO_ROOMY]]) })
  try {
    const d = await s.sampler.tick()
    assert.deepEqual([d.action, d.to, d.lastResort, d.note], ['switch', 'C', true, LAST_RESORT_NOTE])
    assert.equal(s.calls[0].meta.why.note, LAST_RESORT_NOTE)
  } finally { s.done() }
})

// ---- extraUsage on a usage reading (display only) ----
test('extraUsageOf tolerates a missing or odd shape', () => {
  assert.deepEqual(extraUsageOf({ extra_usage: { is_enabled: true, used_credits: 12.5, monthly_limit: 500, utilization: 2.5 } }), { enabled: true, used: 12.5, limit: 500 })
  assert.deepEqual(extraUsageOf({ extra_usage: { is_enabled: false, used_credits: null, monthly_limit: null } }), { enabled: false })
  assert.deepEqual(extraUsageOf({ extraUsage: { enabled: true, used: 1, limit: 'lots' } }), { enabled: true, used: 1 })
  for (const odd of [undefined, null, 'x', 5, [], {}, { extra_usage: null }, { extra_usage: 'on' }, { extra_usage: [] }, { extra_usage: {} },
    { extra_usage: { is_enabled: 'yes' } }, { extra_usage: { is_enabled: 1 } }]) {
    assert.equal(extraUsageOf(odd), null, JSON.stringify(odd))
  }
  assert.deepEqual(extraUsageOf({ extra_usage: { is_enabled: true, used_credits: NaN, monthly_limit: Infinity } }), { enabled: true })
})

test('usageReader: the reading carries extraUsage when the response has it, and nothing breaks when it does not', async () => {
  const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, headers: { get: () => null }, json: async () => body })
  const at = new Date(NOW + H).toISOString()
  let body
  const fetchImpl = async () => (body === 429 ? reply(429, {}) : reply(200, body))
  let clock = NOW
  const read = usageReader(null, { fetchImpl, now: () => clock })
  body = { five_hour: { utilization: 100, resets_at: at }, seven_day: { utilization: 40, resets_at: at }, extra_usage: { is_enabled: true, used_credits: 3, monthly_limit: 100 } }
  const r = await read('C', 'tok', true)
  assert.deepEqual(r.extraUsage, { enabled: true, used: 3, limit: 100 })
  assert.equal(r.fiveHour.used, 100)
  assert.ok(hardOut(r, false), 'extra usage on, still out at the plan limit')
  // Rate-limited: the held-over reading keeps it.
  body = 429; clock += 1000
  const held = await read('C', 'tok', true)
  assert.equal(held.stale, true)
  assert.deepEqual(held.extraUsage, { enabled: true, used: 3, limit: 100 })
  for (const extra of [undefined, null, 'odd', { is_enabled: 'maybe' }, [1, 2]]) {
    body = { five_hour: { utilization: 5, resets_at: at }, seven_day: { utilization: 6, resets_at: at }, ...(extra !== undefined && { extra_usage: extra }) }
    const x = await read(`k-${JSON.stringify(extra)}`, 'tok', false)
    assert.equal('extraUsage' in x, false, JSON.stringify(extra))
    assert.deepEqual([x.fiveHour.used, x.weekly.used], [5, 6])
  }
})

// ---- fail-safe: an unreadable company account is out, never room ----
const ERR = { fiveHour: null, weekly: null, error: "Couldn't check usage" }
test('fail-safe: an unknown or error reading on the active company account counts as out', () => {
  for (const r of [ERR, null, undefined, { fiveHour: w(10), weekly: null }, u(w(10), w(10), { enabled: false })]) {
    // A personal account with room: leave at once (cooldown and a manual pick notwithstanding).
    let d = decide(withUsage([['A', OUT], ['B', u(w(85, 4 * H), w(95, 5 * DAY))], ['L', OUT]], { active: 'C', activeUsage: r, manual: true, lastAutoAt: NOW - MIN }))
    assert.deepEqual([d.action, d.to], ['switch', 'B'], JSON.stringify(r))
    // None: parked on a personal account (the sampler reports blocked), never "not out".
    d = decide(withUsage([['A', OUT], ['B', OUT], ['L', OUT]], { active: 'C', activeUsage: r, manual: true }))
    assert.deepEqual([d.action, d.park], ['switch', true], JSON.stringify(r))
  }
  // A personal account with an error reading is unchanged: not out on that alone.
  const d = decide(withUsage([['B', ROOMY], ['C', CO_ROOMY]], { activeUsage: ERR }))
  assert.deepEqual([d.action, d.why], ['none', 'not out'])
})

test('fail-safe: a company candidate with an unknown or error reading is never picked', () => {
  for (const r of [ERR, undefined, { fiveHour: w(0), weekly: null }, { error: 'Login expired' }]) {
    const entries = [['B', OUT], ['L', OUT], ...(r === undefined ? [] : [['C', r]])]
    const d = decide(withUsage(entries))
    assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY], JSON.stringify(r))
    const q = decide(withUsage(entries.filter(([id]) => id === 'C'), { active: 'Q', saved: ['Q', 'C'], activeUsage: null, onWork: true, quarantine: new Set(['Q']) }))
    assert.equal(q.action, 'none', `work Wi-Fi ban: ${JSON.stringify(r)}`)
  }
})

test('sampler: an error reading on the active company account with no personal room parks and reports the fleet blocked', async () => {
  const r = rig({ active: 'C', reading: ERR, list: LIST, usage: new Map([['A', OUT], ['B', OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.equal(d.blocked?.why, 'all accounts low')
    assert.equal(shouldPause({ blocked: (await r.sampler.info()).blocked, now: NOW }), true)
    assert.equal(r.calls.length, 1, 'parked')
  } finally { r.done() }
  const s = rig({ active: 'C', reading: ERR, list: LIST, usage: new Map([['A', OUT], ['B', ROOMY]]) })
  try {
    const d = await s.sampler.tick()
    assert.deepEqual([d.action, d.to], ['switch', 'B'])
    assert.equal(s.calls[0].body.to, 'B')
  } finally { s.done() }
})
