/**
 * Agentville Code threads in account switches and actions (server/t3-bridge.mjs, server/account.mjs, serve.mjs):
 * the switch plan and result list the fork's Claude threads (F6), threads stopped on a usage limit get "continue"
 * after a switch (F17), Stop on a thread goes to the fork and Fork is refused (B3, B4), and messages and broadcasts
 * reach synthetic threads (B16, B17). Fixture homes, temp data dirs, a fake fork socket and random ports only.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WebSocket } from 'ws'
import { makeHome, IDS } from './fixtures/make-home.mjs'
import { shortTmp } from './support/posix.mjs'

const root = shortTmp('agv-t3s-')
const env = makeHome(path.join(root, 'fx'))
const sockRoot = path.join(root, 's')
fs.mkdirSync(sockRoot)
const tokenFile = path.join(root, 'bridge.token')
Object.assign(process.env, env, { AGENTVILLE_FLEET_SOCKET_ROOT: sockRoot, AGENTVILLE_ENGINE_BRIDGE: '1', AGENTVILLE_ENGINE_BRIDGE_TOKEN: tokenFile })
delete process.env.AGENTVILLE_SELF_SESSION

const { createServer } = await import('../server/serve.mjs')
const { createAccount } = await import('../server/account.mjs')
const { cleanThread, cleanReport, createT3Bridge } = await import('../server/t3-bridge.mjs')
const { runningSet } = await import('../server/restore.mjs')
const { MANAGED, BROKEN, OWNERS_FILE } = await import('../server/owner-registry.mjs')
const { RESUME_TEXT } = await import('../server/usage-pause.mjs')

const C = (k) => `claude-code:${IDS[k]}`
const T = (id) => `t3:env-1:${id}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const token = () => { try { return fs.readFileSync(tokenFile, 'utf8').trim() } catch { return '' } }
const post = (base, p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify(body) })
const agents = async (base) => (await (await fetch(`${base}/api/agents`)).json()).agents
async function until(fn, ms = 5000) {
  const t0 = Date.now()
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(50) }
}
/** The fork: answers thread requests with `answer(frame)` and account.switched with `report(frame)` (null: no answer). */
function fork(port, { answer = () => ({ ok: true }), report = () => null } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/t3/bridge`, { headers: { authorization: `Bearer ${token()}` } })
  const frames = []
  ws.on('message', (d) => {
    const f = JSON.parse(String(d))
    frames.push(f)
    const r = f.type === 'account.switched' ? report(f) : f.id && f.type?.startsWith('thread.') ? answer(f) : null
    if (r) ws.send(JSON.stringify({ type: 'result', id: f.id, ...r }))
  })
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  return { ws, frames, opened, send: (o) => ws.send(JSON.stringify(o)), close: () => new Promise((r) => { ws.once('close', r); ws.close() }) }
}

const now = Date.now()
const THREADS = [
  { threadId: 'th-solo', providerThreadId: IDS.soloTurn, provider: 'claude', title: 'Explain the build', projectPath: '/work/demo-app', runStatus: 'idle', updatedAt: now },
  { threadId: 'th-lead', providerThreadId: IDS.leadBuilding, provider: 'claude', title: 'API Lead', projectPath: '/work/demo-app', runStatus: 'running', updatedAt: now },
  { threadId: 'th-limit', providerThreadId: IDS.soloError, provider: 'claude', title: 'Out of usage', projectPath: '/work/demo-app', runStatus: 'error', limitStopAt: now - 60_000, updatedAt: now },
  // A Claude thread in another home (no scan sees it): a switch of the default login leaves it alone.
  { threadId: 'th-home', providerThreadId: 'cccccccc-0000-4000-8000-0000000000aa', provider: 'claude', title: 'Own home', projectPath: '/work/other', runStatus: 'error', limitStopAt: now - 60_000, updatedAt: now },
  { threadId: 'th-replay', provider: 'replay', title: 'Replay thread', projectPath: '/work/other', runStatus: 'idle', updatedAt: now },
]

let A
let peer
test.before(async () => {
  const server = createServer({ dataDir: path.join(root, 'data') })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  A = { server, port, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) }
  peer = fork(port, { report: (f) => ({ ok: true, threads: [{ threadId: 'th-solo', outcome: 'released' }, { threadId: 'th-lead', outcome: 'waiting' }, { threadId: 'nope', outcome: 'released' }, { threadId: 'th-limit', outcome: 'bogus' }] }) })
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
})
test.after(async () => {
  try { await peer?.close() } catch { /* closed */ }
  try { await A?.close() } catch { /* closed */ }
  fs.rmSync(root, { recursive: true, force: true })
})

test('cleanThread keeps limitStopAt as a number; cleanReport keeps known outcomes only', () => {
  assert.equal(cleanThread({ environmentId: 'e', threadId: 't', limitStopAt: 5 }).limitStopAt, 5)
  for (const bad of [undefined, -1, 'x', Infinity]) assert.equal(cleanThread({ environmentId: 'e', threadId: 't', limitStopAt: bad }).limitStopAt, 0)
  assert.deepEqual(cleanReport([{ threadId: 't', outcome: 'released', text: 'secret' }, { threadId: 't2', outcome: 'gone' }, { threadId: 'bad id!', outcome: 'waiting' }, null], 'e'),
    [{ environmentId: 'e', threadId: 't', outcome: 'released' }])
  assert.deepEqual(cleanReport('x'), [])
})

test('F6: the plan and the result list the Claude threads on the switched login, from the fork\'s report', async () => {
  const plan = A.server.t3.switchPlan()
  const byId = (a, b) => a[0].localeCompare(b[0])
  assert.deepEqual(plan.map((p) => [p.id, p.busy]).sort(byId), [[C('leadBuilding'), true], [C('soloTurn'), false], [C('soloError'), false]].sort(byId),
    'matched Claude threads only: not the other home, not Replay')
  peer.frames.length = 0
  const report = await A.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' })
  const f = peer.frames.find((x) => x.type === 'account.switched')
  assert.equal(typeof f.id, 'string')
  assert.ok(Number.isSafeInteger(f.seq) && f.seq > 0)
  assert.deepEqual(A.server.t3.lastSwitch(), { seq: f.seq, at: f.at, profile: 'personal', reason: 'switch', acked: true }, 'answered: not sent again')
  assert.deepEqual([f.profile, f.reason], ['personal', 'switch'])
  assert.equal(report.ok, true)
  const rows = A.server.t3.switchResults(report)
  assert.deepEqual(rows.map((r) => [r.id, r.name, r.status]), [[C('soloTurn'), 'Explain the build', 'released'], [C('leadBuilding'), 'API Lead', 'waiting']])
  assert.match(rows[0].detail, /next turn starts on the new login/)
  assert.match(rows[1].detail, /when its turn ends/)
})

test('F6: no answer from the fork lists the threads as unconfirmed, after a bounded wait', async () => {
  const quiet = fork(A.port) // replaces the peer; never answers account.switched
  await quiet.opened
  quiet.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
  const t0 = Date.now()
  const report = await A.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' }, { waitMs: 300 })
  assert.equal(report, null)
  assert.ok(Date.now() - t0 < 2000)
  const rows = A.server.t3.switchResults(report)
  assert.deepEqual(rows.map((r) => r.id).sort(), [C('leadBuilding'), C('soloError'), C('soloTurn')].sort())
  assert.ok(rows.every((r) => r.status === 'skipped'))
  assert.match(rows[0].detail, /didn't confirm/)
  await quiet.close()
  // The engine sees the close a moment after the client does.
  await until(() => A.server.t3.status().threads === 0, 2000)
  assert.deepEqual(A.server.t3.switchResults(null), [], 'disconnected: no live thread list, nothing to report')
  assert.equal(await A.server.t3.accountSwitched({}), null)
  peer = fork(A.port, { report: () => ({ ok: true, threads: [] }) })
  await peer.opened
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
})

test('F17: a limit-stopped thread carries limitStopAt like a job, and gets exactly one "continue" from the nudge and limit-resume together', async () => {
  // The switch itself sends no "continue" (the old third path is gone).
  peer.frames.length = 0
  await A.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' })
  assert.deepEqual(peer.frames.filter((f) => f.type === 'thread.continue'), [])
  // The matched session's agent has the thread's stop, so limit-resume and the auto-switch nudge both see it.
  const limited = (await A.server.limitResumeAgents()).find((a) => a.id === C('soloError'))
  assert.ok(limited?.limitStopAt > 0, 'the T3 stop reached the scanned agent')
  assert.ok(!(await A.server.limitResumeAgents()).some((a) => a.id === C('soloTurn') && a.limitStopAt), 'only stopped threads')
  const before = A.server.limitResume.info().told[C('soloError')] || 0
  const nudged = await A.server.nudgeAgents([C('soloError')])
  assert.deepEqual(nudged, [C('soloError')])
  // limit-resume now knows it was told, so its own pass leaves it alone, whatever else it checks.
  assert.ok(A.server.limitResume.info().told[C('soloError')] > before)
  const { stoppedAgents } = await import('../server/limit-resume.mjs')
  assert.deepEqual(stoppedAgents(await A.server.limitResumeAgents(), { told: A.server.limitResume.info().told }).map((a) => a.id), [])
  await A.server.limitResume.tick()
  const conts = peer.frames.filter((f) => f.type === 'thread.continue')
  assert.deepEqual(conts.map((f) => [f.threadId, f.providerThreadId, f.text]), [['th-limit', IDS.soloError, 'continue']], 'one delivery in all')
  // A thread in another Claude home is not the switched login: never given the stop.
  assert.ok(!(await A.server.limitResumeAgents()).some((a) => a.t3?.threadId === 'th-home' && a.limitStopAt))
})

test('B3/B4: Stop on a thread goes to the fork as thread.stop; Fork is refused; nothing runs', async () => {
  for (const id of [C('soloTurn'), T('th-replay')]) {
    peer.frames.length = 0
    const pre = await post(A.base, '/api/act/preview', { kind: 'stop', id })
    assert.equal(pre.status, 200, id)
    const p = await pre.json()
    assert.equal(p.blocked, '')
    assert.match(p.command, /Agentville Code/)
    const run = await post(A.base, '/api/act/run', { confirm: p.confirm })
    assert.equal(run.status, 200, id)
    assert.deepEqual(await run.json(), { ok: true, kind: 'stop', provider: 'claude', jobId: null, id, name: p.name })
    const stop = peer.frames.find((f) => f.type === 'thread.stop')
    assert.equal(stop.threadId, id === T('th-replay') ? 'th-replay' : 'th-solo')
    const again = await post(A.base, '/api/act/run', { confirm: p.confirm })
    assert.ok([409, 501].includes(again.status), 'the confirmation is used once') // 501: starting and stopping are off in tests
    const forked = await post(A.base, '/api/act/preview', { kind: 'fork', id })
    assert.equal(forked.status, 409)
    assert.equal((await forked.json()).error, MANAGED)
  }
  // The fork refusing comes back as an error.
  const old = peer
  peer = fork(A.port, { answer: () => ({ ok: false, detail: 'Not running' }) })
  await peer.opened
  await until(() => old.ws.readyState > 1, 2000)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay')))
  const p = await (await post(A.base, '/api/act/preview', { kind: 'stop', id: T('th-replay') })).json()
  const run = await post(A.base, '/api/act/run', { confirm: p.confirm })
  assert.deepEqual([run.status, (await run.json()).error], [502, 'Not running'])
})

test('B16/B17: a message and a broadcast to a synthetic thread go to the fork as thread.deliver', async () => {
  const old = peer
  peer = fork(A.port)
  await peer.opened
  await until(() => old.ws.readyState > 1, 2000)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  await until(async () => (await agents(A.base)).some((a) => a.id === T('th-replay') && !a.messageWhy))
  const pre = await (await post(A.base, '/api/message/preview', { id: T('th-replay'), text: 'hello replay' })).json()
  const sent = await (await post(A.base, '/api/message/send', { confirm: pre.confirm })).json()
  assert.equal(sent.status, 'sent-unconfirmed')
  assert.ok(peer.frames.some((f) => f.type === 'thread.deliver' && f.threadId === 'th-replay' && f.text === 'hello replay'))
  const ids = [T('th-replay'), C('soloTurn')]
  const bp = await (await post(A.base, '/api/broadcast/preview', { ids, text: 'to everyone' })).json()
  assert.equal(bp.count, 2)
  const lines = (await (await post(A.base, '/api/broadcast/send', { confirm: bp.confirm, ids, text: 'to everyone' })).text()).trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(lines.filter((l) => l.id).every((l) => l.status.startsWith('sent')), JSON.stringify(lines))
  assert.deepEqual(peer.frames.filter((f) => f.type === 'thread.deliver' && f.text?.includes('to everyone')).map((f) => f.threadId).sort(), ['th-replay', 'th-solo'])
})

test('account.mjs: the plan carries t3Plan(), a switch result carries what onSwitched answered, an Undo never waits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-acct-t3-'))
  try {
    const home = path.join(dir, 'claude')
    fs.mkdirSync(path.join(home, 'sessions'), { recursive: true })
    fs.writeFileSync(path.join(home, 'settings.json'), '{}\n')
    const slots = { A: '{"a":1}', B: '{"b":1}' }
    let live = slots.A
    const idOf = (text) => Object.keys(slots).find((k) => slots[k] === text) || null
    const accounts = {
      load: async () => [{ id: 'A', label: 'A', orgKind: 'personal' }, { id: 'B', label: 'B', orgKind: 'personal' }],
      readLive: async () => live, identify: async (text) => idOf(text), syncSlot: async () => {},
      activate: async (id) => { live = slots[id] }, checkActive: async (id) => ({ ok: idOf(live) === id }),
      restoreLive: async (text) => { live = text }, readOauthAccount: async () => ({ accountUuid: idOf(live) }), writeOauthAccount: async () => {},
    }
    const told = []
    let answer = [{ id: 'claude-code:x', name: 'X', status: 'released', detail: 'd' }]
    const account = createAccount({
      dataDir: path.join(dir, 'data'), claudeHome: () => home, accounts, bin: async () => '/fake/claude', blocked: () => '',
      run: async () => ({ code: 0, timedOut: false, stdout: '', stderr: '' }), activity: async () => 'idle',
      idleMs: () => 600_000, everyMs: () => 3_000, sleep: async () => {},
      onSwitched: async (info) => { told.push(info); if (info.reason === 'undo') await new Promise(() => {}); if (answer === 'throw') throw new Error('x'); return answer },
      t3Plan: () => [{ id: 'claude-code:x', name: 'X', busy: true }],
    })
    const st = await account.status([])
    assert.deepEqual(st.plan.t3, [{ id: 'claude-code:x', name: 'X', busy: true }])
    const out = await account.switchTo({ to: 'B', confirm: st.confirm }, [], {})
    assert.deepEqual(out.t3, answer)
    assert.deepEqual(told.map((t) => [t.reason, t.profile]), [['switch', 'personal']])
    answer = 'throw'
    const st2 = await account.status([])
    assert.deepEqual((await account.switchTo({ to: 'A', confirm: st2.confirm }, [], {})).t3, [], 'a failing listener never fails the switch')
    const undone = await Promise.race([account.undo().then(() => 'returned'), sleep(2000).then(() => 'waited')])
    assert.equal(undone, 'returned')
    assert.equal(told.at(-1).reason, 'undo')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

async function start(dataDir) {
  const server = createServer({ dataDir })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  return { server, port, base: `http://127.0.0.1:${port}`, close: () => { server.t3.closeAll(); return new Promise((r) => server.close(r)) } }
}
const fleetLog = (dataDir) => { try { return fs.readFileSync(path.join(dataDir, 'fleet-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) } catch { return [] } }
const switchedFrames = (p) => p.frames.filter((f) => f.type === 'account.switched')

test('a switch while the fork is away is sent when it connects, once; seq grows and a stale one is never sent', async () => {
  const dir = path.join(root, 'data-away')
  const B = await start(dir)
  try {
    const a = await B.server.t3.accountSwitched({ profile: 'personal', reason: 'switch' })
    assert.equal(a, null, 'nobody to tell')
    const rec = B.server.t3.lastSwitch()
    assert.equal(rec.acked, false)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 't3-switch.json'), 'utf8')), rec, 'kept on disk')
    const later = fork(B.port, { report: () => ({ ok: true, threads: [{ threadId: 'th-solo', outcome: 'released' }] }) })
    await later.opened
    later.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
    assert.ok(await until(() => B.server.t3.lastSwitch().acked))
    assert.deepEqual(switchedFrames(later).map((f) => [f.seq, f.at, f.profile, f.reason]), [[rec.seq, rec.at, 'personal', 'switch']])
    assert.ok(await until(() => fleetLog(dir).some((e) => e.action === 'account-switch' && e.source === 'reconnect')))
    // Answered: a reconnect sends nothing.
    await later.close()
    const again = fork(B.port, { report: () => ({ ok: true, threads: [] }) })
    await again.opened
    await sleep(200)
    assert.deepEqual(switchedFrames(again), [])
    // Each change gets the next seq; a call for an older change sends nothing once a newer one is recorded.
    const { seq: s1 } = B.server.t3.noteSwitch({ profile: 'personal', reason: 'switch' })
    const { seq: s2 } = B.server.t3.noteSwitch({ profile: 'pool', reason: 'undo' })
    assert.equal(s2, s1 + 1)
    assert.equal(await B.server.t3.accountSwitched({ profile: 'personal', reason: 'switch', seq: s1 }), null)
    assert.ok(await B.server.t3.accountSwitched({ profile: 'pool', reason: 'undo', seq: s2 }))
    assert.deepEqual(switchedFrames(again).map((f) => [f.seq, f.reason]), [[s2, 'undo']])
    await again.close()
  } finally { await B.close() }
})

