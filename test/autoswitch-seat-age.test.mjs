/**
 * How old the reading of a company seat may be: one limit for entering and for staying. With two, the fleet went to the seat on a
 * reading that made it leave again a minute later, for as long as the seat's usage checks failed. A sampler on fake accounts,
 * clock and agents: no real ~/.claude, Keychain or network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ACTIVE_BACKOFF_CAP_MS } from '../server/accounts.mjs'
import { companyBlock, createSampler } from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000, MIN = 60e3, H = 3600e3, DAY = 24 * H
const w = (used, resetsIn) => ({ used, resetsAt: NOW + resetsIn })
const own = (five, week) => ({ fiveHour: w(five, 4 * H), weekly: w(week, 5 * DAY) })
const seat = (five, week, extra = false) => ({ ...own(five, week), extraUsage: { enabled: extra, used: 0 }, windows: [{ key: 'five_hour', ...w(five, 4 * H) }, { key: 'seven_day', ...w(week, 5 * DAY) }] })

/**
 * P and Q are personal, S is the seat. `real`: their use now; `failing`: ids whose checks Anthropic refuses, so their last reading is
 * held over; an inactive one is read every 5 minutes, unless asked for a new reading. `reads`: every check that was asked for.
 */
function rig(t, { active = 'P', real, pool = false, network = null, enabled = true }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-seat-age-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled }))
  const line = (o) => fs.appendFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ action: 'switch', restored: false, auto: true, ...o }) + '\n')
  line({ at: NOW - 3 * H, ...(active === 'pool' ? { to: 'pool' } : { account: active }) })
  const s = { t: NOW, active, real, last: {}, tried: {}, failing: new Set(), changeAt: NOW - 3 * H, went: [], reads: [], agents: [{ id: 'a', live: true, bucket: 'building', role: 'lead', limitStopAt: 0, refusals: [], replyAt: NOW - 1 }] }
  const read = (id) => { s.reads.push(id); s.tried[id] = s.t; s.last[id] = s.failing.has(id) && s.last[id] ? { ...s.last[id], stale: true, asOf: s.last[id].receivedAt } : { ...structuredClone(s.real[id]), receivedAt: s.t }; return { id, ...s.last[id] } }
  const list = Object.keys(real).map((id) => ({ id, label: `acct ${id}`, orgKind: id === 'S' ? 'company' : 'personal', ...(id === 'Q' && network && { quarantine: true }) }))
  const account = {
    profile: async () => (s.active === 'pool' ? 'pool' : 'acct'), lastChangeAt: async () => s.changeAt, isBusy: () => false, poolAvailable: () => pool,
    async switchTo({ to }) { s.went.push(to); s.active = to; s.changeAt = s.t; line({ at: s.t, ...(to === 'pool' ? { to } : { account: to }) }); return { restored: false, results: [] } },
    async respawnStale() { return { queued: [] } },
    accounts: {
      activeUsage: async () => ({ saved: true, ...read(s.active) }), load: async () => list, list: async () => ({ active: s.active }), cachedUsage: () => new Map(Object.entries(s.last)),
      usage: async (o) => ({ accounts: list.map(({ id }) => (o?.fresh || !s.last[id] || s.t - s.tried[id] >= 5 * MIN ? read(id) : { id, ...s.last[id] })) }),
      readingFor: async (id, { maxAgeMs = MIN } = {}) => (s.last[id]?.receivedAt > s.t - maxAgeMs ? s.last[id] : read(id)),
    },
  }
  s.sampler = createSampler({ dataDir, account, network, agents: async () => s.agents, now: () => s.t, sleep: async () => {} })
  s.tick = async (ms = MIN) => { const d = await s.sampler.tick(); s.t += ms; return d }
  s.seen = (id, ago) => { s.tried[id] = s.t - ago; s.last[id] = { ...structuredClone(s.real[id]), receivedAt: s.t - ago } }
  return s
}

test('companyBlock: a reading that lets the fleet in lets it stay until the next check may come', () => {
  let entered = 0
  for (let age = 0; age <= 7 * MIN; age += 10e3) {
    const r = { ...seat(20, 30), receivedAt: NOW - age }
    if (companyBlock(r, NOW)) { assert.equal(companyBlock(r, NOW), 'usage reading is out of date'); continue }
    entered++
    assert.equal(companyBlock(r, NOW + ACTIVE_BACKOFF_CAP_MS, { active: true }), null, `${age / 1e3} s old`)
  }
  assert.ok(entered > 1)
})

test('every personal account out and the checks of the seat fail: not to the seat and back, and the page says why', async (t) => {
  for (const pool of [false, true]) for (const age of [2.5, 4]) {
    const s = rig(t, { pool, real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) } })
    s.seen('S', age * MIN); s.failing.add('S')
    for (let i = 0; i < 12; i++) await s.tick()
    assert.deepEqual([s.went, s.active], pool ? [['pool'], 'pool'] : [[], 'P'], `${age} min old`)
    const info = await s.sampler.info()
    assert.equal(info.seatOut, 'usage reading is out of date'); assert.equal(Boolean(info.blocked), !pool)
    s.failing.clear() // the checks work again: there at once, and there it stays
    for (let i = 0; i < 12; i++) await s.tick()
    assert.deepEqual([s.went.at(-1), s.went.length], ['S', pool ? 2 : 1])
    assert.equal((await s.sampler.info()).seatOut, null)
  }
})

