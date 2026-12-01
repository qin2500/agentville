/**
 * The third company-seat fix round (after the second billing review): an unsaved live login counts by its own kind
 * (N1), a company login live during an add gets the full rule and the add is finished for the user (N2), a seat left
 * for a limit hit or extra usage stays out until its next reset (S-new-4), park() / setEnabled(false) never read the
 * live login with no company seat saved (S-new-5), and tooBig returns before the stale-login nudge again (nit).
 * A sampler on a fake account, clock and network: no real ~/.claude, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, holdUntil, companyBlock, HELD_OUT, HOLD_FALLBACK_MS, NO_TARGET_WHY } from '../server/autoswitch.mjs'
import { shouldPause } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn) => ({ used, resetsAt: NOW + resetsIn })
/** A reading as accounts.mjs returns it: five/week windows, `windows`, received now, extra usage as given. */
const rd = (five, week, extra, { fiveIn = 2 * H, weekIn = 3 * DAY, receivedAt = NOW } = {}) => ({
  fiveHour: w(five, fiveIn), weekly: w(week, weekIn), receivedAt, checkedAt: receivedAt, ...(extra !== undefined && { extraUsage: extra }),
  windows: [{ key: 'five_hour', used: five, resetsAt: NOW + fiveIn }, { key: 'seven_day', used: week, resetsAt: NOW + weekIn }],
})
const ON = { enabled: true }, OFF = { enabled: false, used: 0 }
const ROOMY = rd(10, 10, ON), OUT = rd(100, 50, ON)
const P6 = ['A', 'B', 'C', 'D', 'E', 'F'].map((id) => ({ id, label: id, orgKind: 'personal' }))

function rig({ active, reading, list, usage = new Map(), state, live, addFinish, agentsList = [], auto = false, changeAt = NOW - 3 * H }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-seat-fix3-'))
  const env = { active, reading, clock: NOW, changeAt, reads: [], activeReads: 0, addCalls: 0, nudged: [] }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: changeAt, action: 'switch', auto, to: active, restored: false }) + '\n')
  if (state) fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify(state) + '\n')
  const calls = []
  const rows = (m) => ({ accounts: [...m].map(([id, x]) => ({ id, ...x })) })
  const account = {
    profile: async () => 'acct',
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    async switchTo(body) { calls.push(body.to); env.active = body.to; env.changeAt = env.clock; return { restored: false, results: [] } },
    async respawnStale() { return { queued: [] } },
    accounts: {
      activeUsage: async () => { env.activeReads++; return live ? live(env) : { id: env.active, saved: list.some((a) => a.id === env.active), ...env.reading } },
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async (o = {}) => { env.reads.push(o.fresh ? 'fresh' : 'cached'); return rows(usage) },
      cachedUsage: () => usage,
      headroom: async () => ({ size: 9000, max: 4000, left: -5000 }),
      ...(addFinish && { addFinish: async (body) => { env.addCalls++; return addFinish(env, body) } }),
    },
  }
  const nudge = async (ids) => { env.nudged.push(...ids); return ids }
  const sampler = createSampler({ dataDir, account, network: null, nudge, agents: async () => agentsList, now: () => env.clock, sleep: async () => {} })
  const pending = (ageMs = MIN) => {
    fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true })
    const f = path.join(dataDir, 'accounts', 'pending-add.json')
    fs.writeFileSync(f, '{}')
    const t = (env.clock - ageMs) / 1000
    fs.utimesSync(f, t, t) // started `ageMs` before the fake clock
  }
  const log = () => fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const st = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'autoswitch.json'), 'utf8'))
  return { sampler, env, calls, pending, log, st, dataDir, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}
const blockedNow = async (r) => shouldPause({ blocked: (await r.sampler.info()).blocked, now: r.env.clock })

// ---- N1: an unsaved live login counts by its own kind ----
for (const [name, list] of [['an empty list', []], ['a personal-only list (6 Max)', P6]]) {
  for (const kind of ['personal', undefined]) {
    test(`N1, ${name}: an unsaved ${kind ?? 'unknown-kind'} login is never company: no switch, no block, park reads nothing`, async () => {
      const usage = new Map(list.map((a) => [a.id, ROOMY]))
      for (const reading of [rd(10, 10, ON), rd(10, 10), rd(92, 10, OFF), { ...rd(10, 10, ON), stale: true, asOf: NOW - 40 * MIN }]) {
        const r = rig({ active: 'X', reading: { ...reading, ...(kind && { orgKind: kind }) }, list, usage })
        try {
          const d = await r.sampler.tick()
          assert.deepEqual([d.action, d.why, d.blocked], ['none', 'not a saved account', undefined])
          assert.equal(r.calls.length, 0)
          assert.equal(await blockedNow(r), false)
          assert.equal(r.st().lastSeat.company, false)
          r.env.activeReads = 0
          assert.deepEqual(await r.sampler.park('shutdown'), { action: 'none', why: 'not on a company seat' })
          await r.sampler.setEnabled(false)
          assert.equal(r.env.activeReads, 0, 'S-new-5: no company seat saved, last seat personal: the live login is not read')
          assert.equal(r.calls.length, 0)
        } finally { r.done() }
      }
    })
  }
}

