/**
 * The company-seat fix round (after the billing review): companyBlock (B2, B4, B5), parking off an unusable seat
 * (B1), the company rule before every guard and the park on toggle off / shutdown (B3), the extra-usage rise (B4),
 * the work Wi-Fi rule's fresh confirm (S5), an unidentified login after a company seat (S6), and the restart of
 * live jobs after leaving a seat (S1). Pure decide(), and a sampler on a fake account, clock and network: no real
 * ~/.claude, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  decide, createSampler, companyBlock, parkTarget, NO_TARGET_WHY, PARK_NOTE, OFF_COMPANY_NOTE, EXTRA_ROSE,
  COMPANY_OUT_AT, COMPANY_MIN_FIVE_ROOM, COMPANY_ACTIVE_MAX_AGE_MS, COMPANY_CANDIDATE_MAX_AGE_MS, OUT_AT,
} from '../server/autoswitch.mjs'
import { shouldPause } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week) => ({ fiveHour: five, weekly: week })
const OFF = { enabled: false, used: 0 }
/** A company reading: five/week windows plus `more` ({ key, used }), extra usage OFF and received now unless told. */
const cu = (five, week, { extra = OFF, receivedAt = NOW, more = [], windows } = {}) => ({
  ...u(w(five, 2 * H), w(week, 3 * DAY)), ...(extra !== undefined && { extraUsage: extra }), ...(receivedAt != null && { receivedAt }),
  windows: windows ?? [{ key: 'five_hour', used: five, resetsAt: NOW + 2 * H }, { key: 'seven_day', used: week, resetsAt: NOW + 3 * DAY }, ...more],
})
const OUT = u(w(100, 2 * H), w(OUT_AT, 3 * DAY))
const ROOMY = u(w(0, 4 * H), w(10, 6 * DAY))

// ---- companyBlock (B2, B4, B5) ----
test('companyBlock: usable only on a fresh reading with extra usage off and margin on every window', () => {
  assert.equal(companyBlock(cu(10, 20), NOW, { active: true }), null)
  assert.equal(companyBlock(cu(10, 20), NOW), null)
  // Missing data is never room.
  for (const r of [null, undefined, { error: 'x' }, cu(10, 20, { receivedAt: null }), { ...cu(10, 20), windows: undefined }, { ...cu(10, 20), windows: 'x' }, cu(10, 20, { windows: [] })]) {
    assert.ok(companyBlock(r, NOW, { active: true }), JSON.stringify(r))
    assert.ok(companyBlock(r, NOW), JSON.stringify(r))
  }
  // Extra usage: only enabled === false is usable (on or unknown is out).
  for (const extra of [{ enabled: true }, null, {}, { enabled: 'no' }, undefined]) assert.ok(companyBlock({ ...cu(10, 20), extraUsage: extra }, NOW), JSON.stringify(extra))
})

test('companyBlock B2: the reading must be under 3 min old (active) or 5 min (candidate); a held-over reading is not fresh', () => {
  const a = cu(10, 20, { receivedAt: NOW - COMPANY_ACTIVE_MAX_AGE_MS - 1 })
  assert.ok(companyBlock(a, NOW, { active: true }))
  assert.equal(companyBlock(a, NOW), null, 'a 3-min-old reading still counts for a candidate')
  assert.ok(companyBlock(cu(10, 20, { receivedAt: NOW - COMPANY_CANDIDATE_MAX_AGE_MS - 1 }), NOW))
  // A 6 h old held-over reading (stale: true) whose reset has passed: never room, no reset-to-zero.
  const held = { ...cu(100, 20, { receivedAt: NOW - 6 * H }), stale: true, fiveHour: { used: 100, resetsAt: NOW - H } }
  assert.ok(companyBlock(held, NOW))
})

test('companyBlock B4/B5: out at 90 on ANY window (model windows too); a candidate needs 25% of the 5-hour window left', () => {
  assert.ok(companyBlock(cu(COMPANY_OUT_AT, 10), NOW, { active: true }))
  assert.equal(companyBlock(cu(COMPANY_OUT_AT - 1, 10), NOW, { active: true }), null)
  assert.ok(companyBlock(cu(10, COMPANY_OUT_AT), NOW, { active: true }))
  // B5: seven_day_opus is seen, and a window with no number counts as full.
  assert.ok(companyBlock(cu(10, 10, { more: [{ key: 'seven_day_opus', used: 92 }] }), NOW, { active: true }))
  assert.ok(companyBlock(cu(10, 10, { more: [{ key: 'seven_day_sonnet', used: null }] }), NOW, { active: true }))
  // Candidate margin: 5-hour 76 % used has less than 25 % left.
  assert.ok(companyBlock(cu(100 - COMPANY_MIN_FIVE_ROOM + 1, 10), NOW))
  assert.equal(companyBlock(cu(100 - COMPANY_MIN_FIVE_ROOM, 10), NOW), null)
  assert.equal(companyBlock(cu(100 - COMPANY_MIN_FIVE_ROOM + 1, 10), NOW, { active: true }), null, 'the active seat only needs to be under 90')
})

