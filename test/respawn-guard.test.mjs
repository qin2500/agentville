/**
 * Respawn churn (2026-12-09): 46 of 364 account-switch restarts in a day were the same job restarted again within
 * 10 min of its previous one. Each restart throws the session's prompt cache away. The cause: the fleet flips
 * between the pool and a personal account minutes apart (a fresh account runs out in 10-20 min), a profile change
 * restarts every live job, and a busy job the background pass restarted at the end of its turn was restarted again
 * by the next flip a minute later. The background pass also logged all its restarts in one entry when the queue
 * emptied, sometimes hours and several switches later, so each restart's time was lost.
 *
 * Covered here: the 10-minute respawn guard (RESPAWN_GUARD_MS), the deferred restarts of an optional rebalance,
 * out-of-usage switches unchanged, and the per-restart times in the log. Every outside piece is faked (accounts,
 * `claude`, the clock, job activity and stops); only temp dirs are touched.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccount, jobStoppedAt, RESPAWN_GUARD_MS } from '../server/account.mjs'
import { actedStops } from '../server/acted-stops.mjs'

const JOBS = ['aaaa0001', 'aaaa0002']
const MIN = 60_000
const IDLE_MS = 10 * MIN
const POOL_ENV = { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'key', KEEP: '1' }

/**
 * `pool`: start on the pool profile (pool <-> personal flips restart every live job); otherwise on account A with
 * both jobs carrying pool flags, so an A -> B switch restarts them. `activity(short, now)` and `stopped(short, now)`
 * fake the job registry and the scheduler's stop record.
 */
function setup({ pool = false, activity = () => 'idle', stopped = () => 0, onProfile } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-respawn-guard-'))
  const home = path.join(root, 'claude')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ model: 'opus', env: pool ? POOL_ENV : { KEEP: '1' } }, null, 2) + '\n')
  fs.writeFileSync(path.join(home, '.credentials.json'), '{}')
  const jobFile = (short) => path.join(home, 'jobs', short, 'state.json')
  const pooledFlags = () => {
    for (const short of JOBS) {
      fs.mkdirSync(path.dirname(jobFile(short)), { recursive: true })
      fs.writeFileSync(jobFile(short), JSON.stringify({ sessionId: `${short}-s`, state: 'working', respawnFlags: ['--model', 'cc/claude-opus-5-5'], providerEnv: {} }))
    }
  }
  pooledFlags()
  const slots = { A: '{"claudeAiOauth":{"accessToken":"a"}}', B: '{"claudeAiOauth":{"accessToken":"b"}}' }
  let live = slots.A
  const idOf = (text) => Object.keys(slots).find((k) => slots[k] === text) || null
  const accounts = {
    load: async () => [{ id: 'A', label: 'A', orgKind: 'personal' }, { id: 'B', label: 'B', orgKind: 'personal' }],
    readLive: async () => live, identify: async (text) => idOf(text), syncSlot: async () => {},
    activate: async (id) => { live = slots[id] }, checkActive: async (id) => ({ ok: idOf(live) === id }),
    restoreLive: async (text) => { live = text }, readOauthAccount: async () => ({ accountUuid: idOf(live) }), writeOauthAccount: async () => {},
  }
  const clock = { t: 1_000_000 }
  const calls = []
  const run = async (bin, args) => { if (args[0] === 'respawn') calls.push({ id: args[1], at: clock.t }); return { timedOut: false, code: 0, stdout: '', stderr: '' } }
  const dataDir = path.join(root, 'data')
  const account = createAccount({
    dataDir, claudeHome: () => home, accounts, run, bin: async () => '/fake/claude', blocked: () => '', compactor: null,
    activity: async (short) => activity(short, clock.t), stopped: async (short) => stopped(short, clock.t),
    now: () => clock.t, sleep: async (ms) => { clock.t += ms; await new Promise(setImmediate) },
    idleMs: () => IDLE_MS, everyMs: () => 3_000, ...(onProfile && { onProfile }),
  })
  const agents = JOBS.map((j) => ({ id: `agent-${j}`, jobId: j, live: true, harness: 'claude-code', kind: 'job' }))
  const log = () => fs.readFileSync(path.join(dataDir, 'account-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const switchLine = () => log().findLast((e) => e.action === 'switch')
  const done = () => fs.rmSync(root, { recursive: true, force: true })
  return { home, account, agents, calls, clock, log, switchLine, pooledFlags, done }
}
const ids = (calls) => calls.map((c) => c.id)
const statuses = (out) => out.results.map((r) => [r.id, r.status])

test('a second switch within 10 min does not restart an idle job the first one restarted; it waits, then restarts', async () => {
  const t = setup({ pool: true })
  try {
    const first = await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true, reason: 'out' })
    assert.deepEqual(statuses(first), [['aaaa0001', 'respawned'], ['aaaa0002', 'respawned']])
    t.clock.t += 3 * MIN
    const second = await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true, reason: 'out' })
    assert.deepEqual(statuses(second), [['aaaa0001', 'pending'], ['aaaa0002', 'pending']], 'not restarted a second time')
    assert.equal(second.results[0].detail, 'Restarted 3 min ago: waits until it stops or 10 min pass')
    assert.deepEqual(ids(t.calls), ['aaaa0001', 'aaaa0002'])
    // Not dropped: still queued, shown as pending.
    assert.deepEqual((await t.account.status(t.agents)).restarts.map((r) => [r.id, r.status]), [['aaaa0001', 'pending'], ['aaaa0002', 'pending']])
    await t.account.settled()
    assert.deepEqual(ids(t.calls), ['aaaa0001', 'aaaa0002', 'aaaa0001', 'aaaa0002'], 'restarted once the window ended')
    for (const c of t.calls.slice(2)) assert.ok(c.at - t.calls[0].at >= RESPAWN_GUARD_MS, `restarted ${(c.at - t.calls[0].at) / MIN} min after the last`)
    assert.deepEqual((await t.account.status(t.agents)).restarts, [])
  } finally { t.done() }
})

