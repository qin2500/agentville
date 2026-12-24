/**
 * An account switch that is cut short: the switch line is written before any restart and names the jobs to restart, so
 * a server that dies in between (or a `claude respawn` that fails) leaves restarts that resumeRestarts finishes later.
 * The real createAccount over a temp folder; the accounts, `claude`, the jobs, the clock and the queue's sleep are fake.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createAccount } from '../server/account.mjs'

const MIN = 60_000, H = 60 * MIN
const NOW = 1_800_000_000_000
const CHECK_MS = 2000 // the check of the new login takes this long: the change is recorded after it
const [J1, J2, J3, J4] = ['aaaa0001', 'aaaa0002', 'aaaa0003', 'aaaa0004']
const POOL_ENV = { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_API_KEY: 'key' }
const never = () => new Promise(() => {})

/**
 * `pool`: start on the pool; otherwise on account A. `flagged`: jobs with leftover pool settings (an account -> account
 * switch restarts only those). `respawnMs`: what one restart takes.
 * `w.jobs[short]`: `{ liveSince, live, busy }`. `w.respawnOf(short)`: what `claude respawn` answers: 'ok' (default),
 * 'fail', 'terminal', a promise of one of them, or it throws.
 */
function world(t, { pool = true, jobs = [J1, J2], flagged = [], respawnMs = 5000 } = {}) {
  t.mock.method(console, 'warn', () => {})
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentville-switch-crash-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'claude'), dataDir = path.join(root, 'data'), logFile = path.join(dataDir, 'account-log.jsonl')
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
  fs.mkdirSync(dataDir)
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ env: pool ? POOL_ENV : {} }) + '\n')
  fs.writeFileSync(path.join(home, '.credentials.json'), '{}')
  const w = { t: NOW, jobs: {}, respawns: [], checks: [], told: [], respawnOf: () => 'ok', dataDir, logFile }
  for (const short of jobs) {
    w.jobs[short] = { liveSince: NOW - H, live: true, busy: false }
    fs.mkdirSync(path.join(home, 'jobs', short), { recursive: true })
    fs.writeFileSync(path.join(home, 'jobs', short, 'state.json'), JSON.stringify({ sessionId: `${short}-s`, state: 'working', respawnFlags: flagged.includes(short) ? ['--model', 'cc/claude-opus-5-5'] : [], providerEnv: {} }))
  }
  /** The user has `short` open in a terminal: a live interactive session of its session id. */
  w.openTerminal = (short) => fs.writeFileSync(path.join(home, 'sessions', `${short}.json`), JSON.stringify({ pid: process.pid, kind: 'interactive', sessionId: `${short}-s` }))
  w.log = () => fs.readFileSync(logFile, 'utf8').split('\n').flatMap((l) => { try { return JSON.parse(l) ?? [] } catch { return [] } })
  w.write = (...lines) => fs.writeFileSync(logFile, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''))
  w.scan = () => Object.entries(w.jobs).map(([short, j]) => ({ id: `agent-${short}`, jobId: short, harness: 'claude-code', kind: 'job', live: j.live, liveSince: j.liveSince, limitStopAt: j.limitStopAt || 0, ...j.extra }))

  let live = 'A'
  const accounts = {
    load: async () => ['A', 'B'].map((id) => ({ id, label: id, orgKind: 'personal' })),
    readLive: async () => live, identify: async (x) => x, syncSlot: async () => {}, activate: async (id) => { live = id },
    checkActive: async () => { w.t += CHECK_MS; return w.check?.() ?? { ok: true } }, restoreLive: async (x) => { live = x },
    readOauthAccount: async () => ({}), writeOauthAccount: async () => {},
  }
  let naps = [], parked = () => {}
  /** A server over the same folder: the first one, or a new one after the last died (nothing of that one runs on). */
  w.start = (options = {}) => {
    naps = []
    w.account = createAccount({
      dataDir, claudeHome: () => home, accounts, bin: async () => '/fake/claude', blocked: () => w.blocked || '', compactor: null, now: () => w.t,
      idleMs: () => 10 * MIN, everyMs: () => 3000, permBusy: () => Boolean(w.permBusy), stopped: async () => 0, onProfile: async () => { w.t += 20_000 },
      onTerminalJobs: (shorts) => { w.told.push(shorts) },
      sleep: (ms) => new Promise((wake) => { naps.push({ at: w.t + ms, wake }); parked() }),
      activity: async (short, opts) => { w.checks.push([short, opts]); await w.onCheck?.(short); const j = w.jobs[short]; return !j.live ? 'gone' : j.busy ? 'busy' : 'idle' },
      run: async (_bin, [cmd, short]) => {
        if (cmd !== 'respawn') return { code: 0, stdout: '{}', stderr: '' }
        w.respawns.push({ short, at: w.t, log: w.log() })
        const how = await w.respawnOf(short)
        w.t += respawnMs
        if (how === 'fail') return { code: 3, stdout: '', stderr: 'Error: daemon not reachable' }
        if (how === 'terminal') return { code: 1, stdout: '', stderr: 'This session is running in another terminal' }
        w.jobs[short].liveSince = w.t
        return { code: 0, stdout: '', stderr: '' }
      },
      ...options,
    })
    return w.account
  }
  /** Time passes: each wait of the restart queue that is due ends, and its pass runs to the next wait (or the end). */
  w.pass = async (ms) => {
    const end = w.t + ms
    for (;;) {
      const nap = naps.filter((n) => n.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!nap) break
      naps = naps.filter((n) => n !== nap)
      w.t = Math.max(w.t, nap.at)
      const next = new Promise((r) => { parked = r })
      nap.wake()
      await Promise.race([next, w.account.settled()])
    }
    w.t = Math.max(w.t, end)
  }
  /** `n` minutes of the sampler: a scan each minute. -> all the jobs it put back. */
  w.minutes = async (n) => {
    const queued = []
    for (let i = 0; i < n; i++) { queued.push(...(await w.account.resumeRestarts(w.scan())).queued); await w.pass(MIN) }
    return queued
  }
  w.switchTo = (to, meta) => w.account.switchTo({ to }, w.scan(), { auto: true, reason: 'out', ...meta })
  /** The switch to `to`, with the server dying at the point `at(stop)` sets up: it calls `stop()` there, which never returns. */
  w.dieDuring = async (to, at, meta) => {
    await new Promise((dead, failed) => {
      at(() => { dead(); return never() })
      w.switchTo(to, meta).then(() => failed(new Error('the switch finished')), failed)
    })
    w.onCheck = null; w.respawnOf = () => 'ok'
    w.start()
  }
  w.restarted = () => w.respawns.map((r) => r.short)
  w.start()
  return w
}