test('N1: an unsaved login of company kind with no company seat saved is left for personal room, but never reports blocked', async () => {
  const r = rig({ active: 'X', reading: { ...rd(10, 10, ON), orgKind: 'company' }, list: P6, usage: new Map(P6.map((a) => [a.id, ROOMY])) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why, d.companyBlock], ['switch', 'company', 'extra usage is on'])
    assert.equal(d.blocked, undefined)
  } finally { r.done() }
  // Every personal account out: parked, and still no block (the parked account's own tick decides that next).
  const s = rig({ active: 'X', reading: { ...rd(10, 10, ON), orgKind: 'company' }, list: P6, usage: new Map(P6.map((a) => [a.id, OUT])) })
  try {
    const d = await s.sampler.tick()
    assert.deepEqual([d.action, d.park, d.blocked], ['switch', true, undefined])
    assert.equal(await blockedNow(s), false)
  } finally { s.done() }
  // No saved account at all: nowhere to go, and no block.
  const t = rig({ active: 'X', reading: { ...rd(10, 10, ON), orgKind: 'company' }, list: [] })
  try {
    const d = await t.sampler.tick()
    assert.deepEqual([d.action, d.why, d.blocked], ['none', NO_TARGET_WHY, undefined])
    assert.equal(await blockedNow(t), false)
  } finally { t.done() }
})

test('N1: with a company seat saved, an unsaved company-kind (or unknown-kind) login is company and blocks as before', async () => {
  const list = [...P6.slice(0, 2), { id: 'W', label: 'work', orgKind: 'company' }]
  for (const kind of ['company', undefined]) {
    const r = rig({ active: 'X', reading: { ...rd(10, 10, ON), ...(kind && { orgKind: kind }) }, list, usage: new Map([['A', OUT], ['B', OUT]]) })
    try {
      const d = await r.sampler.tick()
      assert.deepEqual([d.action, d.park], ['switch', true], String(kind))
      assert.ok(d.blocked)
      assert.equal(await blockedNow(r), true)
    } finally { r.done() }
  }
  // A personal-kind unsaved login stays personal even then.
  const s = rig({ active: 'X', reading: { ...rd(10, 10, ON), orgKind: 'personal' }, list, usage: new Map([['A', OUT], ['B', OUT]]) })
  try { assert.equal((await s.sampler.tick()).why, 'not a saved account') } finally { s.done() }
})

test('N1: an unknown-kind unsaved login right after a company seat is company even with none saved now', async () => {
  const r = rig({ active: 'X', reading: rd(10, 10, ON), list: P6, usage: new Map(P6.map((a) => [a.id, ROOMY])), state: { enabled: true, lastSeat: { id: 'W', company: true } } })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why], ['switch', 'company'])
  } finally { r.done() }
})

// ---- N2: the add window ----
test('N2: a company login live during an add that must be left finishes the add (save + put the previous login back), no overwrite', async () => {
  const list = [...P6]
  const r = rig({ active: 'X', reading: { ...rd(10, 10, ON), orgKind: 'company' }, list, usage: new Map(P6.map((a) => [a.id, OUT])),
    addFinish: (env) => { list.push({ id: 'X', label: 'work', orgKind: 'company' }); env.active = 'A'; return { account: { id: 'X' }, restored: true } } })
  try {
    r.pending()
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.why, d.addFinished, d.companyBlock], ['none', 'company', true, 'extra usage is on'])
    assert.equal(r.env.addCalls, 1)
    assert.deepEqual(r.calls, [], 'never switched over the unsaved login')
    assert.deepEqual(r.log().filter((e) => e.action === 'company_add_finished').map((e) => [e.account, e.restored]), [['X', true]])
  } finally { r.done() }
})

