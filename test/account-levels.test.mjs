/**
 * The right account, in time: what the fleet knew of an account when it left it (account-levels.mjs), and what the sampler
 * makes of that, with a fake account, clock and agents. The decision itself is in autoswitch-fallback and autoswitch.test.mjs.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atLeast, noteLevel, ownRefusal, sameLevel } from '../server/account-levels.mjs'
import { COOLDOWN_MS, createSampler, decide, NO_TARGET_WHY, WALL_MS } from '../server/autoswitch.mjs'

const NOW = 1_800_000_000_000, MIN = 60e3, H = 3600e3, DAY = 24 * H
const w = (used, resetsIn) => ({ used, resetsAt: NOW + resetsIn })
const u = (five, week, { fiveIn = 3 * H, weekIn = 5 * DAY, ...o } = {}) => ({ fiveHour: w(five, fiveIn), weekly: w(week, weekIn), ...o })
const usedOf = (x) => [x.fiveHour?.used, x.weekly?.used]

test('noteLevel: the usage as known now; full only by a refusal that names that window\'s own reset, after the reading', () => {
  const read = NOW - 6 * MIN, l = noteLevel(null, { usage: u(64, 30), read, now: NOW })
  assert.deepEqual(l, { at: NOW, fiveHour: { ...w(64, 3 * H), at: read }, weekly: { ...w(30, 5 * DAY), at: read } })
  const full = (refusals) => usedOf(noteLevel(l, { usage: u(64, 30), read, refusals, now: NOW }))
  assert.deepEqual(full([{ at: NOW - MIN, resetsAt: NOW + 3 * H + 20e3 }]), [100, 30])
  assert.deepEqual(full([{ at: NOW - MIN, resetsAt: NOW + 5 * DAY }]), [64, 100])
  assert.deepEqual(full([{ at: NOW - MIN, resetsAt: null }]), [64, 30], 'no word of a reset')
  assert.deepEqual(full([{ at: NOW - MIN, resetsAt: NOW + 2 * H }]), [64, 30], "another account's")
  assert.deepEqual(full([{ at: read - 1, resetsAt: NOW + 3 * H }]), [64, 30], 'the reading is newer')
  // The window has reset since the reading: nobody knows the next reset but the refusal.
  const next = (r) => noteLevel(null, { usage: { fiveHour: { used: 0, resetsAt: null }, weekly: w(30, 5 * DAY) }, read, refusals: [{ at: NOW - MIN, resetsAt: NOW + 4 * H, window: 'fiveHour', ...r }], now: NOW })
  assert.deepEqual(next().fiveHour, { ...w(100, 4 * H), at: NOW - MIN }); assert.equal(next().weekly.used, 30)
  for (const r of [{ window: null }, { window: 'weekly' }, { resetsAt: null }, { resetsAt: NOW - 1 }, { at: read - 1 }]) assert.deepEqual(usedOf(next(r)), [0, 30], JSON.stringify(r))
})

test('noteLevel: what is known is kept while nothing newer is, and a newer reading wins, also a lower one', () => {
  const read = NOW - 6 * MIN, hit = { at: NOW - MIN, resetsAt: NOW + 3 * H }
  const l = noteLevel(null, { usage: u(64, 30), read, refusals: [hit], now: NOW })
  assert.deepEqual(usedOf(noteLevel(l, { usage: u(66, 30), read, now: NOW + MIN })), [100, 30], 'the same old reading, moved on')
  assert.deepEqual(usedOf(noteLevel(l, { now: NOW + MIN })), [100, 30], 'unreadable')
  assert.deepEqual(usedOf(noteLevel(l, { usage: u(2, 30), read: NOW, now: NOW + MIN })), [2, 30], 'reset by the user')
  const later = noteLevel(l, { now: NOW + 4 * H })
  assert.deepEqual([later.fiveHour, later.weekly.used], [null, 30], 'its 5-hour window has ended')
  assert.deepEqual(noteLevel(null, { usage: { fiveHour: { used: 0, resetsAt: null, none: true }, weekly: w(30, DAY) }, read, now: NOW }).fiveHour, { used: 0, resetsAt: null, at: read })
})

test('atLeast: an older reading counts as no less, until the window resets', () => {
  const l = noteLevel(null, { usage: u(88, 40), read: NOW - 10 * MIN, now: NOW }), at = NOW + 20 * MIN
  const old = u(52, 38, { receivedAt: NOW - 10 * MIN })
  assert.deepEqual(usedOf(atLeast(old, l, at)), [88, 40])
  assert.deepEqual(usedOf(atLeast({ ...old, receivedAt: NOW }, l, at)), [52, 38], 'newer')
  assert.deepEqual(usedOf(atLeast({ ...old, receivedAt: undefined, checkedAt: NOW - 11 * MIN }, l, at)), [88, 40])
  assert.deepEqual(usedOf(atLeast({ ...old, receivedAt: undefined }, l, at)), [52, 38], 'nobody knows how old')
  assert.deepEqual(usedOf(atLeast(u(95, 38, { receivedAt: NOW - 10 * MIN }), l, at)), [95, 40], 'never less than the reading')
  assert.deepEqual(usedOf(atLeast(old, l, NOW + 3 * H)), [52, 40], 'the 5-hour window has reset')
  // The reading is from the window before (its reset has passed, so it counts as unused); the fleet used the next one.
  const next = noteLevel(null, { usage: u(70, 40, { fiveIn: 4 * H }), read: NOW, now: NOW })
  assert.deepEqual(atLeast({ fiveHour: { used: 0, resetsAt: null }, weekly: w(38, 5 * DAY), receivedAt: NOW - 2 * H }, next, at).fiveHour, w(70, 4 * H))
  // Its reset isn't known: as long as such a window lasts.
  const some = noteLevel(null, { usage: { fiveHour: { used: 70, resetsAt: null }, weekly: w(40, DAY) }, read: NOW, now: NOW })
  const none = { fiveHour: { used: 0, resetsAt: null }, weekly: w(38, DAY), receivedAt: NOW - H }
  assert.deepEqual([atLeast(none, some, NOW + 4 * H).fiveHour.used, atLeast(none, some, NOW + 5 * H).fiveHour.used], [70, 0])
  const error = { error: 'x', fiveHour: null, weekly: null }
  assert.equal(atLeast(error, l, at), error); assert.equal(atLeast(old, undefined, at), old)
})

test('ownRefusal: only this account has the reset it names, and those before it are known', () => {
  const mine = u(50, 20), other = u(90, 60, { fiveIn: 1 * H, weekIn: 2 * DAY })
  assert.equal(ownRefusal(NOW + 3 * H, mine, [other]), true)
  assert.equal(ownRefusal(NOW + 5 * DAY, mine, [other]), true, 'the week')
  assert.equal(ownRefusal(NOW + 1 * H, mine, [other]), false, "the other one's")
  assert.equal(ownRefusal(null, mine, [other]), false)
  assert.equal(ownRefusal(NOW + 3 * H, mine, [u(90, 60, { weekIn: 2 * DAY })]), false, 'both reset then')
  assert.equal(ownRefusal(NOW + 3 * H, mine, []), false, 'nobody knows what was before')
  for (const x of [undefined, { fiveHour: null, weekly: w(60, DAY) }, { fiveHour: { used: 90, resetsAt: null }, weekly: w(60, DAY) }]) assert.equal(ownRefusal(NOW + 3 * H, mine, [other, x]), false, JSON.stringify(x))
  assert.equal(ownRefusal(NOW + 3 * H, mine, [{ fiveHour: { used: 0, resetsAt: null }, weekly: w(60, DAY) }]), true, 'an unused window has none')
  assert.equal(ownRefusal(NOW + 3 * H, undefined, [other]), false)
})

test('sameLevel: small steps are not worth a write', () => {
  const l = (five, o) => noteLevel(null, { usage: u(five, 30, o), read: NOW, now: NOW })
  assert.equal(sameLevel(l(61), l(64)), true); assert.equal(sameLevel(l(64), l(65)), false)
  assert.equal(sameLevel(l(61), l(61, { fiveIn: 3 * H + 1 })), true); assert.equal(sameLevel(l(61), l(61, { fiveIn: 4 * H })), false)
  assert.equal(sameLevel(undefined, l(61)), false)
})

/**
 * Accounts with a `real` use and a last `read` one. `held`: ids whose readings Anthropic refuses: they stay as old as they are.
 * An agent refused on account `id` names that account's own reset, unless told otherwise.
 */