const switchLine = (w) => w.log().findLast((e) => e.action === 'switch')

test('the switch line is on disk before any restart, with the time the login was confirmed; the results follow in their own line', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3] })
  w.jobs[J3].busy = true
  const why = { reason: 'off_pool' }
  const out = await w.switchTo('personal', { reason: 'off_pool', why })
  const S = NOW + CHECK_MS
  const line = { at: S, action: 'switch', from: 'pool', to: 'personal', account: null, auto: true, why, verified: true, restored: false, restart: { jobs: [J1, J2, J3], profile: true, defer: true } }
  assert.deepEqual(w.respawns[0].log, [line], 'all there is when the first restart runs')
  assert.ok(w.respawns[0].at >= S + 20_000, 'the VPN step came between')
  const [first, results, ...rest] = w.log()
  assert.deepEqual(first, line)
  assert.deepEqual([results.action, results.switchAt, results.results], ['restart', S, out.results])
  assert.deepEqual(rest, [])
  assert.deepEqual(out.results.map((r) => [r.id, r.status]), [[J1, 'respawned'], [J2, 'respawned'], [J3, 'pending']])
  assert.equal(await w.account.lastChangeAt(), S)
  assert.equal(await w.start().lastChangeAt(), S, 'read back from the log')
})

test('account -> account: the change is recorded before the compaction, whose report is in the later line', async (t) => {
  const w = world(t, { pool: false })
  let seen
  const compact = async ({ respawn }) => { seen = w.log(); w.t += MIN; await respawn(J1); return [{ id: J1, agentId: `agent-${J1}`, status: 'compacted', before: 400, after: 100 }] }
  w.start({ compactor: { compact } })
  const before = w.scan()
  await w.switchTo('B')
  assert.deepEqual(seen.map((e) => [e.action, e.at, e.account, e.restart]), [['switch', NOW + CHECK_MS, 'B', { jobs: [] }]])
  const last = w.log().at(-1)
  assert.deepEqual([last.action, last.switchAt, last.compaction.map((c) => c.status), last.results.map((r) => r.status)], ['restart', NOW + CHECK_MS, ['compacted'], ['respawned', 'unchanged']])
  assert.deepEqual((await w.account.resumeRestarts(before)).queued, [], 'the line names no job')
})