test('the guard lets a job through at once when it has stopped (failed or on a limit) since its last restart', async () => {
  let stopAt = 0
  const t = setup({ pool: true, stopped: (short) => (short === 'aaaa0001' ? stopAt : 0) })
  try {
    await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true })
    const restartedAt = t.clock.t
    t.clock.t += 2 * MIN
    stopAt = restartedAt - MIN // a stop from before that restart does not count
    let out = await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true })
    assert.deepEqual(statuses(out), [['aaaa0001', 'pending'], ['aaaa0002', 'pending']])
    t.clock.t += MIN
    stopAt = t.clock.t - 10e3 // it stopped on the limit after the restart
    // The next background pass restarts it, while aaaa0002 still waits out the guard.
    for (let i = 0; i < 500 && ids(t.calls).length < 3; i++) await new Promise((r) => setTimeout(r, 2)) // it writes files in between
    assert.deepEqual(ids(t.calls).slice(0, 3), ['aaaa0001', 'aaaa0002', 'aaaa0001'])
    assert.ok(t.calls[2].at - restartedAt < RESPAWN_GUARD_MS)
    await t.account.settled()
    assert.deepEqual(ids(t.calls), ['aaaa0001', 'aaaa0002', 'aaaa0001', 'aaaa0002'])
  } finally { t.done() }
})

test('a job found stopped since its last restart is restarted at once by the next switch', async () => {
  const t = setup({ pool: true, stopped: (short, now) => (short === 'aaaa0002' ? now : 0) })
  try {
    await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true })
    t.clock.t += MIN
    const out = await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true })
    assert.deepEqual(statuses(out), [['aaaa0001', 'pending'], ['aaaa0002', 'respawned']])
  } finally { t.done() }
})

