/**
 * The per-account weekly reserve: `weeklyReserve` R (1..90 %) on a saved account is kept for the user, so automatic
 * switching counts the weekly window as out at 100 - R - 3 % really used. PATCH validation, publicOf, and the pure
 * decide() / withReserve() / reservesOf(), including the mix with low priority and company seats.
 * No real ~/.claude, Keychain or network. Run: node --test --test-concurrency=1 test/weekly-reserve.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccounts } from '../server/accounts.mjs'
import { decide, hardOut, withReserve, reservesOf, parkTarget, blockedUntil, OUT_AT, LOW_PRIORITY_STOP_AT } from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000
const H = 3600e3
const DAY = 24 * H
const w = (used, resetsIn = H) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week) => ({ fiveHour: five, weekly: week })
const cu = (five, week) => ({ ...u(five, week), extraUsage: { enabled: false }, receivedAt: NOW,
  windows: [{ key: 'five_hour', used: five.used, resetsAt: five.resetsAt }, { key: 'seven_day', used: week.used, resetsAt: week.resetsAt }] })
const ROOMY = u(w(10, 3 * H), w(30, 5 * DAY))
const R20 = new Map([['R', 20]])
const stopAt = (r) => 100 - r - 3

// ---- PATCH /api/accounts/<id> and publicOf (the registry directly, no server) ----
const ID = 'aaaaaaaa-1111-4111-8111-111111111111'
async function registry() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-weekly-reserve-'))
  const home = path.join(root, 'claude')
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(root, 'accounts.json'), JSON.stringify([{ id: ID, label: 'Work', email: 'a@example.com', subscriptionType: 'max', orgKind: 'personal', addedAt: 1, provider: 'claude' }]))
  process.env.AGENTVILLE_CLAUDE_HOME = home
  const acc = createAccounts({ dataDir: root, claudeHome: () => home, exclusive: (fn) => fn(), poolState: async () => ({ active: false }), store: { read: async () => null } })
  return { acc, root, entry: async () => (await acc.load()).find((a) => a.id === ID) }
}

test('PATCH weeklyReserve: 0 clears; 1, 50 and 90 are set; anything else is 400', async () => {
  const t = await registry()
  try {
    for (const v of [1, 50, 90]) {
      const r = await t.acc.rename(ID, { weeklyReserve: v })
      assert.equal(r.account.weeklyReserve, v, 'publicOf exposes it')
      assert.equal((await t.entry()).weeklyReserve, v, 'stored on the entry')
    }
    const cleared = await t.acc.rename(ID, { weeklyReserve: 0 })
    assert.equal(cleared.account.weeklyReserve, 0)
    assert.ok(!('weeklyReserve' in (await t.entry())), '0 deletes the field')
    for (const bad of [-1, 91, 2.5, '20', null, true, NaN]) {
      await assert.rejects(t.acc.rename(ID, { weeklyReserve: bad }), (e) => e.status === 400 && /weeklyReserve must be a whole number from 0 to 90/.test(e.message), String(bad))
    }
    await assert.rejects(t.acc.rename(ID, {}), (e) => e.status === 400 && /weeklyReserve/.test(e.message), 'the nothing-to-change message names it')
  } finally { fs.rmSync(t.root, { recursive: true, force: true }) }
})

test('PATCH weeklyReserve combines with the other fields; a bad value changes nothing', async () => {
  const t = await registry()
  try {
    const r = await t.acc.rename(ID, { label: 'Side', lowPriority: true, weeklyReserve: 20 })
    assert.deepEqual([r.account.label, r.account.lowPriority, r.account.weeklyReserve], ['Side', true, 20])
    await assert.rejects(t.acc.rename(ID, { label: 'Other', weeklyReserve: 95 }), (e) => e.status === 400)
    const e = await t.entry()
    assert.deepEqual([e.label, e.weeklyReserve], ['Side', 20], 'nothing half-applied')
    assert.equal(reservesOf([e, { id: 'x' }, { id: 'y', weeklyReserve: 0 }]).get(ID), 20)
    assert.equal(reservesOf([e, { id: 'x' }]).size, 1)
  } finally { fs.rmSync(t.root, { recursive: true, force: true }) }
})

// ---- the reserve in the decisions ----
const base = { enabled: true, active: 'A', saved: ['A', 'R', 'B'], limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: false, now: NOW,
  activeUsage: u(w(99, 2 * H), w(40, 4 * DAY)) }
const withUsage = (entries, extra = {}) => ({ ...base, usage: new Map(entries), ...extra })

test('R=20: really out at 77 weekly (stopAt 77), usable at 70', () => {
  assert.equal(stopAt(20), 77)
  assert.equal(withReserve(u(w(0), w(77)), 20, false).weekly.used, OUT_AT)
  assert.equal(withReserve(u(w(0), w(77)), 20, false).weekly.real, 77)
  assert.equal(hardOut(withReserve(u(w(0), w(77)), 20, false), false), 'weekly')
  assert.equal(hardOut(withReserve(u(w(0), w(76)), 20, false), false), '', 'still usable just under it')
  assert.equal(hardOut(withReserve(u(w(0), w(70)), 20, false), false), '')
  assert.equal(withReserve(u(w(40), w(70)), 20, false).fiveHour.used, 40, 'the 5-hour window is never shifted')
  assert.equal(withReserve(u(w(40), w(100)), 20, false).weekly.used, 100, 'capped at 100')
})

test('ranking: R is a target at 70 weekly, not once past stopAt (the other account is taken instead)', () => {
  const at70 = decide(withUsage([['R', u(w(10, 3 * H), w(70, 5 * DAY))]], { saved: ['A', 'R'], reserves: R20 }))
  assert.equal(at70.to, 'R', 'at 70 it is still a target (B is out)')
  assert.equal(decide(withUsage([['R', u(w(10, 3 * H), w(70, 5 * DAY))], ['B', u(w(10, 3 * H), w(80, 5 * DAY))]], { reserves: R20 })).to, 'B', 'ranked with the reserve counted as used: 70 reads as 92, so B at 80 is ahead')
  const at78 = decide(withUsage([['R', u(w(10, 3 * H), w(78, 5 * DAY))], ['B', u(w(10, 3 * H), w(75, 5 * DAY))]], { reserves: R20 }))
  assert.equal(at78.to, 'B', 'R at 78 is past 77: not picked')
  assert.equal(decide(withUsage([['R', u(w(10, 3 * H), w(78, 5 * DAY))], ['B', u(w(10, 3 * H), w(75, 5 * DAY))]])).to, 'B', 'control without a reserve: B has more weekly use; R at 78 vs B at 75 -> B')
  const only = decide(withUsage([['R', u(w(10, 3 * H), w(78, 5 * DAY))]], { reserves: R20 }))
  assert.notEqual(only.to, 'R', 'with nowhere else to go R is not used either')
  assert.equal(parkTarget({ active: 'A', saved: ['A', 'R', 'B'], usage: new Map([['R', u(w(10, 3 * H), w(78, 5 * DAY))], ['B', u(w(10, 3 * H), w(99, 9 * DAY))]]), reserves: R20, now: NOW }), 'R', 'park target ranks by free time: R is out until its reset in 5 days, B in 9')
})

test('the active account with R=20 at weekly 78 switches away when another account has room', () => {
  const act = u(w(10, 3 * H), w(78, 5 * DAY))
  const d = decide({ ...base, active: 'R', saved: ['R', 'B'], activeUsage: act, usage: new Map([['R', act], ['B', ROOMY]]), reserves: R20, lastAutoAt: 0 })
  assert.equal(d.action, 'switch')
  assert.equal(d.to, 'B')
  assert.equal(d.why, 'weekly')
  const without = decide({ ...base, active: 'R', saved: ['R', 'B'], activeUsage: act, usage: new Map([['R', act], ['B', ROOMY]]) })
  assert.equal(without.action, 'none', 'control: without a reserve 78 % is nowhere near out')
  const at70 = u(w(10, 3 * H), w(70, 5 * DAY))
  assert.equal(decide({ ...base, active: 'R', saved: ['R', 'B'], activeUsage: at70, usage: new Map([['R', at70], ['B', ROOMY]]), reserves: R20 }).action, 'none', 'at 70 it stays')
})

test('with nowhere else to go, the fleet is blocked instead of using the reserve', () => {
  const act = u(w(10, 3 * H), w(80, 2 * DAY))
  const args = { active: 'R', activeUsage: act, saved: ['R'], usage: new Map([['R', act]]), now: NOW, reserves: R20 }
  assert.equal(blockedUntil(args), NOW + 2 * DAY)
  assert.equal(blockedUntil({ ...args, reserves: new Map() }), null, 'control: no reserve, room left, nothing to wait for')
})

test('combined with low priority the weekly shift is the larger of the two, never the sum', () => {
  const lowShift = OUT_AT - LOW_PRIORITY_STOP_AT // 12
  assert.equal(withReserve(u(w(50), w(10)), 5, true).weekly.used, 10 + lowShift, 'R=5: its shift 7 is smaller than 12')
  assert.equal(withReserve(u(w(50), w(10)), 20, true).weekly.used, 10 + 22, 'R=20: its shift 22 is larger')
  assert.equal(withReserve(u(w(50), w(10)), 5, true).fiveHour.used, 50 + lowShift, 'the low-priority 5-hour shift stays')
  assert.equal(withReserve(u(w(50), w(10)), 20, true).fiveHour.used, 50 + lowShift, 'R never changes the 5-hour shift')
  assert.deepEqual(withReserve(u(w(50), w(10))), withReserve(u(w(50), w(10)), 0, true), 'the old one-argument call is unchanged')
  // In decide: low priority plus R=20 stops at 77, not at 87 and not earlier than 77.
  const both = (week) => decide({ ...base, active: 'R', saved: ['R', 'B'], activeUsage: u(w(10, 3 * H), w(week, 5 * DAY)), usage: new Map([['R', u(w(10, 3 * H), w(week, 5 * DAY))], ['B', ROOMY]]), reserves: R20, lowPriority: new Set(['R']) })
  assert.equal(both(78).action, 'switch')
  assert.equal(both(70).action, 'none')
})

test('a company seat respects R (it skips the low-priority reserve but not this one)', () => {
  // Active seat at 78 with R=20 (a personal account has room, so a seat is left anyway; the reading is what matters here).
  assert.equal(decide({ ...base, active: 'C', saved: ['C', 'B'], activeUsage: cu(w(10, 3 * H), w(78, 5 * DAY)), usage: new Map([['C', cu(w(10, 3 * H), w(78, 5 * DAY))], ['B', ROOMY]]), company: new Set(['C']), reserves: new Map([['C', 20]]), activeCompany: true }).action, 'switch', 'seat at 78 with R=20: off it')
  // As a candidate: a usable seat (last resort) past stopAt is not taken when everything else is out.
  const out = u(w(100, 2 * H), w(OUT_AT, 3 * DAY))
  const pick = (reserves) => decide({ ...base, active: 'A', saved: ['A', 'C'], usage: new Map([['C', cu(w(10, 3 * H), w(78, 5 * DAY))]]), company: new Set(['C']), reserves, activeUsage: out })
  assert.equal(pick(new Map()).to, 'C', 'control: the usable seat is taken')
  assert.notEqual(pick(new Map([['C', 20]])).to, 'C', 'with R=20 at 78 it is not')
  assert.equal(withReserve(u(w(50), w(10)), 20, false).fiveHour.used, 50, 'low=false: no 5-hour shift for a seat')
})

test('idempotent: withReserve twice gives the same result, and a window is never shifted again', () => {
  for (const [r, low] of [[0, true], [20, false], [20, true], [5, true], [90, false]]) {
    const once = withReserve(u(w(30), w(40)), r, low)
    assert.deepEqual(withReserve(once, r, low), once)
  }
  // The same through decide(): readings already shifted by a caller are not shifted again.
  const pre = withReserve(u(w(10, 3 * H), w(70, 5 * DAY)), 20, false)
  const d = decide(withUsage([['R', pre]], { saved: ['A', 'R'], reserves: R20 }))
  assert.equal(d.to, 'R')
  assert.equal(withReserve(null, 20), null)
  const err = { error: 'x' }
  assert.equal(withReserve(err, 20), err)
})

test('a manual pick is not blocked: the account switch does not consult the reserve, and decide leaves a manual pick with room alone', () => {
  // The reserve lives only in the automatic decision: choosing an account by hand is the registry's switch, which
  // never reads `weeklyReserve`. On the engine side a hand pick under its stop stays put even with a reserve set.
  const act = u(w(10, 3 * H), w(70, 5 * DAY))
  const d = decide({ ...base, active: 'R', saved: ['R', 'B'], activeUsage: act, usage: new Map([['R', act], ['B', ROOMY]]), reserves: R20, manual: true })
  assert.equal(d.action, 'none')
  for (const f of ['provider-switch.mjs', 'serve.mjs']) {
    assert.ok(!/weeklyReserve|reservesOf/.test(fs.readFileSync(new URL(`../server/${f}`, import.meta.url), 'utf8')), `${f}: the manual switch never reads the reserve`)
  }
})
