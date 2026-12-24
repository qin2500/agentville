/**
 * Free resets that end within a day, carried out by auto-switch (autoswitch.mjs burnTick): createSampler() against a fake
 * account, clock and Claude Code. What to do next is reset-burn.test.mjs; whole evenings are reset-ending.test.mjs.
 */
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BURN_LOOK_MS, BURN_SPEND_MS, createSampler, roomNow } from '../server/autoswitch.mjs'
import { RETRY_MS, TEST_TRIES } from '../server/reset-burn.mjs'
import { createAccounts } from '../server/accounts.mjs'

const NOW = 1_800_000_000_000, MIN = 60e3, H = 3600e3
const grant = (o) => ({ id: 'dec', type: 'full', label: 'One full limit reset', left: 1, total: 1, usableNow: true, needsLimit: false, endsAt: NOW + 9 * H, clears: ['five_hour', 'seven_day'], why: null, ...o })
const u = (week, five = 0, o = {}) => ({ fiveHour: { used: five, resetsAt: NOW + 4 * H }, weekly: { used: week, resetsAt: NOW + 90 * H }, extraUsage: { enabled: false }, resets: { atLimit: week >= 100 || five >= 100, grants: [grant()] }, ...o })
const plain = (week, five) => u(week, five, { resets: null })

function rig(t, { usage, active = 'X', network = null, meta = {}, spend = () => 'used', switchTo = () => ({ restored: false, results: [] }), pool = true, reachable, state = { enabled: true, resetProven: true } }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'village-reset-burn-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  const log = (o) => fs.appendFileSync(path.join(dataDir, 'account-log.jsonl'), JSON.stringify({ action: 'switch', auto: true, restored: false, ...o }) + '\n')
  log({ at: NOW - 3 * H, account: active })
  fs.writeFileSync(path.join(dataDir, 'autoswitch.json'), JSON.stringify(state))
  const w = { t: NOW, active, usage, changeAt: NOW - 3 * H, went: [], asked: [], notices: [], reads: 0, fresh: 0, rooms: [], agents: [{ id: 'a', live: true, bucket: 'building', role: 'lead' }] }
  const reading = (id) => ({ receivedAt: w.t, ...w.usage[id] })
  const account = {
    profile: async () => (w.active === 'pool' ? 'pool' : 'acct'), lastChangeAt: async () => w.changeAt, isBusy: () => false, poolAvailable: () => pool,
    async switchTo({ to }) { const r = switchTo(to, w); if (!r.restored) { w.went.push(to); w.active = to; w.changeAt = w.t; log({ at: w.t, account: to }) } return r },
    accounts: {
      ...(reachable && { reachable }),
      activeUsage: async () => ({ id: w.active, saved: true, ...reading(w.active) }), load: async () => Object.keys(usage).map((id) => ({ id, label: `acct ${id}`, orgKind: 'personal', ...meta[id] })), list: async () => ({ active: w.active }),
      cachedUsage: () => new Map((w.known || Object.keys(w.usage)).map((id) => [id, reading(id)])), usage: async (o) => { w.reads++; if (o?.fresh) w.fresh++; return { accounts: Object.keys(w.usage).map((id) => ({ id, ...reading(id) })) } },
    },
  }
  const freeReset = { spend: async (id, grantId) => { const was = w.usage[id], said = await spend(id, w), before = said === 'late' ? was : w.usage[id], outcome = said === 'late' ? 'used' : said; w.asked.push([id, grantId, outcome]); if (said === 'used') w.usage[id] = u(0, 0, { resets: { atLimit: false, grants: [grant({ left: 0 })] } }); return { outcome, message: '', before, after: w.usage[id] } } }
  w.start = (o) => { w.sampler = createSampler({ dataDir, account, network, freeReset, agents: async () => { w.rooms.push(w.room()); return w.agents }, nudge: async (ids) => ids, notice: async (ids, n) => { w.notices.push({ ids, ...n }); return ids }, now: () => w.t, sleep: async () => {}, ...o }) }
  w.start()
  w.tick = async (ms = MIN) => { const d = await w.sampler.tick(); w.t += ms; return d }
  w.byHand = (id) => { w.active = id; w.changeAt = w.t; log({ at: w.t, account: id, auto: undefined }) }
  w.room = () => roomNow({ profile: w.active, reading: w.sampler.reading(), changedAt: w.changeAt })
  w.state = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'autoswitch.json'), 'utf8'))
  w.log = () => fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.action === 'free_reset')
  return w
}

