/**
 * The low-priority reserve: a low-priority Claude or Gemini account always keeps at least LOW_PRIORITY_KEEP % of
 * usage left, in both the 5-hour and the weekly window. It is really out at LOW_PRIORITY_STOP_AT % (the gap
 * absorbs overshoot between checks), is never picked as a target or drained past the reserve, and a company seat
 * never gets the reserve. Pure decide() / blockedUntil() / withReserve(), plus the sampler with a fake account and
 * clock: no real ~/.claude, ~/.config, Keychain or network.
 * Run: node --test --test-concurrency=1 test/low-priority-reserve.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  decide, blockedUntil, createSampler, mustDrain, withReserve,
  LOW_PRIORITY_KEEP, LOW_PRIORITY_STOP_AT, NO_TARGET_WHY, OUT_AT, LAST_RESORT_NOTE, COOLDOWN_MS,
} from '../server/autoswitch.mjs'
import { shouldPause } from '../server/usage-pause.mjs'

const NOW = 1_800_000_000_000
const MIN = 60e3
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week) => ({ fiveHour: five, weekly: week })
/** A company seat's reading as accounts.mjs gives it: windows, receivedAt (fresh) and extra usage off. */
const cu = (five, week) => ({ ...u(five, week), extraUsage: { enabled: false }, receivedAt: NOW,
  windows: [{ key: 'five_hour', used: five.used, resetsAt: five.resetsAt }, { key: 'seven_day', used: week.used, resetsAt: week.resetsAt }] })
const ROOMY = u(w(10, 3 * H), w(50, 5 * DAY))
const OUT = u(w(100, 2 * H), w(OUT_AT, 3 * DAY))
const LOW = new Set(['L'])

// A regular account A is the active one and really out; B and L are the candidates.
const base = {
  enabled: true, active: 'A', saved: ['A', 'B', 'L'], limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: false, now: NOW,
  activeUsage: u(w(OUT_AT, 2 * H), w(40, 4 * DAY)), lowPriority: LOW,
}
const withUsage = (entries, extra = {}) => ({ ...base, usage: new Map(entries), ...extra })
// The low-priority account L is the active one.
const onL = (readingL, others, extra = {}) => ({ ...base, active: 'L', saved: ['L', ...others.map(([id]) => id)], activeUsage: readingL,
  usage: new Map([['L', readingL], ...others]), ...extra })

test('constants: promise 10, really out at 87 (3-point gap to the 90 line)', () => {
  assert.equal(LOW_PRIORITY_KEEP, 10)
  assert.equal(LOW_PRIORITY_STOP_AT, 87)
  assert.equal(LOW_PRIORITY_STOP_AT, 100 - LOW_PRIORITY_KEEP - 3)
})

test('withReserve: counts the reserve as used, idempotent, leaves null / error / none alone, never mutates', () => {
  const r = withReserve(u(w(50), w(20)))
  const shift = OUT_AT - LOW_PRIORITY_STOP_AT // the stop line reads as really out
  assert.ok(shift >= LOW_PRIORITY_KEEP)
  assert.equal(r.fiveHour.used, 50 + shift)
  assert.equal(r.weekly.used, 20 + shift)
  assert.equal(r.weekly.resetsAt, NOW + H, 'the reset time is untouched')
  assert.deepEqual(withReserve(r), r, 'idempotent: twice is once')
  // A 5-hour window with no limit stays none; only the weekly one moves.
  const none = { fiveHour: { none: true, used: 0, resetsAt: null }, weekly: w(30) }
  assert.deepEqual(withReserve(none).fiveHour, none.fiveHour)
  assert.equal(withReserve(none).weekly.used, 30 + shift)
  // Errors, null readings and missing windows pass through.
  const err = { error: 'rate limited', fiveHour: null, weekly: null }
  assert.deepEqual(withReserve(err), err)
  assert.equal(withReserve(null), null)
  assert.equal(withReserve(undefined), undefined)
  assert.equal(withReserve({ fiveHour: null, weekly: w(10) }).fiveHour, null)
  // The input is never mutated (frozen deep: a write would throw).
  const frozen = Object.freeze({ fiveHour: Object.freeze(w(50)), weekly: Object.freeze(w(20)) })
  assert.doesNotThrow(() => withReserve(frozen))
  assert.equal(frozen.fiveHour.used, 50)
  assert.equal(frozen.weekly.used, 20)
})