test('root cause: a busy job the background pass restarts at its turn end is not restarted again by the next flip', async () => {
  // As on 2026-12-08 19:10 -> 19:11: pool -> personal leaves a busy job queued; its turn ends and the background
  // pass restarts it; a minute later every account is out and the fleet goes back to the pool.
  let busyUntil = 0
  const t = setup({ pool: true, activity: (short, now) => (short === 'aaaa0001' && now < busyUntil ? 'busy' : 'idle') })
  try {
    busyUntil = t.clock.t + 4 * MIN
    const first = await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true, reason: 'out' })
    assert.deepEqual(statuses(first), [['aaaa0001', 'waiting'], ['aaaa0002', 'respawned']])
    await t.account.settled()
    const late = t.calls.find((c) => c.id === 'aaaa0001')
    assert.ok(late && late.at >= busyUntil)
    t.clock.t = late.at + MIN
    const second = await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true, reason: 'out' })
    // aaaa0001 was restarted a minute ago, aaaa0002 five minutes ago (by the first flip): both are held.
    assert.deepEqual(statuses(second), [['aaaa0001', 'pending'], ['aaaa0002', 'pending']])
    assert.equal(second.results[0].detail, 'Restarted 1 min ago: waits until it stops or 10 min pass')
    assert.equal(t.calls.length, 2, 'no second restart inside the window')
    await t.account.settled()
    const again = t.calls.slice(2)
    assert.deepEqual(again.map((c) => c.id).sort(), ['aaaa0001', 'aaaa0002'], 'each restarted once more after its window')
    assert.ok(again.find((c) => c.id === 'aaaa0001').at - late.at >= RESPAWN_GUARD_MS)
  } finally { t.done() }
})

test('root cause: each background restart is logged when it happens, with its own time, and acted-stops uses it', async () => {
  let busyUntil = 0
  const t = setup({ pool: true, activity: (short, now) => (short === 'aaaa0001' && now < busyUntil ? 'busy' : 'idle') })
  try {
    busyUntil = t.clock.t + 25 * MIN // past the idle cap: shown pending first, restarted when its turn ends
    await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true })
    await t.account.settled()
    const restarts = t.log().filter((e) => e.action === 'restart' && !e.switchAt) // the switch's own line has it
    assert.deepEqual(restarts.map((e) => e.results.map((r) => [r.id, r.status])), [[['aaaa0001', 'pending']], [['aaaa0001', 'respawned']]], 'one entry per pass, not one at the end')
    const done = restarts[1].results[0]
    const ran = t.calls.find((c) => c.id === 'aaaa0001').at
    assert.equal(done.at, ran, 'the restart carries the time it ran')
    const acted = actedStops({ accountLog: t.log(), agents: t.agents, now: ran + MIN })
    assert.equal(acted.find((a) => a.jobId === 'aaaa0001').actedAt, ran)
  } finally { t.done() }
})

test('an optional rebalance restarts idle jobs now and leaves busy ones pending until their turn ends, past 10 min', async () => {
  let busyUntil = 0
  const t = setup({ activity: (short, now) => (short === 'aaaa0001' && now < busyUntil ? 'busy' : 'idle') })
  try {
    busyUntil = t.clock.t + 45 * MIN
    const out = await t.account.switchTo({ to: 'B' }, t.agents, { auto: true, reason: 'rebalance', why: { reason: 'rebalance' } })
    assert.deepEqual(statuses(out), [['aaaa0001', 'pending'], ['aaaa0002', 'respawned']])
    assert.equal(out.results[0].detail, 'Busy: switch pending, restarts at its next turn boundary or when it stops')
    assert.deepEqual(ids(t.calls), ['aaaa0002'])
    assert.deepEqual(t.switchLine().restart, { jobs: JOBS, defer: true })
    // Long past the 10-min idle wait: still queued, never given up on, never cut off.
    t.clock.t += 20 * MIN
    for (let i = 0; i < 20; i++) await new Promise(setImmediate)
    assert.deepEqual(ids(t.calls), ['aaaa0002'])
    assert.deepEqual((await t.account.status(t.agents)).restarts.map((r) => [r.id, r.status]), [['aaaa0001', 'pending']])
    await t.account.settled()
    assert.deepEqual(ids(t.calls), ['aaaa0002', 'aaaa0001'])
    assert.ok(t.calls[1].at >= busyUntil, 'restarted at its turn boundary')
    assert.deepEqual((await t.account.status(t.agents)).restarts, [])
  } finally { t.done() }
})