test('from an account with room to the fullest one, to its limit, on to the next, and then the reset', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(97), B: u(99) } })
  await w.tick()
  assert.deepEqual(w.went, ['B'])
  await w.tick()
  assert.equal(w.room(), true, 'agents that wait are told to go on, up to the limit')
  w.rooms = []; await w.tick()
  assert.ok(w.rooms.length && w.rooms.every(Boolean), 'also while the next check runs')
  w.usage.B = u(100)
  await w.tick()
  assert.deepEqual([w.went, w.asked], [['B', 'A'], []], 'moved first')
  await w.tick()
  assert.deepEqual(w.asked, [['B', 'dec', 'used']])
  assert.deepEqual(w.log().map((l) => [l.account, l.outcome]), [['B', 'used']])
  w.usage.A = u(100)
  await w.tick(); await w.tick()
  assert.deepEqual([w.went.length, w.asked.map((a) => a[0])], [3, ['B', 'A']])
  await w.tick()
  assert.deepEqual(w.notices.map((n) => n.title), ['Using up free resets', '2 free resets used'])
  assert.deepEqual(w.notices[0].ids, ['agentville:free-reset'])
})

test('at 99 %, with every other account out: no pause, no "Agents stopped", and room for those who wait', async (t) => {
  const w = rig(t, { active: 'A', pool: false, usage: { A: u(99), B: plain(100), C: plain(100) } })
  for (let i = 0; i < 15; i++) {
    const d = await w.tick()
    assert.equal(d.blocked, undefined); assert.equal((await w.sampler.info()).blocked, null); assert.equal(w.room(), true)
  }
  assert.deepEqual([w.went, w.notices.map((n) => n.title)], [[], ['Using up free resets']])
  w.usage.A = u(100)
  await w.tick()
  assert.equal(w.asked.length, 1, 'no other account: spent in place, as ever')
})

test('on the pool: off it to such an account, though none has room', async (t) => {
  const w = rig(t, { active: 'pool', usage: { A: u(98), B: plain(100), C: plain(99) } })
  await w.tick()
  assert.deepEqual([w.went, w.asked], [['A'], []])
})

test('nowhere to work, and an account at its limit holds one: spent and straight there, not to the pool, though the usage is late', async (t) => {
  for (const active of ['X', 'pool']) {
    const w = rig(t, { active, usage: { X: plain(100), A: u(100) }, spend: () => 'late' })
    await w.tick()
    assert.deepEqual([w.went, w.asked.length], [['A'], 1], active)
  }
})

test('what was known of an account before its reset is gone with it, and says nothing about what to do with a reset', async (t) => {
  const full = { at: NOW - H, fiveHour: { used: 100, resetsAt: NOW + 4 * H, at: NOW - MIN }, weekly: { used: 60, resetsAt: NOW + 90 * H, at: NOW - MIN } }, state = { enabled: true, resetProven: true, levels: { A: full } }
  let w = rig(t, { usage: { X: plain(100), A: u(100) }, state })
  await w.tick()
  assert.deepEqual([w.went, w.asked.length, w.state().levels.A], [['A'], 1, undefined], 'spent on the way there')
  w = rig(t, { usage: { X: plain(20), A: u(100) }, state })
  await w.tick()
  assert.deepEqual([w.went, w.asked.length, w.state().levels.A], [[], 1, undefined], 'spent while the fleet is elsewhere')
  // A reset for the week alone: the reading says that nothing else is full, and that decides, as ever.
  w = rig(t, { usage: { X: plain(20), A: u(100, 40, { receivedAt: NOW - 20 * MIN, resets: { atLimit: true, grants: [grant({ clears: ['seven_day'] })] } }) }, state })
  await w.tick()
  assert.equal(w.asked.length, 1, 'the plan goes by the readings alone')
})

test('one that nobody uses is at its limit already: spent while the fleet goes on at 99 %, but not while agents are refused', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(99), B: u(100) } }), at = NOW - MIN
  w.agents = [{ ...w.agents[0], replyAt: at - MIN, limitStopAt: at, limitText: "You've hit your weekly limit" }]
  await w.tick()
  assert.deepEqual([w.went, w.asked], [[], []], 'one stands: that comes first')
  w.agents = [{ ...w.agents[0], replyAt: w.t }]
  await w.tick()
  assert.deepEqual([w.went, w.asked.map((a) => a[0])], [[], ['B']])
})

test('one job stays stopped for hours while three work: the idle account is spent all the same, once, and nothing is read afresh every minute', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(100) } }), at = NOW - 2 * H
  const all = () => [...['a', 'b', 'c'].map((id) => ({ id, live: true, bucket: 'building', role: 'lead', replyAt: w.t - MIN })), { id: 'd', live: true, bucket: 'stopped', role: 'lead', replyAt: at - MIN, limitStopAt: at, limitText: "You've hit your weekly limit" }]
  for (let i = 0; i < 180; i++) { w.agents = all(); await w.tick() }
  assert.deepEqual([w.went, w.asked.map((a) => a[0])], [[], ['A']])
  assert.ok(w.fresh <= 15, `read afresh ${w.fresh} times`) // the check for an optional move, every 15 minutes, and the one before the reset
})