test('lastChangeAt: the same after an Undo, a failed switch that was put back changes nothing, and two readers at once agree', async (t) => {
  const w = world(t)
  await w.switchTo('personal')
  const S = NOW + CHECK_MS
  w.check = () => ({ ok: false, reason: 'signed in to a different account' })
  assert.equal((await w.switchTo('B')).restored, true)
  assert.equal(await w.account.lastChangeAt(), S)
  assert.deepEqual(await Promise.all([w.start().lastChangeAt(), w.account.lastChangeAt()]), [S, S])
  await w.account.undo()
  const undone = w.log().at(-1)
  assert.equal(undone.action, 'undo')
  assert.equal(await w.account.lastChangeAt(), undone.at)
  assert.equal(await w.start().lastChangeAt(), undone.at)
})

test('the server dies before the first restart: the next one restarts the jobs of the switch, and only those', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3] })
  w.jobs[J3].live = false // dormant: not part of the switch
  await w.dieDuring('personal', (stop) => { w.onCheck = stop })
  assert.deepEqual(w.log().map((e) => e.action), ['switch'])
  w.jobs[J3].live = true // running again, by its start time from before the change
  assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [J1, J2])
  assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [], 'queued already')
  assert.deepEqual(w.restarted(), [], 'the queue restarts them, not the call')
  await w.minutes(30)
  assert.deepEqual(w.restarted(), [J1, J2])
  assert.deepEqual(w.log().filter((e) => e.action === 'resume-restarts').map((e) => [e.queued, e.switchAt]), [[[J1, J2], NOW + CHECK_MS]])
})

test('the server dies in the middle of the restarts: the ones done are left alone, a busy job waits for the end of its turn', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3, J4] })
  w.jobs[J4].busy = true
  await w.dieDuring('personal', (stop) => { w.respawnOf = (short) => (short === J2 ? stop() : 'ok') })
  assert.deepEqual(w.restarted(), [J1, J2])
  w.respawns.length = 0; w.checks.length = 0
  assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [J2, J3, J4])
  assert.deepEqual((await w.account.status(w.scan())).restarts, [J2, J3, J4].map((id) => ({ id, status: 'waiting' })))
  await w.minutes(45)
  assert.deepEqual(w.restarted(), [J2, J3], 'the busy one is never cut off')
  assert.deepEqual(w.checks[0], [J2, { shellIdle: true }], 'waited for as in a change of profile')
  assert.deepEqual((await w.account.status(w.scan())).restarts.map((r) => [r.id, r.status]), [[J4, 'pending']], 'nor given up on')
  w.jobs[J4].busy = false
  await w.minutes(30)
  assert.deepEqual(w.restarted(), [J2, J3, J4])
})

test('the restart whose command never returned did go through: that job started after the change and is left alone', async (t) => {
  const w = world(t)
  await w.dieDuring('personal', (stop) => { w.respawnOf = (short) => { w.jobs[short].liveSince = w.t; return stop() } })
  assert.deepEqual(await w.minutes(30), [J2])
  assert.deepEqual(w.restarted(), [J1, J2])
})

test('a deferred switch stays deferred for the next server: a busy job is pending at once', async (t) => {
  const w = world(t)
  w.jobs[J2].busy = true
  await w.dieDuring('personal', (stop) => { w.onCheck = stop }, { reason: 'off_pool' })
  await w.minutes(1)
  assert.match(w.log().at(-1).results.find((r) => r.id === J2).detail, /^Busy: switch pending/)
})