function rig(t, { usage, active = 'A', meta = {}, pool = false, network = null, enabled = true, log = [] }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-levels-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const line = (o) => fs.appendFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ action: 'switch', restored: false, ...o }) + '\n')
  for (const l of log) line(l)
  line({ at: NOW - 3 * H, auto: true, account: active })
  fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify({ enabled }))
  const s = { t: NOW, active, real: usage, last: {}, held: new Set(), changeAt: NOW - 3 * H, went: [], told: [], agents: ['a', 'b'].map((id) => ({ id, live: true, bucket: 'building', role: 'lead', limitStopAt: 0, limitText: '', refusals: [], refusedReset: null, liveSince: NOW - DAY })), dataDir }
  const read = (id) => { if (!s.held.has(id) || !s.last[id]) s.last[id] = { ...structuredClone(s.real[id]), receivedAt: s.t }; else Object.assign(s.last[id], { stale: true, asOf: s.last[id].receivedAt }); return { id, ...s.last[id] } }
  const move = (to, auto) => { s.active = to; s.changeAt = s.t; line({ at: s.t, auto, ...(to === 'pool' ? { to: 'pool' } : { account: to }) }) }
  const account = {
    profile: async () => (s.active === 'pool' ? 'pool' : 'acct'), lastChangeAt: async () => s.changeAt, isBusy: () => false, poolAvailable: () => pool,
    async switchTo({ to }) { s.went.push(to); if (s.fail) throw Object.assign(new Error('Switch failed'), { status: 500 }); s.t += 5e3; move(to, true); return { restored: false, results: [] } },
    accounts: {
      activeUsage: async () => ({ saved: true, ...read(s.active) }), load: async () => Object.keys(usage).map((id) => ({ id, label: `acct ${id}`, orgKind: 'personal', ...meta[id] })), list: async () => ({ active: s.active }),
      cachedUsage: () => new Map(Object.entries(s.last)), usage: async (o) => ({ accounts: Object.keys(s.real).map((id) => (o?.fresh || !s.last[id] || s.t - s.last[id].receivedAt >= 5 * MIN ? read(id) : { id, ...s.last[id] })) }),
    },
  }
  s.sampler = createSampler({ dataDir, account, network, agents: async () => s.agents, nudge: async (ids) => { s.told.push(...ids); s.onTell?.(ids); return ids }, now: () => s.t, sleep: async () => {} })
  s.tick = async (ms = MIN) => { const d = await s.sampler.tick(); s.t += ms; return d }
  s.byHand = (id) => move(id, undefined)
  s.undo = (id) => { s.active = id; s.changeAt = s.t; line({ at: s.t, action: 'undo', profile: 'personal' }) }
  s.refuse = (resetsAt, at = s.t - 1e3, who = s.agents) => { for (const a of who) Object.assign(a, { bucket: 'waiting', limitStopAt: at, limitText: "You've hit your session limit", refusals: [at], refusedReset: resetsAt }) }
  s.goOn = () => { for (const a of s.agents) Object.assign(a, { bucket: 'building', limitStopAt: 0, limitText: '', refusals: [], refusedReset: null, replyAt: s.t - 1e3 }) }
  s.state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'autoswitch.json'), 'utf8'))
  return s
}
const other = (five, week) => u(five, week, { fiveIn: 2 * H, weekIn: 4 * DAY }), third = (five, week) => u(five, week, { fiveIn: 4 * H, weekIn: 6 * DAY })