test('active low-priority account at 87 % in either window is really out: switches to a personal account with room', () => {
  for (const reading of [u(w(LOW_PRIORITY_STOP_AT, 2 * H), w(30, 4 * DAY)), u(w(20, 2 * H), w(LOW_PRIORITY_STOP_AT, 4 * DAY)), u(w(88, 2 * H), w(90, 4 * DAY))]) {
    const d = decide(onL(reading, [['B', ROOMY]]))
    assert.deepEqual([d.action, d.to], ['switch', 'B'], JSON.stringify(reading))
  }
})

test('the same readings on a regular account behave as before: stays at 87-94 %, no switch', () => {
  for (const reading of [u(w(87, 2 * H), w(30, 4 * DAY)), u(w(20, 2 * H), w(87, 4 * DAY)), u(w(88, 2 * H), w(90, 4 * DAY))]) {
    const d = decide({ ...onL(reading, [['B', ROOMY]]), lowPriority: new Set() })
    assert.deepEqual([d.action, d.why], ['none', 'not out'], JSON.stringify(reading))
  }
})

test('a manual pick and the cooldown do not hold an active low-priority account past 87 %', () => {
  const reading = u(w(20, 2 * H), w(88, 4 * DAY))
  const manual = decide(onL(reading, [['B', ROOMY]], { manual: true }))
  assert.deepEqual([manual.action, manual.to], ['switch', 'B'], 'manual')
  const cooling = decide(onL(reading, [['B', ROOMY]], { lastAutoAt: NOW - MIN }))
  assert.ok(NOW - (NOW - MIN) < COOLDOWN_MS)
  assert.deepEqual([cooling.action, cooling.to], ['switch', 'B'], 'cooldown')
  // A regular account at 88 % on a manual pick or in the cooldown still stays.
  const regular = { ...onL(reading, [['B', ROOMY]]), lowPriority: new Set() }
  assert.equal(decide({ ...regular, manual: true }).action, 'none')
  assert.equal(decide({ ...regular, lastAutoAt: NOW - MIN }).action, 'none')
})

test('at 80 % with nowhere else to go the low-priority account stays', () => {
  for (const reading of [u(w(80, 2 * H), w(30, 4 * DAY)), u(w(20, 2 * H), w(80, 4 * DAY))]) {
    const d = decide(onL(reading, [['B', OUT]]))
    assert.deepEqual([d.action, d.why], ['none', 'not out'], JSON.stringify(reading))
  }
  // Just under the line: the soft "switch early" zone, so it looks for a target, finds none and stays.
  assert.equal(decide(onL(u(w(86, 2 * H), w(86, 4 * DAY)), [['B', OUT]])).action, 'none')
})

test('nowhere to go past 87 %: action none with NO_TARGET_WHY, never "not out"', () => {
  for (const reading of [u(w(88, 2 * H), w(30, 4 * DAY)), u(w(20, 2 * H), w(88, 4 * DAY))]) {
    for (const extra of [{}, { manual: true }, { lastAutoAt: NOW - MIN }]) {
      const d = decide(onL(reading, [['B', OUT]], extra))
      assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY], JSON.stringify({ reading, extra }))
    }
  }
})