const OLD = { at: NOW - MIN, action: 'switch', from: 'pool', to: 'personal', account: null, auto: true, restarts: 'deferred', verified: true, restored: false, results: [{ id: J1, status: 'respawned' }, { id: J2, status: 'waiting' }] }
const NEW = { at: NOW - MIN, action: 'switch', from: 'pool', to: 'personal', account: null, auto: true, verified: true, restored: false, restart: { jobs: [J1, J2], profile: true } }
const RESTORED = { at: NOW - 1000, action: 'switch', from: 'personal', to: 'personal', account: 'B', auto: true, verified: false, restored: true, reason: 'x', results: [] }

/** An hour of scans after a start over this log restarts nothing. */
async function nothing(t, lines, change = () => {}) {
  const w = world(t)
  w.write(...lines)
  change(w)
  assert.deepEqual(await w.minutes(60), [])
  assert.deepEqual([w.restarted(), w.checks, w.told], [[], [], []])
  assert.ok(!w.log().some((e) => e.action === 'resume-restarts'))
  return w
}

test('the first start after this deploys: a last line in the old format restarts nothing, though every live job is older than it', async (t) => {
  const w = await nothing(t, [OLD])
  assert.ok(w.scan().every((a) => a.live && a.liveSince < OLD.at))
  assert.equal(await w.account.lastChangeAt(), OLD.at)
  for (const agents of [undefined, null, [], [null], w.scan(), [...w.scan(), ...w.scan()]]) assert.deepEqual(await w.account.resumeRestarts(agents), { queued: [] })
  await t.test('nor with a later restored switch, background restarts, or a line of ours before it', async (t) => {
    await nothing(t, [OLD, { at: NOW - 500, action: 'restart', results: [{ id: J1, status: 'failed' }] }, RESTORED])
    await nothing(t, [NEW, { ...OLD, at: NOW - 500 }])
  })
})

test('nothing is restarted after an Undo, for an unknown start time, a dormant job, another app\'s job, or without a usable line', async (t) => {
  await nothing(t, [NEW, { at: NOW - 500, action: 'undo', backup: 'x', profile: 'pool' }])
  await nothing(t, [NEW], (w) => { w.jobs[J1].liveSince = 0; w.jobs[J2].liveSince = undefined })
  await nothing(t, [NEW], (w) => { w.jobs[J1].live = false; w.jobs[J2].live = false })
  await nothing(t, [NEW], (w) => { for (const j of Object.values(w.jobs)) j.extra = { owner: 'other-app' } })
  await nothing(t, [NEW], (w) => { for (const j of Object.values(w.jobs)) j.liveSince = NEW.at + 1 })
  await nothing(t, [NEW, { ...RESTORED, restored: false, restoreFailed: 'error' }])
  await nothing(t, [RESTORED])
  for (const restart of [null, {}, { jobs: 'all' }, { jobs: [] }, { jobs: ['bbbb0009'] }]) await nothing(t, [{ ...NEW, restart }])
  await nothing(t, ['', 'null', '{"at":'])
})

test('the same line does restart them otherwise, also when a later switch was put back or the log ends in a broken line', async (t) => {
  for (const after of [[], [RESTORED], [{ at: NOW, action: 'drift' }, 'null', '{"at":']]) {
    const w = world(t)
    w.write(NEW, ...after)
    assert.deepEqual(await w.minutes(30), [J1, J2])
  }
})

test('account -> account: no job is restarted unless the line names it; one that stays busy is given up on, as before', async (t) => {
  const none = world(t, { pool: false })
  await none.dieDuring('B', (stop) => { none.start({ compactor: { compact: stop } }) })
  assert.deepEqual(none.log().map((e) => [e.action, e.restart]), [['switch', { jobs: [] }]])
  assert.deepEqual(await none.minutes(60), [])
  assert.deepEqual(none.restarted(), [])

  const w = world(t, { pool: false, flagged: [J2] })
  await w.dieDuring('B', (stop) => { w.onCheck = stop })
  assert.deepEqual(switchLine(w).restart, { jobs: [J2] })
  w.jobs[J2].busy = true
  assert.deepEqual(await w.minutes(60), [J2], 'put on the queue once, not again after it is given up on')
  assert.deepEqual(w.log().at(-1).results.map((r) => [r.id, r.status]), [[J2, 'pending']])
  assert.deepEqual((await w.account.status(w.scan())).restarts.map((r) => [r.id, r.status]), [[J2, 'pending']])
  w.jobs[J2].busy = false
  await w.minutes(30)
  assert.deepEqual(w.restarted(), [], 'left to the user')
})