test('not back to an account the fleet has used up since its last reading: left by a switch, by hand, for the pool', async (t) => {
  for (const how of ['auto', 'by hand', 'pool']) {
    const s = rig(t, { usage: { A: u(40, 20), B: other(10, 50), C: third(10, 60) }, pool: true })
    await s.tick()
    s.held.add('A'); s.real.A = u(100, 24)
    s.t += 3 * MIN; s.refuse(NOW + 3 * H)
    if (how === 'pool') { s.real.B = other(100, 50); s.real.C = third(100, 60) }
    if (how === 'by hand') { await s.sampler.setEnabled(false); await s.tick(); s.byHand('B'); await s.sampler.setEnabled(true) } else await s.tick()
    assert.equal(s.active, how === 'pool' ? 'pool' : 'B', how)
    s.goOn()
    await s.tick(); await s.tick()
    assert.deepEqual([s.last.A.fiveHour.used, s.state().levels.A.fiveHour.used], [40, 100], 'the reading is still the old one')
    const went = s.went.length
    if (how === 'pool') { for (let i = 0; i < 30; i++) await s.tick(); assert.deepEqual([s.active, s.went.length], ['pool', went], 'stays on the pool') } else {
      s.real.B = other(99, 55); s.t += 20 * MIN
      await s.tick()
      assert.equal(s.active, 'C', `${how}: not A, though it reads as the one with the most room`)
      s.goOn()
    }
    // Reset on claude.ai: the first reading after that counts at once.
    s.held.clear(); s.real.A = u(0, 24); s.real.C = third(99, 60); s.t += 20 * MIN
    await s.tick()
    assert.equal(s.active, 'A', how)
  }
})

