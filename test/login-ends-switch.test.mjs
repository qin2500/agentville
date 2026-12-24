/** Auto-switch and sign-ins about to end: between accounts with room, one that lasts. Pure decisions, then the sampler with a fake account and clock. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSampler, decide, ENDING_SOON_MS } from '../server/autoswitch.mjs'

const H = 3600e3, DAY = 24 * H, NOW = 1_800_000_000_000
const u = (five, week, { by, weekIn = 5 * DAY } = {}) => ({ fiveHour: { used: five, resetsAt: NOW + 3 * H }, weekly: { used: week, resetsAt: NOW + weekIn }, ...(by != null && { signInBy: NOW + by }) })
const OUT = u(100, 30)
const ask = (usage, over = {}) => decide({ enabled: true, active: 'A', saved: ['A', ...Object.keys(usage)], activeUsage: OUT, usage: new Map(Object.entries(usage)), limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: false, now: NOW, ...over })
const SOON = { by: 11 * H }, LATER = { by: 13 * H }

test('both have room: the one whose sign-in does not end within 12 hours, whatever else ranks first', () => {
  assert.equal(ENDING_SOON_MS, 12 * H)
  // B ranks first on every other count (its week resets soonest).
  assert.equal(ask({ B: u(5, 10, { ...LATER, weekIn: DAY }), C: u(5, 40) }).to, 'B')
  assert.equal(ask({ B: u(5, 10, { ...SOON, weekIn: DAY }), C: u(5, 40) }).to, 'C')
  assert.equal(ask({ B: u(5, 10, { by: -DAY, weekIn: DAY }), C: u(5, 40) }).to, 'C', 'also once it can end at any time')
  assert.equal(ask({ B: u(5, 10, { ...SOON, weekIn: DAY }), C: u(5, 40) }, { quarantine: new Set(['B']) }).to, 'C')
})

test('never without an account because of it', () => {
  assert.equal(ask({ B: u(5, 10, SOON), C: u(100, 10) }).to, 'B', 'the other is out')
  assert.equal(ask({ B: u(5, 10, SOON), C: u(5, 97) }).to, 'B', 'the other has hardly any room')
  assert.equal(ask({ B: u(5, 10, { ...SOON, weekIn: DAY }), C: u(5, 40, SOON) }).to, 'B', 'both end soon: the usual order')
  assert.equal(ask({ B: u(5, 10, SOON) }, { poolAvailable: true }).to, 'B', 'before the pool')
  assert.equal(ask({ B: u(5, 10, SOON) }, { active: 'pool', activeUsage: null, saved: ['B'] }).to, 'B', 'off the pool too')
  assert.equal(ask({ B: u(5, 97, SOON) }).to, 'B', 'the last one that can run')
})

test('the last few percent: most room first, the date only breaks a tie', () => {
  // C would run out at once, and the fleet would move twice.
  assert.deepEqual(ask({ B: u(5, 81, SOON), C: u(5, 97) }), { action: 'switch', to: 'B', why: 'five_hour', fallback: true })
  assert.equal(ask({ B: u(5, 94, SOON), C: u(5, 95) }).to, 'B')
  const tie = { B: u(5, 95, { ...SOON, weekIn: DAY }), C: u(5, 95) }
  assert.equal(ask({ ...tie, B: u(5, 95, { ...LATER, weekIn: DAY }) }).to, 'B', 'the usual order')
  assert.equal(ask(tie).to, 'C')
  assert.equal(ask(tie, { quarantine: new Set(['B']) }).to, 'B', 'a quarantine account still comes first')
  const company = new Set(['A'])
  assert.equal(ask({ B: u(5, 81, SOON), C: u(5, 97) }, { company }).to, 'B', 'off a company seat too')
  assert.equal(ask(tie, { company }).to, 'C')
})

test('only between accounts of the same priority: the date never makes a low-priority one the better pick', () => {
  const low = (...ids) => ({ lowPriority: new Set(ids) })
  assert.equal(ask({ B: u(5, 10, SOON), C: u(5, 40) }, low('C')).to, 'B', 'a regular one that ends soon still beats a low-priority one')
  assert.equal(ask({ B: u(5, 10, SOON), C: u(5, 40) }, { ...low('C'), active: 'pool', activeUsage: null, saved: ['B', 'C'] }).to, 'B', 'off the pool too')
  assert.equal(ask({ B: u(5, 85, SOON), C: u(5, 60) }, low('C')).to, 'C', 'as always once no regular one has real room')
  assert.equal(ask({ B: u(5, 10, { ...SOON, weekIn: 2 * DAY }), C: u(5, 40), D: u(5, 40, { weekIn: 4 * DAY }) }, low('D')).to, 'C', 'the regular one that lasts, not the low-priority one')
  assert.equal(ask({ B: u(5, 10, SOON), C: u(5, 40) }, low('B', 'C')).to, 'C', 'between two low-priority ones it counts')
})

test('off a low-priority account to a regular one, also when that one ends soon', () => {
  const onLow = { activeUsage: u(20, 30), rebalance: true, lowPriority: new Set(['A']) }
  for (const by of [LATER, SOON]) assert.equal(ask({ B: u(5, 10, { ...by, weekIn: 3 * DAY }) }, onLow).to, 'B')
  // C lasts, but its week is used up: not worth the move. That is no reason to stay either.
  assert.equal(ask({ B: u(5, 10, { ...SOON, weekIn: 3 * DAY }), C: u(5, 75) }, onLow).to, 'B')
  assert.equal(ask({ B: u(5, 10, { ...SOON, weekIn: 3 * DAY }), C: u(5, 20, { weekIn: 3 * DAY }) }, onLow).to, 'C', 'both worth it: the one that lasts')
})

test('off the pool, and off a company seat', () => {
  const both = { B: u(5, 10, { ...SOON, weekIn: DAY }), C: u(5, 40) }
  assert.equal(ask(both, { active: 'pool', activeUsage: null, saved: ['B', 'C'] }).to, 'C')
  const company = new Set(['A'])
  assert.equal(ask(both, { company }).to, 'C')
  assert.equal(ask({ B: both.B }, { company }).to, 'B')
})

test('a personal account comes before a company seat, also when its sign-in ends soon', () => {
  const seat = { ...u(5, 5), receivedAt: NOW, extraUsage: { enabled: false }, windows: [{ key: 'five_hour', used: 5 }, { key: 'weekly', used: 5 }] }
  assert.equal(ask({ B: u(5, 10, SOON), S: seat }, { company: new Set(['S']) }).to, 'B')
  // Between two seats, S has the most room but ends soon: when really out, off the pool, and off an account banned on this network.
  const seats = { S: { ...seat, signInBy: NOW + H }, T: { ...seat, weekly: { used: 20, resetsAt: NOW + DAY }, windows: [{ key: 'five_hour', used: 5 }, { key: 'weekly', used: 20 }] } }
  const company = new Set(['S', 'T']), banned = { onWork: true, quarantine: new Set(['A']), activeUsage: u(20, 30) }
  for (const [name, over] of Object.entries({ out: {}, pool: { active: 'pool', activeUsage: null, saved: ['S', 'T'] }, banned })) {
    assert.equal(ask(seats, { ...over, company }).to, 'T', name)
    assert.equal(ask({ ...seats, S: seat }, { ...over, company }).to, 'S', `${name}: the usual order`)
    assert.equal(ask({ S: seats.S }, { ...over, company, ...(over.saved && { saved: ['S'] }) }).to, 'S', `${name}: the only one`)
  }
})

test('an optional move never goes from a sign-in that lasts to one that ends soon', () => {
  const active = { activeUsage: u(20, 30), rebalance: true }
  const better = (o) => ({ B: u(5, 10, { weekIn: 8 * H, ...o }) })
  assert.equal(ask(better(), active).to, 'B')
  assert.equal(ask(better(SOON), active).action, 'none')
  assert.equal(ask(better(SOON), { ...active, activeUsage: u(20, 30, SOON) }).to, 'B', 'both end soon')
  // B, the best target, has too little of its 5-hour window left for a rebalance: no move. D doesn't get one because B ends soon.
  const none = { B: u(80, 10, { ...SOON, weekIn: 8 * H }), D: u(5, 40, { weekIn: 20 * H }) }
  assert.equal(ask({ ...none, B: u(80, 10, { weekIn: 8 * H }) }, active).action, 'none')
  assert.equal(ask(none, active).action, 'none')
  const prefer = { activeUsage: u(20, 30), prefer: true, quarantine: new Set(['B']) }
  assert.equal(ask(better(), prefer).to, 'B')
  assert.equal(ask(better(SOON), prefer).action, 'none')
})

test('random fleets: a date only swaps the pick for a like one that lasts, or cancels an optional move', () => {
  let seed = 7
  const rnd = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32 }
  const int = (a, b) => a + Math.floor(rnd() * (b - a + 1)), yes = (p) => rnd() < p
  const seen = { same: 0, swapped: 0, tied: 0, stayed: 0 }
  for (let i = 0; i < 40000; i++) {
    const ids = ['B', 'C', 'D', 'E'].slice(0, int(1, 4)), pick = (p) => new Set(['A', ...ids].filter(() => yes(p)))
    const used = (out = 0.1) => (yes(out) ? 100 : yes(0.4) ? [85, 97][int(0, 1)] : int(0, 100)) // the same few values: ties
    const reading = (out) => {
      const five = used(out), week = used()
      return { ...u(five, week, { weekIn: int(1, 160) * H }), receivedAt: NOW, extraUsage: { enabled: yes(0.1) }, windows: [{ key: 'five_hour', used: five }, { key: 'weekly', used: week }],
        ...(yes(0.7) && { signInBy: NOW + int(-20, 30) * H }), ...(yes(0.05) && { error: 'Login expired', loginExpired: true }) }
    }
    const usage = new Map(['A', ...ids].map((id) => [id, reading(id === 'A' ? 0.5 : 0.1)])), onPool = yes(0.15), company = pick(0.15), lowPriority = pick(0.3), quarantine = pick(0.2), onWork = yes(0.3)
    const args = { enabled: true, active: onPool ? 'pool' : 'A', saved: onPool ? ids : ['A', ...ids], activeUsage: onPool ? null : usage.get('A'), usage, limitHit: yes(0.2), loginExpired: !onPool && Boolean(usage.get('A').loginExpired),
      busy: false, lastAutoAt: 0, poolAvailable: yes(0.5), now: NOW, onWork, quarantine, lowPriority, company, prefer: yes(0.2), rebalance: yes(0.5) }
    const bare = ({ signInBy: _, ...x }) => x
    const without = decide({ ...args, usage: new Map([...usage].map(([id, x]) => [id, bare(x)])), activeUsage: args.activeUsage && bare(args.activeUsage) }), d = decide(args)
    const say = () => JSON.stringify({ d, without, args: { ...args, usage: [...usage], company: [...company], lowPriority: [...lowPriority], quarantine: [...quarantine] } })
    const soon = (id) => { const by = usage.get(id)?.signInBy; return by != null && by - NOW <= ENDING_SOON_MS }
    if (d.action === without.action && d.to === without.to) { seen.same++; continue }
    assert.equal(without.action, 'switch', say())
    assert.ok(soon(without.to), say())
    const like = (id) => company.has(id) === company.has(without.to) && (company.has(id) || lowPriority.has(id) === lowPriority.has(without.to)) // the mark doesn't count on a company seat
    if (d.action === 'switch') {
      seen.swapped++
      assert.ok(d.to !== 'pool' && like(d.to) && !soon(d.to), say())
      assert.equal(d.why, without.why, say())
      assert.equal(Boolean(d.fallback), Boolean(without.fallback), say())
      if (d.fallback && !company.has(d.to)) { seen.tied++; assert.equal(usage.get(d.to).weekly.used, usage.get(without.to).weekly.used, say()) }
    } else {
      seen.stayed++
      assert.ok(['prefer', 'rebalance'].includes(without.why) && !company.has('A') && like('A') && !soon('A'), say())
    }
  }
  assert.ok(seen.same > 1000 && seen.swapped > 200 && seen.tied > 20 && seen.stayed > 20, JSON.stringify(seen))
})

test('auto-switch off: nothing', () => {
  assert.equal(ask({ B: u(5, 10), C: u(5, 10, SOON) }, { enabled: false }).why, 'off')
})

test('the sampler switches to the account that lasts, and to the other once that one is out', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-sign-in-switch-'))
  const calls = [], usage = { B: u(5, 10, { ...SOON, weekIn: DAY }), C: u(5, 40) }
  let active = 'A', clock = NOW
  const account = {
    profile: async () => 'acct', lastChangeAt: async () => NOW - 3 * H, isBusy: () => false, poolAvailable: () => true,
    async switchTo({ to }) { calls.push(to); active = to; return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => ({ id: active, saved: true, ...OUT }),
      load: async () => ['A', 'B', 'C'].map((id) => ({ id, label: id, orgKind: 'personal' })),
      list: async () => ({ active }),
      usage: async () => ({ accounts: Object.entries(usage).map(([id, x]) => ({ id, ...x })) }),
    },
  }
  const sampler = createSampler({ dataDir, account, network: null, agents: async () => [], now: () => clock, sleep: async (ms) => { clock += ms } })
  try {
    await sampler.tick()
    assert.deepEqual(calls, ['C'])
    usage.C = OUT; clock += H
    await sampler.tick()
    assert.deepEqual(calls, ['C', 'B'], 'not the pool')
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }) }
})