test('a failed restart is tried again after about 2, 4, 8, then every 15 minutes, until the job has started after the change', async (t) => {
  for (const how of ['fail', 'terminal']) {
    const w = world(t)
    w.respawnOf = (short) => (short === J1 ? how : 'ok')
    const out = await w.switchTo('personal')
    assert.deepEqual(out.results.map((r) => r.status), [how === 'fail' ? 'failed' : 'skipped', 'respawned'])
    await w.minutes(65)
    const tries = w.respawns.filter((r) => r.short === J1).map((r) => r.at)
    const gaps = tries.slice(1).map((at, i) => (at - tries[i]) / MIN)
    assert.equal(gaps.length, 6, `${how}: ${gaps}`)
    for (const [i, wait] of [2, 4, 8, 15, 15, 15].entries()) assert.ok(gaps[i] >= wait && gaps[i] <= wait + 1.5, `${how}: try ${i + 2} after ${gaps[i]} min`)
    assert.deepEqual(w.restarted().filter((s) => s === J2), [J2], 'the other one restarted once')

    w.respawnOf = () => 'ok'
    await w.minutes(16)
    assert.equal(w.respawns.length, tries.length + 2)
    await w.minutes(60)
    assert.equal(w.respawns.length, tries.length + 2, 'it started after the change: done')
  }
})

test('a job the user restarted by hand is not tried again', async (t) => {
  const w = world(t, { jobs: [J1] })
  w.respawnOf = () => 'fail'
  await w.switchTo('personal')
  w.jobs[J1].liveSince = w.t
  assert.deepEqual(await w.minutes(60), [])
  assert.equal(w.respawns.length, 1)
})

test('an Undo ends the tries of the switch before', async (t) => {
  const w = world(t)
  w.respawnOf = () => 'fail'
  await w.switchTo('personal')
  await w.account.undo()
  assert.deepEqual(await w.minutes(60), [])
})

test('a job that missed its restart off the pool is taken over by the next account switch, also when the server restarts in between', async (t) => {
  for (const crash of [false, true]) {
    const w = world(t)
    w.respawnOf = (short) => (short === J2 ? 'fail' : 'ok')
    await w.switchTo('personal') // J2 still runs on the pool
    if (crash) w.start()
    await w.switchTo('B')
    assert.deepEqual(switchLine(w).restart, { jobs: [J2], profile: true }, 'and not J1, which has restarted')
    w.respawnOf = () => 'ok'
    w.respawns.length = 0
    w.start()
    await w.minutes(20)
    assert.deepEqual(w.restarted(), [J2])
    await w.switchTo('A')
    assert.deepEqual(switchLine(w).restart, { jobs: [] }, 'done')
  }
})

test('the next account switch takes over no job that has just restarted, and none of an account switch before it', async (t) => {
  const w = world(t)
  const before = w.scan()
  await w.switchTo('personal')
  await w.account.switchTo({ to: 'B' }, before, { auto: true, reason: 'out' }) // a scan from before the restarts
  assert.deepEqual(switchLine(w).restart, { jobs: [] })
  const x = world(t, { pool: false, flagged: [J2] })
  x.respawnOf = () => 'fail'
  await x.switchTo('B')
  assert.deepEqual(switchLine(x).restart, { jobs: [J2] })
  await x.switchTo('A')
  assert.deepEqual(switchLine(x).restart, { jobs: [] }, 'its settings are clean by now, and it is on the right login')
})

test('a job being restarted, or just restarted, is not queued again by a scan from before', async (t) => {
  const w = world(t, { jobs: [J1] })
  w.respawnOf = () => 'fail'
  await w.switchTo('personal')
  await w.minutes(2)
  const before = w.scan()
  let done, running
  const started = new Promise((r) => { running = r })
  w.respawnOf = () => { running(); return new Promise((r) => { done = r }) }
  assert.deepEqual((await w.account.resumeRestarts(before)).queued, [J1])
  const passed = w.pass(MIN)
  await started
  w.t += 5 * MIN // the wait after the first failure is long over
  assert.deepEqual((await w.account.resumeRestarts(before)).queued, [], 'its restart runs now')
  done('ok')
  await passed
  assert.deepEqual((await w.account.resumeRestarts(before)).queued, [], 'it has restarted')
  await w.pass(30 * MIN)
  assert.equal(w.respawns.length, 2)
})

