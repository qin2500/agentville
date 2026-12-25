/**
 * An account switch that is cut short: the switch line is written before any restart and names the jobs to restart, so
 * a server that dies in between (or a `claude respawn` that fails) leaves restarts that resumeRestarts finishes later. One
 * that dies before that line has left a 'switching' line, from which the next one works out what happened (at the end).
 * The real createAccount over a temp folder; the accounts, `claude`, the jobs, the clock and the queue's sleep are fake.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createAccount } from '../server/account.mjs'
import { processStart } from '../server/engine.mjs'
import { WIN } from './support/posix.mjs'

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
 * 'fail', 'hung' (its time is up, and it still runs), 'lost' (the same, after it has ended the old process), 'terminal', a promise of one of them, or it throws.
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
  w.closeTerminal = (short) => fs.rmSync(path.join(home, 'sessions', `${short}.json`))
  w.lines = () => fs.readFileSync(logFile, 'utf8').split('\n').flatMap((l) => { try { return JSON.parse(l) ?? [] } catch { return [] } })
  /** Without what each switch says before it changes anything. */
  w.log = () => w.lines().filter((e) => e.action !== 'switching')
  w.write = (...lines) => fs.writeFileSync(logFile, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''))
  w.scan = () => Object.entries(w.jobs).map(([short, j]) => ({ id: `agent-${short}`, jobId: short, harness: 'claude-code', kind: 'job', live: j.live, liveSince: j.liveSince, limitStopAt: j.limitStopAt || 0, ...j.extra }))

  w.live = 'A'
  const accounts = {
    load: async () => ['A', 'B'].map((id) => ({ id, label: id, orgKind: 'personal' })),
    readLive: async () => w.live, identify: async (x) => (w.identify ? w.identify(x) : x), syncSlot: async () => {}, activate: async (id) => { await w.onActivate?.(); w.live = id },
    checkActive: async () => { w.t += CHECK_MS; return w.check?.() ?? { ok: true } }, restoreLive: async (x) => { await w.onRestore?.(); w.live = x },
    readOauthAccount: async () => ({}), writeOauthAccount: async () => { await w.onOauth?.() },
  }
  /** `w.onWrite(file)` runs before each file under the fake home is written: a name like 'settings.json' or 'aaaa0001/state.json'. */
  const write = fsp.writeFile
  t.mock.method(fsp, 'writeFile', async (file, ...rest) => {
    const name = path.relative(home, String(file)).replace(/\.agentville-\d+\.tmp$/, '').split(path.sep).join('/').replace(/^jobs\//, '')
    if (!name.startsWith('..')) await w.onWrite?.(name)
    return write(file, ...rest)
  })
  /** `w.onLine(entry)` runs before each line of the log is written. */
  const append = fsp.appendFile
  t.mock.method(fsp, 'appendFile', async (file, line, ...rest) => { await w.onLine?.(JSON.parse(line)); return append(file, line, ...rest) })
  w.settings = () => JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).env
  /** Writes `text` (default: no JSON). -> what was there. */
  w.breakSettings = (text = '{') => { const file = path.join(home, 'settings.json'), was = fs.readFileSync(file, 'utf8'); fs.writeFileSync(file, text); return was }
  w.jobFile = (short) => path.join(home, 'jobs', short, 'state.json')
  w.job = (short) => JSON.parse(fs.readFileSync(w.jobFile(short), 'utf8'))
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
        if (how === 'lost') Object.assign(w.jobs[short], { live: false, liveSince: 0 })
        if (how === 'lost' || how === 'hung') return { code: 1, timedOut: true, stdout: '', stderr: '' }
        if (how === 'fail') return { code: 3, stdout: '', stderr: 'Error: daemon not reachable' }
        if (how === 'terminal') return { code: 1, stdout: '', stderr: 'This session is running in another terminal' }
        Object.assign(w.jobs[short], { liveSince: w.t, live: true })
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
    w.onCheck = w.onWrite = w.onLine = w.onActivate = w.onOauth = w.check = null; w.respawnOf = () => 'ok'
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
  const lines = w.lines().length
  assert.deepEqual(await Promise.all([w.start().lastChangeAt(), w.account.lastChangeAt()]), [S, S])
  assert.equal(w.lines().length, lines, 'the line that says so ends it')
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

test('a restart that is cut off after it ended the old process: the job is started again, once, although nothing of it runs', async (t) => {
  for (const state of ['working', 'blocked', 'failed']) {
    const w = world(t, { jobs: [J1, J2, J3] })
    w.jobs[J3].live = false // it had no process before the switch either
    w.respawnOf = (short) => (short === J1 ? 'lost' : 'ok')
    const out = await w.switchTo('personal')
    assert.deepEqual(out.results.map((r) => [r.id, r.status, r.detail]), [[J1, 'failed', 'Respawn timed out'], [J2, 'respawned', undefined]])
    fs.writeFileSync(w.jobFile(J1), JSON.stringify({ ...w.job(J1), state }))
    w.respawnOf = () => 'ok'
    assert.deepEqual(await w.minutes(1), [], 'not at once: the restart that was cut off may still be about to end')
    assert.deepEqual(await w.minutes(60), [J1], state)
    assert.deepEqual(w.respawns.map((r) => r.short), [J1, J2, J1])
    assert.deepEqual([w.jobs[J1].live, w.jobs[J3].live], [true, false])
    w.jobs[J1].live = false // Claude Code ends it after an hour without work
    assert.deepEqual(await w.minutes(60), [], 'from then on it is like any other')
  }
})