test('a rebalance restarts a busy job as soon as it stops on a limit (a stop is a turn boundary)', async () => {
  let state = 'busy'
  const t = setup({ activity: (short) => (short === 'aaaa0001' ? state : 'idle') })
  try {
    const out = await t.account.switchTo({ to: 'B' }, t.agents, { auto: true, reason: 'rebalance' })
    assert.equal(out.results[0].status, 'pending')
    t.clock.t += 2 * MIN
    state = 'idle' // jobActivity reports a limit or error stop as idle
    await t.account.settled()
    assert.deepEqual(ids(t.calls), ['aaaa0002', 'aaaa0001'])
  } finally { t.done() }
})

test('an out-of-usage switch is unchanged: busy jobs wait up to 10 min, then are left restart pending', async () => {
  for (const opts of [{ auto: true, reason: 'out' }, { auto: true }]) {
    const t = setup({ activity: (short) => (short === 'aaaa0001' ? 'busy' : 'idle') })
    try {
      const at = t.clock.t
      const out = await t.account.switchTo({ to: 'B' }, t.agents, opts)
      assert.deepEqual(statuses(out), [['aaaa0001', 'waiting'], ['aaaa0002', 'respawned']])
      assert.match(out.results[0].detail, /^Busy: restarts at its next turn boundary \(up to 10 min\)$/)
      assert.deepEqual(t.switchLine().restart, { jobs: JOBS })
      const later = await t.account.settled()
      assert.deepEqual(later.map((r) => [r.id, r.status]), [['aaaa0001', 'pending']])
      assert.match(later[0].detail, /Still busy after 10 min: restart pending/)
      assert.ok(t.clock.t - at >= IDLE_MS && t.clock.t - at < IDLE_MS + 10e3, 'given up at the cap, as before')
      assert.deepEqual(ids(t.calls), ['aaaa0002'])
    } finally { t.done() }
  }
})

test('an idle job on an out-of-usage switch restarts at once, and a busy one at its turn boundary within the cap', async () => {
  let busyUntil = 0
  const t = setup({ activity: (short, now) => (short === 'aaaa0001' && now < busyUntil ? 'busy' : 'idle') })
  try {
    busyUntil = t.clock.t + 2 * MIN
    const out = await t.account.switchTo({ to: 'B' }, t.agents, { auto: true, reason: 'out' })
    assert.deepEqual(statuses(out), [['aaaa0001', 'waiting'], ['aaaa0002', 'respawned']])
    await t.account.settled()
    assert.deepEqual(ids(t.calls), ['aaaa0002', 'aaaa0001'])
    assert.ok(t.calls[1].at >= busyUntil && t.calls[1].at < busyUntil + 5e3, 'no slower than before')
  } finally { t.done() }
})

test('a manual switch restarts like an out-of-usage one, and the guard applies to it too', async () => {
  const t = setup({ pool: true })
  try {
    const confirm = async () => (await t.account.status(t.agents)).confirm
    let out = await t.account.switchTo({ to: 'personal', confirm: await confirm() }, t.agents)
    assert.deepEqual(statuses(out), [['aaaa0001', 'respawned'], ['aaaa0002', 'respawned']])
    t.clock.t += RESPAWN_GUARD_MS // the window has ended
    out = await t.account.switchTo({ to: 'pool', confirm: await confirm() }, t.agents)
    assert.deepEqual(statuses(out), [['aaaa0001', 'respawned'], ['aaaa0002', 'respawned']])
    t.clock.t += MIN
    out = await t.account.switchTo({ to: 'personal', confirm: await confirm() }, t.agents)
    assert.deepEqual(statuses(out), [['aaaa0001', 'pending'], ['aaaa0002', 'pending']])
  } finally { t.done() }
})