test('nothing is put back while switching is blocked or a switch or a permission-mode switch runs', async (t) => {
  const w = world(t)
  w.write(NEW)
  w.blocked = 'off'
  assert.deepEqual(await w.minutes(3), [])
  w.blocked = ''; w.permBusy = true
  assert.deepEqual(await w.minutes(3), [])
  w.permBusy = false
  // A switch begins while the jobs' files are read.
  const read = w.account.resumeRestarts(w.scan())
  let during
  w.check = () => { during = w.account.resumeRestarts(w.scan()); return { ok: false, reason: 'signed in to a different account' } }
  const out = await w.switchTo('B')
  assert.equal(out.restored, true)
  assert.deepEqual([(await read).queued, (await during).queued], [[], []])
  assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [J1, J2], 'after it they are')
})

test('a switch that breaks off after its line, or a queue that stops on an error: the jobs are still restarted', async (t) => {
  const thrown = world(t, { jobs: [J1] })
  thrown.write(NEW)
  thrown.respawnOf = () => { throw new Error('spawn failed') }
  await thrown.minutes(30)
  assert.deepEqual(thrown.respawns.map((r) => Math.floor((r.at - NOW) / MIN)), [0, 3, 8, 17], 'with the same waits, at the next scan after each')

  const w = world(t)
  w.onCheck = () => { throw new Error('registry unreadable') }
  await assert.rejects(w.switchTo('personal'))
  assert.equal(w.account.isBusy(), false)
  assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [J1, J2])
  await w.pass(3000) // the background pass breaks too
  assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [], 'not at every scan')
  w.onCheck = null
  await w.minutes(4)
  assert.deepEqual(w.restarted(), [J1, J2])
})

test('a log that can\'t be written does not stop the switch: the login has changed, so the jobs restart, now and later', async (t) => {
  const w = world(t)
  fs.mkdirSync(w.logFile)
  w.log = () => []
  w.respawnOf = (short) => (short === J1 ? 'fail' : 'ok')
  const out = await w.switchTo('personal')
  assert.deepEqual(out.results.map((r) => r.status), ['failed', 'respawned'])
  assert.equal(await w.account.lastChangeAt(), NOW + CHECK_MS)
  w.respawnOf = () => 'ok'
  assert.deepEqual(await w.minutes(10), [J1])
})

test('respawnStale takes a job refused on the new login while the switch was still restarting others, up to 10 min after its end', async (t) => {
  const run = async (after, stop) => {
    const w = world(t, { pool: false, jobs: [J1] })
    w.start({ compactor: { compact: async () => { w.t += 5 * MIN; return [] } } })
    await w.switchTo('B')
    const S = await w.account.lastChangeAt()
    assert.equal(w.t, S + 5 * MIN)
    w.t += after
    w.jobs[J1].limitStopAt = S + stop
    return w.account.respawnStale([`agent-${J1}`], w.scan())
  }
  assert.deepEqual((await run(0, 1000)).queued, [J1])
  assert.deepEqual((await run(0, -1000)).queued, [], 'refused on the old login')
  assert.deepEqual((await run(10 * MIN, 1000)).queued, [J1])
  assert.deepEqual(await run(10 * MIN + 1, 1000), { queued: [], reason: 'no recent account switch' })
})

test('onTerminalJobs hears of each job open in a terminal once per change to or from the pool', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3] })
  w.openTerminal(J1)
  w.respawnOf = (short) => (short === J2 ? 'terminal' : 'ok')
  await w.switchTo('personal')
  assert.deepEqual(w.told, [[J1], [J2]], 'the one seen open, and the one `claude respawn` refused')
  assert.deepEqual(switchLine(w).restart.jobs, [J2, J3])
  await w.minutes(60)
  assert.ok(w.restarted().filter((s) => s === J2).length > 3, 'tried again')
  w.start()
  await w.minutes(60)
  assert.deepEqual(w.told, [[J1], [J2]], 'not told again, nor by the next server')
  w.jobs[J3].liveSince = w.t
  await w.switchTo('pool')
  assert.deepEqual(w.told.slice(2), [[J1], [J2]], 'the next change is a new one')
})