test('a job left without a process is tried again until it starts, but not once it is done or was stopped', async (t) => {
  const w = world(t, { jobs: [J1] })
  w.respawnOf = () => 'lost'
  await w.switchTo('personal')
  await w.minutes(20)
  assert.equal(w.respawns.length, 4, 'after about 2, 4 and 8 minutes')
  for (const state of ['stopped', 'done']) {
    fs.writeFileSync(w.jobFile(J1), JSON.stringify({ ...w.job(J1), state }))
    await w.minutes(40)
    assert.equal(w.respawns.length, 4, state)
  }
})

test('another switch or an Undo in between: a job left without a process still starts again, not before two minutes are over', async (t) => {
  for (const next of ['switch', 'undo']) {
    const w = world(t)
    w.respawnOf = (short) => (short === J1 ? 'lost' : 'ok')
    await w.switchTo('personal')
    w.respawnOf = () => 'ok'
    if (next === 'undo') await w.account.undo()
    else await w.switchTo('B')
    const before = w.respawns.length
    assert.deepEqual(await w.minutes(1), [], next)
    assert.deepEqual(await w.minutes(30), [J1], next)
    assert.deepEqual(w.respawns.slice(before).map((r) => r.short), [J1], next)
  }
})

test('the same when a scan still saw the old process, which that restart ends 40 seconds after the switch or the Undo', async (t) => {
  for (const next of ['switch', 'undo']) {
    const w = world(t)
    w.respawnOf = (short) => (short === J1 ? 'hung' : 'ok')
    await w.switchTo('personal')
    if (next === 'undo') await w.account.undo()
    else await w.switchTo('B')
    await w.account.resumeRestarts(w.scan())
    await w.pass(40_000)
    Object.assign(w.jobs[J1], { live: false, liveSince: 0 })
    w.respawnOf = () => 'ok'
    w.respawns.length = 0
    assert.deepEqual([await w.minutes(1), await w.minutes(60)], [[], [J1]], next)
    assert.deepEqual([w.restarted(), w.jobs[J1].live], [[J1], true], next)
  }
})