test('N2: the add window applies the full rule (90 % cap, limit hit, extra usage) even to a fresh add; a failed finish parks', async () => {
  for (const [name, reading, agentsList] of [
    ['90 %', rd(90, 10, OFF), []],
    ['extra usage unknown', rd(10, 10), []],
    ['a limit hit', rd(10, 10, OFF), [{ id: 'j', live: true, limitStopAt: NOW - MIN, limitText: "You've hit your limit" }]],
  ]) {
    const r = rig({ active: 'X', reading: { ...reading, orgKind: 'company' }, list: P6, usage: new Map(P6.map((a) => [a.id, OUT])), agentsList,
      addFinish: () => { throw Object.assign(new Error('nope'), { status: 409 }) } })
    try {
      r.pending()
      const d = await r.sampler.tick()
      assert.equal(r.env.addCalls, 1, name)
      assert.deepEqual([d.action, d.park], ['switch', true], name)
    } finally { r.done() }
  }
  // Usable: it may stay while the add is under way.
  const s = rig({ active: 'X', reading: { ...rd(10, 10, OFF), orgKind: 'company' }, list: P6, usage: new Map(P6.map((a) => [a.id, OUT])), addFinish: () => ({ restored: true }) })
  try {
    s.pending()
    assert.equal((await s.sampler.tick()).why, 'not a saved account')
    assert.equal(s.env.addCalls, 0)
  } finally { s.done() }
})

test('N2: a personal login live during an add is never lost, however long the add stays open', async () => {
  const r = rig({ active: 'X', reading: { ...rd(10, 10, ON), orgKind: 'personal' }, list: P6, usage: new Map(P6.map((a) => [a.id, ROOMY])) })
  try {
    r.pending(31 * MIN)
    assert.equal((await r.sampler.tick()).why, 'not a saved account')
    assert.equal(r.calls.length, 0)
  } finally { r.done() }
})

// ---- S-new-4: no back-and-forth after a limit hit or an extra-usage rise ----
test('S-new-4: holdUntil is the reset of the fullest window (else a fallback); companyBlock refuses a held seat', () => {
  assert.equal(holdUntil(rd(95, 40, OFF, { fiveIn: 2 * H, weekIn: 3 * DAY }), NOW), NOW + 2 * H)
  assert.equal(holdUntil(rd(40, 95, OFF, { fiveIn: 2 * H, weekIn: 3 * DAY }), NOW), NOW + 3 * DAY)
  assert.equal(holdUntil(null, NOW), NOW + HOLD_FALLBACK_MS)
  assert.equal(companyBlock({ ...rd(10, 10, OFF), companyHold: NOW + MIN }, NOW), HELD_OUT)
  assert.equal(companyBlock({ ...rd(10, 10, OFF), companyHold: NOW - MIN }, NOW), null)
})

test('S-new-4: a seat left on a limit hit is not taken back on its next good reading, only after its reset', async () => {
  const list = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'W', label: 'work', orgKind: 'company' }]
  const usage = new Map([['A', ROOMY]])
  const hit = [{ id: 'j', live: true, limitStopAt: NOW - MIN, limitText: "You've hit your limit" }]
  const agentsList = [...hit]
  const r = rig({ active: 'W', reading: rd(60, 10, OFF, { fiveIn: 2 * H }), list, usage, agentsList, auto: true })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to, d.companyBlock], ['switch', 'A', 'a limit was hit'])
    assert.equal(r.st().companyHold.W, NOW + 2 * H)
    // On A, which runs out 20 min later; W's reading looks fine (60 %, extra usage off, fresh): held out, so blocked.
    agentsList.length = 0
    r.env.clock = NOW + 20 * MIN
    r.env.reading = rd(100, 50, ON, { fiveIn: 4 * H })
    usage.set('W', rd(60, 10, OFF, { fiveIn: 100 * MIN, receivedAt: r.env.clock }))
    const d2 = await r.sampler.tick()
    assert.equal(d2.why, NO_TARGET_WHY)
    assert.deepEqual(r.calls, ['A'])
    // After W's reset, a fresh usable reading may take it again (the last resort).
    r.env.clock = NOW + 2 * H + MIN
    usage.set('W', rd(5, 12, OFF, { fiveIn: 5 * H, receivedAt: r.env.clock }))
    const d3 = await r.sampler.tick()
    assert.deepEqual([d3.action, d3.to, d3.lastResort], ['switch', 'W', true])
  } finally { r.done() }
})

// ---- the tooBig nit ----
test('nit: with tooBig set on a personal account, the tick returns before the stale-login nudge (as before seats)', async () => {
  const agentsList = [{ id: 'j', live: true, limitStopAt: NOW - MIN, limitText: "You've hit your limit" }]
  const r = rig({ active: 'A', reading: rd(10, 10, ON), list: P6, usage: new Map(P6.map((a) => [a.id, ROOMY])), agentsList, auto: true, changeAt: NOW - 2 * MIN,
    state: { enabled: true, tooBig: { at: NOW } } })
  try {
    const d = await r.sampler.tick()
    assert.equal(d.why, 'login entry too big')
    assert.deepEqual(r.env.nudged, [], 'no nudge while the Keychain item is full')
  } finally { r.done() }
})