test('without a refusal that names its reset, an account left on an old reading counts as full as it was reckoned to be', async (t) => {
  const s = rig(t, { usage: { A: u(40, 20), B: other(10, 50), C: third(10, 60) } })
  for (let i = 0; i < 8; i++) { s.real.A = u(40 + 4 * i, 20 + i); await s.tick() } // 4 % a minute, to 68 %
  s.held.add('A'); s.t += 6 * MIN
  await s.tick(); s.byHand('B'); await s.tick()
  const { used } = s.state().levels.A.fiveHour
  assert.ok(used > 80 && used < 100, `reckoned: ${used}`)
  await s.sampler.setEnabled(true)
  s.real.B = other(100, 50); s.t += 20 * MIN
  await s.tick()
  assert.equal(s.active, 'C')
})

test('the network rule does not go back to it either', async (t) => {
  const net = { work: true, id: 'n1' }, status = async () => ({ work: ['n1'], current: { ...net } })
  const s = rig(t, { active: 'Q', usage: { Q: u(40, 20), B: other(10, 50) }, meta: { Q: { quarantine: true } }, network: { status } })
  net.work = false; await s.tick(); s.held.add('Q'); s.t += 3 * MIN; s.refuse(NOW + 3 * H)
  await s.sampler.setEnabled(false); await s.tick(); await s.sampler.setEnabled(true)
  net.work = true; assert.equal((await s.sampler.enforce()).to, 'B'); s.goOn()
  net.work = false; s.t += 20 * MIN
  assert.equal((await s.sampler.enforce()).action, 'none'); assert.equal(s.active, 'B')
  s.held.clear(); s.last = {}; s.real.Q = u(0, 24)
  assert.equal((await s.sampler.enforce()).to, 'Q', 'a new reading says it has room')
})

test("a refusal that names this account's own reset counts at once, also right after a switch by hand", async (t) => {
  for (const byHand of [false, true]) {
    const s = rig(t, { usage: { A: u(97, 20), B: other(60, 30), C: third(10, 60) } })
    await s.tick(); if (byHand) { s.byHand('C'); await s.tick(); s.byHand('B') }
    assert.equal(s.active, 'B'); const before = s.went.length
    s.held.add('B'); s.real.B = other(100, 34)
    s.t += 10e3; s.refuse(NOW + 2 * H, s.t - 5e3) // seconds after the change: before Claude Code's login cache has let go
    await s.tick()
    assert.deepEqual([s.went.slice(before), s.told], [['C'], ['a', 'b']], byHand ? 'by hand' : 'auto')
    s.goOn(); await s.tick(); await s.tick()
    assert.deepEqual([s.active, s.told.length], ['C', 2], 'told once')
  }
})

test("a refusal by the login before, or one that can't be told apart, is still none of this account's", async (t) => {
  const cases = {
    "the other account's reset": [other(60, 30), NOW + 3 * H],
    'both reset then': [u(60, 30, { weekIn: 4 * DAY }), NOW + 3 * H],
    'no word of a reset': [other(60, 30), null],
  }
  for (const [name, [B, resetsAt]] of Object.entries(cases)) {
    const s = rig(t, { usage: { A: u(97, 20), B, C: third(10, 60) } })
    await s.tick(); await s.tick(); assert.equal(s.active, 'B')
    s.held.add('B'); s.t += 30e3; s.refuse(resetsAt, s.t - 5e3)
    for (let i = 0; i < 5; i++) await s.tick()
    assert.deepEqual([s.active, s.went.length, s.told], ['B', 1, ['a', 'b']], name)
    assert.ok(s.state().levels.B.fiveHour.used < 100, `${name}: nor does it say that B is full`)
  }
})

