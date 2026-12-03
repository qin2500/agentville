/**
 * Auto-switch: the decision (pure), then the sampler driving a real switch against a fake Claude
 * home, a fake `claude` and a fake Anthropic API. No real network, Keychain or switch.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { decide, COOLDOWN_MS, OUT_AT, NO_TARGET_WHY, POOL_FALLBACK_NOTE, POOL_RETURN_NOTE } from '../server/autoswitch.mjs'
import { createServer } from '../server/serve.mjs'
import { makeAccountHome } from './fixtures/account-home.mjs'
import { fakeAnthropic, UUID, TOKEN_MARK } from './fixtures/fake-anthropic.mjs'

const NOW = 1_800_000_000_000
const w = (used, resetsIn = 3600e3) => ({ used, resetsAt: NOW + resetsIn })
const base = {
  enabled: true, active: 'A', saved: ['A', 'B', 'C', 'D'], limitHit: false, busy: false, lastAutoAt: 0, poolAvailable: true, now: NOW,
  activeUsage: { fiveHour: w(OUT_AT), weekly: w(10) },
  usage: new Map([
    ['B', { fiveHour: w(10, 3 * 3600e3), weekly: w(10) }],
    ['C', { fiveHour: w(50, 1 * 3600e3), weekly: w(20) }], // resets soonest
    ['D', { fiveHour: w(5, 600e3), weekly: w(95) }], // resets even sooner, but its week is used up
  ]),
}

test('decide: an account with no 5-hour limit is never out on it, and always has 5-hour room', async () => {
  const { NO_LIMIT } = await import('../server/accounts.mjs')
  assert.equal(decide({ ...base, activeUsage: { fiveHour: NO_LIMIT, weekly: w(10) } }).why, 'not out')
  const only = new Map([['B', { fiveHour: NO_LIMIT, weekly: w(10) }]])
  assert.deepEqual(decide({ ...base, usage: only }), { action: 'switch', to: 'B', why: 'five_hour' })
})

test('decide: the available account whose 5-hour window resets soonest (weeks reset together)', () => {
  assert.deepEqual(decide(base), { action: 'switch', to: 'C', why: 'five_hour' })
  assert.deepEqual(decide({ ...base, activeUsage: { fiveHour: w(20), weekly: w(99.5) } }), { action: 'switch', to: 'C', why: 'weekly' })
  assert.deepEqual(decide({ ...base, activeUsage: { fiveHour: w(20), weekly: w(20) }, limitHit: true }), { action: 'switch', to: 'C', why: 'limit' })
  const errored = new Map([...base.usage, ['C', { error: 'Login expired — sign in again', fiveHour: null, weekly: null }]])
  assert.equal(decide({ ...base, usage: errored }).to, 'B', 'an account whose usage is unknown is not a target')
  const left = new Map([...errored].filter(([k]) => k !== 'B'))
  assert.equal(decide({ ...base, usage: left }).to, 'D', 'last resort before the pool: D is not out (5% of its week left)')
  assert.equal(decide({ ...base, usage: new Map([...left].filter(([k]) => k !== 'D')) }).to, 'pool', 'pool fallback when every account is out')
  assert.equal(decide({ ...base, poolAvailable: false, usage: new Map([...left].filter(([k]) => k !== 'D')) }).action, 'none', 'nowhere to go without a pool')
})

test('decide: all exhausted falls back to the pool when available, stays put without one', () => {
  const out = new Map([...base.usage].map(([k, u]) => [k, { ...u, fiveHour: w(97) }]))
  const toPool = (why) => ({ action: 'switch', to: 'pool', why, fallback: true, note: POOL_FALLBACK_NOTE })
  const stay = { action: 'none', why: NO_TARGET_WHY }
  assert.deepEqual(decide({ ...base, usage: out }), toPool('five_hour'))
  assert.deepEqual(decide({ ...base, usage: out, poolAvailable: true }), toPool('five_hour'))
  assert.deepEqual(decide({ ...base, usage: out, poolAvailable: false }), stay)
  assert.deepEqual(decide({ ...base, usage: out, limitHit: true, manual: true }), toPool('five_hour'), 'a limit hit on a hand-picked account falls back too')
})

test('decide: guards — toggle off, manual pool, auto pool return, unsaved login, busy, cooldown, not out', () => {
  assert.equal(decide({ ...base, enabled: false }).why, 'off')
  assert.equal(decide({ ...base, active: 'pool', manual: true }).why, 'on the pool', 'manual pool pick stays on the pool')
  assert.deepEqual(decide({ ...base, active: 'pool', manual: false }), { action: 'switch', to: 'C', why: 'pool_return', note: POOL_RETURN_NOTE }, 'auto pool returns when a personal account has room')
  assert.equal(decide({ ...base, active: 'X' }).why, 'not a saved account')
  assert.equal(decide({ ...base, busy: true }).why, 'a switch is running')
  const soft = { fiveHour: w(96), weekly: w(10) } // SWITCH_AT, not really out: the cooldown holds
  assert.equal(decide({ ...base, activeUsage: soft, lastAutoAt: NOW - COOLDOWN_MS + 1000 }).why, 'cooldown')
  assert.equal(decide({ ...base, activeUsage: soft, lastAutoAt: NOW - COOLDOWN_MS - 1 }).action, 'switch')
  assert.equal(decide({ ...base, lastAutoAt: NOW - COOLDOWN_MS + 1000 }).action, 'switch', 'really out (OUT_AT): the cooldown does not hold')
  assert.equal(decide({ ...base, activeUsage: { fiveHour: w(94.9), weekly: w(10) } }).why, 'not out')
})

// ---------- the sampler, end to end against fakes ----------
const PEOPLE = () => ({
  A: { email: 'a@example.com', five: 20, week: 10 },
  B: { email: 'b@example.com', five: 10, week: 10, fiveResetsIn: 3 * 3600e3 },
  C: { email: 'c@example.com', five: 40, week: 30, fiveResetsIn: 1 * 3600e3 },
})
async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-auto-'))
  const home = makeAccountHome(root)
  const people = PEOPLE()
  const api = await fakeAnthropic(people)
  Object.assign(process.env, home.env, api.env)
  for (const k of ['FAKE_AUTH', 'FAKE_RESPAWN_FAIL', 'FAKE_RESPAWN_MS', 'FAKE_CLOBBER', 'FAKE_NO_LIVE', 'FAKE_REPLY', 'AGENTVILLE_TERMINAL', 'AGENTVILLE_SAMPLE_MS']) delete process.env[k]
  const dataDir = path.join(root, 'data')
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const credFile = path.join(home.home, '.credentials.json')
  const req = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers: { origin: base, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    const text = await r.text()
    assert.ok(!text.includes(TOKEN_MARK), 'no token in any response')
    return { status: r.status, json: JSON.parse(text) }
  }
  const creds = {}
  // Save A, B and C (A stays Claude's login), then move from the pool to A.
  for (const k of ['A', 'B', 'C']) {
    creds[k] = api.cred(k)
    if (k === 'A') { fs.writeFileSync(credFile, creds.A); await req('POST', '/api/accounts/capture', {}) } else {
      await req('POST', '/api/accounts/add/start', {})
      fs.writeFileSync(credFile, creds[k])
      await req('POST', '/api/accounts/add/finish', {})
    }
  }
  const r = await req('POST', '/api/account/switch', { to: UUID.A, confirm: (await req('GET', '/api/account')).json.confirm })
  assert.equal(r.status, 200)
  const respawns = () => fs.readFileSync(home.log, 'utf8').trim().split('\n').filter((l) => l.includes('"respawn"')).length
  return {
    people, api, dataDir, server, req, creds, respawns, live: () => fs.readFileSync(credFile, 'utf8'),
    async done() { server.close(); await api.close(); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

test('projection: the binding window, and where auto-switch would go (cached readings only)', async () => {
  const t = await setup()
  try {
    t.people.A.fiveResetsIn = 4.6 * 3600e3 // A's window started 24 min ago
    await t.server.sampler.sample() // A at 20 %
    // 20 min of A rising +1 %/min to its 20 % now (the samples are in memory; inject a history).
    const list = t.server.sampler.samples.get(UUID.A), last = list.at(-1)
    list.unshift(...Array.from({ length: 20 }, (_, i) => ({ at: last.at - (20 - i) * 60e3, five: { ...last.five, used: i }, week: { ...last.week, used: last.week.used } })))
    const calls = () => t.api.requests.filter((r) => r.path === '/api/oauth/usage').length
    const n0 = calls()
    let p = (await t.req('GET', '/api/spend')).json.projection
    assert.equal(p.fiveHour.state, 'runsOut')
    assert.deepEqual([p.binding.window, p.binding.at], ['fiveHour', p.fiveHour.at])
    assert.equal(p.weekly.basis, 'flatOut')
    assert.equal(calls(), n0, 'the projection makes no usage calls')
    // B and C not read yet: nothing known to switch to, and the pool is never suggested.
    assert.equal(p.next, null)
    await t.req('GET', '/api/accounts/usage') // the menu reads every account: now the cache knows B has the most weekly room
    p = (await t.req('GET', '/api/spend')).json.projection
    assert.deepEqual(p.next, { to: UUID.B, label: 'b@example.com' })
    await t.req('POST', '/api/autoswitch', { enabled: false })
    assert.equal((await t.req('GET', '/api/spend')).json.projection.next, null, 'auto-switch off: no hint')
  } finally { await t.done() }
})

test('sampler: samples the active account only; when it runs out, switches to an account with room', async () => {
  const t = await setup()
  try {
    const usageCalls = () => t.api.requests.filter((r) => r.path === '/api/oauth/usage').map((r) => r.account)
    const n0 = usageCalls().length
    let d = await t.server.sampler.sample()
    assert.equal(d.why, 'not out')
    assert.deepEqual(usageCalls().slice(n0), ['A'], 'only the active account is sampled')
    assert.equal(t.api.requests.filter((r) => r.path === '/v1/oauth/token').length, 0, 'and nothing is refreshed')
    let spend = (await t.req('GET', '/api/spend')).json
    assert.deepEqual([spend.projection.account, spend.projection.fiveHour.used, spend.projection.fiveHour.state], [UUID.A, 20, 'gathering'])
    assert.equal(spend.autoSwitch.enabled, true, 'on by default')

    const before = t.respawns()
    t.people.A.five = 99
    d = await t.server.sampler.sample()
    assert.deepEqual([d.action, d.to, d.why], ['switch', UUID.B, 'five_hour'])
    assert.equal(t.live(), t.creds.B, "B's login is now Claude's")
    assert.equal(t.respawns() - before, 0, 'an account-to-account switch restarts nothing')
    const log = fs.readFileSync(path.join(t.dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).at(-1)
    assert.deepEqual([log.action, log.auto, log.account, log.restored], ['switch', true, UUID.B, false])
    spend = (await t.req('GET', '/api/spend')).json
    assert.deepEqual([spend.autoSwitch.last.to, spend.autoSwitch.last.toLabel, spend.autoSwitch.last.fromLabel, spend.autoSwitch.last.why, spend.autoSwitch.last.respawned], [UUID.B, 'b@example.com', 'a@example.com', 'five_hour', 0])
    process.platform !== 'win32' && assert.equal(fs.statSync(path.join(t.dataDir, 'autoswitch.json')).mode & 0o777, 0o600)

    // B nears its limit inside the cooldown (SWITCH_AT, not really out): nothing happens.
    t.people.B.five = 96
    d = await t.server.sampler.sample()
    assert.equal(d.why, 'cooldown')
    assert.equal(t.live(), t.creds.B)
  } finally { await t.done() }
})

test('sampler: everything exhausted switches to the pool, then returns when an account frees up; toggle and running switch stop it', async () => {
  const t = await setup()
  try {
    assert.deepEqual((await t.req('POST', '/api/autoswitch', { enabled: false })).json, { enabled: false })
    t.people.A.five = 100
    assert.equal((await t.server.sampler.sample()).why, 'off')
    assert.equal((await t.req('POST', '/api/autoswitch', { enabled: 'yes' })).status, 400)
    await t.req('POST', '/api/autoswitch', { enabled: true })

    // Every account is out: fall back to the pool.
    t.people.A.five = 100; t.people.B.five = 99.5; t.people.C.week = 98 // 2% of C's week: not even a last resort
    let d = await t.server.sampler.sample()
    assert.deepEqual([d.action, d.to, d.why], ['switch', 'pool', 'five_hour'])
    assert.equal((await t.req('GET', '/api/accounts')).json.active, 'pool')

    // Still out on all accounts while on the pool: stay on the pool.
    d = await t.server.sampler.sample()
    assert.deepEqual([d.action, d.why], ['none', 'on the pool'])

    // B's 5-hour window resets: automatically leave the pool back to B.
    t.people.B.five = 0
    await t.req('GET', '/api/accounts/usage?fresh=1')
    d = await t.server.sampler.sample()
    assert.deepEqual([d.action, d.to, d.why], ['switch', UUID.B, 'pool_return'])
    assert.equal((await t.req('GET', '/api/accounts')).json.active, UUID.B)
  } finally { await t.done() }
})

test('sampler: stands aside while a manual switch is running', async () => {
  const t = await setup()
  try {
    // Held open by a slow login check on B after B is written to the credential store.
    t.people.B.five = 100; t.people.B.profileDelayMs = 800
    const confirm = (await t.req('GET', '/api/account')).json.confirm
    const manual = t.req('POST', '/api/account/switch', { to: UUID.B, confirm })
    for (let i = 0; i < 100 && t.live() !== t.creds.B; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal((await t.server.sampler.sample()).why, 'a switch is running')
    assert.equal((await manual).status, 200)
  } finally { await t.done() }
})

test('decide: quarantine accounts — gone at once on the work Wi-Fi, preferred elsewhere', () => {
  const quarantine = new Set(['B', 'D'])
  const fine = { fiveHour: w(20), weekly: w(10) }
  // On the work Wi-Fi a quarantine account leaves at once: not out, auto-switch off, in cooldown.
  const banned = { ...base, active: 'B', activeUsage: fine, onWork: true, quarantine, enabled: false, lastAutoAt: NOW - 1000 }
  assert.deepEqual(decide(banned), { action: 'switch', to: 'C', why: 'quarantine' })
  assert.equal(decide({ ...banned, busy: true }).why, 'a switch is running')
  // Even when every regular account is used up: the one that frees up soonest.
  const spent = new Map([['A', { fiveHour: w(100, 2 * 3600e3), weekly: w(40) }], ['C', { fiveHour: w(100, 600e3), weekly: w(99) }], ['D', fine]])
  assert.deepEqual(decide({ ...banned, usage: spent }), { action: 'switch', to: 'C', why: 'quarantine' })
  assert.deepEqual(decide({ ...banned, usage: new Map() }), { action: 'switch', to: 'A', why: 'quarantine' }, 'usage unknown: still a regular account')
  assert.equal(decide({ ...banned, saved: ['B', 'D'], poolAvailable: false }).why, NO_TARGET_WHY, 'no regular account at all')
  // Out on the work Wi-Fi: regular accounts only.
  const both = new Map([['B', { fiveHour: w(10, 600e3), weekly: w(10) }], ['C', { fiveHour: w(10, 3600e3), weekly: w(10) }]])
  assert.equal(decide({ ...base, usage: both, onWork: true, quarantine }).to, 'C')
  // Out anywhere else: a quarantine account first, even when a regular one resets sooner.
  const regularSooner = new Map([['B', { fiveHour: w(10, 3 * 3600e3), weekly: w(10) }], ['C', { fiveHour: w(10, 600e3), weekly: w(10) }]])
  assert.equal(decide({ ...base, usage: regularSooner, quarantine }).to, 'B')
  // The 10 s check off the work Wi-Fi on a regular account: a quarantine account with room, else stay.
  const prefer = { ...base, active: 'A', activeUsage: null, quarantine, usage: regularSooner, prefer: true }
  assert.deepEqual(decide(prefer), { action: 'switch', to: 'B', why: 'prefer' })
  assert.equal(decide({ ...prefer, usage: new Map([['B', { fiveHour: w(99), weekly: w(10) }], ['C', fine]]) }).why, 'no quarantine account available', 'never to another regular one')
  assert.equal(decide({ ...prefer, active: 'D' }).why, 'not out', 'already on a quarantine account')
  assert.equal(decide({ ...prefer, enabled: false }).why, 'off', 'the preference respects the toggle')
  assert.equal(decide({ ...prefer, lastAutoAt: NOW - 1000 }).why, 'cooldown', 'and the cooldown')
})

test('network rule (every 10 s): off a quarantine account at once on the work Wi-Fi, onto one anywhere else', async () => {
  const t = await setup()
  const settle = () => new Promise((r) => setTimeout(r, 300)) // the check that marking the network starts
  try {
    process.env.AGENTVILLE_NETWORK_ID = 'gw:00:00:00:00:00:01' // fake networks: the real one is never read
    await t.req('PATCH', `/api/accounts/${UUID.B}`, { quarantine: true })
    assert.equal((await t.server.sampler.enforce()).why, 'no work network marked', 'nothing happens until one is marked')

    process.env.AGENTVILLE_NETWORK_ID = 'gw:00:00:00:00:00:0f' // at the office
    assert.equal((await t.req('POST', '/api/network/work', { work: true })).json.current.work, true)
    await settle()
    assert.equal((await t.server.sampler.enforce()).why, 'right kind of account', 'a regular account at the office stays')

    process.env.AGENTVILLE_NETWORK_ID = 'gw:00:00:00:00:00:01' // home again: onto the quarantine account
    let d = await t.server.sampler.enforce()
    assert.deepEqual([d.action, d.to, d.why], ['switch', UUID.B, 'prefer'])
    assert.equal(t.live(), t.creds.B)

    process.env.AGENTVILLE_NETWORK_ID = 'none' // offline: nothing changes
    assert.equal((await t.server.sampler.enforce()).why, 'offline')

    // Back at the office, inside the cooldown and with every regular account used up: off B anyway.
    t.people.A.five = 100; t.people.C.five = 100
    await t.req('GET', '/api/accounts/usage?fresh=1')
    process.env.AGENTVILLE_NETWORK_ID = 'gw:00:00:00:00:00:0f'
    d = await t.server.sampler.enforce()
    assert.deepEqual([d.action, d.why], ['switch', 'quarantine'])
    assert.equal(d.to, UUID.C, 'the regular account that frees up soonest')
    assert.equal(t.live(), t.creds.C)
    assert.equal((await t.req('GET', '/api/spend')).json.autoSwitch.last.why, 'quarantine')

    // Home, but the quarantine account has no room: stay on the regular one.
    t.people.B.five = 100
    await t.req('GET', '/api/accounts/usage?fresh=1')
    process.env.AGENTVILLE_NETWORK_ID = 'gw:00:00:00:00:00:01'
    await t.req('POST', '/api/autoswitch', { enabled: true })
    d = await t.server.sampler.enforce()
    assert.ok(['cooldown', 'no quarantine account available'].includes(d.why), d.why)
    assert.equal(t.live(), t.creds.C)
  } finally { delete process.env.AGENTVILLE_NETWORK_ID; await t.done() }
})

test('decide: soonest weekly reset first only within 36 h, then the 5-hour one', () => {
  const usage = new Map([
    ['B', { fiveHour: w(10, 600e3), weekly: w(10, 7 * 86400e3) }], // 5-hour resets sooner, but its week resets in 7 days
    ['C', { fiveHour: w(10, 3 * 3600e3), weekly: w(30, 2 * 86400e3) }], // week resets in 2 days: use it first
  ])
  assert.deepEqual(decide({ ...base, usage }), { action: 'switch', to: 'B', why: 'five_hour' }, 'neither week resets within 36 h: most weekly room')
  const soon = new Map([['B', usage.get('B')], ['C', { fiveHour: w(10, 3 * 3600e3), weekly: w(30, 20 * 3600e3) }]])
  assert.deepEqual(decide({ ...base, usage: soon }), { action: 'switch', to: 'C', why: 'five_hour' }, 'a week resetting within 36 h goes first')
})

test('AUTO_POOL enables pool fallback only when really out and not banned/proactive/rebalance/prefer', async () => {
  const { AUTO_POOL } = await import('../server/autoswitch.mjs')
  assert.equal(AUTO_POOL, true)
  const out = new Map([...base.usage].map(([k, u]) => [k, { ...u, fiveHour: w(100), weekly: w(100) }]))
  for (const extra of [{}, { limitHit: true }, { manual: true, limitHit: true }, { saved: ['A'] }, { usage: new Map() }]) {
    const d = decide({ ...base, usage: out, poolAvailable: true, activeUsage: { fiveHour: w(100), weekly: w(100) }, ...extra })
    assert.equal(d.to, 'pool', JSON.stringify(extra))
  }
  // Never for soft-out, rebalance, prefer, quarantine ban, or when poolAvailable is false.
  for (const extra of [
    { activeUsage: { fiveHour: w(96), weekly: w(10) } },
    { activeUsage: { fiveHour: w(50), weekly: w(10) }, projectedMs: 60e3 },
    { activeUsage: { fiveHour: w(10), weekly: w(10) }, rebalance: true },
    { activeUsage: { fiveHour: w(10), weekly: w(10) }, prefer: true },
    { activeUsage: { fiveHour: w(10), weekly: w(10) }, onWork: true, quarantine: new Set(['A']) },
    { poolAvailable: false },
  ]) {
    const d = decide({ ...base, usage: out, poolAvailable: true, activeUsage: { fiveHour: w(100), weekly: w(100) }, ...extra })
    assert.notEqual(d.to, 'pool', JSON.stringify(extra))
  }
})