test('a switch recorded before Agentville stopped (between the login write and the notice) reaches the fork after a restart', async () => {
  const dir = path.join(root, 'data-crash')
  const B = await start(dir)
  // account.mjs records the change as soon as the new login is confirmed; the process dies before onSwitched.
  const { seq } = B.server.t3.noteSwitch({ profile: 'personal', reason: 'switch' })
  await B.close()
  const C = await start(dir)
  try {
    assert.deepEqual(C.server.t3.lastSwitch()?.seq, seq)
    const p = fork(C.port, { report: () => ({ ok: true, threads: [] }) })
    await p.opened
    assert.ok(await until(() => C.server.t3.lastSwitch().acked))
    assert.deepEqual(switchedFrames(p).map((f) => f.seq), [seq])
    await p.close()
  } finally { await C.close() }
})

test('the fork giving up on a busy session (its turn never ended) is logged against that thread', async () => {
  peer.send({ type: 'switch.gaveUp', environmentId: 'env-1', threadIds: ['th-lead', 'unknown', 'bad id!'] })
  const entry = await until(() => fleetLog(path.join(root, 'data')).find((e) => e.action === 'account-switch' && e.source === 'agentville-code'))
  assert.ok(entry)
  assert.deepEqual(entry.results.map((r) => [r.id, r.status]), [[C('leadBuilding'), 'skipped']])
  assert.match(entry.results[0].detail, /only when its session restarts/)
})