test('one refusal names this account\'s reset, another names none: the fleet moves, and both are told once, after the move', async (t) => {
  for (const secs of [20, 90, 240]) for (const [name, b] of [['no word of a reset', null], ["the other account's", NOW + 3 * H]]) {
    const s = rig(t, { usage: { A: u(97, 20), B: other(16, 50), C: third(10, 60) } })
    await s.tick(5e3); assert.equal(s.active, 'B'); s.went.length = 0
    while (s.t - s.changeAt < secs * 1e3) await s.tick(Math.min(30e3, secs * 1e3 - (s.t - s.changeAt)))
    s.held.add('B'); s.refuse(NOW + 2 * H, s.t - 2e3, [s.agents[0]]); s.refuse(b, s.t - 1e3, [s.agents[1]])
    const told = []; s.onTell = (ids) => told.push([s.active, ...ids])
    await s.tick()
    assert.deepEqual([s.went, told.map(([on, ...ids]) => [on, ...ids.sort()])], [['C'], [['C', 'a', 'b']]], `${name}, after ${secs} s`)
    s.goOn(); await s.tick(); await s.tick()
    assert.deepEqual([s.active, told.length], ['C', 1], `${name}, after ${secs} s: once`)
  }
})

test('one that was told to go on here and is not at it yet is not told again after the move; one that was refused again since is', async (t) => {
  for (const [name, again] of [['not at it yet', false], ['refused again', true]]) {
    const s = rig(t, { usage: { A: u(97, 20), B: other(16, 50), C: third(10, 60) } })
    await s.tick(5e3); assert.equal(s.active, 'B'); s.went.length = 0
    const [a, b] = s.agents, told = []; s.onTell = (ids) => told.push([s.active, ...ids])
    s.refuse(null, s.t - 1e3, [b])
    while (!told.length) await s.tick(20e3)
    assert.deepEqual(told, [['B', 'b']], `${name}: the old login's refusal, told once here`)
    if (again) s.refuse(null, s.t - 1e3, [b])
    s.held.add('B'); s.refuse(NOW + 2 * H, s.t - 500, [a])
    await s.tick(20e3)
    assert.deepEqual([s.went, told.slice(1).map(([on, ...ids]) => [on, ...ids.sort()])], [['C'], [again ? ['C', 'a', 'b'] : ['C', 'a']]], name)
  }
})

test('the same without a move: off or the move fails, and it is told here as ever; nowhere to go, and it waits like the others', async (t) => {
  const scene = async (o, rest) => {
    const s = rig(t, { usage: { A: u(97, 20), B: other(16, 50), ...rest } })
    await s.tick(5e3); assert.equal(s.active, 'B'); s.went.length = 0
    if (o.off) await s.sampler.setEnabled(false)
    s.fail = o.fail
    while (s.t - s.changeAt < 90e3) await s.tick(20e3)
    s.held.add('B'); s.refuse(NOW + 2 * H, s.t - 2e3, [s.agents[0]]); s.refuse(null, s.t - 1e3, [s.agents[1]])
    const d = await s.tick(); await s.tick()
    return { s, d }
  }
  const off = await scene({ off: true }, { C: third(10, 60) })
  assert.deepEqual([off.s.went, off.s.told], [[], ['b']])
  const fail = await scene({ fail: true }, { C: third(10, 60) })
  assert.deepEqual([fail.s.told, (await fail.s.sampler.info()).last.error], [['b'], 'Switch failed'])
  const none = await scene({}, { C: third(100, 60) })
  assert.deepEqual([none.s.went, none.s.told, Boolean(none.d.blocked)], [[], [], true])
  assert.equal(await none.s.sampler.over(none.s.agents[1]), 0)
  none.s.t = NOW + 2 * H + MIN; none.s.held.clear(); none.s.real.B = other(2, 50); none.s.real.B.fiveHour.resetsAt = NOW + 7 * H; await none.s.tick()
  for (const a of none.s.agents) assert.ok(await none.s.sampler.over(a) > 0, `${a.id}: the safety net (limit-resume.mjs) may tell it now`)
})

test('two switches by hand within a minute: the log says which account was active before this one', async (t) => {
  // No tick saw C. C and B reset at the same time, so the refusal may be C's.
  const s = rig(t, { usage: { A: u(50, 20), B: other(60, 30), C: u(99, 60, { fiveIn: 2 * H, weekIn: 6 * DAY }) } })
  await s.tick(); s.byHand('C'); s.t += 10e3; s.byHand('B')
  s.t += 40e3; s.refuse(NOW + 2 * H, s.t - 5e3)
  await s.tick(); await s.tick()
  assert.deepEqual([s.active, s.went], ['B', []])
})