// ---- decide ----
const base = { enabled: true, active: 'C', saved: ['A', 'B', 'C'], limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: false, now: NOW, company: new Set(['C']) }
const run = (activeUsage, usage, extra = {}) => decide({ ...base, activeUsage, usage: new Map(usage), ...extra })

test('B1: an unusable active seat with no personal room is parked on the personal account that frees up soonest', () => {
  const usage = [['A', u(w(100, 3 * H), w(50, DAY))], ['B', u(w(100, 20 * MIN), w(50, DAY))]]
  const d = run(cu(COMPANY_OUT_AT, 10), usage)
  assert.deepEqual([d.action, d.to, d.why, d.park, d.note], ['switch', 'B', 'company', true, PARK_NOTE])
  // parkTarget: unknown readings last; a work-Wi-Fi-banned quarantine account never.
  assert.equal(parkTarget({ active: 'C', saved: ['A', 'B', 'C'], usage: new Map([['B', { error: 'x' }], ['A', OUT]]), company: new Set(['C']), now: NOW }), 'A')
  assert.equal(parkTarget({ active: 'C', saved: ['A', 'C'], usage: new Map([['A', OUT]]), company: new Set(['C']), onWork: true, quarantine: new Set(['A']), now: NOW }), null)
  // With a personal account that has room: that one, not a park.
  const r = run(cu(COMPANY_OUT_AT, 10), [['A', ROOMY], ['B', OUT]])
  assert.deepEqual([r.to, r.park, r.note], ['A', undefined, OFF_COMPANY_NOTE])
})

test('B3: the company rule runs before the backoff, the cooldown and "not a saved account", never before the toggle', () => {
  const usage = [['A', ROOMY], ['B', OUT]]
  assert.equal(run(cu(10, 10, { extra: { enabled: true } }), usage, { enabled: false }).why, 'off', 'off means off, even on an unusable seat')
  for (const extra of [{ retryAt: NOW + 10 * MIN }, { lastAutoAt: NOW - MIN }, { manual: true },
    { active: 'X', activeCompany: true }, { active: null, activeCompany: true }]) {
    const d = run(cu(10, 10, { extra: { enabled: true } }), usage, extra)
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'A', 'company'], JSON.stringify(extra))
  }
  // Only a switch already running holds it (the next tick tries again).
  assert.equal(run(cu(COMPANY_OUT_AT, 10), usage, { busy: true }).why, 'a switch is running')
  // A usable seat is left alone by a guard as before.
  assert.equal(run(cu(10, 10), [['A', OUT], ['B', OUT]], { enabled: false }).why, 'off')
  // `leave` forces it off a usable seat (toggle off, shutdown).
  assert.deepEqual([run(cu(10, 10), usage, { leave: 'shutdown' }).to], ['A'])
})

test('B4: a rise in extra usage or a limit hit while the seat is live counts as out', () => {
  const usage = [['A', OUT], ['B', OUT]]
  assert.deepEqual([run(cu(10, 10), usage).action, run(cu(10, 10), usage).why], ['none', 'not out'])
  const d = run(cu(10, 10), usage, { extraRose: true })
  assert.deepEqual([d.action, d.park, d.companyBlock], ['switch', true, EXTRA_ROSE])
  assert.equal(run(cu(10, 10), usage, { limitHit: true }).park, true)
  // A usable seat only below 90 on every window: 89 stays (no soft SWITCH_AT on a company seat), 90 goes.
  assert.equal(run(cu(COMPANY_OUT_AT - 1, 10), usage).why, 'not out')
  assert.equal(run(cu(COMPANY_OUT_AT, 10), usage).park, true)
})

test('B2: a company candidate is never taken on a stale reading, nor on one whose reset passed but was not re-read', () => {
  const personalOut = { ...base, active: 'A', company: new Set(['C']), activeUsage: OUT }
  const at = (c) => decide({ ...personalOut, usage: new Map([['B', OUT], ['C', c]]) })
  assert.deepEqual([at(cu(10, 10)).to, at(cu(10, 10)).lastResort], ['C', true])
  assert.equal(at(cu(10, 10, { receivedAt: NOW - 6 * MIN })).why, NO_TARGET_WHY)
  assert.equal(at({ ...cu(100, 10), fiveHour: { used: 100, resetsAt: NOW - MIN } }).why, NO_TARGET_WHY)
})