/** Report a thread of THREADS' fork as stopped on the usage limit now, and wait until its agent carries the stop. */
async function stopOnLimit(threadId, providerThreadId, title) {
  const at = Date.now() - 1000
  peer.send({ type: 'threads.patch', environmentId: 'env-1', upsert: [{ threadId, providerThreadId, provider: 'claude', title, projectPath: '/work/demo-app', runStatus: 'error', limitStopAt: at, updatedAt: Date.now() }], remove: [] })
  const id = `claude-code:${providerThreadId}`
  assert.ok(await until(async () => (await A.server.limitResumeAgents()).find((a) => a.id === id && a.limitStopAt === at)), 'the stop reached the agent')
  return id
}
/** limit-resume's own checks satisfied: a fresh reading with room (nothing else changed on this test server). */
function usageBack() {
  const real = A.server.sampler.reading
  A.server.sampler.reading = () => ({ at: Date.now(), fiveHour: { used: 10 }, weekly: { used: 10 } })
  return () => { A.server.sampler.reading = real }
}
const continues = (p, threadId) => p.frames.filter((f) => f.type === 'thread.continue' && f.threadId === threadId)

test('limit-resume alone (no switch, no nudge) resumes a limit-stopped Agentville Code thread once', async () => {
  const id = await stopOnLimit('th-wait', IDS.soloWaiting, 'Waiting on limits')
  const { problem } = await import('../server/usage-pause.mjs')
  assert.equal(problem((await A.server.limitResumeAgents()).find((a) => a.id === id), null), '', 'a resumable agent to usage-pause')
  const restore = usageBack()
  try {
    const results = await A.server.limitResume.tick()
    assert.deepEqual(results.filter((r) => r.id === id), [{ id, status: 'sent' }])
    assert.deepEqual(continues(peer, 'th-wait').map((f) => f.text), [RESUME_TEXT])
    await A.server.limitResume.tick()
    assert.equal(continues(peer, 'th-wait').length, 1, 'once')
  } finally { restore() }
})