test('jobStoppedAt: a failed or limit-parked record gives its time; working, a question, or active again gives 0', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-respawn-stop-'))
  try {
    const dir = path.join(home, 'jobs', 'aaaa0001')
    fs.mkdirSync(dir, { recursive: true })
    const put = (s) => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(s))
    const at = '2026-12-09T10:00:00.000Z'
    put({ state: 'failed', updatedAt: at })
    assert.equal(await jobStoppedAt(home, 'aaaa0001'), Date.parse(at))
    put({ state: 'blocked', detail: "You've hit your 5-hour limit · resets 2pm", updatedAt: at })
    assert.equal(await jobStoppedAt(home, 'aaaa0001'), Date.parse(at))
    put({ state: 'blocked', detail: 'API Error: 529 overloaded' })
    assert.equal(await jobStoppedAt(home, 'aaaa0001'), Infinity, 'no time on the record: counts as a stop since')
    put({ state: 'blocked', detail: 'awaiting your yes', updatedAt: at })
    assert.equal(await jobStoppedAt(home, 'aaaa0001'), 0)
    put({ state: 'failed', tempo: 'active', updatedAt: at })
    assert.equal(await jobStoppedAt(home, 'aaaa0001'), 0)
    put({ state: 'working', updatedAt: at })
    assert.equal(await jobStoppedAt(home, 'aaaa0001'), 0)
    assert.equal(await jobStoppedAt(home, 'ffff0000'), 0)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})

test('off_pool: leaving the pool restarts the idle job now and leaves the busy one pending until idle', async () => {
  let busyUntil = 0
  const t = setup({ pool: true, activity: (short, now) => (short === 'aaaa0001' && now < busyUntil ? 'busy' : 'idle') })
  try {
    busyUntil = t.clock.t + 45 * MIN
    const out = await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true, reason: 'off_pool', why: { reason: 'off_pool' } })
    assert.deepEqual(statuses(out), [['aaaa0001', 'pending'], ['aaaa0002', 'respawned']])
    assert.deepEqual(ids(t.calls), ['aaaa0002'])
    const entry = t.switchLine()
    assert.deepEqual(entry.restart, { jobs: JOBS, profile: true, defer: true })
    assert.equal(entry.why.reason, 'off_pool')
    t.clock.t += 20 * MIN
    for (let i = 0; i < 20; i++) await new Promise(setImmediate)
    assert.deepEqual(ids(t.calls), ['aaaa0002'], 'never given up on while busy')
    await t.account.settled()
    assert.deepEqual(ids(t.calls), ['aaaa0002', 'aaaa0001'])
    assert.ok(t.calls[1].at >= busyUntil)
  } finally { t.done() }
})

test('off_pool: the VPN hook runs once at the switch and does not wait for deferred jobs', async () => {
  const hooks = []
  let busy = true
  const t = setup({ pool: true, activity: () => (busy ? 'busy' : 'idle'), onProfile: async (p) => { hooks.push([p, t.calls.length]); return null } })
  try {
    const out = await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true, reason: 'off_pool' })
    assert.deepEqual(hooks, [['personal', 0]], 'once, before any restart')
    assert.deepEqual(statuses(out), [['aaaa0001', 'pending'], ['aaaa0002', 'pending']])
    busy = false
    await t.account.settled()
    assert.deepEqual(hooks.length, 1)
  } finally { t.done() }
})

test('entering the pool is still prompt: busy jobs wait the usual cap, then are left restart pending', async () => {
  let busy = false
  const t = setup({ pool: true, activity: () => (busy ? 'busy' : 'idle') })
  try {
    await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true, reason: 'off_pool' })
    t.clock.t += 11 * MIN // past the respawn guard
    busy = true
    const out = await t.account.switchTo({ to: 'pool' }, t.agents, { auto: true, reason: 'out' })
    assert.deepEqual(t.switchLine().restart, { jobs: JOBS, profile: true })
    assert.ok(out.results.every((r) => r.status === 'waiting' || r.status === 'pending'))
    assert.notEqual(out.results[0].detail, 'Busy: switch pending, restarts at its next turn boundary or when it stops')
    busy = false
    await t.account.settled()
  } finally { t.done() }
})

test('a manual switch off the pool is still prompt (not deferred)', async () => {
  const t = setup({ pool: true })
  try {
    const out = await t.account.switchTo({ to: 'personal' }, t.agents, { auto: true, reason: 'manual' })
    assert.deepEqual(statuses(out), [['aaaa0001', 'respawned'], ['aaaa0002', 'respawned']])
    assert.deepEqual(t.switchLine().restart, { jobs: JOBS, profile: true })
  } finally { t.done() }
})