test('a job that was started again after such a restart, and has ended since, is not started by the next switch or Undo', async (t) => {
  for (const next of ['switch', 'undo']) {
    const w = world(t)
    w.respawnOf = (short) => (short === J1 ? 'lost' : 'ok')
    await w.switchTo('personal')
    w.respawnOf = () => 'ok'
    assert.deepEqual(await w.minutes(60), [J1], 'the scene: it is started again')
    Object.assign(w.jobs[J1], { live: false, liveSince: 0 })
    if (next === 'undo') await w.account.undo()
    else await w.switchTo('B')
    assert.deepEqual(await w.minutes(60), [], next)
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
  for (const j of Object.values(w.jobs)) j.live = false // Claude Code ends them after an hour without work
  assert.deepEqual(await w.minutes(60), [], 'the restarts that failed are long over')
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

test('a switch that begins while the one before still waits for its report runs until it is over itself', { timeout: 20_000 }, async (t) => {
  const w = world(t, { jobs: [J1] }), moment = () => new Promise(setImmediate)
  const reports = []
  w.start({ onSwitched: () => new Promise((r) => { reports.push(r) }) })
  const first = w.switchTo('personal')
  while (!reports.length) await moment()
  assert.equal(w.account.isBusy(), false, 'the first one only waits for its report')
  let checked
  w.check = () => new Promise((r) => { checked = r })
  const second = w.switchTo('B')
  while (!checked) await moment()
  reports[0]([])
  await first
  assert.equal(w.account.isBusy(), true)
  await assert.rejects(w.switchTo('A'), /already running/)
  checked({ ok: true })
  while (reports.length < 2) await moment()
  assert.equal(w.account.isBusy(), false)
  reports[1]([])
  await second
  assert.deepEqual([w.account.isBusy(), w.live], [false, 'B'])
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

// ---- the server dies before the switch line ----

/** Whose model each job's file names: the pool's, one of the login itself ('own'), or none (''). */
const models = (w) => Object.keys(w.jobs).map((short) => ({ 'cc/claude-opus-5-5': 'pool', 'claude-opus-5-5': 'own' })[w.job(short).respawnFlags[1]] || '')
/** Dies before the switch line is written: the login and every file are changed. */
const atLine = (w) => (stop) => { w.onLine = (e) => (e.action === 'switch' ? stop() : 0) }
/** Dies before file `name` is written. */
const atFile = (w, name) => (stop) => { w.onWrite = (x) => (x === name ? stop() : 0) }

test('the \'switching\' line is on disk before anything is changed, and names what will be', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3] })
  w.openTerminal(J3)
  let seen
  w.onActivate = () => { seen = w.lines() }
  await w.switchTo('B', { reason: 'off_pool' })
  const born = Date.now() - process.uptime() * 1000
  assert.ok(Math.abs(seen[0].startedAt - born) < 2000, `${seen[0].startedAt - born} ms`)
  assert.deepEqual(seen, [{ at: NOW, action: 'switching', pid: process.pid, startedAt: seen[0].startedAt, backup: fs.readdirSync(path.join(w.dataDir, 'account-backups'))[0],
    line: { action: 'switch', from: 'pool', to: 'personal', account: 'B', auto: true, restart: { jobs: [J1, J2], profile: true, defer: true } }, late: [], terminal: [J3] }])
})

test('died before the switch line, off the pool: the next start writes it with the time of the switch, and restarts the jobs but none restarted since', async (t) => {
  const notes = [], sent = []
  const w = world(t, { jobs: [J1, J2, J3] })
  w.openTerminal(J3)
  w.onActivate = () => { w.t += 20_000 } // it renews the login first
  const S = NOW + 20_000
  await w.dieDuring('B', atLine(w))
  assert.deepEqual([w.log(), w.restarted(), w.live, w.t], [[], [], 'B', S + CHECK_MS])
  w.t = S + 5 * MIN
  w.jobs[J1].liveSince = w.t // the user restarted it
  w.t += 5 * MIN
  w.start({ onLoginChanged: (x) => { notes.push(x); return { seq: 7 } }, onSwitched: async (x) => { sent.push(x) } })
  assert.deepEqual(await Promise.all([w.account.lastChangeAt(), w.account.lastChangeAt()]), [S, S])
  assert.deepEqual(w.log(), [{ at: S, action: 'switch', from: 'pool', to: 'personal', account: 'B', auto: true, restored: false, cutShort: true, restart: { jobs: [J1, J2], profile: true } }], 'once')
  assert.deepEqual([w.told, notes, sent], [[[J3]], [{ at: S, profile: 'personal', reason: 'switch' }], [{ at: w.t, profile: 'personal', reason: 'switch', seq: 7 }]])
  assert.equal(w.account.isBusy(), false)
  await w.minutes(20)
  assert.deepEqual(w.restarted(), [J2])
  w.start()
  assert.equal(await w.account.lastChangeAt(), S)
  await w.minutes(20)
  assert.deepEqual([w.restarted(), w.log().filter((e) => e.action === 'switch').length, w.told.length], [[J2], 1, 1], 'nor again by a later start')
})

test('died before the switch line, to the pool: the same', async (t) => {
  const w = world(t, { flagged: [J1, J2], jobs: [J1, J2, J3] })
  await w.switchTo('personal')
  await w.pass(H)
  const S = w.t
  w.openTerminal(J3)
  await w.dieDuring('pool', atLine(w))
  w.closeTerminal(J3)
  w.respawns.length = 0
  w.t += 30 * MIN
  assert.equal(await w.account.lastChangeAt(), S)
  assert.deepEqual(w.told, [], 'closed by now')
  assert.deepEqual([w.log().at(-1).to, w.log().at(-1).restart], ['pool', { jobs: [J1, J2], profile: true }])
  await w.minutes(20)
  assert.deepEqual([w.restarted(), models(w)], [[J1, J2], ['pool', 'pool', '']])
})

test('died halfway through the jobs\' files: the rest is written before anything is restarted, off the pool and to it', async (t) => {
  const w = world(t, { flagged: [J1, J2, J3], jobs: [J1, J2, J3] })
  await w.dieDuring('B', atFile(w, `${J2}/state.json`))
  assert.deepEqual([w.settings().ANTHROPIC_AUTH_TOKEN, models(w)], ['', ['own', 'pool', 'pool']])
  w.t += 10 * MIN
  let seen
  await new Promise((dead) => { // so does the next one
    w.onWrite = (name) => { if (name === `${J3}/state.json`) { seen = w.account.isBusy(); dead(); return never() } }
    w.account.lastChangeAt().then(dead)
  })
  assert.deepEqual([seen, models(w), w.log()], [true, ['own', 'own', 'pool'], []], 'no switch may start meanwhile')
  w.onWrite = seen = null
  w.start()
  w.t += 10 * MIN
  w.onCheck = () => { seen ??= models(w) }
  await w.minutes(20)
  assert.deepEqual([seen, w.restarted(), await w.account.lastChangeAt()], [['own', 'own', 'own'], [J1, J2, J3], NOW])

  await w.pass(H)
  const S = w.t
  await w.dieDuring('pool', atFile(w, `${J2}/state.json`))
  assert.deepEqual([w.settings().ANTHROPIC_AUTH_TOKEN, models(w)], ['tok', ['pool', 'own', 'own']])
  w.t += 10 * MIN
  w.respawns.length = 0; seen = null
  w.onCheck = () => { seen ??= models(w) }
  await w.minutes(20)
  assert.deepEqual([seen, w.restarted(), await w.account.lastChangeAt()], [['pool', 'pool', 'pool'], [J1, J2, J3], S])
  assert.equal(fs.existsSync(path.join(w.dataDir, 'pool-profile.json')), false, 'as after a switch that went through')
})

test('died before anything changed, or with only the stored login changed: still on the pool, and nothing is restarted', async (t) => {
  for (const at of [(w) => (stop) => { w.onActivate = stop }, (w) => atFile(w, 'settings.json')]) {
    const w = world(t)
    w.write(NEW, { ...NEW, at: NOW - 500, from: 'personal', to: 'pool' }, { at: NOW - 400, action: 'restart', results: [] })
    for (const j of Object.values(w.jobs)) j.liveSince = NOW - 300
    await w.dieDuring('B', at(w))
    w.t += 10 * MIN
    assert.deepEqual(await w.minutes(20), [])
    assert.deepEqual([w.restarted(), await w.account.lastChangeAt(), w.settings().ANTHROPIC_AUTH_TOKEN], [[], NOW - 500, 'tok'])
    const last = w.log().at(-1)
    assert.deepEqual([last.action, last.restored, last.reason, last.restart], ['switch', true, 'Agentville stopped in the middle of the switch', undefined])
    w.live = 'A'
    await w.switchTo('B')
    assert.deepEqual([switchLine(w).to, switchLine(w).restored, w.restarted()], ['personal', false, [J1, J2]], 'the next switch is a normal one')
  }
})

test('account -> account: only the live login tells whether it went through; until that is known nothing is decided', async (t) => {
  const FIRST = { at: NOW - H, action: 'switch', from: 'personal', to: 'personal', account: 'A', auto: true, verified: true, restored: false, restart: { jobs: [] } }
  /** The next server finds the login `who(live)` (it throws: can't be told). J2 carries old pool settings, which such a switch cleans up. */
  const died = async (at, who = (live) => live) => {
    const w = world(t, { pool: false, flagged: [J2] })
    w.write(FIRST)
    await w.dieDuring('B', at(w))
    w.t += 10 * MIN
    w.identify = who
    return w
  }
  const there = await died(atLine)
  assert.equal(await there.account.lastChangeAt(), NOW)
  assert.deepEqual([switchLine(there).account, switchLine(there).restart], ['B', { jobs: [J2] }])
  await there.minutes(20)
  assert.deepEqual(there.restarted(), [J2])

  const half = await died((w) => atFile(w, `${J2}/state.json`)) // its settings are cleaned up by the next server
  assert.equal(await half.account.lastChangeAt(), NOW)
  assert.deepEqual([switchLine(half).restart, models(half)], [{ jobs: [J2] }, ['', 'own']])

  const old = await died((w) => (stop) => { w.onActivate = stop })
  assert.equal(await old.account.lastChangeAt(), NOW - H)
  assert.equal(switchLine(old).restored, true)
  const other = await died(atLine, () => 'A') // signed in by hand since
  assert.equal(await other.account.lastChangeAt(), NOW - H)
  assert.equal(switchLine(other).restored, true)
  const none = await died(atLine)
  none.live = null // signed out
  assert.equal(await none.account.lastChangeAt(), NOW - H)
  assert.equal(switchLine(none).restored, true)

  for (const unsure of [() => { throw new Error('offline') }, () => null]) { // null: the answer fits no saved account
    const w = await died(atLine, unsure)
    assert.equal(await w.account.lastChangeAt(), NOW - H)
    assert.deepEqual((await w.account.resumeRestarts(w.scan())).queued, [])
    assert.equal(w.lines().at(-1).action, 'switching', 'nothing is written')
    w.identify = null
    assert.equal(await w.account.lastChangeAt(), NOW - H, 'not asked again at once')
    w.t += 30_000
    assert.equal(await w.account.lastChangeAt(), NOW)
    assert.deepEqual(switchLine(w).restart, { jobs: [J2] })
  }
})

test('a switch cut short is left alone while switching is blocked or a permission-mode switch runs, and settled by the next switch', async (t) => {
  const w = world(t, { flagged: [J1, J2] })
  await w.dieDuring('B', atFile(w, `${J1}/state.json`))
  w.blocked = 'off'
  assert.equal(await w.account.lastChangeAt(), 0)
  w.blocked = ''; w.permBusy = true
  assert.equal(await w.account.lastChangeAt(), 0)
  assert.deepEqual([w.log(), models(w)], [[], ['pool', 'pool']])
  w.permBusy = false
  w.t += MIN
  let busy
  w.onActivate = () => { busy = w.account.isBusy() }
  await w.switchTo('A')
  assert.equal(busy, true, 'the switch still holds the lock')
  const [first, second] = w.log().filter((e) => e.action === 'switch')
  assert.deepEqual([first.at, first.account, first.cutShort], [NOW, 'B', true])
  assert.deepEqual([second.account, second.restart], ['A', { jobs: [J1, J2], profile: true }], 'they still ran on the pool')
  assert.deepEqual([w.restarted(), models(w)], [[J1, J2], ['own', 'own']])
})

test('jobs that still waited for the restart off the pool when an account switch was cut short get it from the next start', async (t) => {
  const w = world(t)
  w.respawnOf = (short) => (short === J2 ? 'fail' : 'ok')
  await w.switchTo('personal')
  await w.dieDuring('B', atLine(w))
  w.respawns.length = 0
  await w.minutes(20)
  assert.deepEqual([switchLine(w).restart, w.restarted()], [{ jobs: [J2], profile: true }, [J2]])
})

test('recorded: what the server waits for before it exits, over once the line of a switch or an Undo is written, or the switch has failed', async (t) => {
  const w = world(t)
  const state = async () => { let over = false; w.account.recorded().then(() => { over = true }); await new Promise(setImmediate); return over }
  assert.equal(await state(), true)
  const seen = {}
  w.onActivate = async () => { seen.activate = await state() }
  w.onCheck = async () => { seen.restarts ??= [await state(), w.log().map((e) => e.action)] }
  w.onLine = async (e) => { seen[e.action] ??= await state() }
  await w.switchTo('B')
  await w.account.undo()
  assert.deepEqual(seen, { switching: false, activate: false, switch: false, restarts: [true, ['switch']], restart: true, undo: false }, 'not for the restarts')
  assert.equal(await state(), true)
  w.onLine = null; w.onActivate = () => { throw new Error('no') }
  await assert.rejects(w.switchTo('B'))
  assert.equal(await state(), true)
})

test('a switch cut short is not settled in the middle of an Undo, nor while the settings can\'t be read', async (t) => {
  const w = world(t, { pool: false })
  w.write({ at: NOW - H, action: 'undo', backup: 'x', profile: 'personal' })
  await w.dieDuring('B', atLine(w))
  const lines = w.lines().length
  let during
  w.onRestore = async () => { during = w.account.lastChangeAt(); await during }
  await w.account.undo()
  assert.deepEqual([await during, w.live, w.lines().slice(lines).map((e) => e.action)], [NOW - H, 'A', ['undo']])

  const broken = world(t)
  await broken.dieDuring('personal', atLine(broken))
  const text = broken.breakSettings()
  assert.deepEqual([await broken.account.lastChangeAt(), broken.account.isBusy()], [0, false])
  broken.breakSettings(text)
  broken.t += MIN
  assert.equal(await broken.account.lastChangeAt(), NOW)
})

test('a switch cut short whose backup set is gone is settled with the time it began', async (t) => {
  const w = world(t, { pool: false, flagged: [J2] })
  await w.dieDuring('B', atFile(w, `${J2}/state.json`))
  fs.rmSync(path.join(w.dataDir, 'account-backups'), { recursive: true })
  w.t += H
  assert.equal(await w.account.lastChangeAt(), NOW)
  assert.deepEqual([switchLine(w).restart, models(w)], [{ jobs: [J2] }, ['', 'own']])
})

test('a file that can\'t be finished doesn\'t hold back the line: the login has changed, so the jobs are restarted', async (t) => {
  const w = world(t, { flagged: [J1, J2] })
  await w.dieDuring('B', atFile(w, `${J2}/state.json`))
  w.onWrite = (name) => { if (name === `${J2}/state.json`) throw new Error('disk full') }
  w.t += MIN
  assert.equal(await w.account.lastChangeAt(), NOW)
  assert.deepEqual([switchLine(w).restart, w.account.isBusy()], [{ jobs: [J1, J2], profile: true }, false])
  w.onWrite = null
  await w.minutes(20)
  assert.deepEqual(w.restarted(), [J1, J2])
})

// ---- the server dies while a switch is being put back ----

/** Dies in the rollback of a switch whose login check failed: `at(stop)` sets up where, once the rollback is about to begin. */
const inRollback = (w, at) => (stop) => { w.check = () => { at(stop); return { ok: false, reason: 'signed in to a different account' } } }
const stashed = (w) => fs.existsSync(path.join(w.dataDir, 'pool-profile.json'))
const BACK = [['pool', 'pool'], 'tok', false] // models, token, stash: as before a switch off the pool

test('died while a switch off the pool was put back: the next start puts back the rest, and nothing is restarted', async (t) => {
  for (const to of ['B', 'personal']) { // 'personal': the login stays A
    const points = { oauth: (w) => (stop) => { w.onOauth = stop }, settings: (w) => atFile(w, 'settings.json'), J1: (w) => atFile(w, `${J1}/state.json`), J2: (w) => atFile(w, `${J2}/state.json`) }
    if (to === 'personal') delete points.oauth // the login is not written
    for (const [name, at] of Object.entries(points)) {
      const w = world(t, { flagged: [J1, J2] })
      w.write({ ...NEW, at: NOW - 500, from: 'personal', to: 'pool' }, { at: NOW - 400, action: 'restart', results: [] })
      for (const j of Object.values(w.jobs)) j.liveSince = NOW - 300
      await w.dieDuring(to, inRollback(w, at(w)))
      assert.notDeepEqual([models(w), w.settings().ANTHROPIC_AUTH_TOKEN, stashed(w)], BACK, `${to}, ${name}: half put back`)
      w.t += 10 * MIN
      assert.deepEqual(await w.minutes(20), [])
      assert.deepEqual([models(w), w.settings().ANTHROPIC_AUTH_TOKEN, stashed(w)], BACK, `${to}, ${name}`)
      assert.deepEqual([w.live, w.restarted(), await w.account.lastChangeAt(), w.account.isBusy()], ['A', [], NOW - 500, false])
      assert.deepEqual([switchLine(w).restored, switchLine(w).restart, w.log().length], [true, undefined, 3])
      await w.switchTo('B')
      assert.deepEqual([switchLine(w).restored, w.restarted()], [false, [J1, J2]], 'the next switch is a normal one')
    }
  }
})

test('died while a switch to the pool was put back: the same', async (t) => {
  const w = world(t, { flagged: [J1, J2] })
  await w.switchTo('personal')
  await w.pass(H)
  w.respawns.length = 0
  await w.dieDuring('pool', (stop) => {
    w.onWrite = (name) => {
      if (name !== `${J2}/state.json`) return
      w.onWrite = (x) => (x === `${J1}/state.json` ? stop() : 0)
      throw new Error('disk full')
    }
  })
  assert.deepEqual([models(w), w.settings().ANTHROPIC_AUTH_TOKEN], [['pool', 'own'], ''])
  assert.deepEqual(await w.minutes(20), [])
  assert.deepEqual([models(w), w.settings().ANTHROPIC_AUTH_TOKEN, stashed(w), w.restarted(), await w.account.lastChangeAt()], [['own', 'own'], '', true, [], NOW + CHECK_MS])
  await w.switchTo('pool')
  assert.deepEqual([switchLine(w).restored, models(w)], [false, ['pool', 'pool']])
})

test('off the pool too, the stored login has to be the one asked for; until that is known nothing is decided', async (t) => {
  for (const unsure of [() => { throw new Error('offline') }, () => null]) {
    const w = world(t)
    await w.dieDuring('B', atLine(w))
    w.identify = unsure
    assert.deepEqual([await w.account.lastChangeAt(), (await w.account.resumeRestarts(w.scan())).queued, w.log()], [0, [], []])
    w.identify = null
    w.t += 30_000
    assert.deepEqual([await w.account.lastChangeAt(), switchLine(w).restored], [NOW, false])
  }
  const w = world(t)
  await w.dieDuring('B', atLine(w))
  w.live = 'C' // signed in by hand since
  assert.equal(await w.account.lastChangeAt(), 0)
  assert.deepEqual([w.live, w.settings().ANTHROPIC_AUTH_TOKEN, switchLine(w).restored], ['C', 'tok', true], 'that login stays')
})

test('the settings had not changed yet, or were back: what the user changed there since stays, and a missing set is no failure', async (t) => {
  for (const at of [(w) => atFile(w, 'settings.json'), (w) => inRollback(w, atFile(w, `${J1}/state.json`))]) for (const gone of [false, true]) {
    const w = world(t, { flagged: [J1, J2] })
    await w.dieDuring('B', at(w))
    const now = JSON.parse(w.breakSettings()), mine = JSON.stringify({ ...now, mine: 1 })
    w.breakSettings(mine)
    if (gone) fs.rmSync(path.join(w.dataDir, 'account-backups'), { recursive: true })
    assert.equal(await w.account.lastChangeAt(), 0)
    assert.deepEqual([w.breakSettings(mine), switchLine(w).restored], [mine, true])
  }
})

test('died while a switch from one account to another was put back: that is as before too', async (t) => {
  const w = world(t, { pool: false, flagged: [J2] })
  await w.dieDuring('B', inRollback(w, atFile(w, `${J2}/state.json`)))
  assert.deepEqual([w.live, models(w)], ['A', ['', 'own']])
  assert.equal(await w.account.lastChangeAt(), 0)
  assert.deepEqual([w.live, models(w), switchLine(w).restored, w.restarted()], ['A', ['', 'pool'], true, []])
})

test('without the stash the jobs keep their pool settings, also when nothing can be put back', async (t) => {
  const w = world(t, { flagged: [J1, J2] })
  await w.dieDuring('B', inRollback(w, atFile(w, 'settings.json')))
  const set = path.join(w.dataDir, 'account-backups', fs.readdirSync(path.join(w.dataDir, 'account-backups'))[0], 'jobs')
  for (const j of [J1, J2]) fs.copyFileSync(path.join(set, `${j}.json`), w.jobFile(j)) // files that were not changed yet
  fs.rmSync(path.join(w.dataDir, 'account-backups'), { recursive: true })
  await w.account.lastChangeAt()
  assert.deepEqual([models(w), w.settings().ANTHROPIC_AUTH_TOKEN, switchLine(w).restored, w.account.isBusy()], [['pool', 'pool'], '', false, false])
  assert.match(switchLine(w).restoreFailed, /ENOENT/)
  assert.deepEqual(await w.minutes(20), [])
})

// ---- two servers at once ----

/** A switch off the pool with every file changed and no line yet, written by another process: `w.line({ pid, startedAt })` says which. */
async function halfway(t) {
  const w = world(t)
  await w.dieDuring('B', atLine(w))
  const [cut] = w.lines()
  w.line = (by) => { const { pid, startedAt, ...rest } = cut; w.write({ ...rest, ...by }) }
  w.other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await once(w.other, 'spawn')
  w.kill = async () => { if (w.other.exitCode === null && !w.other.signalCode) { w.other.kill(); await once(w.other, 'exit') } }
  t.after(w.kill)
  /** Asked again, after the wait between two looks. -> did it settle the switch? */
  w.settles = async () => { w.t += 30_000; const at = await w.account.lastChangeAt(); assert.equal(at === NOW, w.log().length === 1); return at === NOW }
  return w
}

test('a switch that another server is in the middle of is left to it; once that one is gone it is settled', async (t) => {
  const w = await halfway(t), pid = w.other.pid
  w.line({ pid, startedAt: processStart(pid) ?? Date.now() })
  const files = [w.settings(), w.job(J1)]
  assert.equal(await w.settles(), false)
  assert.deepEqual([(await w.account.resumeRestarts(w.scan())).queued, w.account.isBusy(), w.settings(), w.job(J1)], [[], false, ...files])
  assert.equal(await w.settles(), false)
  await w.kill()
  assert.equal(await w.account.lastChangeAt(), 0, 'looked into every 30 s')
  assert.equal(await w.settles(), true)
  assert.equal(switchLine(w).cutShort, true)
  assert.deepEqual([switchLine(w).pid, switchLine(w).startedAt], [undefined, undefined])
})

test('another server writes its line and ends just as this one looks into the switch: no second line', async (t) => {
  const w = await halfway(t), pid = w.other.pid
  w.line({ pid, startedAt: processStart(pid) ?? Date.now() })
  const theirs = { ...w.lines()[0].line, at: NOW + 7000, verified: true, restored: false }
  const read = fsp.readFile
  let reads = 0
  t.mock.method(fsp, 'readFile', async (file, ...rest) => {
    const text = await read(file, ...rest)
    if (path.basename(String(file)) === 'account-log.jsonl' && !reads++) { w.write(...w.lines(), theirs); await w.kill() }
    return text
  })
  assert.equal(await w.account.lastChangeAt(), NOW + 7000)
  assert.deepEqual([w.log(), w.account.isBusy()], [[theirs], false])
})

test('a process id alone proves nothing: used again since, or from before this boot', async (t) => {
  const w = await halfway(t), pid = w.other.pid
  w.line({ pid, startedAt: Date.now() - os.uptime() * 1000 - H })
  assert.equal(await w.settles(), true, 'before this boot')
  if (WIN) return // no start time there
  const again = await halfway(t)
  again.line({ pid: again.other.pid, startedAt: Date.now() - 60_000 })
  assert.equal(await again.settles(), true, 'the process with that id started later')
})

test('when that process started can\'t be read (always on Windows): it counts as the other server while it lives', async (t) => {
  const w = await halfway(t), PATH = process.env.PATH
  w.line({ pid: w.other.pid, startedAt: Date.now() - 60_000 })
  t.after(() => { process.env.PATH = PATH })
  process.env.PATH = '' // no `ps`
  assert.equal(processStart(w.other.pid), null)
  assert.equal(await w.settles(), false)
  await w.kill()
  assert.equal(await w.settles(), true)
})

test('a \'switching\' line without a process id, from the version before, is settled at once', async (t) => {
  const w = await halfway(t)
  w.line({})
  assert.equal(await w.settles(), true)
})

// ---- the next switch comes while a switch cut short is still open ----

/** Dies before the line of a switch off the pool, which then stays open: `why` 'login' (it can't be told) or 'process' (the id is in use). J1 is restarted by hand since. */
async function stillOpen(t, why, jobs = [J1, J2, J3]) {
  const w = world(t, { jobs, flagged: jobs })
  await w.dieDuring('B', atLine(w))
  if (why === 'process') {
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    await once(other, 'spawn')
    t.after(() => other.kill())
    w.write(...w.lines().map((e) => ({ ...e, pid: other.pid, startedAt: processStart(other.pid) ?? Date.now() })))
  } else w.identify = () => { throw new Error('offline') }
  w.t += 5 * MIN
  w.jobs[J1].liveSince = w.t
  w.t += 5 * MIN
  assert.deepEqual([await w.account.lastChangeAt(), w.log()], [0, []], 'open')
  w.identify = null // the login is known again, but not looked at before the next switch (UNSURE_MS)
  return w
}

for (const why of ['login', 'process']) {
  test(`the next account switch restarts the jobs an open switch left on the pool, but none restarted since (${why})`, async (t) => {
    const w = await stillOpen(t, why)
    await w.switchTo('A')
    assert.deepEqual([switchLine(w).account, switchLine(w).restart, w.log().filter((e) => e.action === 'switch').length], ['A', { jobs: [J2, J3], profile: true }, 1])
    await w.minutes(20)
    assert.deepEqual([w.restarted(), models(w)], [[J2, J3], ['own', 'own', 'own']])
    assert.deepEqual([J1, J2, J3].map((j) => w.account.restartDue(j)), [false, false, false])
  })

  test(`the next account switch is cut short too: its line carries those jobs, or they stay with the first one (${why})`, async (t) => {
    const w = await stillOpen(t, why)
    await w.dieDuring('A', atLine(w))
    const S = w.lines().at(-1).at
    assert.deepEqual([w.lines().at(-1).late, w.restarted()], [[J2, J3], []])
    await w.minutes(20)
    assert.deepEqual([switchLine(w).account, switchLine(w).at, switchLine(w).restart, w.restarted()], ['A', S, { jobs: [J2, J3], profile: true }, [J2, J3]])

    const x = await stillOpen(t, 'login')
    await x.dieDuring('A', (stop) => { x.onActivate = stop }) // before anything changed: B is still the login
    await x.minutes(20)
    assert.deepEqual(x.log().filter((e) => e.action === 'switch').map((e) => [e.account, e.restored, e.at === NOW]), [['A', true, false], ['B', false, true]])
    assert.deepEqual([x.restarted(), await x.account.lastChangeAt()], [[J2, J3], NOW])
  })
}

test('a switch that was refused or put back does not hide an open one from before it', async (t) => {
  const w = await stillOpen(t, 'login')
  w.onActivate = () => { throw Object.assign(new Error('expired'), { code: 'login_expired' }) }
  await assert.rejects(w.switchTo('A'), /expired|login/)
  w.onActivate = null
  w.check = () => ({ ok: false, reason: 'signed in to a different account' })
  assert.equal((await w.switchTo('A')).restored, true)
  w.check = null
  assert.deepEqual([w.restarted(), w.live], [[], 'B'])
  w.start()
  await w.minutes(20)
  assert.deepEqual([switchLine(w).account, switchLine(w).cutShort, await w.account.lastChangeAt(), w.restarted()], ['B', true, NOW, [J2, J3]])
})

test('two switches in a row stay open: the third still restarts the jobs the first one left on the pool', async (t) => {
  const w = await stillOpen(t, 'login')
  await w.dieDuring('A', atLine(w))
  w.identify = () => { throw new Error('offline') }
  assert.deepEqual([await w.account.lastChangeAt(), w.log()], [0, []])
  w.identify = null
  await w.switchTo('B')
  await w.minutes(20)
  assert.deepEqual([switchLine(w).restart, w.restarted()], [{ jobs: [J2, J3], profile: true }, [J2, J3]])
})

test('an open switch between two accounts leaves the next one nothing to restart', async (t) => {
  const w = world(t, { pool: false })
  await w.dieDuring('B', atLine(w))
  w.identify = () => { throw new Error('offline') }
  assert.equal(await w.account.lastChangeAt(), 0)
  w.identify = null
  await w.switchTo('A')
  await w.minutes(20)
  assert.deepEqual([switchLine(w).restart, w.restarted()], [{ jobs: [] }, []])
})

test('a switch that did not go through is looked into once, also when the log can\'t be written', async (t) => {
  const w = world(t)
  await w.dieDuring('B', (stop) => { w.onActivate = stop })
  let tries = 0
  w.onLine = () => { tries++; throw new Error('disk full') }
  assert.deepEqual([await w.account.lastChangeAt(), await w.account.lastChangeAt(), tries], [0, 0, 1])
})

test('an open switch whose settings had not changed leaves the next one nothing to restart', async (t) => {
  const w = world(t, { flagged: [J1, J2] })
  await w.switchTo('personal')
  await w.pass(H)
  w.respawns.length = 0
  await w.dieDuring('pool', atFile(w, 'settings.json')) // still on the account
  w.write(...w.lines().map((e, i, all) => (i === all.length - 1 ? { ...e, pid: process.ppid, startedAt: processStart(process.ppid) ?? Date.now() } : e)))
  assert.equal(await w.account.lastChangeAt(), NOW + CHECK_MS)
  await w.switchTo('B')
  await w.minutes(20)
  assert.deepEqual([switchLine(w).restart, w.restarted()], [{ jobs: [] }, []])
})

test('an Undo after an open switch needs no restarts: the jobs still run on what it puts back', async (t) => {
  for (const why of ['login', 'process']) {
    const w = await stillOpen(t, why)
    await w.account.undo()
    assert.deepEqual([w.settings().ANTHROPIC_AUTH_TOKEN, w.live, models(w), w.log().map((e) => e.action)], ['tok', 'A', ['pool', 'pool', 'pool'], ['undo']])
    assert.deepEqual([await w.minutes(20), w.restarted()], [[], []])
  }
})

/** `n` minutes, one look each. */
const looks = async (w, n) => { for (let i = 0; i < n; i++) { await w.account.lastChangeAt(); await new Promise(setImmediate); w.t += MIN } }

test('a switch that stays open for 10 minutes: one notice for its jobs, once it reached somebody, also across a restart of the server', async (t) => {
  const w = world(t, { jobs: [J1, J2, J3], flagged: [J1, J2] })
  const lines = () => console.warn.mock.calls.map((c) => c.arguments[0]).filter((x) => /still open/.test(x))
  w.openTerminal(J3)
  await w.dieDuring('B', atLine(w))
  w.t += 3 * H // the server was down
  w.identify = () => { throw new Error('offline') }
  const calls = []
  let answer = async () => { throw new Error('x') }
  const listen = { onOpenSwitch: (shorts) => { calls.push(shorts); return answer() } }
  w.start(listen)
  await looks(w, 10) // the last one after 9 minutes
  assert.deepEqual([calls, lines()], [[], []])
  await looks(w, 1)
  assert.deepEqual(calls, [[J1, J2, J3]])
  answer = async () => [] // nobody there
  await looks(w, 1)
  answer = async () => ['someone']
  await looks(w, 1)
  assert.equal(calls.length, 3)
  assert.equal(lines().length, 1)
  assert.match(lines()[0], /10 min.*login/)
  await looks(w, 30)
  w.start(listen)
  await looks(w, 30)
  assert.deepEqual([calls.length, w.log().map((e) => e.action)], [3, ['switch-open']])

  w.identify = null
  await w.switchTo('A') // the notice changes nothing about what follows
  assert.deepEqual(switchLine(w).restart, { jobs: [J1, J2], profile: true })
  await w.pass(H)
  await w.dieDuring('pool', atLine(w))
  w.write(...w.lines().map((e, i, all) => (i === all.length - 1 ? { ...e, pid: process.ppid, startedAt: processStart(process.ppid) ?? Date.now() } : e)))
  w.start(listen)
  await looks(w, 30)
  assert.equal(calls.length, 4, 'the next one has its own')
  assert.match(lines()[1], /process/)
})

test('no notice for an open switch that is settled in time, nor while nobody asks for one', async (t) => {
  const w = world(t), calls = []
  await w.dieDuring('B', atLine(w))
  w.start({ onOpenSwitch: (shorts) => { calls.push(shorts); return ['someone'] } })
  w.identify = () => { throw new Error('offline') }
  await looks(w, 9)
  w.identify = null
  await looks(w, 30)
  assert.deepEqual([calls, switchLine(w).cutShort], [[], true])

  const quiet = world(t)
  await quiet.dieDuring('B', atLine(quiet)) // a server without the listener
  quiet.identify = () => { throw new Error('offline') }
  await looks(quiet, 30)
  assert.equal(quiet.log().length, 0)
})

test('two open switches: each has its own 10 minutes and its own notice', async (t) => {
  const w = world(t), calls = []
  await w.dieDuring('B', atLine(w))
  w.identify = () => { throw new Error('offline') }
  w.start({ onOpenSwitch: () => { calls.push(w.lines().filter((e) => e.action === 'switching').at(-1).backup); return ['someone'] } })
  await looks(w, 8)
  const [first] = w.lines(), second = { ...first, backup: 'later', at: w.t }
  w.write(first, second)
  await looks(w, 10)
  assert.deepEqual(calls, [])
  await looks(w, 5)
  assert.deepEqual(calls, ['later'])
  w.write(...w.lines(), { ...second.line, at: w.t, restored: true }) // put back: the first one is open again
  await looks(w, 10)
  assert.equal(calls.length, 1)
  await looks(w, 5)
  assert.deepEqual([calls.length, w.log().filter((e) => e.action === 'switch-open').map((e) => e.backup)], [2, ['later', first.backup]])
})

test('settings that can\'t be read keep a switch open too: a notice after 10 minutes', async (t) => {
  const w = world(t), calls = []
  await w.dieDuring('B', atLine(w))
  w.breakSettings()
  w.start({ onOpenSwitch: (shorts) => { calls.push(shorts); return ['someone'] } })
  await looks(w, 15)
  assert.deepEqual(calls, [[J1, J2]])
})

test('the reason says when the stored login was changed by hand since the crash', async (t) => {
  const PLAIN = 'Agentville stopped in the middle of the switch', CHANGED = /^Agentville stopped in the middle of the switch\. .*neither the one from before nor the one asked for/
  const reason = async (at, live, { to = 'B', gone, ...options } = {}) => {
    const w = world(t, options)
    await w.dieDuring(to, at(w))
    if (live !== undefined) w.live = live
    if (live === 'offline') w.identify = () => { throw new Error('offline') }
    if (gone) fs.rmSync(path.join(w.dataDir, 'account-backups'), { recursive: true })
    await w.account.lastChangeAt()
    assert.equal(switchLine(w).restored, true)
    return switchLine(w).reason
  }
  const early = (w) => atFile(w, 'settings.json')
  for (const live of ['C', null]) { // another account, signed out
    assert.match(await reason(atLine, live), CHANGED)
    assert.match(await reason(atLine, live, { pool: false }), CHANGED)
    assert.match(await reason(early, live), CHANGED)
    assert.match(await reason((w) => inRollback(w, atFile(w, 'settings.json')), live, { to: 'personal' }), CHANGED)
  }
  assert.equal(await reason(early), PLAIN, 'B, asked for')
  assert.equal(await reason((w) => (stop) => { w.onActivate = stop }), PLAIN, 'A, from before')
  assert.equal(await reason(early, 'offline'), PLAIN)
  assert.equal(await reason(early, 'C', { gone: true }), PLAIN, 'the one from before is not known')
})