// ---- the sampler ----
const LIST = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }, { id: 'C', label: 'work', orgKind: 'company' }]
function rig({ active = 'C', reading, usage, fresh: freshUsage = usage, list = LIST, state, failTo = [], live, net = null, agentsList = [] }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-company-seat-'))
  const env = { active, reading, usage, freshUsage, changeAt: NOW - 3 * H, reads: [], clock: NOW }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', auto: true, to: active, restored: false }) + '\n')
  if (state) fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify(state) + '\n')
  const calls = [], respawns = []
  const rows = (m) => ({ accounts: [...m].map(([id, x]) => ({ id, ...x })) })
  const account = {
    profile: async () => 'acct',
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    async switchTo(body, _agents, meta) {
      calls.push({ body, meta })
      if (failTo.includes(body.to)) throw Object.assign(new Error('Switch failed'), { status: 500 })
      env.active = body.to; env.changeAt = env.clock
      return { restored: false, results: [] }
    },
    async respawnStale(ids, ags) { respawns.push({ ids, jobs: ags.map((a) => a.jobId) }); return { queued: ags.map((a) => a.jobId) } },
    accounts: {
      activeUsage: async () => (live ? live(env) : { id: env.active, saved: list.some((a) => a.id === env.active), ...env.reading }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async (o = {}) => { env.reads.push(o.fresh ? 'fresh' : 'cached'); return rows(o.fresh ? env.freshUsage : env.usage) },
      cachedUsage: () => env.usage,
    },
  }
  const sampler = createSampler({ dataDir, account, network: net, agents: async () => agentsList, now: () => env.clock })
  const log = () => fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  return { sampler, env, calls, respawns, log, dataDir, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}
const BOTH_OUT = new Map([['A', u(w(100, 3 * H), w(50, DAY))], ['B', u(w(100, 20 * MIN), w(50, DAY))]])

test('sampler B1: an unusable seat with no personal room: parked on the soonest-free account, then blocked and paused', async () => {
  const r = rig({ reading: cu(10, 10, { extra: { enabled: true } }), usage: BOTH_OUT })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.park], ['switch', 'B', true])
    assert.equal(r.calls[0].body.to, 'B')
    assert.equal(r.calls[0].meta.auto, true)
    assert.equal(d.blocked?.why, 'all accounts low')
    assert.equal(shouldPause({ blocked: (await r.sampler.info()).blocked, now: NOW }), true)
    assert.equal(r.sampler.reading().companyBlock, 'extra usage is on', 'the resume gate (serve.mjs) sees it')
  } finally { r.done() }
})