test('an account waits for its reset while the fleet stands: no fresh reading for it every minute', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(99), B: u(100) } }), at = NOW - MIN
  w.agents = [{ ...w.agents[0], replyAt: at - MIN, limitStopAt: at, limitText: "You've hit your weekly limit" }]
  await w.tick(20e3); await w.tick(20e3); await w.tick(20e3)
  assert.deepEqual([w.asked, w.fresh], [[], 0])
})

test('Claude Code hangs: the check goes on after a while, the reset counts as unconfirmed, and it was noted before', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] }); t.after(() => mock.timers.reset())
  let noted = null
  const w = rig(t, { usage: { X: plain(20), A: u(100), B: u(100) }, spend: (id, w) => { noted = w.state().burn.tried[id].outcome; return new Promise(() => {}) } })
  let done = false
  const tick = w.tick().then(() => { done = true })
  while (!noted) await new Promise(setImmediate)
  assert.equal(noted, 'unconfirmed')
  mock.timers.tick(BURN_SPEND_MS - 1); await new Promise(setImmediate); assert.equal(done, false)
  mock.timers.tick(1); await tick
  assert.deepEqual([w.state().burn.tried.A.outcome, w.state().lastReset.outcome], ['unconfirmed', 'unconfirmed'])
  await w.tick()
  assert.equal(w.state().burn.tried.B, undefined, 'no other one until that is clear')
})

/** What the usage check of the account in use says right after a start, when Anthropic answers it with `status` (or not at all). */
async function firstReading(t, status) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'village-reset-read-')), was = process.env.AGENTVILLE_CLAUDE_HOME
  process.env.AGENTVILLE_CLAUDE_HOME = root // a fake home: without one the account code is off in tests
  const login = JSON.stringify({ claudeAiOauth: { accessToken: 'at-x', refreshToken: 'rt-x', expiresAt: Date.now() + 8 * H, scopes: [], subscriptionType: 'max' } })
  const fetch = async (url) => { if (!status) throw new TypeError('fetch failed'); const code = String(url).includes('/usage') ? status : 404; return { status: code, ok: false, headers: { get: () => null }, json: async () => ({}) } }
  const accounts = createAccounts({ dataDir: root, claudeHome: () => root, exclusive: (fn) => fn(), poolState: async () => ({ active: false, available: false }), store: { read: async () => login, write: async () => {} }, fetch })
  const { error, unreachable } = await accounts.activeUsage().finally(() => { fs.rmSync(root, { recursive: true, force: true }); if (was === undefined) delete process.env.AGENTVILLE_CLAUDE_HOME; else process.env.AGENTVILLE_CLAUDE_HOME = was })
  assert.ok(error)
  return { X: { error, ...(unreachable && { unreachable }), fiveHour: null, weekly: null }, reachable: accounts.reachable }
}

test('after a restart the usage check of the account in use is only answered with "too many": the fleet still goes to a free reset', async (t) => {
  for (const [status, went] of [[429, ['A']], [503, []], [0, []]]) {
    const { X, reachable } = await firstReading(t, status), w = rig(t, { usage: { X, A: u(97), B: u(30) }, reachable })
    for (let i = 0; i < 5; i++) await w.tick()
    assert.deepEqual([w.went, w.asked], [went, []], `HTTP ${status}`)
  }
  // Nothing to go to: it stays where it is, and a reset on an account nobody can read is not used.
  const { X, reachable } = await firstReading(t, 429), w = rig(t, { usage: { X, A: plain(30) }, reachable })
  for (let i = 0; i < 5; i++) await w.tick()
  assert.deepEqual([w.went, w.asked], [[], []])
  // Its jobs are refused: today's rules find them an account at once.
  for (const [A, went] of [[plain(30), 'A'], [plain(100), 'pool']]) {
    const r = rig(t, { usage: { X, A }, reachable })
    r.agents = [{ id: 'a', live: true, bucket: 'waiting', role: 'lead', limitStopAt: NOW - MIN, refusedReset: NOW + 3 * H }]
    await r.tick(); await r.tick()
    assert.deepEqual(r.went, [went])
  }
})

test('no reset has ever worked here: two tries on the first account end it, with one notice; one used by hand counts as proof', async (t) => {
  const usage = () => ({ X: plain(20), A: u(100), B: u(100) })
  const w = rig(t, { usage: usage(), state: { enabled: true }, spend: () => 'unavailable' })
  for (let i = 0; i < 30; i++) await w.tick()
  assert.deepEqual(w.asked.map((a) => a[0]), ['A', 'A'])
  assert.match(w.notices[1].message, /claude\.ai.*acct A .*acct B /)
  assert.deepEqual(w.notices.map((n) => n.title), ['Using up free resets', '2 free resets to use on claude.ai'])
  const x = rig(t, { usage: usage(), state: { enabled: true }, spend: () => 'unavailable' })
  await x.sampler.resetWorked(); await x.tick(); await x.tick()
  assert.deepEqual(x.asked.map((a) => a[0]), ['A', 'B'])
  const y = rig(t, { usage: usage(), state: { enabled: true } })
  await y.tick()
  assert.equal(y.state().resetProven, true)
})