test('after an Undo the log does not say where the fleet is: the ticks do', async (t) => {
  const s = rig(t, { usage: { A: u(50, 20), B: other(60, 30), C: third(10, 60) } })
  await s.tick(); s.undo('C'); await s.tick(); s.byHand('B')
  s.real.B = other(100, 34); s.held.add('B'); s.t += 10e3; s.refuse(NOW + 2 * H, s.t - 5e3)
  await s.tick()
  assert.deepEqual([s.went, s.told], [['A'], ['a', 'b']])
})

test('one that waits after such a refusal is not told to go on there: it is no old story (limit-resume.mjs)', async (t) => {
  const s = rig(t, { usage: { A: u(100, 97), B: other(60, 30), C: third(100, 99) } })
  await s.tick(); assert.equal(s.active, 'B'); s.t -= 50e3
  s.held.add('B'); s.refuse(NOW + 2 * H, s.changeAt + 5e3)
  await s.tick()
  assert.deepEqual([s.active, await s.sampler.over(s.agents[0])], ['B', 0])
  s.refuse(NOW + 3 * H, s.changeAt + 5e3); await s.tick()
  assert.equal(await s.sampler.over(s.agents[0]), true, "A's reset: refused on the login before")
})

test('what a 5-hour percent costs of the week is measured, on the account in use or the one before', async (t) => {
  // 3 % of its week are left above what no account goes below. At the default (0.25) that is 12 % of a 5-hour window, at 0.1 it is 30 %.
  const low = () => ({ B: other(0, 94) })
  for (const [week, to] of [[0.25, 'A'], [0.1, 'B']]) {
    const s = rig(t, { usage: { A: u(40, 20), ...low() } })
    for (let i = 0; i <= 14; i++) { s.real.A = u(40 + 4 * i, Math.floor(20 + 4 * i * week)); await s.tick() }
    assert.equal(s.active, to, `${week}`)
  }
})

test('the pause between switches: at the wall only, never for an account picked by hand', () => {
  const ask = (five, week, o) => decide({ enabled: true, active: 'A', saved: ['A', 'B'], activeUsage: u(five, week), usage: new Map([['B', other(10, 10)]]), limitHit: false, busy: false, lastAutoAt: NOW - COOLDOWN_MS + MIN, poolAvailable: true, now: NOW, ...o })
  assert.deepEqual([ask(95, 20).to, ask(70, 20, { projectedMs: WALL_MS }).to], ['B', 'B'])
  for (const [five, week, o] of [[94, 20], [70, 20, { projectedMs: WALL_MS + 1 }], [20, 97], [97, 20, { manual: true }], [70, 20, { manual: true, projectedMs: 0 }]]) assert.deepEqual(ask(five, week, o), { action: 'none', why: 'cooldown' }, JSON.stringify([five, week, o]))
  assert.equal(ask(97, 20, { enabled: false }).why, 'off')
})

test('early to an account that lasts: no low-priority one, no company seat, not into the reserve, not the pool', () => {
  const seat = { ...other(5, 5), receivedAt: NOW, extraUsage: { enabled: false }, windows: [{ key: 'five_hour', used: 5 }, { key: 'seven_day', used: 5 }] }
  const ask = (usage, o) => decide({ enabled: true, active: 'A', saved: ['A', ...Object.keys(usage)], activeUsage: u(96, 20), usage: new Map(Object.entries(usage)), limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW, ...o })
  assert.equal(ask({ B: other(0, 88) }).to, 'B')
  for (const [name, o, usage = { B: other(0, 88) }] of [['low priority', { lowPriority: new Set(['B']) }, { B: other(0, 78) }], ['its reserve', { reserves: new Map([['B', 10]]) }], ['a seat', { company: new Set(['S']) }, { S: seat }], ['by hand', { manual: true }]]) {
    const d = ask(usage, o)
    assert.deepEqual([d.action, d.why], ['none', name === 'by hand' ? 'not out' : NO_TARGET_WHY], name)
  }
  assert.equal(ask({ B: other(0, 94) }, { ratio: 0.1 }).to, 'B', 'by the measured cost of its week')
  assert.equal(ask({ B: other(0, 94) }).action, 'none')
})