test('on the seat when its checks begin to fail: left once, and not taken again on the reading it was left on', async (t) => {
  const s = rig(t, { real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) }, pool: true })
  await s.tick(); await s.tick(); assert.equal(s.active, 'S')
  s.failing.add('S')
  for (let i = 0; i < 15; i++) await s.tick()
  assert.deepEqual([s.went, (await s.sampler.info()).seatOut], [['S', 'pool'], 'usage reading is out of date'])
})

test('on the pool, the last reading of the seat is minutes old: the seat alone is read again, at most once a minute', async (t) => {
  const s = rig(t, { active: 'pool', pool: true, real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) } })
  for (const id of ['P', 'Q']) s.seen(id, 0)
  s.seen('S', 3 * MIN)
  await s.tick(); assert.deepEqual([s.went, s.reads[0], (await s.sampler.info()).seatOut], [['S'], 'S', null])
  const f = rig(t, { active: 'pool', pool: true, real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) } })
  for (const id of ['P', 'Q']) f.seen(id, 0)
  f.seen('S', 3 * MIN); f.failing.add('S')
  for (let i = 0; i < 8; i++) await f.tick(30e3)
  assert.deepEqual([f.went, f.reads], [[], ['S', 'S', 'S', 'S']])
})

test('the seat stays the last resort: no check of its own and no move there while a personal account has room', async (t) => {
  for (const active of ['P', 'pool']) {
    const s = rig(t, { active, pool: true, real: { P: own(100, 40), Q: own(10, 20), S: seat(0, 0) } })
    for (const id of ['P', 'Q']) s.seen(id, 0)
    s.seen('S', 3 * MIN)
    await s.tick(); await s.tick()
    assert.deepEqual([s.went, (await s.sampler.info()).seatOut], [['Q'], null], active)
  }
})

test('auto-switch off: no move, no check of the seat and nothing said about it', async (t) => {
  const s = rig(t, { active: 'pool', pool: true, enabled: false, real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) } })
  for (const id of ['P', 'Q']) s.seen(id, 0)
  s.seen('S', 3 * MIN)
  await s.tick(30e3); await s.tick(30e3)
  assert.deepEqual([s.went, s.reads, (await s.sampler.info()).seatOut], [[], [], null])
})

test('never into extra usage: the new reading decides, not the old one', async (t) => {
  for (const now of [seat(20, 30, true), seat(92, 30), seat(20, 95)]) {
    const s = rig(t, { active: 'pool', pool: true, real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) } })
    for (const id of ['P', 'Q', 'S']) s.seen(id, id === 'S' ? 3 * MIN : 0)
    s.real.S = now
    for (let i = 0; i < 6; i++) await s.tick()
    assert.deepEqual([s.went, (await s.sampler.info()).seatOut], [[], null])
  }
})

test('off the seat as soon as a personal account has room', async (t) => {
  const s = rig(t, { real: { P: own(100, 40), Q: own(100, 60), S: seat(20, 30) } })
  await s.tick(); await s.tick(); assert.equal(s.active, 'S')
  s.real.Q = own(5, 60)
  for (let i = 0; i < 6; i++) await s.tick()
  assert.deepEqual(s.went, ['S', 'Q'])
})

test('the network rule reads it again too, though it looks every 10 seconds', async (t) => {
  const network = { status: async () => ({ work: ['w'], current: { id: 'w', work: true } }) }
  const s = rig(t, { active: 'Q', network, real: { Q: own(10, 20), S: seat(20, 30) } })
  s.seen('Q', 0); s.seen('S', 2 * MIN); s.failing.add('S')
  for (let i = 0; i < 9; i++) { await s.sampler.enforce(); s.t += 10e3 }
  assert.deepEqual([s.went, s.reads], [[], ['S', 'S']])
  s.failing.clear(); s.t += MIN; await s.sampler.enforce()
  assert.deepEqual(s.went, ['S'])
})

test('the network rule does not take a seat that was left because extra usage began, until its next reset', async (t) => {
  const net = { work: false }, network = { status: async () => ({ work: ['w'], current: { id: net.work ? 'w' : 'h', work: net.work } }) }
  const s = rig(t, { active: 'S', network, real: { Q: own(100, 20), S: seat(40, 30) } }) // Q is banned on the work network, and there is no other
  await s.tick(); assert.deepEqual(s.went, [])
  s.real.S = { ...seat(41, 30, true), extraUsage: { enabled: true, used: 3 } }
  await s.tick(); assert.deepEqual(s.went, ['Q'])
  s.real.S = seat(41, 30); net.work = true // reads as usable again: extra usage was turned off
  s.t += 6 * MIN
  for (let i = 0; i < 20; i++) { await s.sampler.enforce(); s.t += MIN }
  assert.deepEqual(s.went, ['Q'], 'held out')
  s.t = NOW + 4 * H + MIN
  s.real.S = { ...seat(2, 30), fiveHour: w(2, 9 * H) }
  await s.sampler.enforce()
  assert.deepEqual(s.went, ['Q', 'S'], 'its window has been reset')
})

test('where the agents would go next: the seat also on a reading some minutes old, as it is read again first, but not while its checks fail', async (t) => {
  const s = rig(t, { real: { P: own(60, 40), Q: own(100, 60), S: seat(20, 30) } })
  for (let i = 0; i < 8; i++) { s.real.P = own(60 + i, 40); await s.tick() }
  const next = async (ago, o) => { s.last.S = { ...seat(20, 30), receivedAt: s.t - ago, ...o }; return (await s.sampler.projection()).next?.to ?? null }
  assert.deepEqual([await next(0), await next(4 * MIN), await next(6 * MIN), await next(4 * MIN, { stale: true })], ['S', 'S', null, null])
})