test('Claude Code says that only claude.ai uses them: asked once, nobody is moved for it any more, and one notice names all', async (t) => {
  const usage = { X: plain(20), A: u(100), B: u(97), C: u(30), L: u(60), R: u(94), Q: u(90) }
  const w = rig(t, { usage, meta: { L: { lowPriority: true }, R: { weeklyReserve: 20 }, Q: { quarantine: true } }, state: { enabled: true }, spend: () => 'website' })
  for (let i = 0; i < 40; i++) await w.tick()
  assert.deepEqual([w.asked.map((a) => a[0]), w.went], [['A'], ['B', 'X']], "today's rules take them off the nearly full one")
  assert.equal(w.state().burn.off, 'website')
  const said = w.notices.filter((n) => n.title === '6 free resets to use on claude.ai')
  assert.equal(said.length, 1)
  assert.match(said[0].message, /acct A \(100%\), acct B \(97%\), acct R \(94%\), acct Q \(90%\), acct L \(60%\), acct C \(30%\)/)
  // 6 hours before the end once more, without the one used on claude.ai meanwhile.
  w.usage.A = u(0, 0, { resets: null })
  while (w.t < NOW + 23 * H) await w.tick(10 * MIN)
  assert.deepEqual(w.notices.slice(-2).map((n) => n.title), ['6 free resets to use on claude.ai', '5 free resets to use on claude.ai'])
  assert.doesNotMatch(w.notices.at(-1).message, /acct A/)
  assert.deepEqual(w.asked.length, 1)
})

test('an earlier version ended it after two refusals and told so: after the update the accounts are named, and nothing is asked', async (t) => {
  const seen = (id, used) => [id, { ends: NOW + 15 * H, grant: 'dec', week: { used, resetsAt: NOW + 70 * H } }]
  const usage = { X: plain(20), A: u(45, 100, { resets: { atLimit: true, grants: [grant({ endsAt: NOW + 15 * H })] } }), B: u(85, 0, { resets: { atLimit: false, grants: [grant({ endsAt: NOW + 15 * H })] } }) }
  const burn = { seen: Object.fromEntries([seen('A', 45), seen('B', 85)]), aside: {}, refused: {}, here: null, told: { start: NOW - 2 * H, done: NOW - H }, at: NOW - 2 * H, off: 'untested', proven: false, stays: null, heldAt: null, idleAt: null,
    tried: { A: { at: NOW - H, outcome: 'unavailable', tries: TEST_TRIES, grant: 'dec', ends: NOW + 15 * H, ordinary: true, left: 1, full: { fiveHour: { used: 100, resetsAt: NOW + 4 * H } }, others: {} } } }
  const w = rig(t, { usage, state: { enabled: true, burn } })
  await w.tick()
  assert.deepEqual(w.notices.map((n) => n.title), ['2 free resets to use on claude.ai'])
  assert.match(w.notices[0].message, /They end at .*acct B \(85%\), acct A \(45%\)/)
  for (let i = 0; i < 60; i++) await w.tick()
  assert.deepEqual([w.notices.length, w.asked, w.went], [1, [], []])
  while (w.t < NOW + 14 * H) await w.tick(10 * MIN)
  assert.deepEqual([w.notices.length, w.asked, w.went], [2, [], []], 'once more 6 hours before the end')
})

test('a try that never showed, and the user then uses that reset on claude.ai: no proof for Claude Code, so nothing starts again', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(100), B: u(97), C: u(100) }, state: { enabled: true }, spend: () => 'late' })
  for (let i = 0; i < 20; i++) await w.tick()
  assert.deepEqual([w.asked.map((a) => a[0]), w.state().burn.tried.A.outcome, w.state().burn.off], [['A'], 'not shown', 'untested'])
  const went = w.went.length
  w.usage.A = u(0, 0, { resets: null })
  for (let i = 0; i < 90; i++) await w.tick()
  assert.deepEqual([w.asked.length, w.went.length, w.state().resetProven], [1, went, undefined])
  assert.deepEqual(w.notices.map((n) => n.title), ['Using up free resets', '3 free resets to use on claude.ai'])
})