test('a limit-resume tick during a slow nudge send sends nothing more: one delivery in all', async () => {
  // The fork holds its answer to thread.continue until told; everything else is answered at once.
  const held = []
  const old = peer
  peer = fork(A.port, { answer: (f) => (f.type === 'thread.continue' ? (held.push(f), null) : { ok: true }) })
  await peer.opened
  await until(() => old.ws.readyState > 1, 2000)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  const id = await stopOnLimit('th-blocked', IDS.leadBlocked, 'Blocked lead')
  const restore = usageBack()
  try {
    const nudge = A.server.nudgeAgents([id])
    assert.ok(await until(() => held.length === 1), 'the nudge is mid-send')
    assert.deepEqual((await A.server.limitResume.tick()).filter((r) => r.id === id), [])
    assert.equal(continues(peer, 'th-blocked').length, 1)
    peer.send({ type: 'result', id: held[0].id, ok: true })
    assert.deepEqual(await nudge, [id])
    await A.server.limitResume.tick()
    assert.equal(continues(peer, 'th-blocked').length, 1, 'exactly one delivery')
  } finally { restore() }
})

test('a nudge that is refused puts limit-resume back as it was', async () => {
  const before = A.server.limitResume.info().told[C('soloTurn')] || 0
  const old = peer
  peer = fork(A.port, { answer: (f) => (f.type === 'thread.continue' ? { ok: false, detail: 'No' } : { ok: true }) })
  await peer.opened
  await until(() => old.ws.readyState > 1, 2000)
  peer.send({ type: 'threads.replace', environmentId: 'env-1', threads: THREADS })
  const id = await stopOnLimit('th-solo', IDS.soloTurn, 'Explain the build')
  const nudged = await A.server.nudgeAgents([id])
  assert.deepEqual(nudged, [])
  assert.equal(A.server.limitResume.info().told[id] || 0, before)
})