test('a low-priority target with no room beyond the reserve is never picked, fallback included', () => {
  // Every regular account is out; L is the only candidate. Raw room is 12 %: fine for a regular account, none for L.
  for (const bad of [u(w(0, 4 * H), w(88, 6 * DAY)), u(w(88, 4 * H), w(10, 6 * DAY))]) {
    const d = decide(withUsage([['B', OUT], ['L', bad]]))
    assert.deepEqual([d.action, d.why], ['none', NO_TARGET_WHY], JSON.stringify(bad))
    // Control: the same reading on a regular account is still taken as a fallback, as before.
    const reg = decide(withUsage([['B', OUT], ['L', bad]], { lowPriority: new Set() }))
    assert.deepEqual([reg.action, reg.to, reg.fallback], ['switch', 'L', true], 'regular control')
  }
  // With a roomy regular account around, the full L is not chosen either.
  assert.equal(decide(withUsage([['B', ROOMY], ['L', u(w(0, 4 * H), w(88, 6 * DAY))]])).to, 'B')
})

test('a low-priority target with room beyond the reserve is still usable (weekly 70 %)', () => {
  const d = decide(withUsage([['B', OUT], ['L', u(w(0, 4 * H), w(70, 7 * DAY - MIN))]]))
  assert.deepEqual([d.action, d.to], ['switch', 'L'])
  // A fallback with some room beyond the reserve (weekly 85 %: 5 % left after it) is still taken.
  const fb = decide(withUsage([['B', OUT], ['L', u(w(0, 4 * H), w(85, 6 * DAY))]]))
  assert.deepEqual([fb.action, fb.to, fb.fallback], ['switch', 'L', true])
})

test('use-it-or-lose-it draining never takes a low-priority account past the reserve', () => {
  // Weekly 75 % with the reset in 6 h: raw room 25 > 6 h * 2.5 %/h, so a regular account must be drained ...
  const near = u(w(0, 4 * H), w(75, 6 * H))
  assert.equal(mustDrain(near, NOW), true)
  assert.equal(decide(withUsage([['B', u(w(10, 3 * H), w(50, 5 * DAY))], ['L', near]], { lowPriority: new Set() })).to, 'L', 'regular control: drained first')
  // ... but L keeps 10 %: 15 % left after it is below target room and under the drain line. B wins.
  assert.equal(mustDrain(withReserve(near), NOW), false)
  const d = decide(withUsage([['B', u(w(10, 3 * H), w(50, 5 * DAY))], ['L', near]]))
  assert.deepEqual([d.action, d.to], ['switch', 'B'])
})

test('the company seat stays the last resort: usable seat chosen when regular accounts are out and L sits at its reserve', () => {
  const co = cu(w(0, 4 * H), w(10, 6 * DAY))
  const d = decide(withUsage([['B', OUT], ['L', u(w(0, 4 * H), w(88, 6 * DAY))], ['C', co]], { saved: ['A', 'B', 'L', 'C'], company: new Set(['C']) }))
  assert.deepEqual([d.action, d.to, d.lastResort, d.note], ['switch', 'C', true, LAST_RESORT_NOTE])
})

test('company ids never get the reserve, even when also in lowPriority', () => {
  // 85 % weekly: usable for a seat (under 90 %, 15 % room). With the reserve it would read 95 % and be blocked.
  const co = cu(w(0, 4 * H), w(85, 6 * DAY))
  const entries = [['B', OUT], ['L', OUT], ['C', co]]
  const plain = decide(withUsage(entries, { saved: ['A', 'B', 'L', 'C'], company: new Set(['C']) }))
  assert.deepEqual([plain.action, plain.to], ['switch', 'C'], 'control')
  const both = decide(withUsage(entries, { saved: ['A', 'B', 'L', 'C'], company: new Set(['C']), lowPriority: new Set(['L', 'C']) }))
  assert.deepEqual([both.action, both.to, both.lastResort], ['switch', 'C', true])
})

test('company seat active and also in lowPriority: the 87 % stop does not apply to it', () => {
  // On a usable seat at 88 % weekly the company rule (90 %) governs; lowPriority must not move it off earlier.
  const seat = cu(w(10, 2 * H), w(88, 4 * DAY))
  const d = decide({ ...base, active: 'C', saved: ['C', 'B'], activeUsage: seat, usage: new Map([['C', seat], ['B', OUT]]), company: new Set(['C']), lowPriority: new Set(['C']) })
  assert.notEqual(d.why, 'weekly')
  assert.notEqual(d.action === 'switch' && d.to !== 'B' ? d.to : null, 'C')
  assert.equal(d.action, 'none')
})