test('every account out: after that answer the next step follows at once, and Claude Code is asked again a week later', async (t) => {
  const far = { resets: { atLimit: true, grants: [grant({ endsAt: NOW + 40 * 24 * H })] }, weekly: { used: 100, resetsAt: NOW + 30 * 24 * H } }
  const w = rig(t, { usage: { X: { ...plain(100), weekly: { used: 100, resetsAt: NOW + 30 * 24 * H } }, A: u(100, 0, far), B: u(100, 0, far) }, pool: true, state: { enabled: true }, spend: () => 'website' })
  await w.tick()
  assert.deepEqual([w.asked.map((a) => a[0]), w.went], [['A'], ['pool']], 'in the same tick, and the second account is not asked')
  for (let i = 0; i < 20; i++) await w.tick(30 * MIN)
  assert.equal(w.asked.length, 1)
  w.t = NOW + 7 * 24 * H + MIN; await w.tick(); await w.tick()
  assert.equal(w.asked.length, 2)
})

test('no reset has ever worked here: one hiccup, then it works, and the others follow', async (t) => {
  let n = 0
  const w = rig(t, { usage: { X: plain(20), A: u(100), B: u(100) }, state: { enabled: true }, spend: () => (n++ ? 'used' : 'failed') })
  for (let i = 0; i < 15; i++) await w.tick()
  assert.deepEqual(w.asked.map((a) => [a[0], a[2]]), [['A', 'failed'], ['A', 'used'], ['B', 'used']])
  assert.equal(w.notices.at(-1).title, '2 free resets used')
})

test('the 5-hour window empties by itself while the grant is still there: not used, and no proof', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(27, 100) }, state: { enabled: true }, spend: (id, w) => { w.usage[id] = u(27, 0); return 'late' } })
  await w.tick(); await w.tick()
  assert.deepEqual([w.state().burn.tried.A.outcome, w.state().resetProven, w.state().lastReset.outcome], ['unconfirmed', undefined, 'unconfirmed'])
})

test('every account out, and Claude Code says used while the grant is still there: no proof', async (t) => {
  for (const [spend, proven] of [['late', undefined], ['used', true]]) {
    const w = rig(t, { usage: { X: plain(100), A: u(100) }, state: { enabled: true }, spend: () => spend })
    await w.tick()
    assert.deepEqual([w.asked.length, w.state().resetProven], [1, proven], spend)
  }
})

test('one reset, a refused try, and the next reading lacks the list: no proof, and the others are not asked', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(100), B: u(100) }, state: { enabled: true }, spend: (id, w) => { w.usage[id] = plain(100); return 'late' } })
  for (let i = 0; i < 15; i++) await w.tick()
  assert.deepEqual([w.asked.map((a) => a[0]), w.state().resetProven], [['A'], undefined])
  assert.match(w.notices.at(-1).message, /acct A .*acct B/)
})

test('every account out and nothing proven: the one whose only reset refills both windows is asked first', async (t) => {
  const week = (id) => u(100, 0, { resets: { atLimit: true, grants: [grant({ clears: ['seven_day'] })] }, weekly: { used: 100, resetsAt: NOW + (id === 'A' ? 90 : 72) * H } })
  for (const [resetProven, first] of [[undefined, 'B'], [true, 'A']]) {
    const w = rig(t, { usage: { X: plain(100), A: week('A'), B: u(100, 0, { weekly: { used: 100, resetsAt: NOW + 48 * H } }) }, state: { enabled: true, resetProven } })
    await w.tick()
    assert.equal(w.asked[0][0], first)
  }
})

test('Claude Code used another reset of that account than the one meant: it all ends, and the notice says so', async (t) => {
  const other = grant({ id: 'model', clears: ['seven_day_overage_included'], endsAt: NOW + 1800 * H }), both = (...grants) => ({ resets: { atLimit: true, grants } })
  const w = rig(t, { usage: { X: plain(20), A: u(100, 0, both(grant(), other)), B: u(100) }, spend: (id, w) => { w.usage[id] = u(100, 0, both(grant())); return 'late' } })
  for (let i = 0; i < 15; i++) await w.tick()
  assert.deepEqual(w.asked.map((a) => a[0]), ['A'])
  assert.match(w.notices.at(-1).message, /used another reset than the one meant.*acct A \(another reset was used there\).*acct B/)
  w.usage.X = plain(100); await w.tick(); await w.tick()
  assert.equal(w.asked.length, 1, 'nor by the rules for when every account is out')
})

test('after a start only the active account has been read: a few minutes later the others are too, and it begins', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(97) } })
  w.known = ['X']
  for (let i = 0; i < BURN_LOOK_MS / MIN; i++) await w.tick()
  assert.deepEqual([w.went, w.reads], [[], 1], 'the check for an optional move only')
  await w.tick()
  assert.deepEqual(w.went, ['A'])
})