test('the bridge off: a login change records nothing and writes no file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agv-t3-off-'))
  try {
    const owners = { register() {}, lookup: () => null, size: () => 0, entries: () => [], release: () => null, broken: () => false }
    const off = createT3Bridge({ owners, enabled: false, stateFile: path.join(dir, 't3-switch.json') })
    assert.equal(off.noteSwitch({ profile: 'personal', reason: 'switch' }), null)
    assert.equal(await off.accountSwitched({ profile: 'personal', reason: 'switch' }), null)
    assert.equal(off.lastSwitch(), null)
    assert.ok(!fs.existsSync(path.join(dir, 't3-switch.json')))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('crash restore never lists an Agentville Code session, live or not', async () => {
  const agents = await A.server.limitResumeAgents()
  const owned = agents.filter((a) => a.owner === 't3' && a.live)
  assert.ok(owned.length > 0, 'live T3-owned sessions on this server')
  const listed = new Set(runningSet(agents).map((e) => e.id))
  assert.deepEqual(owned.filter((a) => listed.has(a.id)).map((a) => a.id), [])
  const plain = { id: C('boss'), harness: 'claude-code', kind: 'session', name: 'x', live: true, role: 'solo' }
  assert.deepEqual(runningSet([plain, { ...plain, owner: 't3' }]).map((e) => e.id), [C('boss')], 'the same session unowned is listed')
})

test('an unreadable owner list: Stop and Fork previews say so, and never claim the session for Agentville Code', async () => {
  const dir = path.join(root, 'data-broken')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, OWNERS_FILE), '{"v":1,"sessions":')
  const B = await start(dir)
  try {
    for (const kind of ['stop', 'fork']) {
      // Not one of the other test server's threads (every open owner list is asked).
      const r = await post(B.base, '/api/act/preview', { kind, id: C('soloOld') })
      assert.deepEqual([r.status, (await r.json()).error], [409, BROKEN])
    }
  } finally { await B.close() }
})