test('blockedUntil: an account held at its reserve frees at the reset of the window over the line, not now', () => {
  const args = (readingL) => ({ active: 'A', activeUsage: u(w(100, 9 * H), w(100, 3 * DAY)), saved: ['A', 'L'], usage: new Map([['L', readingL]]), now: NOW, lowPriority: LOW })
  // Weekly over the line (88 %): free at the weekly reset.
  assert.equal(blockedUntil(args(u(w(0, 4 * H), w(88, 2 * DAY)))), NOW + 2 * DAY)
  // 5-hour over the line (88 %): free at the 5-hour reset.
  assert.equal(blockedUntil(args(u(w(88, 3 * H), w(10, 2 * DAY)))), NOW + 3 * H)
  // Both over: it needs both resets.
  assert.equal(blockedUntil(args(u(w(88, 3 * H), w(88, 2 * DAY)))), NOW + 2 * DAY)
  // Control: a regular account with the same reading can run now, so only A has a reset to name, and A needs both of its windows.
  assert.equal(blockedUntil({ ...args(u(w(0, 4 * H), w(88, 2 * DAY))), lowPriority: new Set() }), NOW + 3 * DAY)
})

// ---- the sampler, with a fake account and clock ----
function rig({ active, reading, usage, list }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-auto-reserve-'))
  const env = { active, reading, usage, changeAt: NOW - 3 * H }
  fs.writeFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ at: NOW - 3 * H, action: 'switch', auto: true, to: active, restored: false }) + '\n')
  const calls = []
  const rows = (m) => ({ accounts: [...m].map(([id, x]) => ({ id, ...x })) })
  const account = {
    profile: async () => 'acct',
    lastChangeAt: async () => env.changeAt,
    isBusy: () => false,
    async switchTo(body) { calls.push(body); env.active = body.to; env.changeAt = NOW; return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => ({ id: env.active, saved: true, ...env.reading }),
      load: async () => list,
      list: async () => ({ active: env.active }),
      usage: async () => rows(env.usage),
      cachedUsage: () => env.usage,
    },
  }
  const sampler = createSampler({ dataDir, account, network: null, agents: async () => [], now: () => NOW })
  return { sampler, calls, done: () => fs.rmSync(dataDir, { recursive: true, force: true }) }
}
const LIST = [{ id: 'A', label: 'a', orgKind: 'personal' }, { id: 'B', label: 'b', orgKind: 'personal' }, { id: 'L', label: 'l', orgKind: 'personal', lowPriority: true }]

test('sampler: active low-priority account at 88 %, no other account usable: blocked is reported and the usage pause starts', async () => {
  const r = rig({ active: 'L', reading: u(w(10, 2 * H), w(88, 4 * DAY)), list: LIST, usage: new Map([['A', OUT], ['B', OUT]]) })
  try {
    const d = await r.sampler.tick()
    assert.equal(d.action, 'none')
    assert.ok(d.blocked, 'the signal usage-pause and the handoff act on')
    assert.equal(r.calls.length, 0, 'nowhere to switch to')
    const info = await r.sampler.info()
    assert.ok(info.blocked)
    assert.equal(shouldPause({ blocked: info.blocked, now: NOW }), true)
  } finally { r.done() }
})

test('sampler: active low-priority account at 88 % with a roomy personal account: switches off it', async () => {
  const r = rig({ active: 'L', reading: u(w(10, 2 * H), w(88, 4 * DAY)), list: LIST, usage: new Map([['A', OUT], ['B', ROOMY]]) })
  try {
    const d = await r.sampler.tick()
    assert.deepEqual([d.action, d.to], ['switch', 'B'])
    assert.equal(r.calls[0].to, 'B')
  } finally { r.done() }
})