test('off the work network a quarantine account is not preferred meanwhile; on it the ban stands', async (t) => {
  let work = false
  const network = { status: async () => ({ current: { id: 'n', work }, work: ['w'] }) }
  const w = rig(t, { active: 'A', network, meta: { Q: { quarantine: true } }, usage: { A: u(98), Q: plain(10), X: plain(20) } })
  await w.tick(); await w.sampler.enforce()
  assert.deepEqual(w.went, [])
  w.usage.A = u(98, 0, { resets: null }); await w.tick(); await w.sampler.enforce()
  assert.deepEqual(w.went, ['Q'], 'without such a reset it is')
  work = true; await w.sampler.enforce()
  assert.notEqual(w.went.at(-1), 'Q')
})

test('a move that fails: not tried again at once, today\'s rules decide, then another account', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(97), B: u(99) }, switchTo: (to) => (to === 'B' ? { restored: true, results: [] } : { restored: false, results: [] }) })
  await w.tick()
  assert.deepEqual(w.went, [])
  const reads = w.reads
  await w.tick(30e3)
  assert.deepEqual([w.went, w.reads - reads], [[], 1], 'nothing until the wait after a failed switch is over')
  await w.tick(5 * MIN)
  await w.tick()
  assert.deepEqual(w.went, ['A'])
})

test('Claude Code says that nothing was used: three times, ten minutes apart; the fleet works on elsewhere', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(100) }, spend: () => 'unavailable' })
  const at = []
  for (let i = 0; i < 60; i++) { const n = w.asked.length; await w.tick(); if (w.asked.length > n) at.push(i) }
  assert.deepEqual(at.map((x, i) => (i ? x - at[i - 1] >= RETRY_MS / MIN : x === 0)), [true, true, true])
  assert.deepEqual(w.went, [])
  assert.deepEqual(w.notices.map((n) => n.title), ['Using up free resets', 'No free reset used'])
  assert.match(w.notices[1].message, /acct A \(its reset did not go through\)/)
})

test('one reading that fails moves nobody', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(98), B: u(97) } })
  await w.tick()
  const was = w.usage.A
  w.usage.A = { fiveHour: null, weekly: null, error: "Couldn't reach Anthropic" }
  await w.tick(); await w.tick()
  w.usage.A = was
  await w.tick()
  assert.deepEqual(w.went, [])
})

test('used on claude.ai meanwhile, on the account in use: the fleet goes on, nothing is spent there', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(98), B: u(97) } })
  await w.tick()
  w.usage.A = u(0, 0, { resets: null })
  await w.tick()
  assert.deepEqual([w.went, w.asked], [['B'], []])
})

test('used on claude.ai a moment before it is spent here: not a failure', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(100) }, spend: (id, w) => { w.usage[id] = u(0, 0, { resets: null }); return 'unavailable' } })
  await w.tick()
  assert.deepEqual(w.log().map((l) => l.outcome), ['gone'])
  await w.tick()
  assert.doesNotMatch(w.notices.at(-1).message, /acct A/)
})

test('Anthropic cannot be reached: nobody is moved and nothing is spent until it can', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(98), B: u(98), C: u(99) } })
  await w.tick()
  w.usage.B = u(100)
  w.usage.A = { fiveHour: null, weekly: null, error: "Couldn't reach Anthropic", unreachable: true }
  await w.tick(); await w.tick()
  assert.deepEqual([w.went, w.asked], [[], []])
  w.usage.A = u(98); await w.tick()
  assert.equal(w.asked.length, 1)
})

test('an account where most agents are out of their model is left out while that lasts', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(97), B: u(99) }, state: { enabled: true, resetProven: true, modelOut: { B: { opus: { until: NOW + 5 * H } } } } })
  w.agents = [{ ...w.agents[0], replyModel: 'opus' }]
  await w.tick()
  assert.deepEqual(w.went, ['A'])
})

const SONNET = "You've hit your Sonnet limit"
const job = (id, replyModel, o) => ({ id, live: true, bucket: 'building', role: 'lead', replyModel, ...o })
const out = (id, at, o) => job(id, 'sonnet', { bucket: 'waiting', replyAt: at - MIN, limitStopAt: at, limitText: SONNET, ...o })

test('one of three jobs has no model there: it waits while the account is run to its limit, for 45 minutes; two that are just between turns count too', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(80), B: u(20, 0, { resets: null }) } }), at = NOW + MIN
  w.agents = [job('j1', 'opus'), job('j2', 'opus'), job('j3', 'sonnet')]
  await w.tick()
  for (let i = 0; i < 45; i++) { w.usage.A = u(80 + i / 4); w.agents = [job('j1', 'opus', { bucket: i % 2 ? 'resting' : 'building' }), job('j2', 'opus', { bucket: i % 2 ? 'resting' : 'building' }), out('j3', at)]; await w.tick() }
  assert.deepEqual(w.went, [])
  await w.tick()
  assert.equal(w.went.length, 1, 'then the rule for a model\'s limit again')
  const left = w.t
  while (w.t < left + 58 * MIN) await w.tick()
  assert.equal(w.went.length, 1, 'and not back at once')
})