test('sampler B2: a held-over company reading (rate-limited, 40 min old) is out; no reset-to-zero on a company candidate', async () => {
  const r = rig({ reading: { ...cu(10, 10, { receivedAt: NOW - 40 * MIN }), stale: true, asOf: NOW - 40 * MIN }, usage: new Map([['A', ROOMY], ['B', OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'A', 'company'])
  } finally { r.done() }
  // On A, out; C's cached reading at 100 % with a passed reset: not zeroed, so not taken; the fleet is blocked.
  const passed = { ...cu(100, 10), fiveHour: { used: 100, resetsAt: NOW - MIN }, windows: [{ key: 'five_hour', used: 100, resetsAt: NOW - MIN }, { key: 'seven_day', used: 10 }] }
  const s = rig({ active: 'A', reading: OUT, usage: new Map([['B', OUT], ['C', passed]]) })
  try {
    const d = await s.sampler.tick()
    assert.equal(d.why, NO_TARGET_WHY)
    assert.equal(s.calls.length, 0)
    assert.ok(d.blocked)
  } finally { s.done() }
})

test('sampler B3: a backoff and tooBig do not keep the login on an unusable seat; the toggle off does', async () => {
  { const r = rig({ reading: cu(COMPANY_OUT_AT, 10), usage: new Map([['A', ROOMY], ['B', OUT]]), state: { enabled: false } })
    try { assert.equal((await r.sampler.tick()).action, 'none') } finally { r.done() } }
  for (const state of [{ enabled: true, retryAt: NOW + 10 * MIN, failures: 2 }, { enabled: true, tooBig: { at: NOW } }]) {
    const r = rig({ reading: cu(COMPANY_OUT_AT, 10), usage: new Map([['A', ROOMY], ['B', OUT]]), state })
    try {
      const d = await r.sampler.tick()
      assert.deepEqual([d.action, d.to], ['switch', 'A'], JSON.stringify(state))
    } finally { r.done() }
  }
})

test('sampler B3: a live login that is not a saved account counts as company (unless an add is under way)', async () => {
  const r = rig({ active: 'X', reading: cu(10, 10, { extra: null }), usage: new Map([['A', ROOMY], ['B', OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'A', 'company'])
  } finally { r.done() }
  const s = rig({ active: 'X', reading: cu(10, 10, { extra: null }), usage: new Map([['A', ROOMY], ['B', OUT]]) })
  try {
    fs.mkdirSync(path.join(s.dataDir, 'accounts'), { recursive: true })
    fs.writeFileSync(path.join(s.dataDir, 'accounts', 'pending-add.json'), '{}')
    s.env.clock = fs.statSync(path.join(s.dataDir, 'accounts', 'pending-add.json')).mtimeMs + MIN
    const d = await s.sampler.tick()
    assert.deepEqual([d.action, d.why], ['none', 'not a saved account'])
    assert.equal(s.calls.length, 0)
  } finally { s.done() }
})

test('sampler B3: a failed leave parks instead, and still reports blocked', async () => {
  const r = rig({ reading: cu(COMPANY_OUT_AT, 10), usage: new Map([['A', ROOMY], ['B', OUT]]), failTo: ['A'] })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual(r.calls.map((c) => c.body.to), ['A', 'B'])
    assert.equal(r.env.active, 'B')
    assert.ok(d.blocked)
  } finally { r.done() }
  // Park fails too: blocked (the pause), and the next tick tries again despite the backoff.
  const s = rig({ reading: cu(COMPANY_OUT_AT, 10), usage: new Map([['A', ROOMY], ['B', OUT]]), failTo: ['A', 'B'] })
  try {
    const d = await s.sampler.tick()
    assert.ok(d.blocked)
    assert.equal(shouldPause({ blocked: (await s.sampler.info()).blocked, now: NOW }), true)
    s.env.clock += MIN
    await s.sampler.tick()
    assert.equal(s.calls.length, 4, 'retried within the backoff')
  } finally { s.done() }
})

test('sampler: turning auto-switch off moves nothing, on a company seat or a personal one', async () => {
  const r = rig({ reading: cu(10, 10), usage: new Map([['A', OUT], ['B', ROOMY]]) })
  try {
    assert.deepEqual(await r.sampler.setEnabled(false), { enabled: false })
    assert.deepEqual(r.calls.map((c) => c.body.to), [])
    assert.equal((await r.sampler.info()).enabled, false)
  } finally { r.done() }
  const s = rig({ active: 'A', reading: ROOMY, usage: new Map([['B', ROOMY], ['C', cu(10, 10)]]) })
  try {
    await s.sampler.setEnabled(false)
    assert.equal(s.calls.length, 0)
  } finally { s.done() }
})

test('sampler B3: park() on shutdown gets off a company seat; with no personal room, onto the soonest-free one', async () => {
  const r = rig({ reading: cu(10, 10), usage: BOTH_OUT })
  try {
    const d = await r.sampler.park('shutdown')
    assert.deepEqual([d.action, d.to, d.park], ['switch', 'B', true])
    assert.deepEqual(r.env.reads, [], 'cached readings only')
  } finally { r.done() }
})

test('sampler B4: a rise in extraUsage.used while the seat is live is out, logged once, and sticks', async () => {
  const r = rig({ reading: cu(10, 10, { extra: { enabled: false, used: 5 } }), usage: new Map([['A', OUT], ['B', OUT]]), failTo: ['A', 'B'] })
  try {
    assert.equal((await r.sampler.tick()).action, 'none', 'usable: stays')
    r.env.reading = cu(10, 10, { extra: { enabled: false, used: 7 } })
    r.env.clock += MIN
    const d = await r.sampler.tick()
    assert.equal(d.action, 'switch')
    assert.ok(d.blocked)
    r.env.clock += MIN
    await r.sampler.tick() // no further rise: still out (sticky)
    assert.equal(r.calls.length, 2, 'one park attempt per tick (both fail here)')
    assert.equal(r.log().filter((e) => e.action === 'company_extra_usage').length, 1)
    assert.deepEqual(Object.keys(r.log().find((e) => e.action === 'company_extra_usage')).sort(), ['account', 'action', 'at', 'from', 'to'])
  } finally { r.done() }
})

test('sampler B5: a model window at 90 (seven_day_opus) makes the active seat out', async () => {
  const r = rig({ reading: cu(10, 10, { more: [{ key: 'seven_day_opus', used: 95 }] }), usage: new Map([['A', ROOMY], ['B', OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to], ['switch', 'A'])
  } finally { r.done() }
})

test('sampler S1: after leaving a company seat the live jobs are queued for an idle-gated restart', async () => {
  const agentsList = [{ id: 'j1', jobId: 'aaaa', live: true }, { id: 'j2', jobId: 'bbbb', live: false }, { id: 'j3', live: true }]
  const r = rig({ reading: cu(COMPANY_OUT_AT, 10), usage: new Map([['A', ROOMY], ['B', OUT]]), agentsList })
  try {
    const d = await r.sampler.tick()
    assert.equal(d.to, 'A')
    assert.deepEqual(r.respawns, [{ ids: ['j1'], jobs: ['aaaa'] }])
    assert.equal((await r.sampler.info()).last.respawnQueued, 1)
  } finally { r.done() }
  // A usable seat left for personal room (why 'rebalance') restarts them too.
  const s = rig({ reading: cu(10, 10), usage: new Map([['A', ROOMY], ['B', OUT]]), agentsList })
  try {
    const d = await s.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'A', 'rebalance'])
    assert.equal(s.respawns.length, 1)
  } finally { s.done() }
})

test('sampler S5: the work Wi-Fi rule takes a company seat only on a fresh read that still says it is usable', async () => {
  const net = { status: async () => ({ work: ['w'], current: { id: 'w', work: true } }) }
  const list = [{ id: 'Q', label: 'q', orgKind: 'personal', quarantine: true }, { id: 'C', label: 'work', orgKind: 'company' }]
  const r = rig({ active: 'Q', reading: ROOMY, list, net, usage: new Map([['C', cu(10, 10)]]), fresh: new Map([['C', cu(10, 10, { extra: { enabled: true } })]]) })
  try {
    const d = await r.sampler.enforce()
    assert.equal(d.action, 'none')
    assert.deepEqual(r.env.reads, ['cached', 'fresh'])
    assert.equal(r.calls.length, 0)
  } finally { r.done() }
  const s = rig({ active: 'Q', reading: ROOMY, list, net, usage: new Map([['C', cu(10, 10)]]) })
  try {
    const d = await s.sampler.enforce()
    assert.deepEqual([d.action, d.to, d.lastResort], ['switch', 'C', true])
  } finally { s.done() }
  // A cached company reading older than 5 min: no switch, no fresh read.
  const t = rig({ active: 'Q', reading: ROOMY, list, net, usage: new Map([['C', cu(10, 10, { receivedAt: NOW - 6 * MIN })]]) })
  try {
    assert.equal((await t.sampler.enforce()).action, 'none')
    assert.deepEqual(t.env.reads, ['cached'])
  } finally { t.done() }
})

test('sampler S6: an unidentified live login right after a company seat is company with no reading: left', async () => {
  let id = 'C'
  const r = rig({ reading: cu(10, 10), usage: BOTH_OUT,
    live: (env) => (id ? { id, saved: true, ...env.reading } : { id: null, saved: false, ...env.reading }) })
  try {
    assert.equal((await r.sampler.tick()).action, 'none', 'usable: stays, and the seat is remembered')
    id = null // a profile failure after a token rotation
    r.env.clock += MIN
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.why, d.park], ['switch', 'B', 'company', true])
    assert.equal(d.companyBlock, 'no usage reading')
    assert.ok(d.blocked)
  } finally { r.done() }
  // After a personal seat, an unidentified login of personal kind (its credential says Max) is left alone, as before.
  const s = rig({ active: 'A', reading: ROOMY, usage: new Map([['B', OUT], ['C', cu(10, 10)]]), state: { enabled: true, lastSeat: { id: 'A', company: false } },
    live: (env) => ({ id: null, saved: false, orgKind: 'personal', ...env.reading }) })
  try {
    assert.deepEqual([(await s.sampler.tick()).why], ['not a saved account'])
    assert.equal(s.calls.length, 0)
  } finally { s.done() }
  // Of unknown kind while a company seat is saved: it could be that seat, so it is company with no reading (N1).
  const t = rig({ active: 'A', reading: ROOMY, usage: new Map([['B', ROOMY], ['C', cu(10, 10)]]), state: { enabled: true, lastSeat: { id: 'A', company: false } },
    live: (env) => ({ id: null, saved: false, ...env.reading }) })
  try {
    const d = await t.sampler.tick()
    assert.deepEqual([d.action, d.why, d.companyBlock], ['switch', 'company', 'no usage reading'])
  } finally { t.done() }
})