test('just arrived, and the first checks are refused: what was seen in an earlier stay moves nobody on', async (t) => {
  // Left at 100 %, chosen again hours later, when that window has reset.
  let s = rig(t, { usage: { A: u(100, 30, { fiveIn: H }), B: other(10, 50), C: third(10, 60) } })
  await s.tick(); assert.equal(s.active, 'B')
  s.t += 90 * MIN; s.real.A = { fiveHour: { used: 0, resetsAt: null }, weekly: w(30, 5 * DAY) }; s.real.B = other(99, 55)
  await s.tick(); assert.equal(s.active, 'A')
  s.held.add('A'); for (let i = 0; i < 4; i++) { await s.tick(); assert.equal((await s.sampler.projection()).fiveHour.state, 'gathering', 'on the page too') }
  assert.deepEqual([s.active, s.went], ['A', ['B', 'A']], 'the samples are of a window that has ended')
  // Read 20 minutes ago, when the agents used 5 % a minute. They have been elsewhere since.
  s = rig(t, { usage: { A: u(10, 30), B: other(10, 50), C: third(10, 60) } })
  for (let i = 0; i < 8; i++) { s.real.A = u(10 + 5 * i, 30 + i); await s.tick() }
  s.held.add('A'); s.byHand('B'); s.t += 18 * MIN; s.real.B = other(99, 55)
  await s.tick(); assert.equal(s.active, 'A')
  for (let i = 0; i < 4; i++) await s.tick()
  assert.deepEqual([s.active, s.went], ['A', ['A']], 'not counted on over the time without them')
  s.held.clear(); s.real.A = u(97, 40); await s.tick()
  assert.equal(s.active, 'C', 'a new reading counts')
})

test('its window resets while its reading is held over, and is used up again: full, so not back and forth with the pool', async (t) => {
  const s = rig(t, { pool: true, usage: { A: u(70, 40, { fiveIn: 20 * MIN }), B: other(100, 60), C: third(100, 60) } })
  await s.tick(); s.held.add('A')
  while (s.t < NOW + 25 * MIN) await s.tick()
  const reset = NOW + 5 * H + 20 * MIN
  assert.deepEqual([s.active, s.went, s.state().levels.A.fiveHour.used], ['A', [], 0])
  s.real.A = { fiveHour: { used: 100, resetsAt: reset }, weekly: w(55, 5 * DAY) }
  for (let i = 0; i < 60; i++) { if (s.active === 'A') s.refuse(reset); else s.goOn(); await s.tick() }
  assert.deepEqual([s.active, s.went], ['pool', ['pool']])
  const { used, resetsAt } = s.state().levels.A.fiveHour; assert.deepEqual([used, resetsAt], [100, reset])
})

test('its window resets while its reading is held over: a late refusal by the login before does not make it full', async (t) => {
  const s = rig(t, { usage: { A: u(97, 20), B: other(35, 50), C: third(10, 60) } })
  s.real.B.fiveHour = w(35, 9 * MIN)
  await s.tick(); assert.equal(s.active, 'B'); s.held.add('B')
  while (s.t - s.changeAt < 12 * MIN) await s.tick()
  s.refuse(NOW + 3 * H, s.t - 1e3); await s.tick()
  assert.equal(s.state().levels.B.fiveHour.used, 0)
})

test('its window resets while its reading is held over: it is empty now, not about to fill', async (t) => {
  const s = rig(t, { usage: { A: u(40, 30, { fiveIn: 13 * MIN }), B: other(100, 50), C: third(100, 60) } })
  for (let i = 0; i <= 11; i++) { s.real.A = u(40 + 5 * i, 30, { fiveIn: 13 * MIN }); await s.tick() } // nowhere to go, up to 95 %
  s.held.add('A'); s.real.C = third(0, 60); s.t = NOW + 13 * MIN + 1e3
  for (let i = 0; i < 3; i++) await s.tick()
  assert.deepEqual([s.active, s.went], ['A', []])
})

test('auto-switch off: nothing moves, whatever is known', async (t) => {
  const s = rig(t, { usage: { A: u(97, 20), B: other(10, 30) }, enabled: false })
  await s.tick(); s.byHand('B'); s.real.B = other(100, 40); s.t += 10e3; s.refuse(NOW + 2 * H, s.t - 5e3)
  for (let i = 0; i < 12; i++) assert.equal((await s.tick()).action, 'none')
  assert.deepEqual([s.active, s.went], ['B', []])
})