test('it still has its process when the fleet leaves, an hour without work ends that: also right after another move for a model, of which there is one an hour', async (t) => {
  for (const hop of [1, 10, 40]) {
    const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(91) }, state: { enabled: true, resetProven: true, lastModelHopAt: NOW - hop * MIN } }), at = NOW + MIN, told = []
    w.start({ nudge: async (ids) => { told.push(...ids); return ids } })
    w.agents = [job('j1', 'opus'), job('j2', 'opus'), job('j3', 'sonnet')]
    await w.tick()
    w.agents = [job('j1', 'opus'), job('j2', 'opus'), out('j3', at)]
    await w.tick(); await w.tick()
    assert.equal(w.state().lastModelHopAt, NOW - hop * MIN, 'the hop counts until they have waited')
    for (let i = 0; !w.went.length && i < 120; i++) { w.usage.A = u(91 + i / 40); await w.tick() }
    const waited = (w.changeAt - at) / MIN
    assert.ok(waited >= 40 && waited <= 50, `a hop ${hop} minutes before: left after ${waited} minutes`)
    assert.deepEqual([w.went, told], [['X'], ['j3']])
  }
})

test('the one without its model has nothing to do: nobody waits, so the account is run on', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(80) }, state: { enabled: true, resetProven: true, modelOut: { A: { sonnet: { at: NOW - MIN, until: NOW + 50 * H, week: 70, ends: NOW + 90 * H } } } } })
  w.agents = [job('j1', 'opus'), job('j2', 'opus'), job('j3', 'sonnet', { bucket: 'resting' })]
  for (let i = 0; i < 90; i++) { w.usage.A = u(80 + i / 5); await w.tick() }
  assert.equal(w.state().burn.stays, 'A')
  assert.deepEqual([w.went, w.state().burn.aside], [[], {}])
})

test('only the jobs without their model are at work: no move to such an account, and the one in use is left after ten minutes', async (t) => {
  const modelOut = (...ids) => Object.fromEntries(ids.map((id) => [id, { sonnet: { at: NOW - MIN, until: NOW + 50 * H, week: 70, ends: NOW + 90 * H } }]))
  const idle = ['o1', 'o2', 'o3', 'o4'].map((id) => job(id, 'opus', { bucket: 'resting' })), on = { enabled: true, resetProven: true }
  let w = rig(t, { usage: { X: plain(20), A: u(97), B: u(30) }, state: { ...on, modelOut: modelOut('A') } })
  w.agents = [job('j1', 'sonnet'), job('j2', 'sonnet'), job('j3', 'sonnet'), ...idle]
  await w.tick()
  assert.deepEqual(w.went, ['B'])
  // With one Opus job at work too, those three are a few again.
  w = rig(t, { usage: { X: plain(20), A: u(97), B: u(93, 0, { resets: null }) }, state: { ...on, modelOut: modelOut('A') } })
  w.agents = [job('j1', 'sonnet'), job('o5', 'opus'), ...idle]
  await w.tick()
  assert.deepEqual(w.went, ['A'])

  w = rig(t, { active: 'A', usage: { X: plain(20), A: u(97) }, state: on })
  const at = NOW + MIN
  w.agents = [job('j1', 'sonnet'), job('j2', 'sonnet'), ...idle]
  await w.tick()
  w.agents = [out('j1', at), out('j2', at), ...idle]
  for (let i = 0; i < 10; i++) await w.tick()
  assert.deepEqual(w.went, [])
  await w.tick()
  assert.deepEqual([w.went, w.state().last.why], [['X'], 'limit'])
})