test('onTerminalJobs is not called between two accounts, and a listener that fails does not fail the switch', async (t) => {
  const between = world(t, { pool: false, flagged: [J2] })
  between.openTerminal(J1)
  between.respawnOf = () => 'terminal'
  await between.switchTo('B')
  await between.minutes(10)
  assert.ok(between.respawns.length > 1)
  assert.deepEqual(between.told, [])
  for (const onTerminalJobs of [() => { throw new Error('x') }, async () => { throw new Error('x') }]) {
    const w = world(t)
    w.start({ onTerminalJobs })
    w.openTerminal(J1)
    assert.deepEqual((await w.switchTo('personal')).results.map((r) => [r.id, r.status]), [[J2, 'respawned']])
  }
})

/** The jobs whose restart for the last change is still to come. */
const due = (w) => Object.keys(w.jobs).filter((short) => w.account.restartDue(short))

test('restartDue: true while a job of the switch waits for its restart, false once it has restarted; the same for the next server', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3, J4] })
  w.jobs[J2].busy = true
  w.jobs[J4].live = false // dormant: not part of the switch
  w.respawnOf = (short) => (short === J3 ? 'fail' : 'ok')
  assert.deepEqual(due(w), [], 'no change yet')
  let during
  w.onCheck = () => { during ??= due(w) }
  await w.switchTo('personal')
  assert.deepEqual(during, [J1, J2, J3], 'from the moment the login has changed')
  assert.deepEqual(due(w), [J2, J3], 'one is busy, one failed and is tried again')
  await w.minutes(30)
  assert.deepEqual(due(w), [J2, J3], 'never given up on')

  w.start()
  assert.deepEqual(due(w), [], 'the log is not read yet')
  await w.account.resumeRestarts(w.scan()) // the sampler does this first
  assert.deepEqual(due(w), [J1, J2, J3], 'J1 too: only its start time tells this server that it has restarted (autoswitch.mjs `early` looks at that first)')
  w.jobs[J2].busy = false
  w.respawnOf = () => 'ok'
  await w.minutes(30)
  assert.deepEqual([w.jobs[J2].liveSince, w.jobs[J3].liveSince].map((at) => at > NOW), [true, true])
  assert.deepEqual([J2, J3].map((short) => w.account.restartDue(short)), [false, false])
  assert.equal(w.account.restartDue('bbbb0009'), false)
})

test('restartDue: false for a job open in a terminal, which nothing restarts, also for the next server', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3] })
  w.openTerminal(J1)
  w.jobs[J3].busy = true
  w.respawnOf = () => 'terminal'
  await w.switchTo('personal')
  assert.deepEqual(switchLine(w).restart.jobs, [J2, J3])
  assert.deepEqual(due(w), [J3], 'neither the one seen open, nor the one `claude respawn` refused')
  w.start()
  await w.account.resumeRestarts(w.scan())
  assert.deepEqual(due(w), [J3])
})

test('restartDue: false after an Undo, for a job given up on, and for a line in the old format', async (t) => {
  const undone = world(t)
  undone.respawnOf = () => 'fail'
  await undone.switchTo('personal')
  assert.deepEqual(due(undone), [J1, J2])
  await undone.account.undo()
  assert.deepEqual(due(undone), [])

  const between = world(t, { pool: false, flagged: [J1, J2] })
  between.jobs[J2].busy = true
  await between.switchTo('B')
  assert.deepEqual(due(between), [J2])
  await between.minutes(30)
  assert.deepEqual(due(between), [], 'left to the user')

  const old = world(t)
  old.write(OLD)
  await old.minutes(1)
  assert.deepEqual(due(old), [])
})

test('restartDue: a switch that was put back leaves the older change and its restarts standing', async (t) => {
  const w = world(t)
  w.respawnOf = () => 'fail'
  await w.switchTo('personal')
  w.check = () => ({ ok: false, reason: 'signed in to a different account' })
  assert.equal((await w.switchTo('B')).restored, true)
  assert.deepEqual(due(w), [J1, J2])
})