test('nobody works, and a job that has ended was refused there for its model: it is left as without such a reset, and not gone back to at once', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(60) } }), at = NOW + MIN, idle = job('o1', 'opus', { bucket: 'resting' })
  w.start({ stranded: (a) => !a.live })
  w.agents = [job('j1', 'opus'), job('j2', 'opus'), job('j3', 'sonnet')]
  await w.tick()
  // While somebody works it is run on, also with that one ended.
  w.agents = [idle, job('j2', 'opus'), out('j3', at, { live: false })]
  for (let i = 0; i < 20; i++) await w.tick()
  assert.deepEqual(w.went, [])
  w.agents = [idle, { ...idle, id: 'j2' }, out('j3', at, { live: false })]
  for (let i = 0; i < 5; i++) await w.tick()
  assert.deepEqual(w.went, [], 'the last one that works may just be missing for a moment')
  for (let i = 0; i < 2; i++) await w.tick()
  assert.deepEqual([w.went, w.state().last.why], [['X'], 'limit'])
  const left = w.t
  w.agents = [job('o1', 'opus'), job('j2', 'opus'), job('j4', 'opus')]
  while (w.t < left + 58 * MIN) await w.tick()
  assert.deepEqual(w.went, ['X'])
  for (let i = 0; i < 4; i++) await w.tick()
  assert.deepEqual(w.went, ['X', 'A'])

  // Nowhere to go: it isn't kept there as one that is being used up either, and nobody is told that there is room up to the limit.
  const only = rig(t, { active: 'A', usage: { A: u(99) }, pool: false })
  only.start({ stranded: (a) => !a.live })
  only.agents = [job('j2', 'opus'), out('j3', at, { live: false })]
  for (let i = 0; i < 3; i++) await only.tick()
  assert.deepEqual([only.state().burn.stays, only.room()], ['A', true])
  only.agents = [{ ...idle, id: 'j2' }, out('j3', at, { live: false })]
  for (let i = 0; i < 8; i++) await only.tick()
  assert.deepEqual([only.state().burn.stays, only.room()], [null, false])
})

test('nobody is at work at all: an idle job without its model does not count as all of them', async (t) => {
  const w = rig(t, { active: 'pool', usage: { X: plain(100), A: u(97) }, state: { enabled: true, resetProven: true, modelOut: { A: { sonnet: { at: NOW - MIN, until: NOW + 50 * H, week: 70, ends: NOW + 90 * H } } } } })
  w.start({ holding: () => true })
  w.agents = [job('j1', 'sonnet', { bucket: 'resting' }), job('o1', 'opus', { bucket: 'resting' }), job('o2', 'opus', { bucket: 'resting' })]
  await w.tick()
  assert.equal(w.state().last?.why, 'free_reset')
})

test('half of the jobs have no model there: it is left for them, and not gone back to within an hour, also when fewer need it then', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(97), B: plain(30) } }), at = NOW + MIN
  w.agents = [job('j1', 'opus'), job('j3', 'sonnet')]
  await w.tick()
  assert.deepEqual(w.went, [])
  w.agents = [job('j1', 'opus'), out('j3', at)]
  await w.tick()
  assert.equal(w.went.length, 1)
  assert.notEqual(w.active, 'A')
  w.agents = [job('j1', 'opus'), job('j2', 'opus'), job('j4', 'opus'), job('j3', 'sonnet', { replyAt: w.t })]
  const left = w.t
  while (w.t < left + 58 * MIN) await w.tick()
  assert.equal(w.went.length, 1)
  for (let i = 0; i < 4; i++) await w.tick()
  assert.deepEqual(w.went.slice(1), ['A'])
})

test('no job has a process: nobody is moved for a reset, but one at its limit is still spent', async (t) => {
  for (const live of [false, true]) {
    const w = rig(t, { active: 'pool', usage: { X: plain(100), A: u(97) } })
    w.start({ holding: () => true }) // paused for usage: on such an account they can go on
    w.agents = [job('j1', 'opus', { bucket: 'waiting', live })]
    await w.tick()
    assert.equal(w.state().last?.why === 'free_reset', live, `live: ${live}`)
  }
  const w = rig(t, { usage: { X: plain(20), A: u(100) } })
  w.agents = []
  await w.tick()
  assert.deepEqual([w.went, w.asked.map((a) => a[0])], [[], ['A']])
})

test('after the end nothing of it is kept', async (t) => {
  const w = rig(t, { usage: { X: plain(20), A: u(100) } })
  await w.tick(); await w.tick()
  assert.equal(w.state().burn.tried.A.outcome, 'used')
  w.t = NOW + 9 * H; await w.tick()
  assert.equal(w.state().burn, undefined)
})

test('an account picked by hand since it began stays until it is out, then it goes on', async (t) => {
  const w = rig(t, { active: 'A', usage: { X: plain(20), A: u(98), Y: plain(10) } })
  await w.tick()
  w.byHand('X')
  await w.tick(); await w.tick()
  assert.deepEqual(w.went, [])
  w.usage.X = plain(100)
  await w.tick(); await w.tick()
  assert.equal(w.went.at(-1), 'A')
})

test('auto-switch off, or no such reset anywhere: nothing is done, and nothing is read for it', async (t) => {
  const off = rig(t, { usage: { X: plain(20), A: u(97), B: u(100) } })
  await off.sampler.setEnabled(false)
  await off.tick(); await off.tick()
  assert.deepEqual([off.went, off.asked, off.reads, off.notices], [[], [], 0, []])
  const none = rig(t, { usage: { X: plain(20), A: plain(97) } })
  await none.sampler.tick()
  assert.equal(none.reads, 1, 'the check for an optional move only')
})
